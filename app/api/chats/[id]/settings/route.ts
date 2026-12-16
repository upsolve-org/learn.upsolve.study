import {
	clampChatLevel,
	effectiveSettings,
	getChat,
	parseSettingsBody,
	stores,
	validateChatSettings,
	ownerScoped,
} from "@/src/server";

/**
 * The per-chat model control (model-control wave): replace-whole settings —
 * the picker sends the complete desired object ({} clears all overrides).
 * PER-SESSION MODELS (owner, 2026-09-28): this route is THE in-session
 * writer — the composer's control binds the session's own record; the
 * strong slot is only the birth default and never reaches an existing
 * session again.
 * Validation is the catalog gate (src/server/model-catalog.ts): unknown
 * provider/model is a 400. Thinking levels never reject (owner,
 * interlude 2026-09-22): a pinned level clamps to the named model's
 * nearest supported and the clamped value is stored. Effective next turn
 * by construction (agents are stateless per turn).
 *
 * The body parsing itself is shared with the draft route
 * (src/server/settings-body.ts, default-settings wave 2026-09-18).
 */
export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function PUTHandler(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!(await getChat(id))) {
		return Response.json({ error: "Not found" }, { status: 404, headers: SECURITY_HEADERS });
	}

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!isPlainObject(body)) {
		return Response.json({ error: "Invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS });
	}
	const parsed = parseSettingsBody(body);
	if (!parsed.ok) {
		return Response.json({ error: parsed.error }, { status: 400, headers: SECURITY_HEADERS });
	}

	const verdict = validateChatSettings(parsed.settings);
	if (!verdict.ok) {
		return Response.json(
			{ error: verdict.error, supported: verdict.supported },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}

	// Replace-whole persists the validated, level-clamped object — no
	// merges, so a stale client can never resurrect a cleared override.
	// Clamp-on-write (owner, interlude 2026-09-22): a pinned thinking
	// level never rejects — it clamps to the named model's nearest
	// supported (body model, else the record's strong slot).
	const settings = clampChatLevel(parsed.settings, (await effectiveSettings()).models.strong);
	await stores.chatStore.saveSettings(id, settings);
	return Response.json({ settings }, { headers: SECURITY_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const PUT = ownerScoped(PUTHandler);
