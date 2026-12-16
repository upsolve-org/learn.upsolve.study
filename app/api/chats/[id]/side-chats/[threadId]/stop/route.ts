/**
 * POST → stop a running side answer (inline side questions, 2026-11-02).
 * The partial answer is saved with `stopped: true`. 409 when nothing runs.
 */
import { getChat, sideChats, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
} as const;

async function POSTHandler(_req: Request, ctx: { params: Promise<{ id: string; threadId: string }> }): Promise<Response> {
	const { id, threadId } = await ctx.params;
	if (!ID_RE.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!ID_RE.test(threadId)) {
		return Response.json({ error: "Invalid side thread id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!(await getChat(id))) {
		return Response.json({ error: "Unknown chat" }, { status: 404, headers: SECURITY_HEADERS });
	}
	if (!sideChats.stop(id, threadId)) {
		return Response.json({ error: "No side answer is running" }, { status: 409, headers: SECURITY_HEADERS });
	}
	return Response.json({ ok: true }, { headers: SECURITY_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const POST = ownerScoped(POSTHandler);
