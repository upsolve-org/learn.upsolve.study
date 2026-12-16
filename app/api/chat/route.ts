import { handleChatRequest, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

async function POSTHandler(req: Request): Promise<Response> {
	return handleChatRequest(req);
}

// Tenancy: the body runs inside the caller's owner scope.
export const POST = ownerScoped(POSTHandler);
