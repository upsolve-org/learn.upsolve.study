/**
 * PUT/DELETE /api/settings/prompts/[...segment] — the override TEXT for
 * one prompt segment (settings-storage wave, 2026-09-19).
 *
 *   PUT    body {text} → writes data/prompts/<segment path mirror>. 200.
 *          The segment must be a CURRENT source segment (allSegmentPaths
 *          — derived from src/agent/prompts at runtime): overriding a
 *          segment that doesn't compose is a typo or a vanished fragment,
 *          a 400, never a silent orphan.
 *   DELETE → removes the override file (idempotent) AND clears the
 *          record's switch for that segment in the same operation
 *          (contract fix, interlude 2026-09-26 — overrules the 2026-09-19
 *          "switch survives a delete/re-write cycle" note). The old
 *          behavior orphaned the on-switch: the write validation then
 *          400'd every agent-section write while the UI's disabled toggle
 *          couldn't reach the OFF escape hatch — a user stuck unable to
 *          write settings. Delete clears the switch so the route and the
 *          record agree BY CONSTRUCTION; the write path additionally heals
 *          any orphan that still arises (disk-level wipes outside the
 *          app's control) — see [section]/route.ts. Order here: clear the
 *          switch first, then unlink — a crash between the two leaves
 *          "off + file", a valid state, never an orphan.
 *
 * The ON/OFF switch itself lives in the record's agent.prompts map
 * (PUT /api/settings/agent) — file presence alone is never the override.
 */

import {
	allSegmentPaths,
	effectiveSettings,
	invalidateCachedSettings,
	isValidSegmentPath,
	ownerScoped,
	stores,
	writeStoredSettings,
} from "@/src/server";

export const dynamic = "force-dynamic";

const RESPONSE_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

/** Re-join the catch-all segments into the mirror-layout path; null when
 *  the shape is invalid (traversal, wrong layout — the store re-guards). */
function segmentPathFrom(segments: string[]): string | null {
	const joined = segments.map(decodeURIComponent).join("/");
	return isValidSegmentPath(joined) ? joined : null;
}

async function PUTHandler(request: Request, ctx: { params: Promise<{ segment: string[] }> }) {
	const { segment } = await ctx.params;
	const path = segmentPathFrom(segment);
	if (!path) return Response.json({ error: "invalid segment path" }, { status: 400, headers: RESPONSE_HEADERS });
	const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
	if (!body || typeof body.text !== "string") {
		return Response.json({ error: "body must be {text: string}" }, { status: 400, headers: RESPONSE_HEADERS });
	}
	if (!new Set(allSegmentPaths()).has(path)) {
		return Response.json(
			{ error: `"${path}" is not a current source segment`, supported: allSegmentPaths() },
			{ status: 400, headers: RESPONSE_HEADERS },
		);
	}
	await stores.promptOverrides.writeOverride(path, body.text);
	return Response.json({ path, text: body.text }, { headers: RESPONSE_HEADERS });
}

async function DELETEHandler(_request: Request, ctx: { params: Promise<{ segment: string[] }> }) {
	const { segment } = await ctx.params;
	const path = segmentPathFrom(segment);
	if (!path) return Response.json({ error: "invalid segment path" }, { status: 400, headers: RESPONSE_HEADERS });
	// Clear the record's switch FIRST (crash between the two leaves "off +
	// file" — valid — never an orphaned ON), then unlink the file.
	const record = await stores.settingsStore.readSettings();
	const hadSwitch = record?.agent?.prompts?.[path] === true;
	if (record && record.agent?.prompts?.[path] !== undefined) {
		const prompts = { ...record.agent.prompts };
		delete prompts[path];
		await writeStoredSettings({ ...record, agent: { ...record.agent, prompts } });
		// The record changed — drop the per-owner snapshot the sync seams read and refresh.
		invalidateCachedSettings();
		await effectiveSettings();
	}
	await stores.promptOverrides.deleteOverride(path);
	// switchCleared tells the caller their on-switch went off WITH the file
	// (additive; the GET view derives the same truth from record+file).
	return Response.json({ path, deleted: true, switchCleared: hadSwitch }, { headers: RESPONSE_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const PUT = ownerScoped(PUTHandler);
export const DELETE = ownerScoped(DELETEHandler);
