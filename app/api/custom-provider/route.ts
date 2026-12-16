/** PR #62's single custom endpoint: discover/manual connect, offline pins,
 * and disconnect. Host boundaries and mutations live behind the server barrel. */
import { customProviderGet, customProviderMutation, operatorOnly, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

function applySecurityHeaders(response: Response): Response {
	if (!response.headers.has("X-Content-Type-Options")) {
		response.headers.set("X-Content-Type-Options", "nosniff");
	}
	if (!response.headers.has("Cache-Control")) {
		response.headers.set("Cache-Control", "no-store");
	}
	return response;
}

const guardedMutation = operatorOnly(customProviderMutation);

async function mutate(request: Request): Promise<Response> {
	return applySecurityHeaders(await guardedMutation(request));
}

// Tenancy: the body runs inside the caller's owner scope.
// GET stays learner-readable (it exposes the hostedDefault catalog entry);
// every mutation is an operator capability in hosted mode.
export const GET = ownerScoped(customProviderGet);
export const POST = mutate;
export const PATCH = mutate;
export const DELETE = mutate;
