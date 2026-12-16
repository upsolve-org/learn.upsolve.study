/**
 * GET /api/search — the search engines' status (search wave, 2026-09-20):
 * the honest availability signal the settings UI explains from (the
 * gray-out affordance) and any client surface can read.
 *
 * { available, engine, reason } — never a key, never a secret: `engine` is
 * the ACTIVE engine when live (auto-detection or the explicit pin), and
 * `reason` is the one-line state explanation (missing search API key or
 * pinned-engine-key-missing case).
 */

import { effectiveSettings, MAX_SEARCH_QUERY_LENGTH, ownerScoped, searchStatus } from "@/src/server";

export const dynamic = "force-dynamic";

const RESPONSE_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function badRequest(error: string): Response {
	return Response.json({ error }, { status: 400, headers: RESPONSE_HEADERS });
}

async function GETHandler(request?: Request) {
	if (request) {
		let url: URL;
		try {
			url = new URL(request.url);
		} catch {
			return badRequest("Invalid request URL");
		}
		for (const q of url.searchParams.getAll("q")) {
			if (q.includes("\0")) {
				return badRequest("Query must not contain null bytes");
			}
			if (q.length > MAX_SEARCH_QUERY_LENGTH) {
				return badRequest(`Query must be at most ${MAX_SEARCH_QUERY_LENGTH} characters`);
			}
		}
	}
	await effectiveSettings();
	return Response.json(searchStatus(), { headers: RESPONSE_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
