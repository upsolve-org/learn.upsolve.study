/**
 * THE NOTIFICATION CHANNEL ROUTE (push-architecture slice 1, 2026-10-02):
 * one SSE connection per open window over the core event bus — the
 * endpoint every future consumer (chat view, sidebar, activity dock)
 * subscribes to as the polls retire. The response plumbing lives in the
 * server seam (events-stream.ts); the framework route stays a thin
 * wrapper (the import law; tests drive the seam directly).
 */
import { eventsResponse, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

function GETHandler(request?: Request): Response {
	const response = eventsResponse(request ? { signal: request.signal } : undefined);
	response.headers.set("X-Content-Type-Options", "nosniff");
	response.headers.set("X-Accel-Buffering", "no");
	return response;
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
