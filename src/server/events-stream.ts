/**
 * THE NOTIFICATION CHANNEL (push-architecture slice 1): GET /api/events is
 * an SSE response over the core event bus — one connection per open
 * window, held open until the view goes away, fed by every emitter
 * (turn lifecycle, job/chat stores, extraction registry).
 *
 * NOTIFY → FETCH (the architecture's whole trick): frames carry only the
 * event type + a tiny payload; consumers respond by fetching truth
 * (/api/chats/:id, /api/jobs, /api/activity). No payload versioning, no
 * replay protocol — a reconnect resyncs with one ordinary fetch per
 * consumer. This is a DESKTOP app talking to localhost: holding N≈1-3
 * connections costs one socket pair each and zero traffic while idle
 * (owner ruling 2026-10-02 — polling's cloud economics don't exist at
 * loopback; the poll lattice it left behind is what this replaces).
 *
 * Wire dialect mirrors the turn stream (pi/ui-stream.ts): text/event-stream,
 * no-cache/no-transform, X-Accel-Buffering off — plus a `: ping` comment
 * every 25s to keep any intermediary from idling the socket out (locally
 * unnecessary, harmless, and it makes dead-connection detection cheap).
 *
 * The DIFFERENCE from the turn stream is lifetime: a turn's stream ends at
 * settle ([DONE]); this channel ends when the CLIENT goes away — cancel()
 * is the only end, and it must leave the bus untouched for other windows.
 * The closure shape (teardown assigned in start, called in cancel) is the
 * ui-stream subscribe() pattern.
 */
import { subscribe, type ServerEvent } from "../core/events.ts";
import { currentOwnerId } from "../core/owner-scope.ts";

const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_MAX_BUFFERED_FRAMES = 256;
const DEFAULT_MAX_STALLED_HEARTBEATS = 2;

export interface EventsResponseOptions {
	/** Optional client/request abort signal — tears down subscription + timer immediately. */
	signal?: AbortSignal;
	/** Heartbeat interval in milliseconds (defaults to 25_000). */
	heartbeatMs?: number;
	/** Max unread frames allowed to accumulate before closing a stalled stream (defaults to 256). */
	maxBufferedFrames?: number;
	/** Consecutive heartbeats with zero consumer drain before closing a stalled stream (defaults to 2). */
	maxStalledHeartbeats?: number;
}

/** One window's subscription as an SSE Response. */
export function eventsResponse(options?: EventsResponseOptions): Response {
	// Entered at the request boundary (ownerScoped) — the verified owner of
	// THIS connection. Captured now, synchronously, before the stream's
	// start() runs, so no async gap can swap the active scope.
	const owner = currentOwnerId();
	const signal = options?.signal;
	const heartbeatMs =
		typeof options?.heartbeatMs === "number" && Number.isFinite(options.heartbeatMs) && options.heartbeatMs > 0
			? options.heartbeatMs
			: DEFAULT_HEARTBEAT_MS;
	const maxBufferedFrames =
		typeof options?.maxBufferedFrames === "number" &&
		Number.isFinite(options.maxBufferedFrames) &&
		options.maxBufferedFrames > 0
			? Math.floor(options.maxBufferedFrames)
			: DEFAULT_MAX_BUFFERED_FRAMES;
	const maxStalledHeartbeats =
		typeof options?.maxStalledHeartbeats === "number" &&
		Number.isFinite(options.maxStalledHeartbeats) &&
		options.maxStalledHeartbeats > 0
			? Math.floor(options.maxStalledHeartbeats)
			: DEFAULT_MAX_STALLED_HEARTBEATS;
	const encoder = new TextEncoder();
	let teardown: (() => void) | undefined;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			if (signal?.aborted) {
				try {
					controller.close();
				} catch {
					// Already closed/cancelled.
				}
				return;
			}

			let closed = false;
			let stalledHeartbeats = 0;
			let heartbeat: ReturnType<typeof setInterval> | undefined;
			let unsubscribe: (() => void) | undefined;

			const onAbort = () => stop(true);

			const stop = (closeController = false) => {
				if (closed) return;
				closed = true;
				const off = unsubscribe;
				unsubscribe = undefined;
				off?.();
				if (heartbeat) {
					clearInterval(heartbeat);
					heartbeat = undefined;
				}
				signal?.removeEventListener("abort", onAbort);
				if (closeController) {
					try {
						controller.close();
					} catch {
						// Already closed or cancelled by the consumer.
					}
				}
			};
			// Enqueue is where a dead/aborted reader rejects us — any failure or
			// backpressure overflow routes through stop() so the bus listener,
			// abort hook, and heartbeat timer never outlive the connection.
			const frame = (chunk: string) => {
				if (closed) return;
				const desired = controller.desiredSize;
				if (desired === null) {
					stop(false);
					return;
				}
				if (desired <= -maxBufferedFrames) {
					stop(true);
					return;
				}
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					stop(false);
				}
			};

			// Attach FIRST, synchronously: no event can fall between
			// construction and subscription (single-threaded — the same
			// attach-then-replay law as ui-stream's subscribe()).
			unsubscribe = subscribe((event: ServerEvent) => {
				if (closed) return;
				const { type, ...payload } = event;
				let serialized: string;
				try {
					serialized = JSON.stringify(payload);
				} catch (error) {
					console.warn(`[events-stream] dropped unserializable ${type} event:`, error);
					return;
				}
				frame(`event: ${type}\ndata: ${serialized}\n\n`);
			}, { owner });
			heartbeat = setInterval(() => {
				if (closed) return;
				const desired = controller.desiredSize;
				if (desired === null) {
					stop(false);
					return;
				}
				if (desired <= 0) {
					stalledHeartbeats++;
					if (stalledHeartbeats >= maxStalledHeartbeats) stop(true);
					return;
				}
				stalledHeartbeats = 0;
				frame(": ping\n\n");
			}, heartbeatMs);
			heartbeat.unref?.();

			if (signal) {
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) {
					stop(true);
					return;
				}
			}

			teardown = () => stop(false);
		},
		cancel() {
			// The view went away: drop the listener + timer. The bus keeps
			// serving every other window untouched.
			teardown?.();
		},
	});
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}
