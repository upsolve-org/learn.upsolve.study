/**
 * pg-boss durable job queue (PR 5). The web process ENQUEUES sub-agent jobs
 * (research / demo / visual / pdf); the standalone worker (scripts/worker.ts)
 * CLAIMS and runs them with the owner carried on the payload, then announces
 * the finished job back to the web process over NOTIFY (pg-events.ts), which
 * performs the delivery — live agents and the turn pump live there.
 *
 * The queue is ACTIVE whenever PostgreSQL storage is (owner, 2026-11-24:
 * always-on, no separate switch). A missing DATABASE_URL or an explicit
 * STORAGE_BACKEND=fs is a graceful no-op: jobs then run in-process exactly
 * as before and no worker is needed.
 *
 * Graph extraction and plugin jobs are NOT queued: their in-memory status
 * and abort registries gate several web routes.
 */

import { PgBoss } from "pg-boss";
import { postgresStorageEnabled } from "./stores.ts";
import { hasDatabaseUrl } from "./db.ts";

/** pg-boss 12 names allow only [A-Za-z0-9_./-] — no colon. */
export const SUBAGENT_QUEUE = "lh-subagent-job";

/** Queue policy: one queued-or-active pg-boss job per LearnHarness job id
 *  (`exclusive` + singletonKey), so a respawn can never run a loop twice. */
export const SUBAGENT_QUEUE_OPTIONS = {
	policy: "exclusive",
	/** Hard ceiling for one sub-agent loop. */
	expireInSeconds: 3 * 60 * 60,
	/** One re-run after a crashed/expired attempt; the runner itself records
	 *  ordinary failures on the job record, so pg-boss rarely sees them. */
	retryLimit: 1,
	/** work() refreshes heartbeats; a dead worker's job is retried within
	 *  about a minute instead of waiting out expireInSeconds. */
	heartbeatSeconds: 60,
} as const;

/** How many sub-agent loops one worker process runs at once. */
export const SUBAGENT_WORKER_CONCURRENCY = 4;

export interface SubagentJobData {
	/** The job's owner; absent for unscoped (desktop/plain-dev) work. */
	owner?: string;
	jobId: string;
	input?: unknown;
}

export interface StartJobQueueOptions {
	/** Injectable PgBoss factory for unit tests. Defaults to `new PgBoss(url)`. */
	createBoss?: (connectionString: string) => PgBoss;
}

interface QueueGlobal {
	__lhPgQueue?: PgBoss;
	__lhPgQueueStarting?: Promise<PgBoss | null>;
	__lhPgQueueStopping?: Promise<void>;
	__lhPgQueueEpoch?: number;
}

function active(): PgBoss | undefined {
	return (globalThis as typeof globalThis & QueueGlobal).__lhPgQueue;
}

async function forceStopBoss(boss: PgBoss): Promise<void> {
	try {
		await boss.stop({ graceful: false });
	} catch {
		// Best-effort cleanup after a failed, cancelled, or degraded stop.
	}
}

/** Start the queue (idempotent). Returns the live PgBoss (the worker uses it
 *  to register its consumer), or null when the queue is disabled. */
export async function startJobQueue(connectionString?: string, options?: StartJobQueueOptions): Promise<PgBoss | null> {
	const g = globalThis as typeof globalThis & QueueGlobal;
	if (g.__lhPgQueue) return g.__lhPgQueue;
	if (g.__lhPgQueueStarting) return g.__lhPgQueueStarting;
	const url = (connectionString ?? process.env.DATABASE_URL ?? "").trim();
	if (!url || !hasDatabaseUrl({ DATABASE_URL: url }) || !postgresStorageEnabled()) return null;

	const epoch = (g.__lhPgQueueEpoch ??= 0);
	const starting = (async (): Promise<PgBoss | null> => {
		if (g.__lhPgQueueStopping) await g.__lhPgQueueStopping.catch(() => undefined);
		if (g.__lhPgQueue) return g.__lhPgQueue;
		if (g.__lhPgQueueEpoch !== epoch) return null;

		const boss = options?.createBoss ? options.createBoss(url) : new PgBoss(url);
		boss.on("error", (error) => console.warn("[pg-queue] pg-boss error:", error));
		boss.on("warning", (warning) => console.warn("[pg-queue] pg-boss warning:", warning));
		try {
			await boss.start();
			if (g.__lhPgQueueEpoch !== epoch) {
				await forceStopBoss(boss);
				return null;
			}
			// create_queue is ON CONFLICT DO NOTHING: a restart keeps every job.
			await boss.createQueue(SUBAGENT_QUEUE, SUBAGENT_QUEUE_OPTIONS);
			// Ensure existing deployments pick up lease/heartbeat/retry policy updates.
			if (typeof boss.updateQueue === "function") {
				const { expireInSeconds, retryLimit, heartbeatSeconds } = SUBAGENT_QUEUE_OPTIONS;
				await boss.updateQueue(SUBAGENT_QUEUE, { expireInSeconds, retryLimit, heartbeatSeconds });
			}
			if (g.__lhPgQueueEpoch !== epoch) {
				await forceStopBoss(boss);
				return null;
			}
			g.__lhPgQueue = boss;
			return boss;
		} catch (error) {
			// Tear down any pool/timers opened by a partial start() before rethrowing.
			await forceStopBoss(boss);
			throw error;
		}
	})();

	g.__lhPgQueueStarting = starting;
	try {
		return await starting;
	} finally {
		if (g.__lhPgQueueStarting === starting) g.__lhPgQueueStarting = undefined;
	}
}

/** True when THIS process should dispatch sub-agent jobs to the worker. */
export function isJobQueueActive(): boolean {
	return active() !== undefined;
}

/**
 * Enqueue one sub-agent job. Returns false when the queue is not active in
 * this process (the caller then runs the job in-process). A duplicate of a
 * job that is still queued/active is a silent no-op (singletonKey).
 */
export async function enqueueSubagentJob(data: SubagentJobData): Promise<boolean> {
	const boss = active();
	if (!boss) return false;
	await boss.send(SUBAGENT_QUEUE, data, { singletonKey: data.jobId });
	return true;
}

const PENDING_STATES = new Set(["created", "retry", "active"]);

/** Whether the queue still holds `jobId` (waiting, retrying or running). */
export async function subagentJobPending(jobId: string): Promise<boolean> {
	const boss = active();
	if (!boss) return false;
	try {
		const jobs = await boss.findJobs(SUBAGENT_QUEUE, { key: jobId });
		return Array.isArray(jobs) && jobs.some((job) => PENDING_STATES.has(String(job.state)));
	} catch (error) {
		if (active() !== boss) return false;
		// Fail closed against duplicate execution: a transient lookup error must
		// not make the stale-job sweep respawn a job the worker may still hold.
		console.warn(`[pg-queue] liveness check for ${jobId} failed; assuming still pending:`, error);
		return true;
	}
}

export async function stopJobQueue(): Promise<void> {
	const g = globalThis as typeof globalThis & QueueGlobal;
	g.__lhPgQueueEpoch = (g.__lhPgQueueEpoch ?? 0) + 1;
	if (g.__lhPgQueueStopping) {
		await g.__lhPgQueueStopping;
		if (!g.__lhPgQueue && !g.__lhPgQueueStarting) return;
	}
	const stopping = (async () => {
		const pendingStart = g.__lhPgQueueStarting;
		if (pendingStart) {
			// Let any in-flight startJobQueue() observe the incremented epoch and clean up.
			await pendingStart.catch(() => undefined);
		}
		const boss = g.__lhPgQueue;
		if (!boss) return;
		g.__lhPgQueue = undefined;
		try {
			await boss.stop({ graceful: true, timeout: 5_000 });
		} catch (error) {
			console.warn("[pg-queue] graceful stop failed; forcing close:", error);
			await forceStopBoss(boss);
		}
	})();
	g.__lhPgQueueStopping = stopping;
	try {
		await stopping;
	} finally {
		if (g.__lhPgQueueStopping === stopping) g.__lhPgQueueStopping = undefined;
	}
}
