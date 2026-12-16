/**
 * THE REATTACH STREAM (background-turn runner wave, owner ruling
 * 2026-09-25) — and, since CONNECTION DIET B (owner, 2026-10-10), THE
 * turn wire, period: POST /api/chat acknowledges and closes, so the
 * submitter too attaches here. One SSE stream per chat: a running turn →
 * subscribe to the live turn object: FULL replay of the event log, then
 * live chunks until settle ([DONE]). No running turn → the cheap terminal
 * ({"type":"turn-settled"} + [DONE]): the client refetches the record.
 * A retained settlement-failure notice precedes that terminal when a
 * reply could not be saved before the submitter attached.
 *
 * 404 mirrors the POST handler's unknown-chat. Framework route is a thin
 * wrapper over the server barrel (the import law); tests drive the seams
 * (turn-runs + ui-stream) directly.
 */
import { getChat, runningTurn, piTurnResponse, settledTurnResponse, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
} as const;

async function GETHandler(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!(await getChat(id))) {
		return Response.json({ error: "Unknown chat" }, { status: 404, headers: SECURITY_HEADERS });
	}
	const handle = runningTurn(id);
	if (!handle) {
		const settled = settledTurnResponse(id);
		settled.headers.set("X-Content-Type-Options", "nosniff");
		settled.headers.set("X-Accel-Buffering", "no");
		return settled;
	}
	return piTurnResponse(handle, { signal: req.signal });
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
