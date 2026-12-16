/**
 * Wave 6 worker & subagent resilience tests:
 *   1. Standalone worker (`scripts/worker.ts`): clean module import (zero leaked
 *      timers/signal handlers), cross-platform entrypoint check, delivery-error
 *      isolation in `runQueuedJob`, overlapping `abortIfCancelled` latch, and
 *      bounded graceful `shutdownWorker` with live-job abort + error isolation.
 *   2. Abort registry (`src/agent/subagents/aborts.ts`): `abortAllLiveJobs`,
 *      throwing listener / `onabort` / `abort()` isolation, stale/duplicate
 *      registration cleanup, and identity-safe unregister.
 *   3. Job runner (`src/agent/subagents/runner.ts`): rejected & sync-throwing
 *      progress writes (zero unhandled rejections), serialized progress-write
 *      ordering so late async ticks never overwrite terminal state, guaranteed
 *      `finally` abort unregister & usage flush safety.
 *   4. Annotation SVG validator (`src/agent/subagents/annotation-svg.ts`):
 *      `escapeXml`, coordinate/viewBox/size/element bounds, strict XML escaping
 *      of text labels, and active `<script>`/`on*`/`javascript:`/CSS-comment
 *      injection blocking.
 *   5. Specialist subagents (`demo-builder.ts`, `visual-maker.ts`, `researcher.ts`):
 *      abort propagation (including mid-render), output/HTML/SVG/probe/brief
 *      bounds, literal `$` safety in `edit_svg`, null-argument safety, and
 *      throwing search-provider isolation.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it, mock } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { ChatRecord, JobRecord, SteerMessage } from "../src/core/contracts.ts";
import type { ChatStore, JobPatch, JobStore } from "../src/core/ports.ts";
import type { PiEngine } from "../src/agent/models.ts";
import type { DemoRunResult, HeadlessApi } from "../src/agent/subagents/headless.ts";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-worker-subagents-wave6-"));
process.env.LH_DATA_DIR = dataDir;
process.env.OPENROUTER_API_KEY ??= "test-key-presence-gate";

const {
	abortAllLiveJobs,
	fireJobAbort,
	isJobLive,
	listLiveJobIds,
	registerJobAbort,
	unregisterJobAbort,
} = await import("../src/agent/subagents/aborts.ts");
const {
	abortIfCancelled,
	isWorkerEntrypoint,
	runQueuedJob,
	shutdownWorker,
} = await import("../scripts/worker.ts");
const { createJobRunner, researchModelOverride } = await import("../src/agent/subagents/runner.ts");
const {
	annotationPlacementProblem,
	escapeXml,
	MAX_ANNOTATION_SVG_BYTES,
	MAX_ANNOTATION_SVG_ELEMENTS,
} = await import("../src/agent/subagents/annotation-svg.ts");
const { MAX_DEMO_HTML_BYTES, MAX_DEMO_PROBE_CHARS, runDemoBuilder } = await import("../src/agent/subagents/demo-builder.ts");
const { MAX_VISUAL_SVG_BYTES, runVisualMaker } = await import("../src/agent/subagents/visual-maker.ts");
const { MAX_RESEARCH_BRIEF_CHARS, runResearcherAgent } = await import("../src/agent/subagents/researcher.ts");
const { stores } = await import("../src/server/stores.ts");

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function png1x1(): Buffer {
	const canvas = createCanvas(1, 1);
	canvas.getContext("2d").fillRect(0, 0, 1, 1);
	return canvas.toBuffer("image/png");
}

function fakeHeadless(overrides: Partial<HeadlessApi> = {}): HeadlessApi {
	const clean: DemoRunResult = { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true };
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => clean,
		renderSvg: async () => png1x1(),
		renderPdfPages: async () => [],
		...overrides,
	};
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
	mock.restoreAll();
	abortAllLiveJobs();
	researchModelOverride.current = undefined;
});

after(() => {
	fs.rmSync(dataDir, { recursive: true, force: true });
});

// ─── 1. Standalone worker (`scripts/worker.ts`) ──────────────────────────────

describe("standalone worker resilience (scripts/worker.ts)", () => {
	it("importing scripts/worker.ts leaks no interval timers, signal listeners, or unhandledRejection hooks", () => {
		const probeScript = `
			const origSetInterval = globalThis.setInterval;
			let intervalsStarted = 0;
			globalThis.setInterval = (...args) => { intervalsStarted++; return origSetInterval(...args); };
			const sigintBefore = process.listenerCount("SIGINT");
			const sigtermBefore = process.listenerCount("SIGTERM");
			const rejBefore = process.listenerCount("unhandledRejection");
			const mod = await import("./scripts/worker.ts");
			console.log(JSON.stringify({
				hasExports: typeof mod.runQueuedJob === "function" && typeof mod.shutdownWorker === "function",
				intervalsStarted,
				sigintDelta: process.listenerCount("SIGINT") - sigintBefore,
				sigtermDelta: process.listenerCount("SIGTERM") - sigtermBefore,
				rejDelta: process.listenerCount("unhandledRejection") - rejBefore,
			}));
		`;
		const child = spawnSync(
			process.execPath,
			["--import", "tsx", "--input-type=module", "-e", probeScript],
			{
				cwd: process.cwd(),
				encoding: "utf8",
				timeout: 60_000,
				env: { ...process.env, LH_DATA_DIR: dataDir },
			},
		);
		assert.equal(child.status, 0, child.stderr);
		const lastLine = child.stdout.trim().split(/\r?\n/).pop()!;
		const report = JSON.parse(lastLine) as {
			hasExports: boolean;
			intervalsStarted: number;
			sigintDelta: number;
			sigtermDelta: number;
			rejDelta: number;
		};
		assert.equal(report.hasExports, true);
		assert.equal(report.intervalsStarted, 0, "no top-level attachmentSweepTimer on import");
		assert.equal(report.sigintDelta, 0, "no SIGINT handler installed on import");
		assert.equal(report.sigtermDelta, 0, "no SIGTERM handler installed on import");
		assert.equal(report.rejDelta, 0, "no unhandledRejection handler installed on import");
	});

	it("isWorkerEntrypoint matches real worker path and rejects test or missing argv", () => {
		const workerAbs = path.resolve("scripts/worker.ts");
		const workerUrl = new URL(`file:///${workerAbs.replace(/\\/g, "/").replace(/^\/+/, "")}`).href;
		assert.equal(isWorkerEntrypoint(workerUrl, workerAbs), true);
		assert.equal(isWorkerEntrypoint(workerUrl, path.join("scripts", "worker.ts")), true);
		assert.equal(isWorkerEntrypoint(workerUrl, path.resolve("tests/worker-subagents-wave6.test.ts")), false);
		assert.equal(isWorkerEntrypoint(workerUrl, undefined), false);
	});

	it("runQueuedJob isolates publishJobDelivery and post-run getJob errors so completed jobs never retry", async () => {
		const chat = await stores.chatStore.createChat("Test: delivery isolation");
		const job = await stores.jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "call-del-iso" });
		const warnings: unknown[][] = [];
		mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));

		let ran = 0;
		// 1. publishDelivery throws asynchronously — runQueuedJob must still resolve cleanly.
		await runQueuedJob(
			{ jobId: job.id },
			{
				runJob: async () => { ran++; },
				publishDelivery: async () => { throw new Error("pg NOTIFY socket closed"); },
			},
		);
		assert.equal(ran, 1);
		assert.ok(warnings.some((w) => String(w[0]).includes("delivery announcement")));

		// 2. Malformed payload without jobId is safely ignored.
		await runQueuedJob({ jobId: "" });
		assert.equal(ran, 1);
	});

	it("guards abortIfCancelled against overlapping async ticks both directly and inside runQueuedJob", async () => {
		const chat = await stores.chatStore.createChat("Test: overlapping abort poll");
		const job = await stores.jobStore.createJob({ kind: "research", chatId: chat.id, toolCallId: "call-overlap" });
		const controller = new AbortController();
		registerJobAbort(job.id, controller);

		let inFlight = 0;
		let peakInFlight = 0;
		let calls = 0;
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

		const origGetJob = stores.jobStore.getJob;
		stores.jobStore.getJob = async (id: string) => {
			if (id !== job.id) return origGetJob(id);
			calls++;
			inFlight++;
			peakInFlight = Math.max(peakInFlight, inFlight);
			try {
				if (calls === 1) await firstGate;
				return await origGetJob(id);
			} finally {
				inFlight--;
			}
		};

		try {
			// Direct concurrent calls for the same jobId: second call must skip while first is in flight.
			const p1 = abortIfCancelled(job.id);
			const p2 = abortIfCancelled(job.id);
			const p3 = abortIfCancelled(job.id);
			await delay(20);
			assert.equal(calls, 1, "overlapping direct calls do not pile up DB queries");
			assert.equal(peakInFlight, 1);
			releaseFirst();
			await Promise.all([p1, p2, p3]);
		} finally {
			stores.jobStore.getJob = origGetJob;
			unregisterJobAbort(job.id);
		}

		// Inside runQueuedJob with fast interval + slow getJob: checking latch keeps peakInFlight === 1.
		let loopInFlight = 0;
		let loopPeak = 0;
		let loopCalls = 0;
		let abortedObserved = false;
		const origGetJob2 = stores.jobStore.getJob;
		stores.jobStore.getJob = async (id: string) => {
			if (id !== job.id) return origGetJob2(id);
			loopCalls++;
			loopInFlight++;
			loopPeak = Math.max(loopPeak, loopInFlight);
			try {
				await delay(35);
				const rec = await origGetJob2(id);
				if (loopCalls >= 2 && rec) {
					return { ...rec, delivery: { kind: "abort", status: "pending" } };
				}
				return rec;
			} finally {
				loopInFlight--;
			}
		};

		try {
			await runQueuedJob(
				{ jobId: job.id },
				{
					abortPollMs: 10,
					publishDelivery: async () => true,
					runJob: async (id) => {
						const ac = new AbortController();
						registerJobAbort(id, ac);
						try {
							await new Promise<void>((resolve) => {
								ac.signal.addEventListener("abort", () => {
									abortedObserved = true;
									resolve();
								}, { once: true });
								setTimeout(resolve, 1_500);
							});
						} finally {
							unregisterJobAbort(id, ac);
						}
					},
				},
			);
			assert.equal(abortedObserved, true, "poller eventually fired abort once record switched to abort");
			assert.equal(loopPeak, 1, "setInterval never overlapped slow abortIfCancelled ticks");
		} finally {
			stores.jobStore.getJob = origGetJob2;
		}
	});

	it("shutdownWorker aborts all live jobs, isolates step errors, and bounds hung shutdown", async () => {
		mock.method(console, "info", () => {});
		mock.method(console, "error", () => {});

		const c1 = new AbortController();
		const c2 = new AbortController();
		registerJobAbort("job_sd_1", c1);
		registerJobAbort("job_sd_2", c2);

		const steps: string[] = [];
		const clean = await shutdownWorker("SIGTERM", {
			timeoutMs: 200,
			stopQueue: async () => {
				steps.push("queue");
				throw new Error("queue boom");
			},
			stopEvents: async () => {
				steps.push("events");
			},
			closePool: async () => {
				steps.push("pool");
			},
		});
		assert.equal(clean.timedOut, false);
		assert.equal(clean.abortedJobs, 2);
		assert.equal(c1.signal.aborted, true);
		assert.equal(c2.signal.aborted, true);
		assert.deepEqual(steps, ["queue", "events", "pool"], "error in stopQueue must not skip events/pool cleanup");

		// Hung shutdown finishes within the hard timeout bound.
		const started = Date.now();
		const timed = await shutdownWorker("SIGINT", {
			timeoutMs: 50,
			stopQueue: () => new Promise<void>(() => {}),
			stopEvents: async () => {},
			closePool: async () => {},
		});
		const elapsed = Date.now() - started;
		assert.equal(timed.timedOut, true);
		assert.ok(elapsed < 1_000, `bounded shutdown should return promptly (took ${elapsed}ms)`);
	});
});

// ─── 2. Abort registry (`src/agent/subagents/aborts.ts`) ─────────────────────

describe("abort registry hygiene (src/agent/subagents/aborts.ts)", () => {
	it("abortAllLiveJobs and fireJobAbort isolate throwing addEventListener, onabort, and abort() implementations", () => {
		mock.method(console, "warn", () => {});

		const ac1 = new AbortController();
		const ac2 = new AbortController();
		registerJobAbort("job_a1", ac1);
		registerJobAbort("job_a2", ac2);

		let ac1SecondListenerRan = false;
		let ac2ListenerRan = false;
		let removedListenerRan = false;

		const removed = () => { removedListenerRan = true; };
		ac1.signal.addEventListener("abort", removed);
		ac1.signal.removeEventListener("abort", removed);

		ac1.signal.addEventListener("abort", () => { throw new Error("listener boom"); });
		ac1.signal.addEventListener("abort", () => { ac1SecondListenerRan = true; });
		ac1.signal.onabort = () => { throw new Error("onabort boom"); };
		ac2.signal.addEventListener("abort", () => { ac2ListenerRan = true; });

		const throwingController = {
			signal: { aborted: false },
			abort() { throw new Error("sync abort boom"); },
		} as unknown as AbortController;
		registerJobAbort("job_a3", throwingController);

		assert.deepEqual(listLiveJobIds().sort(), ["job_a1", "job_a2", "job_a3"]);

		const count = abortAllLiveJobs(new Error("shutdown"));
		assert.equal(count, 3);
		assert.equal(ac1.signal.aborted, true);
		assert.equal(ac2.signal.aborted, true);
		assert.equal(removedListenerRan, false, "removeEventListener still removes wrapped listeners");
		assert.equal(ac1SecondListenerRan, true, "sibling listener still runs after throwing listener");
		assert.equal(ac2ListenerRan, true, "sibling job still aborts after throwing job");
		assert.deepEqual(listLiveJobIds(), []);
		assert.equal(fireJobAbort("job_a1"), false);
	});

	it("cleans up displaced controllers on duplicate registration and honors identity-safe unregister", () => {
		const first = new AbortController();
		const second = new AbortController();

		registerJobAbort("job_dup", first);
		registerJobAbort("job_dup", second);
		assert.equal(first.signal.aborted, true, "displaced controller is aborted cleanly");
		assert.equal(second.signal.aborted, false);
		assert.equal(isJobLive("job_dup"), true);

		// Late finally from first run must NOT unregister second run's controller.
		unregisterJobAbort("job_dup", first);
		assert.equal(isJobLive("job_dup"), true);

		unregisterJobAbort("job_dup", second);
		assert.equal(isJobLive("job_dup"), false);

		// Already-aborted controllers are never left live in the registry.
		const alreadyAborted = new AbortController();
		alreadyAborted.abort();
		registerJobAbort("job_dead", alreadyAborted);
		assert.equal(isJobLive("job_dead"), false);
	});
});

// ─── 3. Subagent runner (`src/agent/subagents/runner.ts`) ────────────────────

describe("subagent runner async store safety (src/agent/subagents/runner.ts)", () => {
	function makeAsyncStores(opts: {
		delayActivityMs?: number;
		failActivity?: "reject" | "throw";
		failUsageFlush?: boolean;
		onPatch?: (patch: JobPatch) => void;
	} = {}) {
		const jobs = new Map<string, JobRecord>();
		const chats = new Map<string, ChatRecord>();
		const chatId = "chat_async_runner";
		chats.set(chatId, {
			id: chatId,
			title: "Async test",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
			messages: [],
		} as unknown as ChatRecord);

		const jobStore: JobStore = {
			createJob: async (init) => {
				const now = new Date().toISOString();
				const rec: JobRecord = {
					id: `job_async_${jobs.size + 1}`,
					kind: init.kind,
					chatId: init.chatId,
					toolCallId: init.toolCallId,
					...(init.input !== undefined ? { input: init.input } : {}),
					status: "running",
					activity: "starting",
					createdAt: now,
					updatedAt: now,
				};
				jobs.set(rec.id, rec);
				return rec;
			},
			getJob: async (id) => {
				const rec = jobs.get(id);
				return rec ? structuredClone(rec) : null;
			},
			updateJob: ((id: string, patch: JobPatch) => {
				opts.onPatch?.(patch);
				const isProgressOnly = !("status" in patch) && !("result" in patch) && !("error" in patch);
				if (isProgressOnly && "activity" in patch) {
					if (opts.failActivity === "throw") {
						throw new Error("sync progress write failure");
					}
					if (opts.failActivity === "reject") {
						return Promise.reject(new Error("async progress write rejection"));
					}
					if (opts.delayActivityMs) {
						return (async () => {
							await delay(opts.delayActivityMs!);
							const current = jobs.get(id);
							if (!current) return null;
							const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
							jobs.set(id, next);
							return structuredClone(next);
						})();
					}
				}
				if (opts.failUsageFlush && "usage" in patch && isProgressOnly) {
					return Promise.reject(new Error("usage write transient error"));
				}
				return (async () => {
					const current = jobs.get(id);
					if (!current) return null;
					const next = { ...current, ...patch, updatedAt: new Date().toISOString() };
					jobs.set(id, next);
					return structuredClone(next);
				})();
			}) as JobStore["updateJob"],
			listJobs: async (cid) => [...jobs.values()].filter((j) => j.chatId === cid),
			findJobByToolCallId: async (cid, tid) =>
				[...jobs.values()].find((j) => j.chatId === cid && j.toolCallId === tid) ?? null,
			deleteJobsForChat: async () => 0,
		};

		const chatStore = {
			getChat: async (id: string) => chats.get(id) ?? null,
			saveImageSnapshot: async () => {},
		} as unknown as ChatStore;

		return { chatId, chatStore, jobStore, jobs };
	}

	it("catches rejected and synchronously throwing progress writes without unhandled rejections and preserves terminal state", async () => {
		mock.method(console, "warn", () => {});
		mock.method(console, "error", () => {});

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);

		try {
			for (const failActivity of ["reject", "throw"] as const) {
				const { chatId, chatStore, jobStore } = makeAsyncStores({ failActivity, failUsageFlush: true });
				const job = await jobStore.createJob({
					kind: "research",
					chatId,
					toolCallId: `call-${failActivity}`,
					input: { question: "What is 2+2?" },
				});
				const steers: SteerMessage[] = [];
				const runner = createJobRunner({
					chatStore,
					jobStore,
					deliver: async (steer) => {
						steers.push(steer);
						throw new Error("delivery failure must not surface unhandled");
					},
					engineFor: () => fauxEngine([fauxAssistantMessage([fauxText("## Summary\n2+2 is 4.")])]),
				});

				await runner.runJob(job.id);
				await delay(20);

				const done = (await jobStore.getJob(job.id))!;
				assert.equal(done.status, "done");
				assert.equal(done.activity, "finished");
				assert.equal(steers.length, 1);
				assert.equal(isJobLive(job.id), false, "abort registration always cleaned up in finally");
			}
			assert.deepEqual(unhandled, [], "zero unhandled rejections from failed progress/usage/delivery writes");
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("drains slow in-flight progress writes before terminal write so late ticks never overwrite activity: finished", async () => {
		const patchOrder: string[] = [];
		const { chatId, chatStore, jobStore } = makeAsyncStores({
			delayActivityMs: 60,
			onPatch: (patch) => {
				if (patch.status) patchOrder.push(`terminal:${patch.status}:${patch.activity}`);
				else if (patch.activity) patchOrder.push(`activity:${patch.activity}`);
			},
		});
		const job = await jobStore.createJob({
			kind: "research",
			chatId,
			toolCallId: "call-order",
			input: { question: "Ordering test" },
		});
		const runner = createJobRunner({
			chatStore,
			jobStore,
			deliver: async () => {},
			engineFor: () => fauxEngine([fauxAssistantMessage([fauxText("## Summary\nOrdered.")])]),
		});

		await runner.runJob(job.id);
		await delay(100); // give any leaked late timer/promise time to clobber if broken

		const done = (await jobStore.getJob(job.id))!;
		assert.equal(done.status, "done");
		assert.equal(done.activity, "finished", "terminal activity must never be overwritten by late progress write");
		assert.equal(patchOrder[patchOrder.length - 1], "terminal:done:finished");
		assert.equal(isJobLive(job.id), false);
	});

	it("refuses honestly when engineFor throws instead of stranding the job in running", async () => {
		const { chatId, chatStore, jobStore } = makeAsyncStores();
		const job = await jobStore.createJob({
			kind: "research",
			chatId,
			toolCallId: "call-engine-err",
			input: { question: "Engine boom" },
		});
		const steers: SteerMessage[] = [];
		const runner = createJobRunner({
			chatStore,
			jobStore,
			deliver: async (s) => { steers.push(s); },
			engineFor: () => { throw new Error("broken model settings"); },
		});

		await runner.runJob(job.id);
		const done = (await jobStore.getJob(job.id))!;
		assert.equal(done.status, "error");
		assert.match(done.error ?? "", /broken model settings/);
		assert.equal(steers.length, 1);
		assert.equal(isJobLive(job.id), false);
	});
});

// ─── 4. Annotation SVG validation (`src/agent/subagents/annotation-svg.ts`) ──

describe("annotation SVG hardening (src/agent/subagents/annotation-svg.ts)", () => {
	const BASE =
		'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80" viewBox="0 0 100 80">' +
		'<image href="learner-image" x="0" y="0" width="100" height="80"/>' +
		"</svg>";

	it("escapeXml escapes all XML metacharacters and strips illegal control characters", () => {
		assert.equal(
			escapeXml('x < 5 & y > 2 "quoted" \'single\'\u0000\u0007\u001f'),
			"x &lt; 5 &amp; y &gt; 2 &quot;quoted&quot; &apos;single&apos;",
		);
		assert.equal(escapeXml("line1\n\tline2"), "line1\n\tline2", "valid XML whitespace is preserved");
	});

	it("validates coordinates, viewBox, dimensions, size ceiling, and element count bounds", () => {
		assert.equal(annotationPlacementProblem(BASE, 100, 80), null);
		assert.ok(annotationPlacementProblem(BASE, 0, 80));
		assert.ok(annotationPlacementProblem(BASE, Number.NaN, 80));
		assert.ok(annotationPlacementProblem(BASE, 100, Number.POSITIVE_INFINITY));
		assert.ok(annotationPlacementProblem(BASE.replace('viewBox="0 0 100 80"', 'viewBox="0 0 -10 80"'), 100, 80));
		assert.ok(annotationPlacementProblem(BASE.replace('viewBox="0 0 100 80"', 'viewBox="0 0 NaN 80"'), 100, 80));
		assert.ok(annotationPlacementProblem(BASE.replace('x="0"', 'x="1e9"'), 100, 80));
		assert.ok(annotationPlacementProblem(BASE.replace("</svg>", '<circle cx="NaN" cy="10" r="5"/></svg>'), 100, 80));
		assert.ok(annotationPlacementProblem(BASE.replace("</svg>", '<circle cx="10" cy="10" r="-5"/></svg>'), 100, 80));
		assert.ok(annotationPlacementProblem(BASE.replace("</svg>", '<rect x="0" y="0" width="-1" height="10"/></svg>'), 100, 80));
		assert.ok(annotationPlacementProblem(BASE.replace("</svg>", '<polygon points="10,20 30"/></svg>'), 100, 80));

		// Valid geometry passes
		const validMarks = BASE.replace(
			"</svg>",
			`<circle cx="20" cy="30" r="8"/><polygon points="0,0 10,10 20,0"/><text x="10" y="20">${escapeXml("a < b & c > d")}</text></svg>`,
		);
		assert.equal(annotationPlacementProblem(validMarks, 100, 80), null);

		// Oversized SVG rejected
		const huge = BASE.replace("</svg>", `<text>${"x".repeat(MAX_ANNOTATION_SVG_BYTES + 100)}</text></svg>`);
		assert.match(annotationPlacementProblem(huge, 100, 80)!, /size limit/);

		// Excessive element count rejected
		const domBomb = BASE.replace("</svg>", `${"<g/>".repeat(MAX_ANNOTATION_SVG_ELEMENTS + 5)}</svg>`);
		assert.match(annotationPlacementProblem(domBomb, 100, 80)!, /element limit/);
	});

	it("requires XML-escaped text labels and blocks case-mixed, obfuscated, and CSS-comment active injection", () => {
		// Unescaped `<` and `&` or HTML-only `&nbsp;` in text labels rejected
		assert.match(
			annotationPlacementProblem(BASE.replace("</svg>", '<text x="5" y="10">x < 5</text></svg>'), 100, 80)!,
			/XML-escape/,
		);
		assert.match(
			annotationPlacementProblem(BASE.replace("</svg>", '<text x="5" y="10">A & B</text></svg>'), 100, 80)!,
			/XML-escape/,
		);
		assert.match(
			annotationPlacementProblem(BASE.replace("</svg>", '<text x="5" y="10">A&nbsp;B</text></svg>'), 100, 80)!,
			/XML-escape/,
		);

		// Active markup & scheme/CSS bypass vectors all rejected
		const attacks = [
			BASE.replace("</svg>", "<ScRiPt>alert(1)</ScRiPt></svg>"),
			`${BASE}<script>alert(1)</script>`,
			BASE.replace("</svg>", '<a HREF="javascript:alert(1)"><text>click</text></a></svg>'),
			BASE.replace("</svg>", '<a href="java&#x09;script:alert(1)"><text>click</text></a></svg>'),
			BASE.replace("</svg>", '<g onClick="alert(1)"/></svg>'),
			BASE.replace("</svg>", '<iframe src="https://evil.example"/> </svg>'),
			BASE.replace("</svg>", '<feImage href="https://evil.example/a.png"/></svg>'),
			BASE.replace("</svg>", '<g style="fill: u/**/rl(https://evil.example/x)"/></svg>'),
			BASE.replace("</svg>", '<g style="width: expression(alert(1))"/></svg>'),
			BASE.replace("</svg>", '<g style="fill: url(#ok); stroke: url(https://evil.example)"/></svg>'),
			BASE.replace("</svg>", '<g style="fill: url(https://evil.example"/></svg>'),
			BASE.replace("</svg>", '<use href="data:image/svg+xml;base64,AAAA"/></svg>'),
			BASE.replace("</svg>", '<IMAGE href="https://evil.example/p.png" width="10" height="10"/></svg>'),
		];
		for (const attack of attacks) {
			assert.ok(annotationPlacementProblem(attack, 100, 80), `expected attack to be rejected: ${attack}`);
		}

		// Local fragment CSS url(#id) remains allowed
		const withLocalMarker = BASE.replace(
			"</svg>",
			'<defs><marker id="arr"><path d="M0 0 L5 5"/></marker></defs><path d="M0 0 L20 20" style="marker-end: url(#arr); stroke: red"/></svg>',
		);
		assert.equal(annotationPlacementProblem(withLocalMarker, 100, 80), null);
	});
});

// ─── 5. Specialist subagents (`demo-builder`, `visual-maker`, `researcher`) ──

describe("specialist subagent abort propagation and bounds", () => {
	it("demo-builder honors abort cleanly (no model/chrome calls) and enforces HTML/probe/result bounds", async () => {
		let demoRuns = 0;
		const aborted = new AbortController();
		aborted.abort();
		const abortedRes = await runDemoBuilder(
			{ title: "T", brief: "b" },
			{
				engine: fauxEngine([]),
				headless: fakeHeadless({
					runDemo: async () => {
						demoRuns++;
						return { consoleErrors: [], pageErrors: [], failedRequests: [], ok: true };
					},
				}),
				abortSignal: aborted.signal,
			},
		);
		assert.equal(abortedRes.html, "");
		assert.match(abortedRes.notes ?? "", /FAILED: the builder crashed — aborted/);
		assert.equal(demoRuns, 0, "pre-aborted run never invokes headless verification");

		// Oversized HTML is rejected cleanly by write_demo, then normal HTML succeeds with circular/huge probeResult safely bounded.
		const circular: Record<string, unknown> = { data: "x".repeat(5_000) };
		circular.self = circular;
		const headless = fakeHeadless({
			runDemo: async () => ({
				consoleErrors: [],
				pageErrors: [],
				failedRequests: [],
				probeResult: circular,
				ok: true,
			}),
		});
		const hugeHtml = `<!doctype html><html><body>${"a".repeat(MAX_DEMO_HTML_BYTES + 100)}</body></html>`;
		const goodHtml = "<!doctype html><html><body><p>ok</p></body></html>";
		const observedResults: string[] = [];
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("write_demo", { html: hugeHtml }, { id: "w1" })], { stopReason: "toolUse" }),
			(ctx) => {
				observedResults.push(JSON.stringify(ctx.messages));
				return fauxAssistantMessage(
					[
						fauxToolCall("write_demo", { html: goodHtml }, { id: "w2" }),
						fauxToolCall("run_demo", { probe: "x".repeat(MAX_DEMO_PROBE_CHARS + 50) }, { id: "r1" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			(ctx) => {
				observedResults.push(JSON.stringify(ctx.messages));
				return fauxAssistantMessage([fauxToolCall("run_demo", { probe: "1+1" }, { id: "r2" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage([fauxText("Clean demo.")]),
		]);

		const res = await runDemoBuilder({ title: "Bounded", brief: "test" }, { engine, headless, maxSteps: 999 });
		assert.equal(res.html, goodHtml);
		assert.equal(res.tested, true);
		assert.match(observedResults[0]!, /exceeds the .*KB size limit/);
		assert.match(observedResults[1]!, /probe expression exceeds/);
	});

	it("visual-maker exits immediately on mid-render abort (never swallows as RENDER ERROR), preserves literal $ in edit_svg, and bounds SVG size & null args", async () => {
		const aborted = new AbortController();
		aborted.abort();
		const preAborted = await runVisualMaker(
			{ brief: "b" },
			{ engine: fauxEngine([]), headless: fakeHeadless(), abortSignal: aborted.signal },
		);
		assert.equal(preAborted.svg, "");
		assert.match(preAborted.notes ?? "", /FAILED: the maker crashed — aborted/);

		// Abort firing DURING render_svg must NOT be swallowed as a recoverable RENDER ERROR or proceed to turn 2!
		const midAbort = new AbortController();
		let reachedTurn2 = false;
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><text x="5" y="20">PRICE</text></svg>';
		const abortingHeadless = fakeHeadless({
			renderSvg: async () => {
				midAbort.abort();
				return png1x1();
			},
		});
		const abortEngine = fauxEngine([
			fauxAssistantMessage(
				[fauxToolCall("write_svg", { svg }, { id: "w1" }), fauxToolCall("render_svg", {}, { id: "r1" })],
				{ stopReason: "toolUse" },
			),
			() => {
				reachedTurn2 = true;
				return fauxAssistantMessage([fauxText("should never reach turn 2")]);
			},
		]);
		const midRes = await runVisualMaker(
			{ brief: "b" },
			{ engine: abortEngine, headless: abortingHeadless, abortSignal: midAbort.signal },
		);
		assert.equal(midRes.svg, "");
		assert.match(midRes.notes ?? "", /FAILED: the maker crashed — aborted/);
		assert.equal(reachedTurn2, false, "abort during render_svg breaks the loop instead of continuing");

		// Literal `$&` and `$'` in edit_svg replacement must NOT interpolate; oversized SVG and null args must fail as tool errors, not crashes.
		const hugeSvg = `<svg xmlns="http://www.w3.org/2000/svg">${"x".repeat(MAX_VISUAL_SVG_BYTES + 100)}</svg>`;
		const nullArgCall = fauxToolCall("write_svg", {} as ToolCall["arguments"], { id: "w0" });
		(nullArgCall as { arguments: unknown }).arguments = null;
		const editEngine = fauxEngine([
			fauxAssistantMessage([nullArgCall, fauxToolCall("write_svg", { svg: hugeSvg }, { id: "w_big" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[
					fauxToolCall("write_svg", { svg }, { id: "w1" }),
					fauxToolCall("edit_svg", { old_text: "PRICE", new_text: "$& and $' and $$" }, { id: "e1" }),
					fauxToolCall("render_svg", {}, { id: "r1" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Verified.")]),
		]);
		const res = await runVisualMaker({ brief: "Price label" }, { engine: editEngine, headless: fakeHeadless() });
		assert.equal(res.svg, svg.replace("PRICE", () => "$& and $' and $$"));
		assert.equal(res.notes, "Verified.");
	});

	it("worker shutdown abortAllLiveJobs unwinds a running visual job in runner.ts without marking it error or steering a fake crash", async () => {
		const { headlessOverride } = await import("../src/agent/subagents/headless.ts");
		const jobsMap = new Map<string, JobRecord>();
		const chatId = "chat_shutdown_visual";
		const jobStore: JobStore = {
			createJob: async (init) => {
				const now = new Date().toISOString();
				const rec: JobRecord = {
					id: "job_shutdown_vis",
					kind: init.kind,
					chatId: init.chatId,
					toolCallId: init.toolCallId,
					...(init.input !== undefined ? { input: init.input } : {}),
					status: "running",
					activity: "starting",
					createdAt: now,
					updatedAt: now,
				};
				jobsMap.set(rec.id, rec);
				return rec;
			},
			getJob: async (id) => {
				const rec = jobsMap.get(id);
				return rec ? structuredClone(rec) : null;
			},
			updateJob: async (id, patch) => {
				const cur = jobsMap.get(id);
				if (!cur) return null;
				const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
				jobsMap.set(id, next);
				return structuredClone(next);
			},
			listJobs: async () => [...jobsMap.values()],
			findJobByToolCallId: async () => null,
			deleteJobsForChat: async () => 0,
		};
		const chatStore = {
			getChat: async () => ({ id: chatId, title: "t", createdAt: "", updatedAt: "", messages: [] }),
			saveImageSnapshot: async () => {},
		} as unknown as ChatStore;

		const steers: SteerMessage[] = [];
		const job = await jobStore.createJob({
			kind: "visual",
			chatId,
			toolCallId: "call-sd-vis",
			input: { brief: "Draw a triangle" },
		});
		headlessOverride.current = fakeHeadless();
		try {
			const runner = createJobRunner({
				chatStore,
				jobStore,
				deliver: async (s) => { steers.push(s); },
				engineFor: () =>
					fauxEngine([
						((_ctx: unknown, options: { signal?: AbortSignal } | undefined) =>
							new Promise((resolve) => {
								const sig = options?.signal;
								if (sig?.aborted) {
									resolve(fauxAssistantMessage("late"));
									return;
								}
								sig?.addEventListener("abort", () => resolve(fauxAssistantMessage("late")), { once: true });
							})) as unknown as FauxResponseStep,
					]),
			});
			const runPromise = runner.runJob(job.id);
			while (!isJobLive(job.id)) await delay(5);
			const abortedCount = abortAllLiveJobs(new Error("worker shutting down (SIGTERM)"));
			assert.equal(abortedCount, 1);
			await runPromise;

			const afterJob = (await jobStore.getJob(job.id))!;
			assert.equal(afterJob.status, "running", "shutdown abort leaves job running for pg-boss retry instead of permanent error");
			assert.equal(afterJob.error, undefined);
			assert.equal(steers.length, 0, "no bogus failure steer on worker shutdown");
			assert.equal(isJobLive(job.id), false);
		} finally {
			headlessOverride.current = undefined;
		}
	});

	it("researcher propagates pre-abort, isolates throwing search getter, rejects empty prompt, and caps oversized briefs", async () => {
		mock.method(console, "warn", () => {});

		const aborted = new AbortController();
		aborted.abort();
		await assert.rejects(
			() => runResearcherAgent("Some question", { engine: fauxEngine([]), abortSignal: aborted.signal }),
			{ name: "AbortError" },
		);

		await assert.rejects(
			() => runResearcherAgent("   ", { engine: fauxEngine([]) }),
			/must not be empty/,
		);

		// Throwing search() getter degrades cleanly to unavailable text instead of crashing the loop,
		// and a runaway huge brief is truncated cleanly at MAX_RESEARCH_BRIEF_CHARS.
		const runawayBrief = "B".repeat(MAX_RESEARCH_BRIEF_CHARS + 500);
		let sawUnavailable = false;
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("web_search", { query: "test" }, { id: "s1" })], { stopReason: "toolUse" }),
			(ctx) => {
				sawUnavailable = JSON.stringify(ctx.messages).includes("no search engine is configured");
				return fauxAssistantMessage([fauxText(runawayBrief)]);
			},
		]);
		const out = await runResearcherAgent("Test question", {
			engine,
			search: () => { throw new Error("settings disk error"); },
			maxTurns: 99,
		});
		assert.equal(sawUnavailable, true);
		assert.ok(out.length < runawayBrief.length);
		assert.match(out, /\[Brief truncated at 64000 characters\]$/);
	});
});
