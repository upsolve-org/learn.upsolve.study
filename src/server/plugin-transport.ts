import { isPluginHostError, isSafeAssetSegments, isValidPluginId, isValidPluginOperation } from "./plugin-host.ts";
import { apiRequestRefusal } from "./desktop-access.ts";
import { hostedIdentityFromHeaders } from "./auth.ts";
import { isOperatorRequest } from "./request-owner.ts";
import { hostedMode } from "../core/hosted.ts";
import { isOwnerId } from "../core/owner.ts";
import { currentOwnerId, runAsOwner } from "../core/owner-scope.ts";
import type { PluginFrontendContext, PluginInfo } from "../core/plugins.ts";

/** Thin HTTP adapter, separately injectable so its tests never boot plugins. */
export interface PluginTransportHost {
	list(): PluginInfo[];
	conflicts(): { id: string; error: string }[];
	refresh(): Promise<void>;
	setEnabled(id: string, enabled: boolean): Promise<void>;
	call(id: string, operation: string, input: unknown): Promise<unknown>;
	convertDocument(id: string, request: Request): ReturnType<PluginFrontendContext["documents"]["toMarkdown"]>;
	asset(id: string, segments: string[]): { bytes: Uint8Array; contentType: string };
}
class InputError extends Error {}
const SECURITY_HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
} as const;
const BLOCKED_ASSET_MIME_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: SECURITY_HEADERS });
function assertPluginId(id: string): void {
	if (!isValidPluginId(id)) throw new InputError("Invalid plugin id");
}
function assertOperation(operation: unknown): string {
	if (typeof operation !== "string" || !operation.trim()) throw new InputError("operation must be a nonempty string");
	if (!isValidPluginOperation(operation)) throw new InputError("Invalid plugin operation id");
	return operation;
}
function assertAssetSegments(segments: string[]): void {
	if (!isSafeAssetSegments(segments)) throw new InputError("Invalid plugin asset path");
}
function safeAssetContentType(raw: string): string {
	if (typeof raw !== "string" || raw.includes("\r") || raw.includes("\n") || raw.includes("\0")) {
		return "application/octet-stream";
	}
	const essence = raw.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!essence || BLOCKED_ASSET_MIME_TYPES.has(essence)) return "application/octet-stream";
	return raw;
}
function hardenRefusal(response: Response): Response {
	const headers = new Headers(response.headers);
	if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-store");
	headers.set("X-Content-Type-Options", "nosniff");
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
async function objectBody(request: Request): Promise<Record<string, unknown>> {
	let body: unknown;
	try { body = await request.json(); } catch { throw new InputError("Expected a JSON object"); }
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("Expected a JSON object");
	return body as Record<string, unknown>;
}
export function createPluginTransport(deps: { getHost(): Promise<PluginTransportHost>; directory: string }) {
	const guarded = async (handle: () => Promise<Response>) => {
		try { return await handle(); }
		catch (error) {
			if (error instanceof InputError) return json({ error: error.message }, 400);
			if (isPluginHostError(error)) return json({ error: error.message }, error.status);
			const message = !hostedMode() && error instanceof Error ? error.message : "Plugin request failed";
			return json({ error: message }, 500);
		}
	};
	const catalog = (host: PluginTransportHost, request?: Request) => {
		if (hostedMode() && !isOperatorRequest(request)) {
			const plugins = host.list().map((plugin) => (
				plugin.error === undefined ? plugin : { ...plugin, error: "Plugin unavailable." }
			));
			return { plugins, directory: "", conflicts: [] as { id: string; error: string }[] };
		}
		return { plugins: host.list(), directory: deps.directory, conflicts: host.conflicts() };
	};
	return {
		list: (request?: Request) => guarded(async () => json(catalog(await deps.getHost(), request))),
		refresh: (request: Request) => guarded(async () => {
			const body = await objectBody(request);
			if (body.action !== "refresh") throw new InputError("Expected action: refresh");
			const host = await deps.getHost();
			await host.refresh();
			return json(catalog(host, request));
		}),
		setEnabled: (id: string, request: Request) => guarded(async () => {
			assertPluginId(id);
			const body = await objectBody(request);
			if (typeof body.enabled !== "boolean") throw new InputError("enabled must be a boolean");
			const host = await deps.getHost();
			await host.setEnabled(id, body.enabled);
			return json(catalog(host, request));
		}),
		call: (id: string, request: Request) => guarded(async () => {
			if (hostedMode() && !currentOwnerId()) {
				return json({ error: "Sign in with an admitted account." }, 401);
			}
			assertPluginId(id);
			const body = await objectBody(request);
			const operation = assertOperation(body.operation);
			const host = await deps.getHost();
			return json({ result: (await host.call(id, operation, body.input)) ?? null });
		}),
		convertDocument: (id: string, request: Request) => guarded(async () => {
			if (hostedMode() && !currentOwnerId()) {
				return json({ error: "Sign in with an admitted account." }, 401);
			}
			assertPluginId(id);
			return json(await (await deps.getHost()).convertDocument(id, request));
		}),
		asset: (id: string, segments: string[]) => guarded(async () => {
			assertPluginId(id);
			assertAssetSegments(segments);
			const { bytes, contentType } = (await deps.getHost()).asset(id, segments);
			return new Response(new Uint8Array(bytes), {
				headers: {
					"Content-Type": safeAssetContentType(contentType),
					"Cache-Control": "no-store",
					"X-Content-Type-Options": "nosniff",
				},
			});
		}),
	};
}

/** This one streamed route must avoid Proxy's silently truncated body clone.
 * Preserve the identical mode-aware API policy before ANY params/body/host
 * work, including unsupported methods and framework-style OPTIONS responses. */
export function createPluginDocumentRoute(
	transport: Pick<ReturnType<typeof createPluginTransport>, "convertDocument">,
	identify: (request: Request) => Promise<{ owner: string } | { refusal: Response }> = (request) => hostedIdentityFromHeaders(request.headers),
) {
	// TENANCY: this route bypasses the Proxy, so the client's x-lh-owner
	// header is NOT overwritten here. The owner scope must come from the
	// VERIFIED session, never from that header.
	const verify = async (request: Request): Promise<{ owner: string } | { refusal: Response }> => {
		const error = apiRequestRefusal(request);
		if (error) return { refusal: json({ error }, 403) };
		let result: { owner: string } | { refusal: Response };
		try {
			result = await identify(request);
		} catch {
			return { refusal: json({ error: "Authentication is temporarily unavailable." }, 503) };
		}
		if ("refusal" in result) return { refusal: hardenRefusal(result.refusal) };
		if (hostedMode() && (!result.owner || !isOwnerId(result.owner))) {
			return { refusal: json({ error: "Sign in with an admitted account." }, 403) };
		}
		return result;
	};
	const refusal = async (request: Request) => {
		const result = await verify(request);
		return "refusal" in result ? result.refusal : undefined;
	};
	const unsupported = async (request: Request) => await refusal(request) ?? new Response(null, {
		status: 405,
		headers: { Allow: "OPTIONS, POST", ...SECURITY_HEADERS },
	});
	return {
		async POST(request: Request, context: { params: Promise<{ id: string }> }) {
			const identity = await verify(request);
			if ("refusal" in identity) return identity.refusal;
			const dispatch = async () => transport.convertDocument((await context.params).id, request);
			// Hosted mode off: owner is "" and the desktop path stays unscoped.
			return identity.owner ? runAsOwner(identity.owner, dispatch) : dispatch();
		},
		OPTIONS: async (request: Request) => await refusal(request) ?? new Response(null, {
			status: 204,
			headers: { Allow: "OPTIONS, POST", ...SECURITY_HEADERS },
		}),
		GET: unsupported, HEAD: unsupported, PUT: unsupported, PATCH: unsupported, DELETE: unsupported,
	};
}
