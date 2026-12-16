/**
 * One durable side conversation. GET attaches to its current answer (also
 * after reload); PATCH changes window visibility. Closing never deletes it.
 */
import { parseSideOpenInput, SideChatInputError } from "@/src/core";
import { sideChats, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string; threadId: string }> };

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SIDE_OPEN_BODY_BYTES = 16 * 1024;
const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBoundedJsonObject(
	request: Request,
	limit: number,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
	const advertised = Number(request.headers.get("content-length"));
	if (Number.isFinite(advertised) && advertised > limit) {
		await request.body?.cancel().catch(() => undefined);
		return { ok: false, response: Response.json({ error: "Request body is too large" }, { status: 413, headers: SECURITY_HEADERS }) };
	}
	const reader = request.body?.getReader();
	if (!reader) {
		return { ok: false, response: Response.json({ error: "Invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS }) };
	}
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	let parsed: unknown;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > limit) {
				return { ok: false, response: Response.json({ error: "Request body is too large" }, { status: 413, headers: SECURITY_HEADERS }) };
			}
			text += decoder.decode(value, { stream: true });
		}
		parsed = JSON.parse(text + decoder.decode());
	} catch {
		return { ok: false, response: Response.json({ error: "Invalid JSON body" }, { status: 400, headers: SECURITY_HEADERS }) };
	} finally {
		await reader.cancel().catch(() => undefined);
		try {
			reader.releaseLock();
		} catch {
			/* already released */
		}
	}
	if (!isPlainObject(parsed)) {
		return {
			ok: false,
			response: Response.json({ error: "Request body must be a JSON object" }, { status: 400, headers: SECURITY_HEADERS }),
		};
	}
	return { ok: true, body: parsed };
}

function hardenSideResponse(res: Response, signal?: AbortSignal): Response {
	res.headers.set("X-Content-Type-Options", "nosniff");
	const contentType = res.headers.get("Content-Type") ?? "";
	const isStream = contentType.includes("application/x-ndjson") || contentType.includes("text/event-stream");
	if (!isStream) {
		res.headers.set("Cache-Control", "private, no-store");
		return res;
	}
	if (!res.headers.has("Cache-Control")) {
		res.headers.set("Cache-Control", "no-cache, no-transform");
	}
	res.headers.set("X-Accel-Buffering", "no");
	if (!signal || !res.body) return res;
	const headers = new Headers(res.headers);
	if (signal.aborted) {
		void res.body.cancel().catch(() => undefined);
		const empty = new ReadableStream<Uint8Array>({
			start(controller) {
				try {
					controller.close();
				} catch {
					/* already closed */
				}
			},
		});
		return new Response(empty, { status: res.status, statusText: res.statusText, headers });
	}
	const reader = res.body.getReader();
	let finished = false;
	let onAbort: (() => void) | undefined;
	const cleanup = (cancelSource: boolean) => {
		if (finished) return;
		finished = true;
		if (onAbort) signal.removeEventListener("abort", onAbort);
		if (cancelSource) {
			void reader.cancel().catch(() => undefined).finally(() => {
				try {
					reader.releaseLock();
				} catch {
					/* already released */
				}
			});
		} else {
			try {
				reader.releaseLock();
			} catch {
				/* already released */
			}
		}
	};
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			onAbort = () => {
				if (finished) return;
				cleanup(true);
				if (controller.desiredSize === null) return;
				try {
					controller.close();
				} catch {
					/* already closed */
				}
			};
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
		},
		async pull(controller) {
			if (finished) return;
			try {
				const { done, value } = await reader.read();
				if (finished) return;
				if (done) {
					cleanup(false);
					if (controller.desiredSize !== null) {
						try {
							controller.close();
						} catch {
							/* already closed */
						}
					}
					return;
				}
				if (controller.desiredSize === null) {
					cleanup(true);
					return;
				}
				try {
					controller.enqueue(value);
				} catch {
					cleanup(true);
				}
			} catch {
				cleanup(true);
				if (controller.desiredSize !== null) {
					try {
						controller.close();
					} catch {
						/* already closed */
					}
				}
			}
		},
		cancel() {
			cleanup(true);
		},
	});
	return new Response(stream, { status: res.status, statusText: res.statusText, headers });
}

async function PATCHHandler(request: Request, ctx: Ctx): Promise<Response> {
	const { id, threadId } = await ctx.params;
	if (!ID_RE.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!ID_RE.test(threadId)) {
		return Response.json({ error: "Invalid side thread id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	const parsedBody = await readBoundedJsonObject(request, MAX_SIDE_OPEN_BODY_BYTES);
	if (!parsedBody.ok) return parsedBody.response;
	let open: boolean;
	try {
		open = parseSideOpenInput(parsedBody.body);
	} catch (err) {
		if (err instanceof SideChatInputError) {
			return Response.json({ error: err.message }, { status: 400, headers: SECURITY_HEADERS });
		}
		throw err;
	}
	const result = await sideChats.setOpen(id, threadId, open);
	if (result === "unknown-chat") {
		return Response.json({ error: "Unknown chat" }, { status: 404, headers: SECURITY_HEADERS });
	}
	if (result === "unknown-thread") {
		return Response.json({ error: "Unknown side thread" }, { status: 404, headers: SECURITY_HEADERS });
	}
	return Response.json({ thread: result }, { headers: SECURITY_HEADERS });
}

async function GETHandler(req: Request, ctx: Ctx): Promise<Response> {
	const { id, threadId } = await ctx.params;
	if (!ID_RE.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	if (!ID_RE.test(threadId)) {
		return Response.json({ error: "Invalid side thread id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	return hardenSideResponse(await sideChats.watch(id, threadId), req.signal);
}

// Tenancy: the body runs inside the caller's owner scope.
export const PATCH = ownerScoped(PATCHHandler);
export const GET = ownerScoped(GETHandler);
