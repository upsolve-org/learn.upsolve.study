/**
 * GET/PUT /api/graph/render-settings — server persistence for the graph
 * view's rendering controls (node/edge/arrow/label sizes, the label-zoom
 * threshold, the cluster-labels toggle). The file lives at
 * data/render-settings.json (config.RENDER_SETTINGS_FILE).
 *
 *   GET → 200 {settings} once saved, 200 null on first boot (client keeps
 *         in-memory defaults until the user changes something).
 *   PUT → 200 {settings} (the sanitized copy actually persisted — the
 *         client may echo it to stay honest with clamped values).
 *
 * Every body is passed through sanitizeRenderSettings (src/core) before
 * touching disk: garbage clamps or falls back to defaults, never throws.
 */
import { readRenderSettings, writeRenderSettings, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function GETHandler(_request?: Request) {
	return Response.json(readRenderSettings(), { headers: SECURITY_HEADERS });
}

async function PUTHandler(request: Request) {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!isPlainObject(body)) {
		return Response.json({ error: "Request body must be a JSON object" }, { status: 400, headers: SECURITY_HEADERS });
	}
	return Response.json(writeRenderSettings(body), { headers: SECURITY_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
export const PUT = ownerScoped(PUTHandler);
