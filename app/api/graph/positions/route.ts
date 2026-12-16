/**
 * PUT /api/graph/positions — the live-physics drag commit. The client
 * anneals a drag to rest and sends the new positions; the server
 * sanitizes (finite coords, known ids only), writes the ledger, and if
 * the graph grew mid-drag runs one incremental settle to absorb the new
 * nodes with the client's arrangement as anchors. See
 * src/server/commit-positions.ts.
 *
 *   PUT → 200 {positions: {...}} with whatever survived sanitizing
 *         (empty object = nothing written).
 */
import { commitPositions, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
	return Response.json({ positions: await commitPositions(body) }, { headers: SECURITY_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const PUT = ownerScoped(PUTHandler);
