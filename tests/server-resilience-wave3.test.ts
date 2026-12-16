/**
 * Wave 3 server resilience regression tests:
 *   1. events-stream.ts — SSE teardown, AbortSignal, stalled-stream reclamation,
 *      backpressure overflow, and unserializable payload isolation.
 *   2. pg-events.ts — LISTEN readiness gating, error/end disconnect recovery,
 *      silent error sinks on retired clients, mid-connect error/stop races,
 *      half-open heartbeat timeout recovery, and exponential backoff reset.
 *   3. pg-queue.ts — partial-startup cleanup, concurrent start coalescing,
 *      stop-during-start cancellation, graceful-stop fallback, queue option
 *      sync, and fail-closed remote liveness on transient lookup errors.
 *   4. turn-liveness.ts & turn-runs.ts — TTL eviction of stale turn handles on
 *      direct runningTurn/abortTurn reads, cross-tenant stale-turn sweeps on
 *      beginTurn, and bounded LRU failure-notice retention.
 *   5. compaction.ts — zero unhandled rejections in kickCompaction, pre-emit
 *      store failure containment, record-changed delivery when usage logging
 *      fails, concurrent threshold-bypass gate closure, and mid-read turn race.
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it, mock } from "node:test";
import type { Notification } from "pg";
import type { PgBoss } from "pg-boss";
import type { ServerEvent } from "../src/core/events.ts";
import type { LhMessage } from "../src/core/index.ts";
import type { PgEventClient } from "../src/server/pg-events.ts";
import type { CompactionDeps } from "../src/server/compaction.ts";
import type { PiTurnHandle } from "../src/server/pi/ui-stream.ts";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-resilience-wave3-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { emit, subscribe } = await import("../src/core/events.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { newUserMessage, activeCompactionOf } = await import("../src/core/index.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { eventsResponse } = await import("../src/server/events-stream.ts");
const {
	publishJobDelivery,
	setJobDeliveryHandler,
	startPgEventsBridge,
	stopPgEventsBridge,
} = await import("../src/server/pg-events.ts");
const {
	SUBAGENT_QUEUE,
	SUBAGENT_QUEUE_OPTIONS,
	isJobQueueActive,
	startJobQueue,
	stopJobQueue,
	subagentJobPending,
} = await import("../src/server/pg-queue.ts");
const {
	abortTurn,
	clearTurnFailure,
	registerTurn,
	rememberTurnFailure,
	runningTurn,
	turnFailure,
	unregisterTurn,
} = await import("../src/server/turn-runs.ts");
const { beginTurn, endTurn, handoffTurn, isTurnRunning } = await import("../src/server/turn-liveness.ts");
const { claimPreparingTurn } = await import("../src/server/turn-preparation.ts");
const {
	awaitCompaction,
	compactionInFlight,
	ensureCompacted,
	kickCompaction,
} = await import("../src/server/compaction.ts");

const TENANT_A = "9d0409ac-ee31-4944-8cc8-56ef5eb1bed5";
const TENANT_B = "0f0e0d0c-0b0a-4908-8706-050403020100";

const decode = (chunk: Uint8Array) => new TextDecoder().decode(chunk);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function busSize(): number {
	return ((globalThis as { __lhEventBus?: Set<unknown> }).__lhEventBus?.size) ?? 0;
}

function dummyHandle(onAbort?: () => void): PiTurnHandle {
	return {
		subscribe() {
			return new ReadableStream<Uint8Array>({
				start(controller) {
					controller.close();
				},
			});
		},
		abort() {
			onAbort?.();
		},
	};
}

class FakePgClient extends EventEmitter implements PgEventClient {
	connected = false;
	ended = false;
	endCalls = 0;
	queries: Array<{ text: string; values?: unknown[] }> = [];
	connectImpl: () => Promise<void> = async () => {
		this.connected = true;
	};
	queryImpl: (text: string, values?: unknown[]) => Promise<unknown> = async () => ({ rows: [] });
	endImpl: () => Promise<void> = async () => {
		this.ended = true;
	};

	async connect(): Promise<void> {
		await this.connectImpl();
	}

	async query(text: string, values?: unknown[]): Promise<unknown> {
		this.queries.push({ text, values });
		return await this.queryImpl(text, values);
	}

	async end(): Promise<void> {
		this.endCalls++;
		await this.endImpl();
	}
}

class FakePgBoss extends EventEmitter {
	startCalls = 0;
	createQueueCalls: Array<{ name: string; options: unknown }> = [];
	updateQueueCalls: Array<{ name: string; options: unknown }> = [];
	stopCalls: Array<unknown> = [];
	startImpl: () => Promise<void> = async () => {};
	createQueueImpl: (name: string, options?: unknown) => Promise<void> = async () => {};
	updateQueueImpl: (name: string, options?: unknown) => Promise<void> = async () => {};
	stopImpl: (options?: unknown) => Promise<void> = async () => {};
	findJobsImpl: (name: string, options?: { key?: string }) => Promise<Array<{ state: string }>> = async () => [];

	async start(): Promise<this> {
		this.startCalls++;
		await this.startImpl();
		return this;
	}

	async createQueue(name: string, options?: unknown): Promise<void> {
		this.createQueueCalls.push({ name, options });
		await this.createQueueImpl(name, options);
	}

	async updateQueue(name: string, options?: unknown): Promise<void> {
		this.updateQueueCalls.push({ name, options });
		await this.updateQueueImpl(name, options);
	}

	async stop(options?: unknown): Promise<void> {
		this.stopCalls.push(options);
		await this.stopImpl(options);
	}

	async findJobs(name: string, options?: { key?: string }): Promise<Array<{ state: string }>> {
		return await this.findJobsImpl(name, options);
	}
}

const savedEnv = {
	DATABASE_URL: process.env.DATABASE_URL,
	STORAGE_BACKEND: process.env.STORAGE_BACKEND,
};

afterEach(async () => {
	mock.restoreAll();
	await stopPgEventsBridge();
	setJobDeliveryHandler(undefined);
	await stopJobQueue();
	if (savedEnv.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
	else process.env.DATABASE_URL = savedEnv.DATABASE_URL;
	if (savedEnv.STORAGE_BACKEND === undefined) delete process.env.STORAGE_BACKEND;
	else process.env.STORAGE_BACKEND = savedEnv.STORAGE_BACKEND;
});

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

// ─── 1. SSE events-stream resilience ──────────────────────────────────────────

describe("eventsResponse stream resilience", () => {
	it("closes immediately without subscribing when passed an already-aborted signal", async () => {
		const before = busSize();
		const ac = new AbortController();
		ac.abort();
		const res = eventsResponse({ signal: ac.signal, heartbeatMs: 10 });
		assert.equal(busSize(), before, "no bus listener leaked for pre-aborted request");
		const reader = res.body!.getReader();
		const first = await reader.read();
		assert.equal(first.done, true);
		assert.equal(busSize(), before);
	});

	it("tears down subscription and closes cleanly when AbortSignal fires mid-stream", async () => {
		const before = busSize();
		const ac = new AbortController();
		const res = eventsResponse({ signal: ac.signal, heartbeatMs: 20 });
		assert.equal(busSize(), before + 1);
		const reader = res.body!.getReader();

		emit("chats-changed", {});
		const first = await reader.read();
		assert.equal(first.done, false);
		assert.match(decode(first.value!), /event: chats-changed/);

		ac.abort();
		assert.equal(busSize(), before, "abort removes bus subscription synchronously");
		const ended = await reader.read();
		assert.equal(ended.done, true, "stream closes cleanly on abort");
	});

	it("delivers pings while drained and reclaims stalled unconsumed streams", async () => {
		const before = busSize();
		const healthy = eventsResponse({ heartbeatMs: 15, maxStalledHeartbeats: 2 });
		const reader = healthy.body!.getReader();
		const ping = await reader.read();
		assert.equal(ping.done, false);
		assert.equal(decode(ping.value!), ": ping\n\n");
		await reader.cancel();
		assert.equal(busSize(), before);

		// A zombie stream that is never read must self-reclaim after maxStalledHeartbeats.
		const stalled = eventsResponse({ heartbeatMs: 15, maxStalledHeartbeats: 2 });
		assert.equal(busSize(), before + 1);
		const deadline = Date.now() + 1_000;
		while (busSize() > before && Date.now() < deadline) await sleep(10);
		assert.equal(busSize(), before, "stalled SSE connection unsubscribed and cleared heartbeat");
		// Buffered first ping drains, then stream terminates cleanly.
		const stalledReader = stalled.body!.getReader();
		let done = false;
		for (let i = 0; i < 4 && !done; i++) {
			done = (await stalledReader.read()).done;
		}
		assert.equal(done, true);
	});

	it("closes an overflowed backpressured stream without affecting other active streams", async () => {
		const before = busSize();
		const stalled = eventsResponse({ maxBufferedFrames: 3, heartbeatMs: 10_000 });
		const healthy = eventsResponse({ maxBufferedFrames: 3, heartbeatMs: 10_000 });
		const healthyReader = healthy.body!.getReader();
		assert.equal(busSize(), before + 2);

		for (let i = 0; i < 6; i++) {
			emit("turn-started", { chatId: `overflow-${i}` });
			const chunk = await healthyReader.read();
			assert.equal(chunk.done, false);
		}
		assert.equal(busSize(), before + 1, "overflowed stream was torn down while healthy stream stayed live");

		// Drain buffered chunks from the closed stalled stream and confirm it ended.
		const stalledReader = stalled.body!.getReader();
		let closed = false;
		for (let i = 0; i < 10 && !closed; i++) {
			closed = (await stalledReader.read()).done;
		}
		assert.equal(closed, true);

		await healthyReader.cancel();
		assert.equal(busSize(), before);
	});

	it("survives unserializable plugin-message payloads without tearing down the stream", async () => {
		mock.method(console, "warn", () => {});
		const res = eventsResponse({ heartbeatMs: 10_000 });
		const reader = res.body!.getReader();
		const circular: Record<string, unknown> = {};
		circular.self = circular;

		emit("plugin-message", { pluginId: "p1", topic: "bad", data: circular });
		emit("chats-changed", {});

		const next = await reader.read();
		assert.equal(next.done, false);
		assert.match(decode(next.value!), /event: chats-changed/);
		await reader.cancel();
	});
});

// ─── 2. PostgreSQL LISTEN/NOTIFY bridge resilience ────────────────────────────

describe("pg-events LISTEN/NOTIFY bridge resilience", () => {
	const TEST_URL = "postgresql://user:pass@127.0.0.1:5432/testdb";

	it("does not expose an unconnected client and reconnects cleanly after active socket error without unhandled error crashes", async () => {
		mock.method(console, "warn", () => {});
		const clients: FakePgClient[] = [];
		let releaseConnect!: () => void;
		const connectGate = new Promise<void>((resolve) => {
			releaseConnect = resolve;
		});

		startPgEventsBridge(TEST_URL, {
			reconnectMs: 15,
			maxReconnectMs: 60,
			heartbeatMs: 0,
			createClient: () => {
				const c = new FakePgClient();
				if (clients.length === 0) {
					c.connectImpl = async () => {
						await connectGate;
						c.connected = true;
					};
				}
				clients.push(c);
				return c;
			},
		});

		assert.equal(clients.length, 1);
		// While connect() is still pending, publishJobDelivery must return false without querying.
		assert.equal(await publishJobDelivery({ chatId: "chat_pending" }), false);
		assert.equal(clients[0]!.queries.length, 0);

		releaseConnect();
		await tick();
		await tick();
		assert.equal(clients[0]!.queries.length, 2, "LISTEN on both channels ran");
		assert.equal(await publishJobDelivery({ chatId: "chat_ready" }), true);

		// Simulate an unexpected active socket error: active client must detach immediately.
		clients[0]!.emit("error", new Error("ECONNRESET"));
		assert.equal(await publishJobDelivery({ chatId: "chat_during_drop" }), false);
		assert.equal(clients[0]!.endCalls, 1, "broken client was retired immediately");

		// A late error emitted on the retired client must NOT crash Node as unhandled 'error'.
		assert.doesNotThrow(() => {
			clients[0]!.emit("error", new Error("late socket error after end"));
		});

		// Wait for reconnect attempt to establish client #2.
		const deadline = Date.now() + 1_000;
		while ((clients.length < 2 || clients[1]!.queries.length < 2) && Date.now() < deadline) {
			await sleep(10);
		}
		assert.equal(clients.length, 2);
		assert.equal(await publishJobDelivery({ chatId: "chat_recovered" }), true);

		// Verify remote notifications deliver on the new client and NOT from the retired client.
		const received: ServerEvent[] = [];
		const off = subscribe((event) => received.push(event), { owner: TENANT_A });
		try {
			const payload = JSON.stringify({
				origin: "remote-worker",
				owner: TENANT_A,
				type: "jobs-changed",
				payload: { chatId: "c1" },
			});
			clients[0]!.emit("notification", { channel: "lh_events", payload } as Notification);
			assert.equal(received.length, 0, "retired client notifications are ignored");

			clients[1]!.emit("notification", { channel: "lh_events", payload } as Notification);
			assert.deepEqual(received, [{ type: "jobs-changed", chatId: "c1" }]);
		} finally {
			off();
		}
	});

	it("recovers from an error occurring mid-connect and backs off exponentially before resetting", async () => {
		mock.method(console, "warn", () => {});
		const connectTimestamps: number[] = [];
		const clients: FakePgClient[] = [];

		startPgEventsBridge(TEST_URL, {
			reconnectMs: 15,
			maxReconnectMs: 60,
			heartbeatMs: 0,
			createClient: () => {
				const idx = clients.length;
				const c = new FakePgClient();
				c.connectImpl = async () => {
					connectTimestamps.push(Date.now());
					if (idx === 0) {
						// Emit an error while connect is still pending, then reject.
						c.emit("error", new Error("handshake reset"));
						throw new Error("handshake reset");
					}
					if (idx === 1) {
						throw new Error("db still booting");
					}
					c.connected = true;
				};
				clients.push(c);
				return c;
			},
		});

		const deadline = Date.now() + 1_500;
		while ((clients.length < 3 || clients[2]!.queries.length < 2) && Date.now() < deadline) {
			await sleep(10);
		}
		assert.equal(clients.length, 3, "retried through mid-connect error and failed attempt until connected");
		assert.equal(await publishJobDelivery({ chatId: "after_backoff" }), true);
		assert.ok(connectTimestamps.length >= 3);

		// A subsequent clean end triggers reconnect again with reset backoff.
		clients[2]!.emit("end");
		const resetDeadline = Date.now() + 1_000;
		while ((clients.length < 4 || clients[3]!.queries.length < 2) && Date.now() < resetDeadline) {
			await sleep(10);
		}
		assert.equal(clients.length, 4);
		assert.equal(await publishJobDelivery({ chatId: "after_reset_reconnect" }), true);
	});

	it("detects a silent half-open LISTEN connection via heartbeat timeout without blocking on dead end()", async () => {
		mock.method(console, "warn", () => {});
		const clients: FakePgClient[] = [];

		startPgEventsBridge(TEST_URL, {
			reconnectMs: 15,
			maxReconnectMs: 60,
			heartbeatMs: 20,
			heartbeatTimeoutMs: 25,
			createClient: () => {
				const idx = clients.length;
				const c = new FakePgClient();
				if (idx === 0) {
					c.queryImpl = async (text) => {
						if (text === "SELECT 1") {
							// Simulate a dead half-open TCP connection that never replies.
							await new Promise(() => {});
						}
						return { rows: [] };
					};
					// Simulate dead socket whose end() also hangs indefinitely.
					c.endImpl = () => new Promise(() => {});
				}
				clients.push(c);
				return c;
			},
		});

		const deadline = Date.now() + 1_500;
		while ((clients.length < 2 || clients[1]!.queries.length < 2) && Date.now() < deadline) {
			await sleep(10);
		}
		assert.equal(clients.length, 2, "heartbeat timeout retired wedged socket and connected replacement");
		assert.equal(clients[0]!.endCalls, 1);
		assert.equal(await publishJobDelivery({ chatId: "after_half_open" }), true);
	});

	it("stopPgEventsBridge mid-connect tears down the pending client and suppresses promotion or reconnect", async () => {
		mock.method(console, "warn", () => {});
		const clients: FakePgClient[] = [];
		let releaseConnect!: () => void;
		const connectGate = new Promise<void>((resolve) => {
			releaseConnect = resolve;
		});

		startPgEventsBridge(TEST_URL, {
			reconnectMs: 10,
			heartbeatMs: 0,
			createClient: () => {
				const c = new FakePgClient();
				c.connectImpl = async () => {
					await connectGate;
					c.connected = true;
				};
				clients.push(c);
				return c;
			},
		});

		assert.equal(clients.length, 1);
		await stopPgEventsBridge();
		assert.equal(clients[0]!.endCalls, 1, "stop ended the in-flight connecting client");

		releaseConnect();
		await sleep(40);
		assert.equal(clients.length, 1, "no reconnect scheduled after stop");
		assert.equal(clients[0]!.queries.length, 0, "stopped bridge never ran LISTEN");
		assert.equal(await publishJobDelivery({ chatId: "after_stop" }), false);
	});

	it("drops oversized job delivery payloads and isolates synchronous query throws on publish", async () => {
		mock.method(console, "warn", () => {});
		const clients: FakePgClient[] = [];

		startPgEventsBridge(TEST_URL, {
			reconnectMs: 15,
			heartbeatMs: 0,
			createClient: () => {
				const c = new FakePgClient();
				clients.push(c);
				return c;
			},
		});
		await tick();
		await tick();

		assert.equal(await publishJobDelivery({ chatId: "x".repeat(8_000) }), false);

		// Synchronous throw from client.query during local emit must not break emit().
		clients[0]!.query = () => {
			throw new Error("sync driver error");
		};
		assert.doesNotThrow(() => emit("chats-changed", {}));
	});
});

// ─── 3. pg-boss job queue resilience ──────────────────────────────────────────

describe("pg-queue resilience", () => {
	const TEST_URL = "postgresql://user:pass@127.0.0.1:5432/testdb";

	it("cleans up leaked PgBoss on partial startup failure and allows clean retry", async () => {
		process.env.STORAGE_BACKEND = "postgres";
		const bosses: FakePgBoss[] = [];

		await assert.rejects(
			() =>
				startJobQueue(TEST_URL, {
					createBoss: () => {
						const boss = new FakePgBoss();
						boss.createQueueImpl = async () => {
							throw new Error("permission denied on queue table");
						};
						bosses.push(boss);
						return boss as unknown as PgBoss;
					},
				}),
			/permission denied/,
		);

		assert.equal(bosses.length, 1);
		assert.equal(bosses[0]!.startCalls, 1);
		assert.deepEqual(bosses[0]!.stopCalls, [{ graceful: false }], "partial startup stopped boss to prevent pool/timer leak");
		assert.equal(isJobQueueActive(), false);

		// Subsequent retry succeeds cleanly and syncs queue lease options.
		const started = await startJobQueue(TEST_URL, {
			createBoss: () => {
				const boss = new FakePgBoss();
				bosses.push(boss);
				return boss as unknown as PgBoss;
			},
		});
		assert.equal(started, bosses[1]);
		assert.equal(isJobQueueActive(), true);
		assert.equal(bosses[1]!.createQueueCalls.length, 1);
		assert.deepEqual(bosses[1]!.updateQueueCalls, [
			{
				name: SUBAGENT_QUEUE,
				options: {
					expireInSeconds: SUBAGENT_QUEUE_OPTIONS.expireInSeconds,
					retryLimit: SUBAGENT_QUEUE_OPTIONS.retryLimit,
					heartbeatSeconds: SUBAGENT_QUEUE_OPTIONS.heartbeatSeconds,
				},
			},
		]);
	});

	it("coalesces concurrent startJobQueue calls onto one PgBoss instance", async () => {
		process.env.STORAGE_BACKEND = "postgres";
		let constructed = 0;
		let releaseStart!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});

		const factory = () => {
			constructed++;
			const boss = new FakePgBoss();
			boss.startImpl = async () => {
				await gate;
			};
			return boss as unknown as PgBoss;
		};

		const p1 = startJobQueue(TEST_URL, { createBoss: factory });
		const p2 = startJobQueue(TEST_URL, { createBoss: factory });
		releaseStart();
		const [b1, b2] = await Promise.all([p1, p2]);
		assert.equal(constructed, 1);
		assert.equal(b1, b2);
		assert.equal(isJobQueueActive(), true);
	});

	it("cancels an in-flight startJobQueue when stopJobQueue is called mid-startup", async () => {
		process.env.STORAGE_BACKEND = "postgres";
		let releaseStart!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseStart = resolve;
		});
		let created!: FakePgBoss;

		const startPromise = startJobQueue(TEST_URL, {
			createBoss: () => {
				created = new FakePgBoss();
				created.startImpl = async () => {
					await gate;
				};
				return created as unknown as PgBoss;
			},
		});

		const stopPromise = stopJobQueue();
		releaseStart();
		const [started] = await Promise.all([startPromise, stopPromise]);
		assert.equal(started, null);
		assert.equal(isJobQueueActive(), false);
		assert.deepEqual(created.stopCalls, [{ graceful: false }]);
	});

	it("falls back to forced stop when graceful stop fails during shutdown", async () => {
		mock.method(console, "warn", () => {});
		process.env.STORAGE_BACKEND = "postgres";
		let created!: FakePgBoss;

		await startJobQueue(TEST_URL, {
			createBoss: () => {
				created = new FakePgBoss();
				created.stopImpl = async (options) => {
					if ((options as { graceful?: boolean } | undefined)?.graceful) {
						throw new Error("connection terminated during graceful drain");
					}
				};
				return created as unknown as PgBoss;
			},
		});

		await assert.doesNotReject(() => stopJobQueue());
		assert.equal(isJobQueueActive(), false);
		assert.deepEqual(created.stopCalls, [{ graceful: true, timeout: 5_000 }, { graceful: false }]);
	});

	it("subagentJobPending fails closed on transient DB errors and returns false once stopped", async () => {
		mock.method(console, "warn", () => {});
		process.env.STORAGE_BACKEND = "postgres";
		let rejectLookup!: (error: Error) => void;
		const boss = new FakePgBoss();
		boss.findJobsImpl = async () => {
			throw new Error("transient pg timeout");
		};

		await startJobQueue(TEST_URL, { createBoss: () => boss as unknown as PgBoss });
		assert.equal(
			await subagentJobPending("job_in_worker"),
			true,
			"transient DB failure assumes job may still be active to prevent duplicate respawn",
		);

		// If the queue is stopped while findJobs is in flight and subsequently fails, return false.
		boss.findJobsImpl = () =>
			new Promise((_, reject) => {
				rejectLookup = reject;
			});
		const pendingLookup = subagentJobPending("job_stopping");
		await stopJobQueue();
		rejectLookup(new Error("pool closed"));
		assert.equal(await pendingLookup, false);
	});
});

// ─── 4. Turn liveness & turn-runs cleanup resilience ──────────────────────────

describe("turn-liveness and turn-runs cleanup resilience", () => {
	it("evicts expired turn handles on direct runningTurn/abortTurn calls without requiring isTurnRunning first", () => {
		const originalNow = Date.now;
		let now = 10_000;
		Date.now = () => now;
		let aborts = 0;
		const id = "chat_expired_direct_read";
		try {
			assert.equal(beginTurn(id), true);
			registerTurn(id, dummyHandle(() => aborts++));
			assert.ok(runningTurn(id));

			now += 31 * 60_000;
			// Direct runningTurn() call (as in GET /api/chats/[id]/stream) must evict the zombie handle.
			assert.equal(runningTurn(id), undefined);
			assert.deepEqual(abortTurn(id), { ok: false, reason: "not_running" });
			assert.equal(aborts, 0);
			assert.equal(isTurnRunning(id), false);

			// Standalone handles registered without beginTurn remain intact for unit seams.
			const standalone = dummyHandle(() => aborts++);
			registerTurn(id, standalone);
			assert.equal(runningTurn(id), standalone);
			assert.deepEqual(abortTurn(id), { ok: true });
			assert.equal(aborts, 1);
			unregisterTurn(id, standalone);
		} finally {
			endTurn(id);
			unregisterTurn(id);
			Date.now = originalNow;
		}
	});

	it("sweeps expired turns across other sessions and tenants on beginTurn without spurious settle events", () => {
		const originalNow = Date.now;
		let now = 50_000;
		Date.now = () => now;
		const settled: string[] = [];
		const off = subscribe((event) => {
			if (event.type === "turn-settled") settled.push(event.chatId);
		});
		const abandonedId = "chat_abandoned_tenant_a";
		const prepId = "chat_preparing_tenant_a";
		const freshId = "chat_fresh_tenant_b";
		let prep: ReturnType<typeof claimPreparingTurn> = null;
		try {
			runAsOwner(TENANT_A, () => {
				assert.equal(beginTurn(abandonedId), true);
				registerTurn(abandonedId, dummyHandle());
				prep = claimPreparingTurn(prepId);
				assert.ok(prep);
			});

			now += 31 * 60_000;

			// Starting a turn in tenant-b must sweep tenant-a's abandoned expired turn,
			// while preserving tenant-a's pinned preparation turn.
			runAsOwner(TENANT_B, () => {
				assert.equal(beginTurn(freshId), true);
			});

			assert.deepEqual(settled, [], "stale eviction stays deliberately event-free");
			runAsOwner(TENANT_A, () => {
				assert.equal(isTurnRunning(abandonedId), false);
				assert.equal(runningTurn(abandonedId), undefined);
				assert.equal(isTurnRunning(prepId), true, "pinned preparation is never swept by TTL");
				assert.ok(runningTurn(prepId));
			});
		} finally {
			off();
			runAsOwner(TENANT_A, () => {
				prep?.finish();
				endTurn(abandonedId);
				unregisterTurn(abandonedId);
			});
			runAsOwner(TENANT_B, () => {
				endTurn(freshId);
				unregisterTurn(freshId);
			});
			Date.now = originalNow;
		}
	});

	it("handoffTurn safely rejects non-owners and keeps failure notices bounded by LRU cap", () => {
		const id = "chat_handoff_guard";
		const wrongOwner = {};
		assert.equal(handoffTurn(id, wrongOwner), false);

		const prefix = "chat_lru_failure_";
		for (let i = 0; i < 2_050; i++) {
			rememberTurnFailure(`${prefix}${i}`, `err-${i}`);
		}
		// Refresh an older surviving entry to verify LRU recency refresh.
		rememberTurnFailure(`${prefix}100`, "err-100-refreshed");
		rememberTurnFailure(`${prefix}overflow`, "err-overflow");

		assert.equal(turnFailure(`${prefix}0`), undefined, "oldest failure notice was evicted");
		assert.equal(turnFailure(`${prefix}100`), "err-100-refreshed", "refreshed entry survived");
		assert.equal(turnFailure(`${prefix}overflow`), "err-overflow");

		// Clean up test entries.
		for (let i = 0; i < 2_050; i++) clearTurnFailure(`${prefix}${i}`);
		clearTurnFailure(`${prefix}overflow`);
	});
});

// ─── 5. Compaction mutex, error-state & concurrency resilience ────────────────

describe("compaction service resilience", () => {
	const big = (label: string, kb = 100): LhMessage => newUserMessage(`${label}: ${"x".repeat(kb * 1024)}`);

	async function overThresholdChat(label: string): Promise<string> {
		const chat = await chatStore.createChat(label);
		await chatStore.saveMessages(chat.id, [big("m1"), big("m2"), big("m3"), newUserMessage("recent")]);
		return chat.id;
	}

	function makeDeps(overrides: Partial<CompactionDeps> = {}): CompactionDeps {
		return {
			chatStore,
			engine: { model: { provider: "faux", id: "test", contextWindow: 1_000_000 } } as never,
			modelId: "faux:test",
			kind: "teach",
			thresholdTokens: 40_000,
			systemPromptTokens: 100,
			summarize: async () => ({
				summary: "Compacted summary.",
				usage: {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
			...overrides,
		};
	}

	it("kickCompaction catches sync/async buildDeps and store errors with zero unhandled rejections and releases the mutex", async () => {
		mock.method(console, "error", () => {});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);

		try {
			const chatId = await overThresholdChat("kick: error containment");

			// 1. Synchronous throw inside buildDeps
			kickCompaction(() => {
				throw new Error("sync deps failure");
			}, chatId);
			await awaitCompaction(chatId);
			await sleep(20);
			assert.equal(compactionInFlight(chatId), false);

			// 2. Async rejection inside buildDeps
			kickCompaction(async () => {
				throw new Error("async deps failure");
			}, chatId);
			await awaitCompaction(chatId);
			await sleep(20);
			assert.equal(compactionInFlight(chatId), false);

			// 3. Store rejection inside getChat
			const brokenStore = {
				...chatStore,
				getChat: async () => {
					throw new Error("db unreachable");
				},
			};
			kickCompaction(() => makeDeps({ chatStore: brokenStore }), chatId);
			await awaitCompaction(chatId);
			await sleep(20);
			assert.equal(compactionInFlight(chatId), false);

			assert.deepEqual(unhandled, [], "kickCompaction must never produce an unhandled promise rejection");

			// After all failures, a healthy compaction still runs cleanly.
			await ensureCompacted(makeDeps(), chatId);
			assert.ok(activeCompactionOf((await chatStore.getChat(chatId))!.messages));
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("emits record-changed even if appendTurnUsage fails after saveMessages committed the marker", async () => {
		mock.method(console, "error", () => {});
		const chatId = await overThresholdChat("compact: usage write failure");
		const events: string[] = [];
		const off = subscribe((event) => {
			if (event.type === "compaction-changed" && event.chatId === chatId) events.push(`compact:${event.running}`);
			if (event.type === "record-changed" && event.chatId === chatId) events.push("record-changed");
		});
		try {
			const failingUsageStore = {
				...chatStore,
				appendTurnUsage: async () => {
					throw new Error("usage table busy");
				},
			};
			await ensureCompacted(makeDeps({ chatStore: failingUsageStore }), chatId);
			assert.ok(activeCompactionOf((await chatStore.getChat(chatId))!.messages), "marker was committed");
			assert.deepEqual(events, ["compact:true", "record-changed", "compact:false"]);
			assert.equal(compactionInFlight(chatId), false);
		} finally {
			off();
		}
	});

	it("prevents a concurrent higher-threshold caller from bypassing a compaction admitted during its getChat await", async () => {
		const chatId = await overThresholdChat("compact: getChat race bypass");
		let releaseSummary!: () => void;
		let summaryStarted!: () => void;
		let releaseSecondRead!: () => void;
		const summaryGate = new Promise<void>((resolve) => {
			releaseSummary = resolve;
		});
		const startedPromise = new Promise<void>((resolve) => {
			summaryStarted = resolve;
		});
		const secondReadGate = new Promise<void>((resolve) => {
			releaseSecondRead = resolve;
		});

		let readCount = 0;
		const staggeredStore = {
			...chatStore,
			getChat: async (id: string) => {
				readCount++;
				if (readCount === 2) {
					// Delay the second caller's getChat until the first caller is mid-summary.
					await secondReadGate;
				}
				return await chatStore.getChat(id);
			},
		};

		const firstDeps = makeDeps({
			chatStore: staggeredStore,
			thresholdTokens: 40_000,
			summarize: async (prompt, engine) => {
				summaryStarted();
				await summaryGate;
				return await makeDeps().summarize!(prompt, engine);
			},
		});
		const secondDeps = makeDeps({
			chatStore: staggeredStore,
			thresholdTokens: 10_000_000, // Would early-exit if checked before joining inFlight!
		});

		let secondDone = false;
		const first = ensureCompacted(firstDeps, chatId);
		const second = ensureCompacted(secondDeps, chatId).then(() => {
			secondDone = true;
		});

		await startedPromise;
		assert.equal(compactionInFlight(chatId), true);
		releaseSecondRead();
		await sleep(25);
		assert.equal(secondDone, false, "higher-threshold caller must still await the in-flight compaction");

		releaseSummary();
		await Promise.all([first, second]);
		assert.equal(secondDone, true);
		assert.equal(compactionInFlight(chatId), false);
	});

	it("aborts compaction before summarizing if a turn claims the chat while compact() awaits getChat", async () => {
		const chatId = await overThresholdChat("compact: mid-read turn race");
		let summaryCalls = 0;
		let getChatCalls = 0;
		let releaseCompactRead!: () => void;
		let enteredCompactRead!: () => void;
		const readGate = new Promise<void>((resolve) => {
			releaseCompactRead = resolve;
		});
		const enteredRead = new Promise<void>((resolve) => {
			enteredCompactRead = resolve;
		});

		const store = {
			...chatStore,
			getChat: async (id: string) => {
				getChatCalls++;
				// Call #1 is ensureCompacted's precheck; Call #2 is compact()'s own read.
				if (getChatCalls === 2) {
					enteredCompactRead();
					await readGate;
				}
				return await chatStore.getChat(id);
			},
		};

		const events: string[] = [];
		const off = subscribe((event) => {
			if (event.type === "compaction-changed" && event.chatId === chatId) events.push(`${event.running}`);
		});
		try {
			const compacting = ensureCompacted(
				makeDeps({
					chatStore: store,
					summarize: async (prompt, engine) => {
						summaryCalls++;
						return await makeDeps().summarize!(prompt, engine);
					},
				}),
				chatId,
			);
			await enteredRead;
			assert.equal(beginTurn(chatId), true);
			releaseCompactRead();
			await compacting;
			assert.equal(summaryCalls, 0, "turn claimed during getChat must prevent summarization");
			assert.deepEqual(events, [], "compaction-changed must stay silent when aborted before summarize");
			assert.equal(compactionInFlight(chatId), false);
		} finally {
			off();
			endTurn(chatId);
		}
	});

	it("awaitCompaction never rejects if an in-flight promise fails and waits across chained replacements", async () => {
		const chatId = "chat_await_compaction_resilience";
		const state = (globalThis as { __lhCompaction?: { inFlight: Map<string, Promise<void>> } }).__lhCompaction!;
		let releaseSecond!: () => void;
		const second = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		const first = Promise.reject(new Error("rogue rejection")).catch((err) => {
			state.inFlight.set(chatId, second);
			throw err;
		});
		// Attach a sink so Node doesn't flag the fixture rejection itself before awaitCompaction runs.
		first.catch(() => {});
		state.inFlight.set(chatId, first);

		let waiterDone = false;
		const waiter = awaitCompaction(chatId).then(() => {
			waiterDone = true;
		});
		await sleep(20);
		assert.equal(waiterDone, false, "waiter must keep waiting for the replacement compaction");

		state.inFlight.delete(chatId);
		releaseSecond();
		await assert.doesNotReject(() => waiter);
		assert.equal(waiterDone, true);
	});

	it("contains pre-emit store rejections inside compact() without throwing or emitting unmatched compaction events", async () => {
		mock.method(console, "error", () => {});
		const chatId = await overThresholdChat("compact: pre-emit store failure");
		let reads = 0;
		const flakyStore = {
			...chatStore,
			getChat: async (id: string) => {
				reads++;
				if (reads === 2) throw new Error("transient read failure inside compact()");
				return await chatStore.getChat(id);
			},
		};
		const events: string[] = [];
		const off = subscribe((event) => {
			if (event.type === "compaction-changed" && event.chatId === chatId) events.push(`${event.running}`);
		});
		try {
			await assert.doesNotReject(() => ensureCompacted(makeDeps({ chatStore: flakyStore }), chatId));
			assert.deepEqual(events, [], "no compaction-changed events emitted when setup fails before summarize");
			assert.equal(compactionInFlight(chatId), false, "mutex released cleanly after setup failure");
		} finally {
			off();
		}
	});
});
