import { chainsForSelection, formatChainLine } from "@/src/core";
import { newGraphContextMessage, type GraphContextPick } from "@/src/core";
import { compactionInFlight, createChat, isTurnRunning, listChats, stores, titleFromPrompt, ownerScoped } from "@/src/server";
import type { ChatListItem } from "@/src/core";

export const dynamic = "force-dynamic";

const MAX_POST_TITLE_LENGTH = 65_536;
const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

function badRequest(error: string): Response {
	return Response.json({ error }, { status: 400, headers: NO_STORE_HEADERS });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function parseOptionalJsonObject(
	req: Request,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
	let rawText: string;
	try {
		rawText = await req.text();
	} catch {
		return { ok: false, error: "Invalid JSON body" };
	}
	if (rawText.trim() === "") return { ok: true, body: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return { ok: false, error: "Invalid JSON body" };
	}
	if (!isPlainObject(parsed)) {
		return { ok: false, error: "Request body must be a JSON object" };
	}
	return { ok: true, body: parsed };
}

/** The session picker's list: record-derived summaries (phase, pending
 *  question) + live liveness — a running turn marks the session busy
 *  (contracts.ts ChatListItem; the store can't see liveness, the route is
 *  the merge point). Owner, minimal-color round: background jobs NO LONGER
 *  count — the sidebar's Background agents section is their channel now
 *  (a running spinner per row would double-signal them), so busy means
 *  exactly "a teach turn is in flight". */
async function GETHandler(_req?: Request) {
	const chats: ChatListItem[] = (await listChats()).map((c) => ({
		...c,
		busy: isTurnRunning(c.id),
		compacting: compactionInFlight(c.id),
	}));
	return Response.json({ chats }, { headers: NO_STORE_HEADERS });
}

async function POSTHandler(req: Request) {
	const parsed = await parseOptionalJsonObject(req);
	if (!parsed.ok) return badRequest(parsed.error);
	const { body } = parsed;

	const rawTitle = body.title;
	if (rawTitle !== undefined) {
		if (typeof rawTitle !== "string") {
			return badRequest("title must be a string");
		}
		if (rawTitle.includes("\0")) {
			return badRequest("title must not contain null bytes");
		}
		if (rawTitle.length > MAX_POST_TITLE_LENGTH) {
			return badRequest(`title must be at most ${MAX_POST_TITLE_LENGTH} characters`);
		}
	}
	const title = rawTitle ?? "";

	// Practice sessions (owner, 2026-10-04): kind "practice" marks the
	// record — the practice agent + its tools from turn 1, no extraction.
	const rawKind = body.kind;
	if (rawKind !== undefined && rawKind !== "teach" && rawKind !== "practice") {
		return badRequest('kind must be "teach" or "practice"');
	}
	const kind = rawKind === "practice" ? ("practice" as const) : undefined;
	const chat = await createChat(titleFromPrompt(title || "Untitled session"), kind);
	// PER-SESSION MODELS (owner, 2026-09-28): a session owns its model +
	// thinking level from birth — stamped verbatim from the STRONG slot,
	// the new-session default. From here the strong slot never reaches
	// this session again: in-session picks write the session's own record
	// (PUT /api/chats/:id/settings). No strong slot configured (fresh BYOK
	// boot) → no stamp; the turn gate's 503 models_not_configured envelope
	// refuses honestly until the setup flow fills the slot.
	const strong = (await stores.settingsStore.readSettings())?.models?.strong;
	if (strong?.model) {
		await stores.chatStore.saveSettings(chat.id, {
			model: { provider: strong.model.provider, id: strong.model.id },
			thinkingLevel: strong.thinkingLevel,
		});
	}
	// The session's map context (owner, 2026-10-04): the picked
	// propositions ride the CREATION — message[0] is a graph-context
	// marker (a separate custom message BEFORE the learner's first user
	// message), carrying the picks plus the reasoning chains among them.
	// The picks carry their own name/statement (what the learner saw at
	// pick time); the chains derive from the CURRENT graph snapshot.
	const rawPicks = isPlainObject(body.graphContext) ? body.graphContext.propositions : undefined;
	const picks: GraphContextPick[] = Array.isArray(rawPicks)
		? rawPicks
				.filter(
					(p): p is GraphContextPick =>
						isPlainObject(p) &&
						typeof p.id === "string" &&
						typeof p.name === "string" &&
						typeof p.statement === "string" &&
						!p.id.includes("\0") &&
						!p.name.includes("\0") &&
						!p.statement.includes("\0"),
				)
				.slice(0, 64)
				.map(({ id, name, statement }) => ({ id, name, statement }))
		: [];
	if (picks.length > 0) {
		const byId = new Map((await stores.graphStore.readNodes()).map((n) => [n.id, n]));
		const pickedNodes = picks.map((p) => byId.get(p.id)).filter((n) => n !== undefined);
		const chainLines = chainsForSelection(pickedNodes, await stores.graphStore.readChains()).map((c) =>
			formatChainLine(c, Object.fromEntries(byId)),
		);
		await stores.chatStore.saveMessages(chat.id, [newGraphContextMessage(picks, chainLines)]);
	}
	return Response.json({ id: chat.id, title: chat.title }, { headers: NO_STORE_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
export const POST = ownerScoped(POSTHandler);
