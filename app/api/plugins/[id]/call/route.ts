import { hostedMode } from "@/src/core";
import { currentOwnerId, pluginTransport, ownerScoped } from "@/src/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function POSTHandler(request: Request, context: { params: Promise<{ id: string }> }) {
	if (hostedMode() && !currentOwnerId()) {
		return Response.json(
			{ error: "Sign in with an admitted account." },
			{ status: 401, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } },
		);
	}
	return pluginTransport.call((await context.params).id, request);
}

// Tenancy: the body runs inside the caller's owner scope.
export const POST = ownerScoped(POSTHandler);
