import { isOperator } from "@/src/core";
import { currentAccountEmail, getSessionUser, pendingSignups } from "@/src/server";

export const dynamic = "force-dynamic";

/** Is the signed-in account the operator? Drives the sidebar entry only; the
 *  page and the actions re-check independently. */
export async function GET(request?: Request) {
	const email = request ? (await getSessionUser(request.headers))?.email : await currentAccountEmail();
	const operator = isOperator(email);
	const body = operator
		? { operator: true, pendingCount: pendingSignups().length }
		: { operator: false };
	return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}