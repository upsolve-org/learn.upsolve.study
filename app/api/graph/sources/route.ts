import { deleteSources, readOrganizationAction, sourceDirectory, SourceDeletionError, SourceOrganizationInputError, ownerScoped } from "@/src/server";
import { emit } from "@/src/core";

export const dynamic = "force-dynamic";

const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function GETHandler(_request?: Request) {
	try { return Response.json(await sourceDirectory.read(), { headers: SECURITY_HEADERS }); }
	catch { return Response.json({ error: "Could not read source organization." }, { status: 500, headers: SECURITY_HEADERS }); }
}

async function DELETEHandler(request: Request) {
	let raw: unknown;
	try {
		raw = await readOrganizationAction(request);
	} catch (error) {
		if (error instanceof SourceOrganizationInputError) {
			return Response.json({ error: error.message }, { status: 400, headers: SECURITY_HEADERS });
		}
		return Response.json({ error: "Could not read source deletion request." }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!isPlainObject(raw)) {
		return Response.json({ error: "Invalid source deletion request." }, { status: 400, headers: SECURITY_HEADERS });
	}
	try { return Response.json(await deleteSources(raw), { headers: SECURITY_HEADERS }); }
	catch (error) {
		if (error instanceof SourceDeletionError) return Response.json({ error: error.message, code: error.code }, { status: error.status, headers: SECURITY_HEADERS });
		if (error instanceof SourceOrganizationInputError) return Response.json({ error: error.message }, { status: 400, headers: SECURITY_HEADERS });
		return Response.json({ error: "Could not finish source deletion. Some entries may already have been removed; refresh or retry." }, { status: 500, headers: SECURITY_HEADERS });
	} finally {
		emit("sources-changed", {}); emit("chats-changed", {}); emit("activity-changed", {});
	}
}

async function POSTHandler(request: Request) {
	let raw: unknown;
	try {
		raw = await readOrganizationAction(request);
	} catch (error) {
		const input = error instanceof SourceOrganizationInputError;
		return Response.json({ error: input ? error.message : "Could not save source organization." }, { status: input ? 400 : 500, headers: SECURITY_HEADERS });
	}
	if (!isPlainObject(raw)) {
		return Response.json({ error: "Invalid source organization action." }, { status: 400, headers: SECURITY_HEADERS });
	}
	try { return Response.json(await sourceDirectory.change(raw), { headers: SECURITY_HEADERS }); }
	catch (error) {
		const input = error instanceof SourceOrganizationInputError;
		return Response.json({ error: input ? error.message : "Could not save source organization." }, { status: input ? 400 : 500, headers: SECURITY_HEADERS });
	}
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
export const DELETE = ownerScoped(DELETEHandler);
export const POST = ownerScoped(POSTHandler);
