/**
 * THE ARTIFACT-UI ROUTE (owner, 2026-10-07): persists the learner's invert
 * switch onto a demo/figure steer message (details.ui.inverted) so it
 * survives session navigation and restarts. Modeled on the dismissal
 * route's SILENCE: no wake, no agent, no tokens, no SSE — the record is
 * the only state that moves, and the client already holds the toggled
 * state optimistically (no refetch churn).
 *
 * Guards: 404 unknown chat, 400 for a body that isn't
 * { input: { messageId, inverted } } or targets no demo/visual steer.
 */
import { setSteerUiInverted, type SteerDetails } from "@/src/core";
import { getChat, stores, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function POSTHandler(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	const chat = await getChat(id);
	if (!chat) return Response.json({ error: "Unknown chat" }, { status: 404, headers: SECURITY_HEADERS });

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!isPlainObject(body)) {
		return Response.json(
			{ error: "Request body must be a JSON object" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}
	const input = body.input;
	if (
		!isPlainObject(input) ||
		typeof input.messageId !== "string" ||
		input.messageId.trim() === "" ||
		typeof input.inverted !== "boolean"
	) {
		return Response.json(
			{ error: "input must be { messageId: string, inverted: boolean }" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}

	// Honesty: the target must actually be a demo/figure steer.
	const target = chat.messages.find((m) => m.id === input.messageId);
	const details = target ? ((target as { details?: unknown }).details as Partial<SteerDetails> | undefined) : undefined;
	if (!details || (details.kind !== "demo" && details.kind !== "visual")) {
		return Response.json(
			{ error: "No demo/figure steer with that message id" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}

	const messages = setSteerUiInverted(chat.messages, input.messageId, input.inverted);
	await stores.chatStore.saveMessages(id, messages);
	return Response.json({ ok: true }, { headers: SECURITY_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const POST = ownerScoped(POSTHandler);
