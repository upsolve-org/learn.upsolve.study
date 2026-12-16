/**
 * Standalone pg-boss worker (PR 5).
 *
 *   DATABASE_URL=postgresql://... node --env-file-if-exists=.env \
 *     node_modules/tsx/dist/cli.mjs --import tsx scripts/worker.ts
 *
 * Runs the sub-agent job loops (research / demo / visual / pdf) that the web
 * process enqueues whenever PostgreSQL storage is active. Each job runs inside
 * withOwner(owner, ...), the same AsyncLocalStorage scope a request
 * establishes, so every store call lands in the right tenant.
 *
 * The worker never wakes a lesson turn itself: the finished result and its
 * pending delivery are saved on the job record, then announced to the web
 * process (lh_job_delivery NOTIFY), which owns live agents and the turn pump.
 * A lost announcement is recovered by the web process's stale-job sweep.
 *
 * Cancel: the web process's abortJob flips the record to an abort delivery;
 * this worker polls its live jobs and fires the loop's AbortController.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasDatabaseUrl, getPgPool, runMigrations, closePgPool } from "../src/server/db.ts";
import { createPostgresStores } from "../src/store/postgres/index.ts";
import { createS3BlobStore, s3BlobConfigured } from "../src/store/blobs-s3.ts";
import { configureStores, stores, withOwner } from "../src/server/stores.ts";
import { publishJobDelivery, startPgEventsBridge, stopPgEventsBridge } from "../src/server/pg-events.ts";
import {
	SUBAGENT_QUEUE,
	SUBAGENT_WORKER_CONCURRENCY,
	startJobQueue,
	stopJobQueue,
	type SubagentJobData,
} from "../src/server/pg-queue.ts";
import { setRemoteJobDelivery } from "../src/server/jobs.ts";
import { jobRunner } from "../src/server/chat-handler.ts";
import { abortAllLiveJobs, fireJobAbort, isJobLive } from "../src/agent/subagents/aborts.ts";
import { setUploadPathResolver } from "../src/agent/tools/file-access.ts";
import { attachmentTtlMs, purgeExpiredAttachments, resolveUploadedAttachmentPath } from "../src/server/attachments.ts";
import type { JobToolInput } from "../src/agent/subagents/runner.ts";

// Optional daily background cleanup for expired web uploads when
// ATTACHMENT_TTL_DAYS is explicitly configured. Started inside main() so
// importing this module in tests never leaks a top-level timer.
const ATTACHMENT_SWEEP_MS = 24 * 60 * 60 * 1000;
let attachmentSweepTimer: ReturnType<typeof setInterval> | undefined;

/** How often a running job's record is checked for a learner abort. */
const ABORT_POLL_MS = 3_000;

/** Hard upper bound for graceful shutdown (leaves headroom under systemd's TimeoutStopSec=20). */
export const SHUTDOWN_TIMEOUT_MS = 15_000;

/** In-flight abort-poll latch per job so slow DB queries cannot pile up. */
const abortChecksInFlight = new Set<string>();

function startAttachmentSweep(): void {
	stopAttachmentSweep();
	if (attachmentTtlMs() === null) return;
	let sweeping = false;
	attachmentSweepTimer = setInterval(() => {
		if (sweeping) return;
		sweeping = true;
		void purgeExpiredAttachments()
			.catch((error: unknown) => console.warn("[worker] attachment cleanup failed:", error))
			.finally(() => {
				sweeping = false;
			});
	}, ATTACHMENT_SWEEP_MS);
	attachmentSweepTimer.unref?.();
}

function stopAttachmentSweep(): void {
	if (attachmentSweepTimer) {
		clearInterval(attachmentSweepTimer);
		attachmentSweepTimer = undefined;
	}
}

/** Fire the loop's kill switch once the web process has aborted the job. */
export async function abortIfCancelled(jobId: string): Promise<void> {
	if (!isJobLive(jobId) || abortChecksInFlight.has(jobId)) return;
	abortChecksInFlight.add(jobId);
	try {
		const record = await stores.jobStore.getJob(jobId);
		if (record?.delivery?.kind === "abort") fireJobAbort(jobId);
	} finally {
		abortChecksInFlight.delete(jobId);
	}
}

export interface RunQueuedJobOptions {
	/** Override abort-poll cadence (tests). Defaults to 3_000ms. */
	abortPollMs?: number;
	/** Injectable delivery announcer (tests). Defaults to publishJobDelivery. */
	publishDelivery?: typeof publishJobDelivery;
	/** Injectable job runner function (tests). Defaults to jobRunner.runJob. */
	runJob?: typeof jobRunner.runJob;
}

/** Run one claimed job in its owner's scope, then announce its delivery. */
export async function runQueuedJob(data: SubagentJobData, opts: RunQueuedJobOptions = {}): Promise<void> {
	if (!data || typeof data.jobId !== "string" || !data.jobId.trim()) {
		console.warn("[worker] ignoring malformed queued job payload without jobId");
		return;
	}
	const { owner, jobId } = data;
	// Defense in depth: pg-boss's exclusive policy already prevents a second
	// claim, but never run a loop beside one this process is executing.
	if (isJobLive(jobId)) return;

	const pollMs =
		typeof opts.abortPollMs === "number" && Number.isFinite(opts.abortPollMs) && opts.abortPollMs > 0
			? opts.abortPollMs
			: ABORT_POLL_MS;
	const run = opts.runJob ?? ((id: string, input?: JobToolInput) => jobRunner.runJob(id, input));
	const announce = opts.publishDelivery ?? publishJobDelivery;

	await withOwner(owner, async () => {
		let checking = false;
		let finished = false;
		const watch = setInterval(() => {
			if (checking || finished) return;
			checking = true;
			void abortIfCancelled(jobId)
				.catch((error: unknown) => console.warn(`[worker] abort check for ${jobId} failed:`, error))
				.finally(() => {
					checking = false;
				});
		}, pollMs);
		watch.unref?.();
		try {
			await run(jobId, data.input as JobToolInput | undefined);
		} finally {
			finished = true;
			clearInterval(watch);
		}
		// Delivery announcement is best-effort: the job outcome is already durable
		// in Postgres and the web process's stale-job sweep recovers missed notices.
		// Never fail/retry a completed pg-boss job because NOTIFY blipped.
		try {
			const record = await stores.jobStore.getJob(jobId);
			if (record) await announce({ ...(owner ? { owner } : {}), chatId: record.chatId });
		} catch (error) {
			console.warn(`[worker] job delivery announcement for ${jobId} failed (web sweep will recover):`, error);
		}
	});
}

async function main(): Promise<void> {
	if (!hasDatabaseUrl()) {
		throw new Error("DATABASE_URL is required to run the worker.");
	}

	setUploadPathResolver(resolveUploadedAttachmentPath);
	startAttachmentSweep();

	const pool = getPgPool();
	const applied = await runMigrations(pool);
	console.info(`[worker] migrations applied: ${applied.length ? applied.join(", ") : "none (already current)"}`);

	const s3 = s3BlobConfigured() ? createS3BlobStore() : undefined;
	configureStores({
		...createPostgresStores(pool, s3 ? { blobStore: s3, offloadSnapshots: true } : undefined),
		...(s3 ? { blobStore: s3 } : {}),
	});
	// Full bridge: the worker publishes its store events (job progress) to
	// the web process's SSE subscribers, and announces finished jobs.
	startPgEventsBridge();
	// The durable outcome is already saved; never wake a turn in the worker.
	setRemoteJobDelivery(async () => {});

	const boss = await startJobQueue();
	if (!boss) throw new Error("Job queue is disabled (STORAGE_BACKEND=fs or no DATABASE_URL).");

	await boss.work<SubagentJobData>(
		SUBAGENT_QUEUE,
		{ localConcurrency: SUBAGENT_WORKER_CONCURRENCY, batchSize: 1 },
		async (jobs) => {
			for (const job of jobs) await runQueuedJob(job.data);
		},
	);

	console.info(`[worker] ready — consuming ${SUBAGENT_QUEUE} (concurrency ${SUBAGENT_WORKER_CONCURRENCY})`);
}

export interface ShutdownWorkerOptions {
	timeoutMs?: number;
	stopQueue?: () => Promise<void>;
	stopEvents?: () => Promise<void>;
	closePool?: () => Promise<void>;
	abortLiveJobs?: (reason?: unknown) => number;
}

/** Gracefully abort live jobs and tear down timers, queue, bridge, and pool
 *  under a hard bounded timeout so systemd never has to SIGKILL mid-cleanup. */
export async function shutdownWorker(
	signal: string,
	opts: ShutdownWorkerOptions = {},
): Promise<{ timedOut: boolean; abortedJobs: number }> {
	const timeoutMs =
		typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
			? opts.timeoutMs
			: SHUTDOWN_TIMEOUT_MS;
	console.info(`[worker] ${signal} received; draining.`);
	stopAttachmentSweep();

	const abortedJobs = (opts.abortLiveJobs ?? abortAllLiveJobs)(new Error(`worker shutting down (${signal})`));
	if (abortedJobs > 0) {
		console.info(`[worker] aborted ${abortedJobs} live in-process job(s).`);
	}

	const runStep = async (label: string, fn: () => Promise<void>): Promise<void> => {
		try {
			await fn();
		} catch (error) {
			console.error(`[worker] shutdown ${label} failed:`, error);
		}
	};

	const cleanup = (async () => {
		await runStep("stopJobQueue", opts.stopQueue ?? stopJobQueue);
		await runStep("stopPgEventsBridge", opts.stopEvents ?? stopPgEventsBridge);
		await runStep("closePgPool", opts.closePool ?? closePgPool);
	})();

	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = await Promise.race([
		cleanup.then(() => false),
		new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(true), timeoutMs);
			timer.unref?.();
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});

	return { timedOut, abortedJobs };
}

/** Cross-platform entrypoint check (Windows + Linux + symlinks). */
export function isWorkerEntrypoint(metaUrl = import.meta.url, argv1 = process.argv[1]): boolean {
	if (!argv1) return false;
	try {
		const entryUrl = pathToFileURL(path.resolve(argv1)).href;
		if (metaUrl === entryUrl) return true;
		return pathToFileURL(fs.realpathSync(argv1)).href === pathToFileURL(fs.realpathSync(fileURLToPath(metaUrl))).href;
	} catch {
		return false;
	}
}

let cliShuttingDown = false;
async function shutdown(signal: string): Promise<void> {
	if (cliShuttingDown) return;
	cliShuttingDown = true;
	const { timedOut } = await shutdownWorker(signal);
	if (timedOut) {
		console.error(`[worker] shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; exiting.`);
	}
	process.exit(0);
}

// Importable by tests without starting a worker or leaking timers/listeners.
if (isWorkerEntrypoint()) {
	process.on("unhandledRejection", (reason) => {
		console.error("[worker] unhandled promise rejection:", reason);
	});
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	main().catch(async (error) => {
		console.error("[worker] fatal:", error);
		await shutdownWorker("startup-failure");
		process.exitCode = 1;
	});
}
