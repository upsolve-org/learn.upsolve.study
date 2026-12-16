import { compactionInFlight, deleteChatSession, getChat, isTurnRunning, sessionCoverage, sessionCost, stores, turnFailure, type ChatDeleteMode, pluginQuestionAvailabilityOf, reconcilePluginQuestionCompatibility, type QuestionTypeResolver, getPluginQuestionTypeResolver, getPluginHost, pluginProblemAvailabilityOf, type ProblemTypeResolver, ownerScoped } from "@/src/server";
import { pendingPluginQuestionOf, activeProblemOf } from "@/src/core";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_RENAME_TITLE_LENGTH = 500;
const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

function isValidChatId(id: string): boolean {
	return CHAT_ID.test(id);
}

function invalidChatIdResponse(): Response {
	return Response.json({ error: "Invalid chat id" }, { status: 400, headers: NO_STORE_HEADERS });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function GETHandler(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!isValidChatId(id)) return invalidChatIdResponse();
	await reconcilePluginQuestionCompatibility(stores.chatStore, id);
	let chat = await getChat(id);
	if (!chat) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE_HEADERS });
	let questionResolver: QuestionTypeResolver | undefined;
	if (pendingPluginQuestionOf(chat.messages)) {
		try { questionResolver = await getPluginQuestionTypeResolver(); } catch { /* unavailable fallback */ }
		// No awaited plugin startup may separate this read from the response projection.
		chat = await getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE_HEADERS });
	}
	let problemResolver: ProblemTypeResolver | undefined;
	if (activeProblemOf(chat.messages)?.pluginProblem) {
		try { problemResolver = (await getPluginHost()).resolveProblemType; } catch { /* unavailable fallback */ }
		chat = await getChat(id);
		if (!chat) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE_HEADERS });
	}
	// turnInFlight lets a returning client re-attach to a running turn
	// (chat-handler write-ahead + registry — see src/server/turn-liveness.ts).
	// coverage (extraction-UX redesign, 2026-09-24): the chat view's ring
	// meter + sidebar block — THE coverage surface (the all-sessions GET
	// route died with the redesign; the Extract POST stays). getChat
	// already 404'd, so the block exists.
	// Wave D (owner-approved 2026-09-26): the record's messages are native
	// agent history, served VERBATIM — the client derives its view
	// (core/view.ts projectView). turnInFlight lets a returning client
	// re-attach to a running turn; coverage is the chat view's ring meter.
	// Snapshot bytes have a session-scoped endpoint; do not resend the whole image pool on every poll.
	const { imageSnapshots: _imageSnapshots, ...record } = chat;
	return Response.json(
		{
			...record,
			messages: chat.messages,
			pluginQuestionAvailability: pluginQuestionAvailabilityOf(chat, questionResolver),
			pluginProblemAvailability: pluginProblemAvailabilityOf(chat, problemResolver),
			pricing: sessionCost(chat),
			turnInFlight: isTurnRunning(id),
			// Also reaches idle views that missed the failing turn's stream.
			turnError: turnFailure(id),
			compacting: compactionInFlight(id),
			coverage: await sessionCoverage(id),
		},
		{ headers: NO_STORE_HEADERS },
	);
}

/**
 * Rename (2026-09-17): the header's click-to-edit title commits here.
 * Validation is a single rule — a non-empty string after trim (the store's
 * "Untitled session" floor is never reached from this route). updatedAt is
 * deliberately NOT bumped: a rename must not reorder the sidebar (same
 * rule as the settings PUT).
 */
async function PUTHandler(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!isValidChatId(id)) return invalidChatIdResponse();
	let rawBody: unknown;
	try {
		rawBody = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: NO_STORE_HEADERS });
	}
	if (!isPlainObject(rawBody)) {
		return Response.json({ error: "Request body must be a JSON object" }, { status: 400, headers: NO_STORE_HEADERS });
	}
	if (typeof rawBody.title !== "string" || rawBody.title.trim() === "") {
		return Response.json({ error: "title must be a non-empty string" }, { status: 400, headers: NO_STORE_HEADERS });
	}
	if (rawBody.title.includes("\0")) {
		return Response.json({ error: "title must not contain null bytes" }, { status: 400, headers: NO_STORE_HEADERS });
	}
	const title = rawBody.title.trim();
	if (title.length > MAX_RENAME_TITLE_LENGTH) {
		return Response.json(
			{ error: `title must be at most ${MAX_RENAME_TITLE_LENGTH} characters` },
			{ status: 400, headers: NO_STORE_HEADERS },
		);
	}
	if (!(await getChat(id))) return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE_HEADERS });
	try {
		const record = await stores.chatStore.renameChat(id, title);
		return Response.json({ title: record.title }, { headers: NO_STORE_HEADERS });
	} catch (err) {
		if (err instanceof Error && err.message.startsWith("Chat not found:")) {
			return Response.json({ error: "Not found" }, { status: 404, headers: NO_STORE_HEADERS });
		}
		throw err;
	}
}

/**
 * DELETE /api/chats/[id]?mode=preserve-graph|delete-nodes — session deletion
 * (wave 6, owner rulings 2026-09-22/23). The mode is REQUIRED and explicit:
 * no default, because the two differ in destructiveness —
 *
 *   preserve-graph  the session record, its jobs, and its extraction
 *                   bookkeeping (coverage/checkpoint rows) die; the graph
 *                   keeps every contribution the session merged.
 *   delete-nodes    "this session never happened": every ledger trace of
 *                   the session goes too — provenance, link lines,
 *                   events, mappings — and orphaned nodes die entirely
 *                   (shared nodes survive automatically, their other
 *                   sessions' content intact).
 *
 * Gates are the server orchestration's (server/chats.ts deleteChatSession):
 * 409 while a turn or background job is running, 503 while the session's
 * extraction is winding down after its abort — both retryable. The
 * response carries what was removed plus the new graphRevision (the
 * version stamp the UI polls to refetch clusters/layout).
 */
async function DELETEHandler(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!isValidChatId(id)) return invalidChatIdResponse();
	const mode = new URL(req.url).searchParams.get("mode");
	if (mode !== "preserve-graph" && mode !== "delete-nodes") {
		return Response.json(
			{
				error: 'mode is required and must be "preserve-graph" or "delete-nodes"',
				code: "bad_mode",
			},
			{ status: 400, headers: NO_STORE_HEADERS },
		);
	}
	const outcome = await deleteChatSession(id, mode as ChatDeleteMode);
	if (!outcome.ok) {
		return Response.json(
			{
				error: outcome.error,
				code: outcome.code,
				...("jobIds" in outcome ? { jobIds: outcome.jobIds } : {}),
			},
			{ status: outcome.status, headers: NO_STORE_HEADERS },
		);
	}
	return Response.json(
		{
			ok: true,
			mode: outcome.mode,
			stats: outcome.stats,
			jobsRemoved: outcome.jobsRemoved,
			graphRevision: outcome.graphRevision,
		},
		{ headers: NO_STORE_HEADERS },
	);
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
export const PUT = ownerScoped(PUTHandler);
export const DELETE = ownerScoped(DELETEHandler);
