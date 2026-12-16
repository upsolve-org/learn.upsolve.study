/**
 * Side questions (inline clarification threads, owner design 2026-11-02).
 *
 * GET  → { threads, answering }: the session's side threads plus, for each
 *        thread whose answer is still running, the text streamed so far.
 * POST → ask: { threadId, text, quotes? } (follow-up), { anchor, text,
 *        quotes? } (first question at a teacher-prose block), or
 *        { threadId, retry: true } (re-answer a failed last answer).
 *        Streams NDJSON (src/server/side-chat.ts documents the wire);
 *        refusals are ordinary JSON errors (400/404/409/503).
 *
 * Thin wrapper over the server barrel (the import law); tests drive
 * createSideChatService directly.
 */
import { parseSideAskInput, SideChatInputError } from "@/src/core";
import { sideChats, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SIDE_ASK_BODY_BYTES = 2 * 1024 * 1024;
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

async function GETHandler(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	const listed = await sideChats.list(id);
	if (!listed) return Response.json({ error: "Unknown chat" }, { status: 404, headers: SECURITY_HEADERS });
	return Response.json(listed, { headers: SECURITY_HEADERS });
}

async function POSTHandler(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Invalid chat id" }, { status: 400, headers: SECURITY_HEADERS });
	}
	const parsedBody = await readBoundedJsonObject(request, MAX_SIDE_ASK_BODY_BYTES);
	if (!parsedBody.ok) return parsedBody.response;
	let input;
	try {
		input = parseSideAskInput(parsedBody.body);
	} catch (err) {
		if (err instanceof SideChatInputError) {
			return Response.json({ error: err.message }, { status: 400, headers: SECURITY_HEADERS });
		}
		throw err;
	}
	return hardenSideResponse(await sideChats.ask(id, input), request.signal);
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
export const POST = ownerScoped(POSTHandler);
