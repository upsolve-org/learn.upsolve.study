/**
 * The running-turn registry (background-turn runner wave, owner ruling
 * 2026-09-25): chatId → the live PiTurnHandle. THE reattach surface —
 * GET /api/chats/[id]/stream resolves here, and the remote abort
 * (/api/activity/abort, kind "turn") kills through here.
 *
 * Same globalThis discipline as turn-liveness.ts (read its header): Next
 * dev compiles each route as its own module instance, so a module-level
 * Map would be a DIFFERENT registry in the POST /api/chat entry and the
 * GET .../stream entry. globalThis spans module instances within the
 * process.
 *
 * Registration lifecycle: chat-handler registers the handle the moment
 * the turn starts (after the 409 guard) and its onFinish unregisters LAST
 * — after persist, usage, extraction, and endTurn — so anything that sees
 * "no running turn" sees durable record truth. Failed settlement also
 * retains its small notice before unregistering, so late attachments do
 * not mistake an unsaved reply for success. The per-chat
 * 409 guard means a chatId can hold at most one handle. Private preparation
 * registers one stable outer handle before awaiting its callback, then
 * delegates to the real teacher without replacing that registry entry.
 * Preparation cannot expire while executing; once handed off, beginTurn's
 * ordinary 30-minute teacher TTL bounds the pathological never-settling
 * case. A later accepted turn overwrites the stale handle (Map.set), and
 * owner-fenced cleanup cannot unregister that successor.
 *
 * App-quit mid-turn (the process dying with an un-persisted turn) is the
 * SAME residual as before the wave: the registry is memory-only, the
 * write-ahead record + liveness TTL recovery cover the next mount.
 */

import type { PiTurnHandle } from "./pi/ui-stream.ts";
import { currentOwnerId } from "../core/owner-scope.ts";

/** TENANCY (2026-11-16): `owner:chatId`, same reason as turn-liveness.ts. */
function key(chatId: string): string {
	const owner = currentOwnerId();
	return owner ? `${owner}:${chatId}` : chatId;
}

interface LhTurnRunsGlobal {
	__lhTurnRuns?: Map<string, PiTurnHandle>;
	__lhTurnFailures?: Map<string, string>;
	/** Installed by turn-liveness.ts so direct reads/aborts evict TTL-expired handles without import cycles. */
	__lhEvictExpiredTurn?: (chatId: string) => void;
}

const MAX_TURN_FAILURES = 2_000;

function runs(): Map<string, PiTurnHandle> {
	const g = globalThis as typeof globalThis & LhTurnRunsGlobal;
	return (g.__lhTurnRuns ??= new Map<string, PiTurnHandle>());
}

/** One small, transient notice per failed session. Never stores messages.
 * Cleared on the next accepted begin, session deletion, or process exit;
 * bounded with LRU eviction so abandoned failed sessions cannot leak RAM. */
function failures(): Map<string, string> {
	const g = globalThis as typeof globalThis & LhTurnRunsGlobal;
	return (g.__lhTurnFailures ??= new Map<string, string>());
}

function evictExpired(chatId: string): void {
	(globalThis as typeof globalThis & LhTurnRunsGlobal).__lhEvictExpiredTurn?.(chatId);
}

export function rememberTurnFailure(chatId: string, errorText: string): void {
	const map = failures();
	const k = key(chatId);
	map.delete(k);
	map.set(k, errorText);
	while (map.size > MAX_TURN_FAILURES) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

export function turnFailure(chatId: string): string | undefined {
	return failures().get(key(chatId));
}

export function clearTurnFailure(chatId: string): void {
	failures().delete(key(chatId));
}

/** Register the chat's running turn (chat-handler, right after the turn
 *  starts). One per chat by construction — the 409 guard. */
export function registerTurn(chatId: string, handle: PiTurnHandle): void {
	runs().set(key(chatId), handle);
}

/** Unregister at settle — LAST (after endTurn). Preparation passes its
 * stable outer handle as a fence; ordinary callers retain the default. */
export function unregisterTurn(chatId: string, ownerHandle?: PiTurnHandle): void {
	const k = key(chatId);
	if (ownerHandle && runs().get(k) !== ownerHandle) return;
	runs().delete(k);
}

/** Internal: evict a stale handle by its precomputed composite tenant/chat key
 *  when turn-liveness expires an abandoned turn across any tenant. */
export function evictTurnRunByKey(compositeKey: string): void {
	runs().delete(compositeKey);
}

/** The live turn handle for a chat, or undefined — the subscribe endpoint's
 *  and the abort channel's resolution point. */
export function runningTurn(chatId: string): PiTurnHandle | undefined {
	evictExpired(chatId);
	return runs().get(key(chatId));
}

/** The remote kill: any client (original sender, reattached viewer, future
 *  surfaces) may stop a running turn. not_running mirrors abortJob's
 *  honest 409 — there was nothing to abort, the caller refetches. */
export function abortTurn(chatId: string): { ok: true } | { ok: false; reason: "not_running" } {
	evictExpired(chatId);
	const handle = runs().get(key(chatId));
	if (!handle) return { ok: false, reason: "not_running" };
	handle.abort();
	return { ok: true };
}

/** The cheap terminal when GET /api/chats/[id]/stream finds no running
 *  turn (raced settle, or the client checked turnInFlight a beat too
 *  late): a same-dialect SSE response whose single chunk tells the client
 *  "nothing to attach to — refetch durable truth". A retained settlement
 *  failure is delivered first, including when no view attached in time.
 *  Chosen as an EVENT (not a status code), consuming ONE wire
 *  protocol end to end. */
export function settledTurnResponse(chatId?: string): Response {
	const errorText = chatId ? turnFailure(chatId) : undefined;
	const notice = errorText === undefined ? "" : `data: ${JSON.stringify({ type: "error", errorText })}\n\n`;
	return new Response(`${notice}data: {"type":"turn-settled"}\n\ndata: [DONE]\n\n`, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache, no-transform",
			"X-Accel-Buffering": "no",
		},
	});
}
