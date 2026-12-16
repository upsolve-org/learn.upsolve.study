import { deleteGraphNode, ownerScoped } from "@/src/server";

/**
 * DELETE /api/graph/nodes/[id] — single-node deletion, FULL DEATH (owner
 * ruling 2026-09-23: the user pointing at the node is intent — references
 * from other sessions do not preserve it). The node's every line, every
 * edge touching it, every quiz/observation event naming it, its mapping
 * lines, and its position die in one atomic ledger rewrite
 * (core/graph-deletion.ts deleteNodeTraces); derived data (birth
 * partition, clusters) self-heals on read.
 *
 * Guards (server/graph.ts deleteGraphNode): 409 while ANY extraction run
 * is registered — a mid-flight run holds pre-deletion findings and could
 * re-reference the dying node; the run is never aborted (its spend belongs
 * to another session), the UI retries once the dock drains. No turn/jobs
 * gates: they never write the graph ledgers, and this orchestration is
 * synchronous end to end — nothing interleaves. The response carries what
 * was removed plus the new graphRevision (the refetch signal).
 */
export const dynamic = "force-dynamic";

const MAX_NODE_ID_LENGTH = 256;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isValidNodeId(id: string): boolean {
	if (id.length === 0 || id.length > MAX_NODE_ID_LENGTH) return false;
	if (id.trim().length === 0 || id === "." || id === "..") return false;
	for (const ch of id) {
		const code = ch.charCodeAt(0);
		if (code <= 0x1f || code === 0x7f || ch === "/" || ch === "\\") return false;
	}
	return true;
}

async function DELETEHandler(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!isValidNodeId(id)) {
		return Response.json(
			{ error: "Invalid node id", code: "invalid_id" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}
	const outcome = await deleteGraphNode(id);
	if (!outcome.ok) {
		return Response.json(
			{ error: outcome.error, code: outcome.code },
			{ status: outcome.status, headers: SECURITY_HEADERS },
		);
	}
	return Response.json(
		{ stats: outcome.stats, graphRevision: outcome.graphRevision },
		{ headers: SECURITY_HEADERS },
	);
}

// Tenancy: the body runs inside the caller's owner scope.
export const DELETE = ownerScoped(DELETEHandler);
