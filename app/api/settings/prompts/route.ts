/**
 * GET /api/settings/prompts — the system-prompt segment view
 * (settings-storage wave, 2026-09-19): the effective prompt segments for
 * Teacher, Prober and Practice, derived from SOURCE at runtime (src/agent/prompts — the
 * list adapts when the code ships/renames/removes fragments), each with
 * its source text, override text (if a file exists), and effective switch
 * state (settings record's agent.prompts map AND file presence).
 *
 *   GET → 200 {prober: SegmentInfo[], teacher: SegmentInfo[], practice: SegmentInfo[]}
 *   SegmentInfo = {path, sourceText, overrideText, enabled, shared}
 *
 * Shared usage is discoverable by path membership in these lists. The
 * shared base appears in Teacher and Prober, NOT Practice; Practice has
 * its own base and a subset of shared fragments. Writes: the switches go
 * through PUT /api/settings/agent; the TEXT goes through
 * PUT/DELETE /api/settings/prompts/[...segment].
 */

import { effectivePromptSegments, ownerScoped, readPromptOverridesMap, stores } from "@/src/server";

export const dynamic = "force-dynamic";

const RESPONSE_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

async function GETHandler(_request?: Request) {
	const [record, overrides] = await Promise.all([
		stores.settingsStore.readSettings(),
		readPromptOverridesMap(),
	]);
	const switches = record?.agent?.prompts ?? {};
	return Response.json(
		{
			prober: effectivePromptSegments("prober", switches, overrides),
			teacher: effectivePromptSegments("teacher", switches, overrides),
			practice: effectivePromptSegments("practice", switches, overrides),
		},
		{ headers: RESPONSE_HEADERS },
	);
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
