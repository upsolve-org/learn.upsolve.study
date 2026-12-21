import type { PiEngine } from "../models.ts";
import type { SearchProvider } from "../../core/search.ts";
import {
	accumulateJobUsage,
	buildSubagentSteer,
	isSubagentFailure,
	isWebSourceUrl,
	piUsageToStep,
	isBuiltinJobKind,
	type DemoResult,
	type DemoToolInput,
	type BuiltinJobKind,
	type JobRecord,
	type JobUsage,
	type PdfResult,
	type PdfToolInput,
	type ResearchResult,
	type ResearchToolInput,
	type SteerMessage,
	type UsageStepLike,
	type VisualResult,
	type VisualToolInput,
} from "../../core/contracts.ts";
import { registerJobAbort, unregisterJobAbort } from "./aborts.ts";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelRole } from "../../../config.ts";
import { ROLE_SLOT, modelsNotConfigured, type ModelSlotName, type ProviderKeyMissing } from "../../core/settings.ts";
import type { ChatStore, JobPatch, JobStore, MaybePromise } from "../../core/ports.ts";
import { runDemoBuilder } from "./demo-builder.ts";
import { runPdfReaderAgent } from "./pdf-reader.ts";
import { runResearcherAgent } from "./researcher.ts";
import { runVisualMaker } from "./visual-maker.ts";
import { loadLearnerImage, type LearnerImage } from "../tools/learner-image.ts";

/**
 * The background job runner (contracts.ts "THE ASYNC PROTOCOL" §2–3), created
 * via createJobRunner({ chatStore, jobStore, deliver }) — the composition root
 * (chat-handler) injects the storage ports and the WAKE SEAM (the server-side
 * steer delivery, src/server/jobs.ts); this module never imports an adapter.
 *
 *   runJob(jobId) — runs the kind's sub-agent loop in the background
 *     (the job tools' execute fires this via the spawn seam, fire-and-forget),
 *     updating the job's activity line on every iteration. On completion the
 *     runner builds the STEER MESSAGE (buildSubagentSteer) and hands it to
 *     `deliver` without waiting. The worker's final outcome and pending
 *     delivery are saved together; the session owns delivery from then on.
 *
 *   On failure the result is the failure shape (empty html/svg + "FAILED: …"
 *   notes; research: failure brief) — and it STILL steers, because the
 *   teacher must learn the outcome. Failed delivery starts stay quietly
 *   pending and never rewrite the worker's computation outcome.
 */

/**
 * Test seam: the spawn wiring has no injection point at the tool layer, so
 * tests swap in a scripted pi engine here to keep job tests off the network.
 * Undefined in production. (The jobs spawn through the module-level KIND
 * runners, which read these at call time.)
 */
export const researchModelOverride: { current?: PiEngine } = {};
export const demoModelOverride: { current?: PiEngine } = {};
export const visualModelOverride: { current?: PiEngine } = {};
export const pdfModelOverride: { current?: PiEngine } = {};

/** The dispatch-time tool input (from src/agent/tools/jobs.ts schemas). */
export type JobToolInput = ResearchToolInput | DemoToolInput | VisualToolInput | PdfToolInput;

export interface JobRunnerDeps {
	chatStore: ChatStore;
	jobStore: JobStore;
	/**
	 * Hand a finished job's steer to the session delivery registry. The
	 * promise tracks durable marker acceptance, but the worker never waits
	 * on it. Its persisted pending obligation survives process restart.
	 */
	deliver: (steer: SteerMessage) => Promise<void>;
	/** Settings-resolved engine per role (model slots wave, 2026-09-20):
	 *  the role-override → slot chain, read FRESH per job (the server
	 *  wiring passes effectiveSettings-based resolution). Test overrides
	 *  (below) still win. BYOK (owner, 2026-09-22): the chain may end
	 *  EMPTY → undefined; runJob then refuses the spawn honestly instead
	 *  of guessing a model. */
	engineFor?: (role: ModelRole) => MaybePromise<PiEngine | undefined>;
	/** The search seam (search port wave, 2026-09-20): resolves the LIVE
	 *  provider fresh per job — server/search.ts composition injected by
	 *  the wiring; null = honestly unavailable (the researcher's web_search
	 *  reports it as recoverable text). Absent seam (tests) reads the same;
	 *  research dispatch and web_fetch do not require search credentials. */
	searchProvider?: () => SearchProvider | null;
	/** Key-presence gate (provider-key interlude, 2026-09-25): given the
	 *  resolved engine's provider + the kind's slot tier, return the
	 *  refusal envelope when the provider's key is missing (null = run).
	 *  Injected because the agent layer may not read the key store; absent
	 *  in tests that inject engines directly (test engines never owe a key). */
	providerKeyMissing?: (provider: string, tier: ModelSlotName) => ProviderKeyMissing | null;
}

export interface JobRunner {
	/** Run one job's sub-agent loop to completion (background; never throws).
	 *  The tool input rides along from dispatch (the spawn fires mid-stream,
	 *  before the tool part is persisted). Recovery reads saved job input,
	 *  with transcript fallback for legacy jobs. Delivery is not awaited. */
	runJob(jobId: string, input?: JobToolInput): Promise<void>;
}

/** One job loop's injected machinery: the kill switch (real abort, 2026-09
 * semantics), the usage tap (money channel — every model call folds into
 * JobRecord.usage as it completes), and the serialized progress channel. */
interface LoopContext {
	/** Fires when abortJob kills the run; abortSignal is passed into every
	 * model call so the spend stops mid-call, not at the next loop check. */
	abortSignal: AbortSignal;
	/** The job's chat (debug: raw provider-event recording under
	 * LH_PROVIDER_EVENTS=1 — forwarded into every subagent run). */
	chatId?: string;
	/** Fold one model call's usage into the job record (progress write). */
	onUsage: (step: UsageStepLike) => void;
	/** Write a serialized, error-isolated activity/usage progress patch. */
	writeProgress: (patch: JobPatch) => void;
}

interface ProgressState {
	sealed: boolean;
	inFlight: boolean;
	tail: Promise<void>;
	abortSignal: AbortSignal;
}

const MAX_FETCHED_URLS = 100;
const MAX_ACTIVITY_QUERY_CHARS = 200;

/** The kind→role table (model slots wave, 2026-09-20): which ModelRole's
 * engine each sub-agent kind runs — the engineFor injection key. */
const KIND_ROLE: Record<BuiltinJobKind, ModelRole> = {
	research: "researcher",
	demo: "demoBuilder",
	visual: "visualMaker",
	pdf: "pdfReader",
};

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		typeof (value as PromiseLike<T>).then === "function"
	);
}

export function createJobRunner(deps: JobRunnerDeps): JobRunner {
	const { chatStore, jobStore, deliver } = deps;

	/** Running usage totals per live job (the loop's onUsage folds here,
	 * then writes through the job store so the poll sees progress). */
	const usageTotals = new Map<string, JobUsage>();
	/** Serialized progress-write state per active run so late async ticks
	 *  cannot reject unhandled or overwrite terminal writes. */
	const progressStates = new Map<string, ProgressState>();

	function enqueueProgress(jobId: string, state: ProgressState, patch: JobPatch): void {
		if (state.sealed) return;
		if (state.abortSignal.aborted && "activity" in patch) return;

		if (!state.inFlight) {
			let written: unknown;
			try {
				written = jobStore.updateJob(jobId, patch);
			} catch (error) {
				console.warn(`[job ${jobId}] progress write failed:`, error);
				return;
			}
			if (!isPromiseLike(written)) return;
			state.inFlight = true;
			const settled = Promise.resolve(written)
				.then(
					() => undefined,
					(error: unknown) => {
						console.warn(`[job ${jobId}] progress write failed:`, error);
					},
				)
				.finally(() => {
					if (state.tail === settled) state.inFlight = false;
				});
			state.tail = settled;
			return;
		}

		const next = state.tail
			.then(async () => {
				if (state.sealed) return;
				if (state.abortSignal.aborted && "activity" in patch) return;
				try {
					await jobStore.updateJob(jobId, patch);
				} catch (error) {
					console.warn(`[job ${jobId}] progress write failed:`, error);
				}
			})
			.finally(() => {
				if (state.tail === next) state.inFlight = false;
			});
		state.tail = next;
	}

	/** Seal progress writes and wait for any in-flight async progress write
	 *  to complete so terminal updates can never be overwritten by a late tick. */
	async function sealAndDrainProgress(jobId: string, explicitState?: ProgressState): Promise<void> {
		const state = explicitState ?? progressStates.get(jobId);
		if (!state) return;
		state.sealed = true;
		await state.tail;
	}

	function makeLoopContext(
		jobId: string,
		chatId: string | undefined,
		engine: PiEngine,
		controller: AbortController,
		progressState: ProgressState,
	): LoopContext {
		// Provider-qualified stamp: the engine's actual model — the only
		// thing that ran (BYOK: no config-pin fallback stamps exist).
		const model = `${engine.model.provider}:${engine.model.id}`;
		const writeProgress = (patch: JobPatch) => enqueueProgress(jobId, progressState, patch);
		return {
			abortSignal: controller.signal,
			chatId,
			writeProgress,
			onUsage: (step) => {
				const next = accumulateJobUsage(usageTotals.get(jobId), model, step);
				usageTotals.set(jobId, next);
				writeProgress({ usage: next }); // merge patch — status untouched
			},
		};
	}

	/** True while the job may still write terminal state (result, error,
	 * steer). False once abortJob has flipped it to error ("Aborted by learner") —
	 * the runner then unwinds silently; the abort path owns the record and
	 * the abort steer. */
	async function stillRunning(jobId: string): Promise<boolean> {
		return (await jobStore.getJob(jobId))?.status === "running";
	}

	/** Seal progress writes before recording a job error so no late activity
	 *  tick can race the error/terminal write. */
	async function recordJobError(jobId: string, error: string): Promise<void> {
		await sealAndDrainProgress(jobId);
		if (await stillRunning(jobId)) await jobStore.updateJob(jobId, { error });
	}

	/** The engine one job runs on: test override first (the old seam —
	 *  tests swap scripted engines without touching deps), then the injected
	 *  settings-resolved engineFor. undefined = the BYOK chain came up
	 *  empty (owner, 2026-09-22) — runJob refuses below, honestly. */
	async function pickEngine(kind: BuiltinJobKind): Promise<PiEngine | undefined> {
		const testOverride: Record<string, { current?: PiEngine } | undefined> = {
			researcher: researchModelOverride,
			demoBuilder: demoModelOverride,
			visualMaker: visualModelOverride,
			pdfReader: pdfModelOverride,
		};
		return testOverride[KIND_ROLE[kind]]?.current ?? await deps.engineFor?.(KIND_ROLE[kind]);
	}

	const KIND_RUNNERS: Record<
		BuiltinJobKind,
		(jobId: string, engine: PiEngine, input: JobToolInput | undefined, loop: LoopContext) => Promise<void>
	> = {
		research: (jobId, engine, input, loop) => runResearchJob(jobId, engine, input, loop),
		demo: (jobId, engine, input, loop) => runDemoJob(jobId, engine, input, loop),
		visual: (jobId, engine, input, loop) => runVisualJob(jobId, engine, input, loop),
		pdf: (jobId, engine, input, loop) => runPdfJob(jobId, engine, input, loop),
	};

	async function runJob(jobId: string, input?: JobToolInput): Promise<void> {
		try {
			await runJobInner(jobId, input);
		} catch (error) {
			console.error(`[job ${jobId}] unexpected runner error:`, error);
		}
	}

	async function runJobInner(jobId: string, input?: JobToolInput): Promise<void> {
		const job = await jobStore.getJob(jobId);
		if (!job) {
			console.error(`[job ${jobId}] not found — nothing to run`);
			return;
		}
		if (job.status !== "running" || !isBuiltinJobKind(job.kind)) return; // plugin tasks never enter the core runner
		const run = KIND_RUNNERS[job.kind];
		if (!run) {
			console.error(`[job ${jobId}] unknown kind: ${job.kind}`);
			await jobStore.updateJob(jobId, { status: "error", error: `unknown kind ${job.kind}`, activity: "failed" });
			return;
		}
		// The per-need refusal guards (BYOK 2026-09-22 / provider-key
		// interlude 2026-09-25): no engine for the kind's tier, or the
		// resolved engine's provider key gone — both refuse through the SAME
		// convention as every other failed job: record the honest error (no
		// status flip: finalizeJob owns the terminal flip after delivery),
		// then steer the kind's failure shape through finishJob so the wake
		// pipeline resumes the lesson and the teacher reads the refusal
		// instead of waiting forever on a job it already dispatched.
		const refuse = async (reason: string): Promise<void> => {
			await recordJobError(jobId, reason);
			const resolved = (await resolveInput(job, input)) as
				| ResearchToolInput
				| DemoToolInput
				| VisualToolInput
				| PdfToolInput
				| undefined;
			const pdf = resolved as PdfToolInput | undefined;
			const failure: ResearchResult | DemoResult | VisualResult | PdfResult =
				job.kind === "research"
					? { brief: `Research failed: ${reason}`, sources: [] }
					: job.kind === "demo"
						? {
								title: typeof (resolved as DemoToolInput | undefined)?.title === "string" && (resolved as DemoToolInput).title.trim() ? (resolved as DemoToolInput).title : "Interactive demo",
								html: "",
								tested: true,
								notes: `FAILED: ${reason}`,
							}
						: job.kind === "visual"
							? { svg: "", notes: `FAILED: ${reason}` }
							: {
									path: typeof pdf?.path === "string" ? pdf.path : "",
									question: typeof pdf?.question === "string" ? pdf.question : "",
									brief: `PDF failed: ${reason}`,
									pagesRead: [],
									pagesConsulted: [],
								};
			await finishJob(jobId, failure);
		};

		let engine: PiEngine | undefined;
		try {
			engine = await pickEngine(job.kind);
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			await refuse(`Failed to resolve model engine: ${reason}`);
			return;
		}
		if (!engine) {
			const tier = ROLE_SLOT[KIND_ROLE[job.kind]];
			const envelope = modelsNotConfigured([tier]);
			console.info(`[job ${jobId}] refused — ${JSON.stringify(envelope)}`);
			await refuse(`${envelope.error} (missing: ${tier})`);
			return;
		}
		// Key presence (2026-09-25): the engine exists, but its provider's
		// key may be gone — refuse the spawn BEFORE the loop, same
		// convention (the injected check reads the key store; absent in
		// engine-injecting tests).
		let keyRefusal: ProviderKeyMissing | null = null;
		try {
			keyRefusal = deps.providerKeyMissing?.(engine.model.provider, ROLE_SLOT[KIND_ROLE[job.kind]]) ?? null;
		} catch (err) {
			const reason = err instanceof Error ? err.message : String(err);
			await refuse(`Failed to verify provider key: ${reason}`);
			return;
		}
		if (keyRefusal) {
			console.info(`[job ${jobId}] refused — ${JSON.stringify(keyRefusal)}`);
			await refuse(keyRefusal.error);
			return;
		}

		// Real-kill wiring (2026-09 abort semantics): register before entering
		// try so finally ALWAYS unregisters this exact controller and drains
		// any in-flight progress writes before flushing final usage.
		const controller = new AbortController();
		const progressState: ProgressState = {
			sealed: false,
			inFlight: false,
			tail: Promise.resolve(),
			abortSignal: controller.signal,
		};
		registerJobAbort(jobId, controller);
		progressStates.set(jobId, progressState);
		try {
			const loop = makeLoopContext(jobId, job.chatId, engine, controller, progressState);
			await run(jobId, engine, input, loop);
		} finally {
			unregisterJobAbort(jobId, controller);
			try {
				await sealAndDrainProgress(jobId, progressState);
			} catch (error) {
				console.warn(`[job ${jobId}] failed draining progress writes:`, error);
			}
			if (progressStates.get(jobId) === progressState) {
				progressStates.delete(jobId);
			}
			// The last usage write may have been mid-flight when the loop died;
			// persist what was folded (the abort path patches only status, so
			// this never resurrects an aborted job — merge patch).
			const usage = usageTotals.get(jobId);
			usageTotals.delete(jobId);
			if (usage) {
				try {
					await jobStore.updateJob(jobId, { usage });
				} catch (error) {
					console.warn(`[job ${jobId}] failed flushing final usage:`, error);
				}
			}
		}
	}

	/** Dispatch input wins, then the job's saved arguments. Legacy jobs
	 * without saved input fall back to the durable transcript, which may
	 * lack a call if the dispatching turn died before settlement. */
	async function resolveInput(
		job: JobRecord,
		input: JobToolInput | undefined,
	): Promise<JobToolInput | undefined> {
		if (input) return input;
		if (job.input !== undefined) return job.input as JobToolInput;
		const chat = await chatStore.getChat(job.chatId);
		if (!chat) return undefined;
		// Wave D: the record is native history — the scan reads the native
		// assistant blocks directly (a toolCall's arguments are the input).
		for (const m of chat.messages) {
			if ((m as { role?: string }).role !== "assistant") continue;
			const content = (m as { content?: unknown }).content;
			if (!Array.isArray(content)) continue;
			for (const block of content as Array<{ type?: string; id?: string; arguments?: unknown }>) {
				if (block.type !== "toolCall" || block.id !== job.toolCallId) continue;
				return block.arguments as JobToolInput | undefined;
			}
		}
		return undefined;
	}

	/**
	 * Save the computation outcome and session delivery obligation together.
	 * Worker liveness ends after cleanup, not after a lesson consumes the result.
	 */
	async function finishJob(jobId: string, result: ResearchResult | DemoResult | VisualResult | PdfResult): Promise<void> {
		await sealAndDrainProgress(jobId);
		const job = await jobStore.getJob(jobId);
		if (!job) return;
		// Aborted mid-run (abortJob flips the record before
		// the loop unwinds): no result write, no steer — the abort path owns
		// the record and queues the abort steer itself.
		if (job.status !== "running") return;
		const failed = isSubagentFailure(job.kind, result);
		await jobStore.updateJob(jobId, {
			result,
			status: failed ? "error" : "done",
			activity: failed ? "failed" : "finished",
			delivery: { kind: "result", status: "pending" },
		});
		// The saved result now belongs to the session. Do not keep the worker,
		// abort registration, or temporary resources alive behind a question.
		try {
			const delivered = deliver(buildSubagentSteer(job, result));
			if (isPromiseLike(delivered)) {
				void Promise.resolve(delivered).catch((err: unknown) => {
					console.error(`[job ${jobId}] pending delivery:`, err);
				});
			}
		} catch (err) {
			console.error(`[job ${jobId}] pending delivery:`, err);
		}
	}

	/** Chat-record + input resolution shared by all four runners. */
	async function jobContext(jobId: string): Promise<{ job: JobRecord; chatId: string } | null> {
		const job = await jobStore.getJob(jobId);
		if (!job || job.status !== "running") return null;
		const chat = await chatStore.getChat(job.chatId);
		if (!chat) {
			await sealAndDrainProgress(jobId);
			await jobStore.updateJob(jobId, { status: "error", error: `Chat not found: ${job.chatId}`, activity: "failed" });
			return null;
		}
		return { job, chatId: job.chatId };
	}

	// ─── research ───────────────────────────────────────────────────────────

	async function runResearchJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = await jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? await resolveInput(job, passedInput)) as ResearchToolInput | undefined;
		if (!(typeof input?.question === "string" && input.question.trim())) {
			await recordJobError(jobId, "research question unavailable");
			await finishJob(jobId, { brief: "Research failed: the research question is unavailable.", sources: [] });
			return;
		}
		const question = input.question;
		const context = typeof input?.context === "string" && input.context.trim() ? input.context : undefined;

		const prompt = [
			`Research question: ${question}`,
			context ? `Context (what this is needed for): ${context}` : null,
			"Produce your final brief in the required format.",
		]
			.filter(Boolean)
			.join("\n\n");

		const fetchedUrls: string[] = [];
		// Per-job PDF dir (researcher PDF wave, 2026-10-07): web_fetch_pdf
		// downloads land here; every pdf tool is scoped to it; it dies with
		// the job (never enters the record).
		let pdfDir: string | undefined;

		try {
			pdfDir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-research-"));
			loop.writeProgress({ activity: "researching" });
			const brief = await runResearcherAgent(prompt, {
				engine: model,
				search: deps.searchProvider,
				pdfDir,
				abortSignal: loop.abortSignal,
				chatId: loop.chatId,
				// Money channel: each agent step is one model call — fold its
				// usage into the record as it completes (progress write).
				onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
				onToolStart: (toolName, args) => {
					const toolInput = args as { query?: string; url?: string } | undefined;
					if (
						typeof toolInput?.url === "string" &&
						(toolName === "web_fetch" || toolName === "web_fetch_pdf") &&
						fetchedUrls.length < MAX_FETCHED_URLS
					) {
						fetchedUrls.push(toolInput.url);
					}
					loop.writeProgress({ activity: activityLine(toolName, toolInput) });
				},
			});
			if (!brief.trim()) throw new Error("the researcher produced no text");
			const research: ResearchResult = { brief: brief.trim(), sources: parseSources(brief.trim(), fetchedUrls) };
			await finishJob(jobId, research);
		} catch (err) {
			// Real-kill abort (2026-09): the abort path flipped the record and
			// queued the abort steer — unwind silently, keep the usage
			// folded so far (flushed by runJob's finally).
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			await recordJobError(jobId, reason);
			// Keep the pages it opened: the only trace of the work on a failure.
			await finishJob(jobId, { brief: `Research failed: ${reason}`, sources: triedPages(fetchedUrls), failed: true });
		} finally {
			if (pdfDir) {
				await fs.rm(pdfDir, { recursive: true, force: true }).catch((error: unknown) => {
					console.warn(`[job ${jobId}] failed removing research temp dir:`, error);
				});
			}
		}
	}

	// ─── demo + visual ──────────────────────────────────────────────────────

	async function runDemoJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = await jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? await resolveInput(job, passedInput)) as DemoToolInput | undefined;
		const title = typeof input?.title === "string" && input.title.trim() ? input.title : "Interactive demo";
		const brief = typeof input?.brief === "string" ? input.brief : "";

		try {
			loop.writeProgress({ activity: "building demo" });
			const result = await runDemoBuilder(
				{ title, brief },
				{
					engine: model,
					abortSignal: loop.abortSignal,
					chatId: loop.chatId,
					onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					onActivity: (line) => loop.writeProgress({ activity: line }),
				},
			);
			if (loop.abortSignal.aborted) return;
			if (isDemoFailure(result)) await recordJobError(jobId, result.notes ?? "demo build failed");
			await finishJob(jobId, result);
		} catch (err) {
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			await recordJobError(jobId, reason);
			await finishJob(jobId, { title, html: "", tested: true, notes: `FAILED: ${reason}` });
		}
	}

	async function runVisualJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = await jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? await resolveInput(job, passedInput)) as VisualToolInput | undefined;
		const brief = typeof input?.brief === "string" ? input.brief : "";
		const imagePath = typeof input?.image === "string" ? input.image : undefined;

		try {
			// Annotation (issue #363): the learner image is read once, here,
			// and rides into the maker bounded for storage.
			let image: LearnerImage | undefined;
			if (imagePath !== undefined) {
				loop.writeProgress({ activity: "loading image" });
				image = await loadLearnerImage(imagePath, loop.abortSignal);
			}
			loop.writeProgress({ activity: image ? "annotating image" : "drawing figure" });
			const result = await runVisualMaker(
				{ brief, image },
				{
					engine: model,
					abortSignal: loop.abortSignal,
					chatId: loop.chatId,
					onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					onActivity: (line) => loop.writeProgress({ activity: line }),
				},
			);
			if (loop.abortSignal.aborted) return;
			if (image && result.svg && await stillRunning(jobId)) await chatStore.saveImageSnapshot(job.chatId, image.snapshotId, image);
			if (isVisualFailure(result)) await recordJobError(jobId, result.notes ?? "visual build failed");
			await finishJob(jobId, result);
		} catch (err) {
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			await recordJobError(jobId, reason);
			await finishJob(jobId, { svg: "", notes: `FAILED: ${reason}` });
		}
	}

	// ─── pdf reading (sources v0) ────────────────────────────────────────────

	async function runPdfJob(
		jobId: string,
		model: PiEngine | undefined,
		passedInput: JobToolInput | undefined,
		loop: LoopContext,
	): Promise<void> {
		const ctx = await jobContext(jobId);
		if (!ctx) return;
		const { job } = ctx;

		const input = (passedInput ?? await resolveInput(job, passedInput)) as PdfToolInput | undefined;
		const pdfPath = typeof input?.path === "string" && input.path.trim() ? input.path.trim() : "";
		const question = typeof input?.question === "string" ? input.question : "";

		try {
			loop.writeProgress({ activity: "reading pdf" });
			const result = await runPdfReaderAgent(
				{ path: pdfPath, question },
				{
					engine: model,
					abortSignal: loop.abortSignal,
					chatId: loop.chatId,
					onUsage: (usage) => loop.onUsage(piUsageToStep(usage)),
					onActivity: (line) => loop.writeProgress({ activity: line }),
				},
			);
			if (loop.abortSignal.aborted) return;
			if (isPdfFailure(result)) await recordJobError(jobId, result.brief.replace(/^PDF failed:\s*/i, ""));
			await finishJob(jobId, result);
		} catch (err) {
			if (loop.abortSignal.aborted) return;
			const reason = err instanceof Error ? err.message : String(err);
			await recordJobError(jobId, reason);
			await finishJob(jobId, { path: pdfPath, question, brief: `PDF failed: ${reason}`, pagesRead: [], pagesConsulted: [] });
		}
	}

	return { runJob };
}

// ─── module-level pure helpers ──────────────────────────────────────────────

/** Failure shape (W6 brief): html === "" with "FAILED: …" notes. */
function isDemoFailure(result: DemoResult): boolean {
	return typeof result.html !== "string" || result.html.length === 0;
}

function isVisualFailure(result: VisualResult): boolean {
	return typeof result.svg !== "string" || result.svg.length === 0;
}

/** The pdf-reader's failure brief (mirrors the research failure shape). */
function isPdfFailure(result: PdfResult): boolean {
	return /^PDF failed:/i.test(result.brief);
}

/** The activity line shown in the UI: `web_search: "query"` / `web_fetch: host`. */
function activityLine(toolName: string, input: { query?: string; url?: string } | undefined): string {
	if (toolName === "web_search") {
		const raw = typeof input?.query === "string" ? input.query : "";
		const query = raw.length > MAX_ACTIVITY_QUERY_CHARS ? `${raw.slice(0, MAX_ACTIVITY_QUERY_CHARS)}…` : raw;
		return `web_search: "${query}"`;
	}
	if (toolName === "web_fetch") return `web_fetch: ${hostOf(input?.url)}`;
	return toolName;
}

function hostOf(url: string | undefined): string {
	if (!url) return "(no url)";
	try {
		return new URL(url).hostname;
	} catch {
		return url.slice(0, 40);
	}
}

/** Sources for the result: markdown links cited in the brief, else fetched
 * URLs. Fetched URLs are recorded before the fetch tool validates their scheme;
 * only http(s) sources may become links, including in previously saved jobs. */
export function parseSources(brief: string, fetchedUrls: string[]): ResearchResult["sources"] {
	const sources: ResearchResult["sources"] = [];
	const seen = new Set<string>();
	for (const match of brief.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)) {
		const title = (match[1] ?? "").trim();
		const url = match[2]!;
		if (!title || seen.has(url) || !isWebSourceUrl(url)) continue;
		seen.add(url);
		sources.push({ title: title.slice(0, 300), url });
	}
	if (sources.length === 0) {
		for (const url of fetchedUrls) {
			if (seen.has(url) || !isWebSourceUrl(url)) continue;
			seen.add(url);
			sources.push({ title: hostOf(url), url });
		}
	}
	return sources.slice(0, 10);
}

/** The pages a failed research run opened, titled by address: several often
 * share a host, and there is no brief to name them. */
function triedPages(fetchedUrls: string[]): ResearchResult["sources"] {
	return parseSources("", fetchedUrls).map(({ url }) => ({ title: url.replace(/^https?:\/\//i, ""), url }));
}
