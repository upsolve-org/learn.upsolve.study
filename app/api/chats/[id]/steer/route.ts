// POST /api/chats/[id]/steer — the composer's mid-turn steering rail
// (owner arc 2026-10-03). The learner's message for a RUNNING turn rides
// pi's steering queue: drained at the next response boundary INSIDE the
// same run (agent.steer + steeringMode "all"), forwarded verbatim on the
// live stream (the client upserts the card by the client-minted id), and
// persisted by the turn's own settlement.
//
// This is steering, NOT follow-ups: the route never starts a turn and
// never extends an ended one. No live turn → 409 and the client falls
// back to a plain text send (the settle race). Stranding safety: the
// registry copy survives a question termination or abort and rides the
// chat's next run.
import { ChatInputError, parseUserSteerInput } from "@/src/core";
import { getChat, prepareAndSteerChat, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function POSTHandler(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!(await getChat(id))) {
		return Response.json({ error: "unknown chat" }, { status: 404, headers: SECURITY_HEADERS });
	}
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!isPlainObject(body)) {
		return Response.json(
			{ error: "Request body must be a JSON object" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}
	let input;
	try {
		input = parseUserSteerInput(body.input);
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400, headers: SECURITY_HEADERS });
		}
		throw err;
	}
	try {
		const result = await prepareAndSteerChat(id, input);
		if (result === "stale") {
			return Response.json(
				{ code: "submission-stale", error: "The live submission target changed. Your input has been kept." },
				{ status: 412, headers: SECURITY_HEADERS },
			);
		}
		if (result === "settled") {
			return Response.json({ error: "no live turn to steer" }, { status: 409, headers: SECURITY_HEADERS });
		}
		return Response.json({ ok: true }, { headers: SECURITY_HEADERS });
	} catch (err) {
		if (err instanceof ChatInputError) {
			return Response.json({ error: err.message }, { status: 400, headers: SECURITY_HEADERS });
		}
		throw err;
	}
}

// Tenancy: the body runs inside the caller's owner scope.
export const POST = ownerScoped(POSTHandler);
