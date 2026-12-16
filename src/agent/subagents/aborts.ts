/**
 * Job abort registry — WHO can actually kill a running sub-agent.
 *
 * The runner creates one AbortController per running job and registers it
 * here; the abort path (src/server/jobs.ts abortJob, driven by the dock's
 * END button via POST /api/jobs/[jobId]/abort) fires it through fireJobAbort.
 * Two module trees meet: the runner (src/agent) and the endpoint
 * (src/server) — the registry lives on globalThis for the same reason as
 * the turn registry and the wake pipeline: Next dev gives each route entry
 * its own module instances, so a module-level Map would be a different
 * object in each. Placed under src/agent (server→agent imports are an
 * established direction; agent→server is not — see chat-handler).
 *
 * 2026-09 abort semantics (user-decided): REAL KILL, not mark-and-abandon —
 * the controller aborts the in-flight model call (agent.generate /
 * generateText abortSignal); headless tool runs are best-effort (the next
 * model call is where a hung one dies). The route owns the bookkeeping
 * (status error "Aborted by learner" + the abort steer); the runner only unwinds.
 */

interface LhAbortGlobal {
	__lhJobAborts?: Map<string, AbortController>;
}

const wrappedSignals = new WeakSet<AbortSignal>();

function registry(): Map<string, AbortController> {
	const g = globalThis as typeof globalThis & LhAbortGlobal;
	return (g.__lhJobAborts ??= new Map());
}

function invokeAbortListener(
	jobId: string,
	signal: AbortSignal,
	listener: EventListenerOrEventListenerObject,
	event: Event,
): void {
	try {
		if (typeof listener === "function") listener.call(signal, event);
		else listener.handleEvent(event);
	} catch (error) {
		console.warn(`[aborts] abort listener failed for ${jobId}:`, error);
	}
}

/** Isolate synchronous throws from listeners attached to a registered signal
 *  so one buggy listener never crashes the process or skips sibling cleanup. */
function isolateAbortListeners(jobId: string, controller: AbortController): void {
	const signal = controller?.signal;
	if (!signal || wrappedSignals.has(signal)) return;
	if (typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function") return;
	wrappedSignals.add(signal);

	const origAdd = signal.addEventListener.bind(signal);
	const origRemove = signal.removeEventListener.bind(signal);
	const bubbleWrappers = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
	const captureWrappers = new WeakMap<EventListenerOrEventListenerObject, EventListener>();

	const mapFor = (options?: boolean | EventListenerOptions) =>
		(typeof options === "boolean" ? options : Boolean(options?.capture)) ? captureWrappers : bubbleWrappers;

	signal.addEventListener = function addEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | AddEventListenerOptions,
	): void {
		if (type !== "abort" || !listener) {
			origAdd(type, listener as EventListenerOrEventListenerObject, options);
			return;
		}
		const map = mapFor(options);
		let wrapped = map.get(listener);
		if (!wrapped) {
			wrapped = (event: Event) => invokeAbortListener(jobId, signal, listener, event);
			map.set(listener, wrapped);
		}
		origAdd(type, wrapped, options);
	} as AbortSignal["addEventListener"];

	signal.removeEventListener = function removeEventListener(
		type: string,
		listener: EventListenerOrEventListenerObject | null,
		options?: boolean | EventListenerOptions,
	): void {
		if (type !== "abort" || !listener) {
			origRemove(type, listener as EventListenerOrEventListenerObject, options);
			return;
		}
		const wrapped = mapFor(options).get(listener);
		origRemove(type, wrapped ?? listener, options);
	} as AbortSignal["removeEventListener"];
}

function safeAbort(controller: AbortController, jobId: string, reason?: unknown): void {
	const signal = controller?.signal;
	if (signal && typeof signal.onabort === "function") {
		const originalOnAbort = signal.onabort;
		signal.onabort = function onabort(event) {
			try {
				return originalOnAbort.call(this, event);
			} catch (error) {
				console.warn(`[aborts] onabort listener failed for ${jobId}:`, error);
			}
		};
	}
	try {
		if (reason !== undefined) controller.abort(reason);
		else controller.abort();
	} catch (error) {
		console.warn(`[aborts] controller.abort failed for ${jobId}:`, error);
	}
}

/** The runner registers its controller at job start. Replacing a stale
 *  different controller aborts the displaced one cleanly so no orphan loop
 *  keeps running alongside it. */
export function registerJobAbort(jobId: string, controller: AbortController): void {
	const reg = registry();
	const existing = reg.get(jobId);
	if (existing && existing !== controller) {
		reg.delete(jobId);
		safeAbort(existing, jobId);
	}
	if (controller.signal?.aborted) {
		reg.delete(jobId);
		return;
	}
	isolateAbortListeners(jobId, controller);
	reg.set(jobId, controller);
}

/** The runner unregisters in its finally block (job settled or unwound).
 *  When `controller` is provided, only removes the entry if it still matches
 *  that exact registration (prevents an unwinding run from clearing a newer one). */
export function unregisterJobAbort(jobId: string, controller?: AbortController): void {
	const reg = registry();
	if (controller && reg.get(jobId) !== controller) return;
	reg.delete(jobId);
}

/** True while the job's loop is EXECUTING (a controller is registered) —
 *  the liveness gate for the stale-job sweep: a "running" record with a
 *  live registration belongs to a loop this process owns (hung or slow, it
 *  is the one truth — never re-spawn beside it); without one the record is
 *  an orphan of a process death and recovers immediately. The registration
 *  spans computation and cleanup only. Finished outcomes have independent,
 *  persisted delivery obligations; no worker waits for their consumption. */
export function isJobLive(jobId: string): boolean {
	const reg = registry();
	const controller = reg.get(jobId);
	if (!controller) return false;
	if (controller.signal?.aborted) {
		reg.delete(jobId);
		return false;
	}
	return true;
}

/** Snapshot of currently live job ids in this process (pruning stale aborted entries). */
export function listLiveJobIds(): string[] {
	const reg = registry();
	const live: string[] = [];
	for (const [jobId, controller] of Array.from(reg.entries())) {
		if (controller.signal?.aborted) {
			reg.delete(jobId);
			continue;
		}
		live.push(jobId);
	}
	return live;
}

/** Abort a running job's loop. Returns false when no controller is live —
 *  the job's loop is not executing. The endpoint separately refuses abort
 *  for a finished worker, even while its session delivery remains pending. */
export function fireJobAbort(jobId: string, reason?: unknown): boolean {
	const reg = registry();
	const controller = reg.get(jobId);
	if (!controller) return false;
	reg.delete(jobId);
	if (controller.signal?.aborted) return false;
	safeAbort(controller, jobId, reason);
	return true;
}

/** Abort every live in-process job (e.g. during graceful worker shutdown).
 *  Isolates throwing listeners/controllers so every live job receives abort. */
export function abortAllLiveJobs(reason?: unknown): number {
	const reg = registry();
	const snapshot = Array.from(reg.entries());
	reg.clear();
	let aborted = 0;
	for (const [jobId, controller] of snapshot) {
		if (controller.signal?.aborted) continue;
		safeAbort(controller, jobId, reason);
		aborted++;
	}
	return aborted;
}
