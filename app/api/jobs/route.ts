import { isTurnRunning, listJobs, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

/**
 * Job status endpoint (contracts.ts "THE ASYNC PROTOCOL" §4): the chat
 * view's jobs fetch lands here — once on mount, per jobs-changed
 * announcement (the store emits post-write, debounced client-side), and
 * on channel resync (push-architecture S4, 2026-10-02 — the old interval
 * poll is retired). It drives the dispatch cards, the sub-agents panel,
 * and the re-sync when a job settles. `turnInFlight` rides along for the
 * settle logic's idle check.
 */
async function GETHandler(req: Request) {
	const chatId = new URL(req.url).searchParams.get("chatId");
	if (!chatId) {
		return Response.json(
			{ error: "chatId query parameter is required" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}
	if (!CHAT_ID.test(chatId)) {
		return Response.json(
			{ error: "Invalid chatId" },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}
	return Response.json(
		{ jobs: await listJobs(chatId), turnInFlight: isTurnRunning(chatId) },
		{ headers: SECURITY_HEADERS },
	);
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
