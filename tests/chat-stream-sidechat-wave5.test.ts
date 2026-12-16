/**
 * Wave 5 API & stream hardening regression tests:
 *   1. Route `dynamic = "force-dynamic"` audit across chat, stream, side-chats,
 *      side-chats/[threadId], side-chats/[threadId]/stop, and events routes.
 *   2. GET /api/events: request.signal SSE teardown (pre-aborted & mid-stream),
 *      no-arg compatibility, X-Content-Type-Options: nosniff + X-Accel-Buffering: no,
 *      and hosted-mode tenant isolation.
 *   3. POST /api/chat & handleChatRequest: malformed/null/array/primitive bodies
 *      (400), oversized bodies via Content-Length & chunked streaming (413),
 *      chatId format validation, unexpected error sanitization (500 without
 *      leaking internals), and private/no-store + nosniff headers on all paths
 *      (including parallel-question settled SSE terminal).
 *   4. GET /api/chats/[id]/stream: chat [id] validation, 404/idle/live headers,
 *      request.signal view detachment without aborting the turn, and tenancy.
 *   5. Side-chat routes (GET/POST side-chats, GET/PATCH side-chats/[threadId],
 *      POST side-chats/[threadId]/stop): chat [id] & [threadId] validation
 *      (including NUL-byte key smuggling), malformed/oversized body guards,
 *      JSON & NDJSON security headers, signal abort detach, and tenant-scoped
 *      stop isolation.
 *   6. ui-stream.ts (runPiTurn & piTurnResponse): cancel() & AbortSignal
 *      subscriber cleanup (for both runPiTurn and custom PiTurnHandles),
 *      desiredSize/closed controller safety, unserializable event isolation,
 *      and throwing error-mapper fallback.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import type { Agent, AgentEvent } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { PiTurnHandle } from "../src/server/pi/ui-stream.ts";

// Isolate LH_DATA_DIR and LH_AUTH_FILE before any config-loading import.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-chat-stream-sidechat-wave5-"));
const prevDataDir = process.env.LH_DATA_DIR;
const prevAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = tmpRoot;
process.env.LH_AUTH_FILE = path.join(tmpRoot, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");

const chatRoute = await import("../app/api/chat/route.ts");
const streamRoute = await import("../app/api/chats/[id]/stream/route.ts");
const sideChatsRoute = await import("../app/api/chats/[id]/side-chats/route.ts");
const sideChatThreadRoute = await import("../app/api/chats/[id]/side-chats/[threadId]/route.ts");
const sideChatStopRoute = await import("../app/api/chats/[id]/side-chats/[threadId]/stop/route.ts");
const eventsRoute = await import("../app/api/events/route.ts");

const { emit } = await import("../src/core/events.ts");
const { newUserMessage } = await import("../src/core/native-messages.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { piTurnResponse, runPiTurn } = await import("../src/server/pi/ui-stream.ts");
const { OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { configureStores, stores } = await import("../src/server/stores.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { registerTurn, unregisterTurn } = await import("../src/server/turn-runs.ts");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_BACKEND",
	"OPENROUTER_API_KEY",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function enableHosted(): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused-wave5-test";
	process.env.BETTER_AUTH_SECRET = "wave5-test-secret-at-least-32-chars";
	process.env.STORAGE_BACKEND = "fs";
}

function disableHosted(): void {
	delete process.env.HOSTED_MODE;
	delete process.env.DATABASE_URL;
	delete process.env.STORAGE_BACKEND;
}

function busSize(): number {
	return ((globalThis as { __lhEventBus?: Set<unknown> }).__lhEventBus?.size) ?? 0;
}

function decode(chunk: Uint8Array): string {
	return new TextDecoder().decode(chunk);
}

function assertPrivateSecurityHeaders(res: Response, label: string): void {
	assert.equal(res.headers.get("cache-control"), "private, no-store", `${label}: Cache-Control`);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: X-Content-Type-Options`);
}

function assertSseSecurityHeaders(res: Response, label: string): void {
	assert.equal(res.headers.get("content-type"), "text/event-stream", `${label}: Content-Type`);
	assert.equal(res.headers.get("cache-control"), "no-cache, no-transform", `${label}: Cache-Control`);
	assert.equal(res.headers.get("x-accel-buffering"), "no", `${label}: X-Accel-Buffering`);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: X-Content-Type-Options`);
}

function assertNdjsonSecurityHeaders(res: Response, label: string): void {
	assert.equal(res.headers.get("content-type"), "application/x-ndjson; charset=utf-8", `${label}: Content-Type`);
	assert.equal(res.headers.get("cache-control"), "no-cache, no-transform", `${label}: Cache-Control`);
	assert.equal(res.headers.get("x-accel-buffering"), "no", `${label}: X-Accel-Buffering`);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: X-Content-Type-Options`);
}

const BAD_JSON_BODIES = [
	"{not valid json",
	"",
	"null",
	"[]",
	"123",
	'"a string"',
	"true",
	"false",
] as const;

const INVALID_IDS = [
	"",
	" ",
	"../secret",
	"chat.json",
	"foo/bar",
	"foo\\bar",
	"has space",
	"bad\0id",
	"bad\nid",
	"a".repeat(129),
] as const;

const VALID_TEST_IDS = [
	"chat-1",
	"thread_1",
	"12345678-1234-4123-8123-1234567890ab",
	"a".repeat(128),
] as const;

function createControllableAgent() {
	const listeners = new Set<(event: AgentEvent) => void>();
	let resolveRun!: () => void;
	const runGate = new Promise<void>((resolve) => {
		resolveRun = resolve;
	});
	let abortCalls = 0;
	let unsubscribeCalls = 0;

	const agent = {
		state: { messages: [] as unknown[] },
		subscribe(listener: (event: AgentEvent) => void) {
			listeners.add(listener);
			return () => {
				unsubscribeCalls++;
				listeners.delete(listener);
			};
		},
		async continue() {
			await runGate;
			for (const listener of Array.from(listeners)) {
				listener({ type: "agent_end", messages: [] } as AgentEvent);
			}
		},
		abort() {
			abortCalls++;
			resolveRun();
		},
	} as unknown as Agent;

	return {
		agent,
		emitEvent(event: AgentEvent) {
			for (const listener of Array.from(listeners)) listener(event);
		},
		finish() {
			resolveRun();
		},
		get abortCalls() {
			return abortCalls;
		},
		get unsubscribeCalls() {
			return unsubscribeCalls;
		},
	};
}

afterEach(() => {
	mock.restoreAll();
	restoreEnv();
});

after(() => {
	mock.restoreAll();
	restoreEnv();
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	if (prevAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = prevAuthFile;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. Route dynamic export audit ────────────────────────────────────────────

describe("Wave 5 routes export dynamic = 'force-dynamic'", () => {
	it("pins force-dynamic across all 6 audited routes", () => {
		const routes: Array<[string, { dynamic?: string }]> = [
			["api/chat", chatRoute],
			["api/chats/[id]/stream", streamRoute],
			["api/chats/[id]/side-chats", sideChatsRoute],
			["api/chats/[id]/side-chats/[threadId]", sideChatThreadRoute],
			["api/chats/[id]/side-chats/[threadId]/stop", sideChatStopRoute],
			["api/events", eventsRoute],
		];
		for (const [name, mod] of routes) {
			assert.equal(mod.dynamic, "force-dynamic", `${name} must export dynamic = "force-dynamic"`);
		}
	});
});

// ─── 2. GET /api/events SSE teardown & headers ────────────────────────────────

describe("GET /api/events hardening", () => {
	beforeEach(() => {
		disableHosted();
	});

	it("wires request.signal for immediate pre-aborted and mid-stream SSE teardown and sets SSE security headers", async () => {
		const baseline = busSize();

		// Pre-aborted request must never add a bus subscription
		const preAborted = new AbortController();
		preAborted.abort();
		const preRes = eventsRoute.GET(new Request("http://localhost/api/events", { signal: preAborted.signal }));
		assert.equal(preRes.status, 200);
		assertSseSecurityHeaders(preRes, "GET /api/events pre-aborted");
		assert.equal(busSize(), baseline, "pre-aborted request must not leak a bus listener");
		const preReader = preRes.body!.getReader();
		assert.equal((await preReader.read()).done, true);

		// Active request + sibling request: aborting first tears down ONLY the first immediately
		const ac1 = new AbortController();
		const ac2 = new AbortController();
		const res1 = eventsRoute.GET(new Request("http://localhost/api/events", { signal: ac1.signal }));
		const res2 = eventsRoute.GET(new Request("http://localhost/api/events", { signal: ac2.signal }));
		assertSseSecurityHeaders(res1, "GET /api/events live");
		assert.equal(busSize(), baseline + 2);

		const r1 = res1.body!.getReader();
		const r2 = res2.body!.getReader();

		emit("chats-changed", {});
		assert.match(decode((await r1.read()).value!), /event: chats-changed/);
		assert.match(decode((await r2.read()).value!), /event: chats-changed/);

		// Client 1 disconnects -> bus subscription removed synchronously, stream closes cleanly
		ac1.abort();
		assert.equal(busSize(), baseline + 1, "aborting request.signal unsubscribes synchronously");
		assert.equal((await r1.read()).done, true, "aborted SSE stream closes cleanly");

		// Client 2 still receives events
		emit("turn-settled", { chatId: "chat-live" });
		assert.match(decode((await r2.read()).value!), /event: turn-settled/);

		ac2.abort();
		assert.equal(busSize(), baseline);
		assert.equal((await r2.read()).done, true);

		// No-argument direct call remains compatible
		const noArg = eventsRoute.GET();
		assertSseSecurityHeaders(noArg, "GET /api/events no-arg");
		await noArg.body!.cancel();
		assert.equal(busSize(), baseline);
	});

	it("enforces ownerScoped isolation on GET /api/events in hosted mode", async () => {
		enableHosted();
		const acA = new AbortController();
		const acB = new AbortController();
		const resA = eventsRoute.GET(
			new Request("http://localhost/api/events", {
				headers: { [OWNER_HEADER]: OWNER_A },
				signal: acA.signal,
			}),
		);
		const resB = eventsRoute.GET(
			new Request("http://localhost/api/events", {
				headers: { [OWNER_HEADER]: OWNER_B },
				signal: acB.signal,
			}),
		);
		const readerA = resA.body!.getReader();
		const readerB = resB.body!.getReader();

		runAsOwner(OWNER_A, () => emit("chats-changed", {}));
		runAsOwner(OWNER_B, () => emit("turn-started", { chatId: "b-chat" }));

		assert.match(decode((await readerA.read()).value!), /event: chats-changed/);
		const frameB = decode((await readerB.read()).value!);
		assert.match(frameB, /event: turn-started/);
		assert.equal(frameB.includes("chats-changed"), false, "owner B must not receive owner A events");

		acA.abort();
		acB.abort();
	});
});

// ─── 3. POST /api/chat & handleChatRequest hardening ──────────────────────────

describe("POST /api/chat and handleChatRequest hardening", () => {
	beforeEach(() => {
		disableHosted();
		process.env.OPENROUTER_API_KEY = "wave5-test-key";
	});

	it("rejects malformed, null, array, and primitive JSON bodies with 400 and security headers", async () => {
		for (const raw of BAD_JSON_BODIES) {
			const res = await chatRoute.POST(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(res.status, 400, `body=${raw}`);
			assertPrivateSecurityHeaders(res, `POST /api/chat bad body=${raw}`);
			const data = (await res.json()) as { error?: string };
			assert.ok(typeof data.error === "string" && data.error.length > 0);
		}

		// Missing body altogether -> 400 with security headers
		const missingBody = await chatRoute.POST(new Request("http://localhost/api/chat", { method: "POST" }));
		assert.equal(missingBody.status, 400);
		assertPrivateSecurityHeaders(missingBody, "POST /api/chat missing body");
	});

	it("rejects oversized JSON bodies with 413 (both Content-Length fast-path and chunked stream)", async () => {
		// 1. Advertised Content-Length > 26 MiB
		const declaredHuge = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": String(27 * 1024 * 1024),
				},
				body: "{}",
			}),
		);
		assert.equal(declaredHuge.status, 413);
		assertPrivateSecurityHeaders(declaredHuge, "POST /api/chat Content-Length > limit");

		// 2. Chunked stream exceeding 26 MiB without Content-Length header
		const oneMiB = new Uint8Array(1024 * 1024);
		oneMiB.fill(0x20);
		let pulls = 0;
		let cancelled = false;
		const hugeStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls === 0) {
					pulls++;
					controller.enqueue(new TextEncoder().encode('{"chatId":"chat-1","input":{"type":"text","text":"'));
					return;
				}
				if (pulls <= 28) {
					pulls++;
					controller.enqueue(oneMiB);
					return;
				}
				controller.close();
			},
			cancel() {
				cancelled = true;
			},
		});
		const streamedHuge = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: hugeStream,
				duplex: "half",
			} as RequestInit),
		);
		assert.equal(streamedHuge.status, 413);
		assertPrivateSecurityHeaders(streamedHuge, "POST /api/chat streamed > limit");
		assert.equal(cancelled, true, "oversized body stream must be cancelled early");
		assert.ok(pulls <= 28, "reader stops immediately once byte cap is crossed");
	});

	it("validates chatId format (400 on invalid, 404 on valid unknown) and sanitizes unexpected store failures", async () => {
		for (const badId of [...INVALID_IDS, 123, null, undefined, { id: "chat-1" }]) {
			const res = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: badId, input: { type: "text", text: "hello" } }),
				}),
			);
			assert.equal(res.status, 400, `chatId=${JSON.stringify(badId)}`);
			assertPrivateSecurityHeaders(res, `POST /api/chat invalid chatId`);
		}

		for (const validId of VALID_TEST_IDS) {
			const res = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: validId, input: { type: "text", text: "hello" } }),
				}),
			);
			assert.equal(res.status, 404, `unknown valid chatId=${validId}`);
			assertPrivateSecurityHeaders(res, `POST /api/chat unknown chatId=${validId}`);
		}

		// Unexpected internal store error must return sanitized 500 with security headers
		mock.method(console, "error", () => {});
		const restore = configureStores({
			chatStore: {
				...stores.chatStore,
				getChat: () => {
					throw new Error("ECONNREFUSED postgres://secret:pass@10.0.0.5:5432/prod");
				},
			},
		});
		try {
			const failed = await handleChatRequest(
				new Request("http://localhost/api/chat", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: "chat-1", input: { type: "text", text: "hello" } }),
				}),
			);
			assert.equal(failed.status, 500);
			assertPrivateSecurityHeaders(failed, "POST /api/chat internal store throw");
			const payload = (await failed.json()) as { error: string };
			assert.equal(payload.error, "Failed to process chat request");
			assert.equal(payload.error.includes("postgres://"), false);
			assert.equal(payload.error.includes("secret"), false);
		} finally {
			restore();
		}
	});

	it("attaches security headers on success ack, 409 conflict, 503 BYOK refusal, and parallel-question settled SSE", async () => {
		// Unconfigured chat -> 503 with headers
		const bare = await stores.chatStore.createChat("Wave 5 bare");
		const unconfigured = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: bare.id, input: { type: "text", text: "hi" } }),
			}),
		);
		assert.equal(unconfigured.status, 503);
		assertPrivateSecurityHeaders(unconfigured, "POST /api/chat 503");

		// Configured chat with two dangling questions -> answering first returns settled SSE with nosniff + X-Accel-Buffering
		const chat = await stores.chatStore.createChat("Wave 5 configured");
		await stores.chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		const ask1 = fauxToolCall("ask_user_question", { question: "Q1?" }, { id: "call-1" });
		const ask2 = fauxToolCall("ask_user_question", { question: "Q2?" }, { id: "call-2" });
		await stores.chatStore.saveMessages(chat.id, [
			newUserMessage("start"),
			{ ...fauxAssistantMessage([ask1, ask2], { stopReason: "toolUse" }), id: "m_assistant_1" },
		]);

		const deferredRes = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					chatId: chat.id,
					input: {
						type: "answer",
						toolCallId: "call-1",
						answer: { kind: "ask", questionText: "Q1?", dontKnow: false, answers: [], text: "A1", answeredAt: new Date().toISOString() },
					},
				}),
			}),
		);
		assert.equal(deferredRes.status, 200);
		assertSseSecurityHeaders(deferredRes, "POST /api/chat parallel-question settled SSE");
		assert.match(await deferredRes.text(), /turn-settled/);

		// Normal turn ack + 409 conflict carry private, no-store + nosniff
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const faux = createFauxCore({});
		faux.setResponses([
			async () => {
				await gate;
				return fauxAssistantMessage([fauxText("Wave 5 reply")]);
			},
		]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const chat2 = await stores.chatStore.createChat("Wave 5 turn");
		await stores.chatStore.saveSettings(chat2.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });

		const ack = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: chat2.id, input: { type: "text", text: "go" } }),
			}),
			(opts) => createTeacherAgent(undefined, { engine, messages: opts.messages }),
		);
		assert.equal(ack.status, 200);
		assertPrivateSecurityHeaders(ack, "POST /api/chat 200 ack");

		const conflict = await handleChatRequest(
			new Request("http://localhost/api/chat", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: chat2.id, input: { type: "text", text: "again" } }),
			}),
			(opts) => createTeacherAgent(undefined, { engine, messages: opts.messages }),
		);
		assert.equal(conflict.status, 409);
		assertPrivateSecurityHeaders(conflict, "POST /api/chat 409 conflict");

		release();
		const liveRes = await streamRoute.GET(new Request(`http://localhost/api/chats/${chat2.id}/stream`), {
			params: Promise.resolve({ id: chat2.id }),
		});
		assertSseSecurityHeaders(liveRes, "GET /api/chats/[id]/stream live");
		assert.match(await liveRes.text(), /Wave 5 reply/);
	});
});

// ─── 4. GET /api/chats/[id]/stream hardening ──────────────────────────────────

describe("GET /api/chats/[id]/stream hardening", () => {
	beforeEach(() => {
		disableHosted();
	});

	it("validates chat [id], sets security headers on 400/404/settled/live, and detaches on req.signal without aborting turn", async () => {
		for (const badId of INVALID_IDS) {
			const res = await streamRoute.GET(new Request("http://localhost/api/chats/x/stream"), {
				params: Promise.resolve({ id: badId }),
			});
			assert.equal(res.status, 400, `stream badId=${JSON.stringify(badId)}`);
			assertPrivateSecurityHeaders(res, `stream badId`);
		}

		for (const validId of VALID_TEST_IDS) {
			const res = await streamRoute.GET(new Request(`http://localhost/api/chats/${validId}/stream`), {
				params: Promise.resolve({ id: validId }),
			});
			assert.equal(res.status, 404, `stream unknown validId=${validId}`);
			assertPrivateSecurityHeaders(res, `stream unknown validId`);
		}

		// Idle chat -> settled SSE terminal with nosniff + X-Accel-Buffering
		const chat = await stores.chatStore.createChat("Wave 5 stream test");
		const idleRes = await streamRoute.GET(new Request(`http://localhost/api/chats/${chat.id}/stream`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(idleRes.status, 200);
		assertSseSecurityHeaders(idleRes, "GET stream idle settled");
		assert.equal(await idleRes.text(), 'data: {"type":"turn-settled"}\n\ndata: [DONE]\n\n');

		// Live turn -> aborting client req.signal detaches that view without aborting the turn
		const ctl = createControllableAgent();
		let finished = false;
		const handle = runPiTurn({
			agent: ctl.agent,
			onFinish() {
				finished = true;
			},
		});
		beginTurn(chat.id);
		registerTurn(chat.id, handle);
		try {
			const ac = new AbortController();
			const view1 = await streamRoute.GET(
				new Request(`http://localhost/api/chats/${chat.id}/stream`, { signal: ac.signal }),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			const view2 = await streamRoute.GET(new Request(`http://localhost/api/chats/${chat.id}/stream`), {
				params: Promise.resolve({ id: chat.id }),
			});
			assertSseSecurityHeaders(view1, "GET stream live view1");
			assertSseSecurityHeaders(view2, "GET stream live view2");

			const r1 = view1.body!.getReader();
			ctl.emitEvent({ type: "agent_start" });
			assert.match(decode((await r1.read()).value!), /agent_start/);

			// Client 1 disconnects via AbortSignal: stream closes, turn keeps running!
			ac.abort();
			assert.equal((await r1.read()).done, true, "view1 closes cleanly on req.signal abort");
			assert.equal(ctl.abortCalls, 0, "view abort must NEVER abort the running turn");

			// Turn settles cleanly and view2 receives full stream + [DONE]
			ctl.finish();
			const body2 = await view2.text();
			assert.match(body2, /agent_start/);
			assert.ok(body2.endsWith("data: [DONE]\n\n"));
			assert.equal(finished, true);
		} finally {
			endTurn(chat.id);
			unregisterTurn(chat.id);
		}

		// Hosted-mode owner isolation
		enableHosted();
		const chatA = await runAsOwner(OWNER_A, () => stores.chatStore.createChat("Alice stream chat"));
		const bobRes = await streamRoute.GET(
			new Request(`http://localhost/api/chats/${chatA.id}/stream`, {
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
			{ params: Promise.resolve({ id: chatA.id }) },
		);
		assert.equal(bobRes.status, 404);
		assertPrivateSecurityHeaders(bobRes, "GET stream cross-tenant");
	});
});

// ─── 5. Side-chat routes hardening ────────────────────────────────────────────

describe("Side-chat routes hardening", () => {
	beforeEach(() => {
		disableHosted();
	});

	it("validates chat [id] and [threadId] across GET/POST side-chats, GET/PATCH [threadId], and POST stop", async () => {
		for (const badId of INVALID_IDS) {
			const gList = await sideChatsRoute.GET(new Request("http://localhost/api/chats/x/side-chats"), {
				params: Promise.resolve({ id: badId }),
			});
			assert.equal(gList.status, 400, `GET side-chats badId=${JSON.stringify(badId)}`);
			assertPrivateSecurityHeaders(gList, "GET side-chats badId");

			const pAsk = await sideChatsRoute.POST(
				new Request("http://localhost/api/chats/x/side-chats", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ threadId: "thread_1", text: "why?" }),
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(pAsk.status, 400, `POST side-chats badId=${JSON.stringify(badId)}`);
			assertPrivateSecurityHeaders(pAsk, "POST side-chats badId");

			const gWatchBadChat = await sideChatThreadRoute.GET(
				new Request("http://localhost/api/chats/x/side-chats/thread_1"),
				{ params: Promise.resolve({ id: badId, threadId: "thread_1" }) },
			);
			assert.equal(gWatchBadChat.status, 400);
			assertPrivateSecurityHeaders(gWatchBadChat, "GET watch badChatId");

			const gWatchBadThread = await sideChatThreadRoute.GET(
				new Request("http://localhost/api/chats/chat-1/side-chats/x"),
				{ params: Promise.resolve({ id: "chat-1", threadId: badId }) },
			);
			assert.equal(gWatchBadThread.status, 400);
			assertPrivateSecurityHeaders(gWatchBadThread, "GET watch badThreadId");

			const pOpenBadChat = await sideChatThreadRoute.PATCH(
				new Request("http://localhost/api/chats/x/side-chats/thread_1", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ open: false }),
				}),
				{ params: Promise.resolve({ id: badId, threadId: "thread_1" }) },
			);
			assert.equal(pOpenBadChat.status, 400);
			assertPrivateSecurityHeaders(pOpenBadChat, "PATCH thread badChatId");

			const pOpenBadThread = await sideChatThreadRoute.PATCH(
				new Request("http://localhost/api/chats/chat-1/side-chats/x", {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ open: false }),
				}),
				{ params: Promise.resolve({ id: "chat-1", threadId: badId }) },
			);
			assert.equal(pOpenBadThread.status, 400);
			assertPrivateSecurityHeaders(pOpenBadThread, "PATCH thread badThreadId");

			const stopBadChat = await sideChatStopRoute.POST(
				new Request("http://localhost/api/chats/x/side-chats/thread_1/stop", { method: "POST" }),
				{ params: Promise.resolve({ id: badId, threadId: "thread_1" }) },
			);
			assert.equal(stopBadChat.status, 400);
			assertPrivateSecurityHeaders(stopBadChat, "POST stop badChatId");

			const stopBadThread = await sideChatStopRoute.POST(
				new Request("http://localhost/api/chats/chat-1/side-chats/x/stop", { method: "POST" }),
				{ params: Promise.resolve({ id: "chat-1", threadId: badId }) },
			);
			assert.equal(stopBadThread.status, 400);
			assertPrivateSecurityHeaders(stopBadThread, "POST stop badThreadId");
		}

		// Valid ID formats pass validation and reach 404 (not 400)
		for (const validId of VALID_TEST_IDS) {
			const list404 = await sideChatsRoute.GET(new Request(`http://localhost/api/chats/${validId}/side-chats`), {
				params: Promise.resolve({ id: validId }),
			});
			assert.equal(list404.status, 404, `GET side-chats validId=${validId}`);
			assertPrivateSecurityHeaders(list404, "GET side-chats 404");

			const watch404 = await sideChatThreadRoute.GET(
				new Request(`http://localhost/api/chats/${validId}/side-chats/${validId}`),
				{ params: Promise.resolve({ id: validId, threadId: validId }) },
			);
			assert.equal(watch404.status, 404);
			assertPrivateSecurityHeaders(watch404, "GET watch 404");

			const stop404 = await sideChatStopRoute.POST(
				new Request(`http://localhost/api/chats/${validId}/side-chats/${validId}/stop`, { method: "POST" }),
				{ params: Promise.resolve({ id: validId, threadId: validId }) },
			);
			assert.equal(stop404.status, 404);
			assertPrivateSecurityHeaders(stop404, "POST stop 404");
		}
	});

	it("rejects malformed/non-object (400) and oversized (413) bodies on side-chats POST and PATCH, and hardens NDJSON/JSON responses", async () => {
		const chat = await stores.chatStore.createChat("Wave 5 side chat");
		await stores.chatStore.updateSideChats(chat.id, () => [
			{
				id: "thread_1",
				anchor: { messageId: "msg_1", partId: "msg_1-t0", blockIndex: 0, blockText: "Passage." },
				open: true,
				createdAt: new Date().toISOString(),
				messages: [{ id: "m1", role: "user", text: "why?", at: new Date().toISOString() }],
			},
		]);

		for (const raw of BAD_JSON_BODIES) {
			const askBad = await sideChatsRoute.POST(
				new Request(`http://localhost/api/chats/${chat.id}/side-chats`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			assert.equal(askBad.status, 400, `POST side-chats body=${raw}`);
			assertPrivateSecurityHeaders(askBad, `POST side-chats bad body=${raw}`);

			const patchBad = await sideChatThreadRoute.PATCH(
				new Request(`http://localhost/api/chats/${chat.id}/side-chats/thread_1`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: chat.id, threadId: "thread_1" }) },
			);
			assert.equal(patchBad.status, 400, `PATCH side-chats body=${raw}`);
			assertPrivateSecurityHeaders(patchBad, `PATCH side-chats bad body=${raw}`);
		}

		// Oversized bodies -> 413 with security headers
		const askHuge = await sideChatsRoute.POST(
			new Request(`http://localhost/api/chats/${chat.id}/side-chats`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "Content-Length": String(3 * 1024 * 1024) },
				body: "{}",
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(askHuge.status, 413);
		assertPrivateSecurityHeaders(askHuge, "POST side-chats 413");

		const patchHuge = await sideChatThreadRoute.PATCH(
			new Request(`http://localhost/api/chats/${chat.id}/side-chats/thread_1`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ open: false, pad: "x".repeat(20_000) }),
			}),
			{ params: Promise.resolve({ id: chat.id, threadId: "thread_1" }) },
		);
		assert.equal(patchHuge.status, 413);
		assertPrivateSecurityHeaders(patchHuge, "PATCH side-chats 413");

		// GET list -> 200 with private, no-store + nosniff
		const listRes = await sideChatsRoute.GET(new Request(`http://localhost/api/chats/${chat.id}/side-chats`), {
			params: Promise.resolve({ id: chat.id }),
		});
		assert.equal(listRes.status, 200);
		assertPrivateSecurityHeaders(listRes, "GET side-chats 200");

		// PATCH open -> 200 with private, no-store + nosniff
		const patchOk = await sideChatThreadRoute.PATCH(
			new Request(`http://localhost/api/chats/${chat.id}/side-chats/thread_1`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ open: false }),
			}),
			{ params: Promise.resolve({ id: chat.id, threadId: "thread_1" }) },
		);
		assert.equal(patchOk.status, 200);
		assertPrivateSecurityHeaders(patchOk, "PATCH side-chats 200");
		assert.equal(((await patchOk.json()) as { thread: { open: boolean } }).thread.open, false);

		// GET watch -> NDJSON stream with nosniff + X-Accel-Buffering + no-cache, no-transform
		const watchOk = await sideChatThreadRoute.GET(
			new Request(`http://localhost/api/chats/${chat.id}/side-chats/thread_1`),
			{ params: Promise.resolve({ id: chat.id, threadId: "thread_1" }) },
		);
		assert.equal(watchOk.status, 200);
		assertNdjsonSecurityHeaders(watchOk, "GET watch NDJSON 200");
		const watchLines = (await watchOk.text()).trim().split("\n");
		assert.equal(watchLines.length, 2);

		// Pre-aborted GET watch closes cleanly with NDJSON security headers
		const abortedWatch = new AbortController();
		abortedWatch.abort();
		const watchAborted = await sideChatThreadRoute.GET(
			new Request(`http://localhost/api/chats/${chat.id}/side-chats/thread_1`, { signal: abortedWatch.signal }),
			{ params: Promise.resolve({ id: chat.id, threadId: "thread_1" }) },
		);
		assert.equal(watchAborted.status, 200);
		assertNdjsonSecurityHeaders(watchAborted, "GET watch pre-aborted");
		assert.equal((await watchAborted.body!.getReader().read()).done, true);

		// POST stop on idle existing chat -> 409 with security headers
		const stopIdle = await sideChatStopRoute.POST(
			new Request(`http://localhost/api/chats/${chat.id}/side-chats/thread_1/stop`, { method: "POST" }),
			{ params: Promise.resolve({ id: chat.id, threadId: "thread_1" }) },
		);
		assert.equal(stopIdle.status, 409);
		assertPrivateSecurityHeaders(stopIdle, "POST stop 409");

		// Hosted-mode tenant isolation on side-chats stop (Owner B gets 404 on Owner A's chat)
		enableHosted();
		const chatA = await runAsOwner(OWNER_A, () => stores.chatStore.createChat("Alice side chat"));
		const bobStop = await sideChatStopRoute.POST(
			new Request(`http://localhost/api/chats/${chatA.id}/side-chats/thread_1/stop`, {
				method: "POST",
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
			{ params: Promise.resolve({ id: chatA.id, threadId: "thread_1" }) },
		);
		assert.equal(bobStop.status, 404);
		assertPrivateSecurityHeaders(bobStop, "POST stop cross-tenant");
	});
});

// ─── 6. piTurnResponse & runPiTurn resilience ─────────────────────────────────

describe("ui-stream.ts (runPiTurn & piTurnResponse) hardening", () => {
	it("sets nosniff & X-Accel-Buffering, cleans up cancelled/aborted views without aborting the turn, and handles custom PiTurnHandles", async () => {
		const ctl = createControllableAgent();
		let finished = false;
		const handle = runPiTurn({
			agent: ctl.agent,
			updateFlushMs: 5,
			onFinish() {
				finished = true;
			},
		});

		// Pre-aborted signal returns closed SSE stream without touching the turn
		const preAborted = new AbortController();
		preAborted.abort();
		const preRes = piTurnResponse(handle, { signal: preAborted.signal });
		assertSseSecurityHeaders(preRes, "piTurnResponse pre-aborted");
		assert.equal((await preRes.body!.getReader().read()).done, true);

		// View 1 cancels via reader.cancel(); View 2 aborts via AbortSignal; View 3 reads to completion
		const ac2 = new AbortController();
		const res1 = piTurnResponse(handle);
		const res2 = piTurnResponse(handle, { signal: ac2.signal });
		const res3 = piTurnResponse(handle);
		assertSseSecurityHeaders(res1, "piTurnResponse view1");
		assertSseSecurityHeaders(res2, "piTurnResponse view2");

		const r1 = res1.body!.getReader();
		const r2 = res2.body!.getReader();

		ctl.emitEvent({ type: "agent_start" });
		assert.match(decode((await r1.read()).value!), /agent_start/);
		assert.match(decode((await r2.read()).value!), /agent_start/);

		await r1.cancel();
		ac2.abort();
		assert.equal((await r2.read()).done, true, "aborted view2 closes cleanly");
		assert.equal(ctl.abortCalls, 0, "view detach must never abort the turn");

		// Emitting more events and settling after view1/view2 detached must not throw
		ctl.emitEvent({ type: "turn_start" });
		ctl.finish();

		const body3 = await res3.text();
		assert.match(body3, /agent_start/);
		assert.match(body3, /turn_start/);
		assert.ok(body3.endsWith("data: [DONE]\n\n"));
		assert.equal(finished, true);
		assert.equal(ctl.unsubscribeCalls, 1, "agent subscription cleaned up on settle");

		// Custom PiTurnHandle (ignoring optional signal param, like turn-preparation.ts)
		let customCancels = 0;
		let customAborts = 0;
		let customSubscribes = 0;
		const customHandle: PiTurnHandle = {
			subscribe() {
				customSubscribes++;
				return new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('data: {"type":"agent_start"}\n\n'));
					},
					cancel() {
						customCancels++;
					},
				});
			},
			abort() {
				customAborts++;
			},
		};
		// Pre-aborted never even subscribes
		const preCustom = piTurnResponse(customHandle, { signal: preAborted.signal });
		assert.equal(customSubscribes, 0);
		assert.equal((await preCustom.body!.getReader().read()).done, true);

		// Mid-stream abort cancels the underlying custom stream reader without calling abort()
		const customAc = new AbortController();
		const customRes = piTurnResponse(customHandle, { signal: customAc.signal });
		assert.equal(customSubscribes, 1);
		const customReader = customRes.body!.getReader();
		assert.match(decode((await customReader.read()).value!), /agent_start/);
		customAc.abort();
		assert.equal((await customReader.read()).done, true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(customCancels, 1, "AbortSignal cancels underlying custom PiTurnHandle stream");
		assert.equal(customAborts, 0, "AbortSignal never calls handle.abort()");
	});

	it("isolates unserializable events and throwing onError/onSettleError mappers without hanging views", async () => {
		mock.method(console, "warn", () => {});
		mock.method(console, "error", () => {});

		// 1. Circular event payload dropped safely; turn still finishes with [DONE]
		const ctl = createControllableAgent();
		const handle = runPiTurn({
			agent: ctl.agent,
			onFinish() {},
		});
		const viewPromise = piTurnResponse(handle).text();
		const circular: Record<string, unknown> = { type: "turn_start" };
		circular.self = circular;
		ctl.emitEvent(circular as unknown as AgentEvent);
		ctl.emitEvent({ type: "agent_start" });
		ctl.finish();
		const wire = await viewPromise;
		assert.match(wire, /agent_start/);
		assert.ok(wire.endsWith("data: [DONE]\n\n"));

		// 2. Throwing onError falls back cleanly and closes every subscriber with [DONE]
		const failingAgent = {
			state: { messages: [] },
			subscribe() {
				return () => {};
			},
			async continue() {
				await Promise.resolve();
				throw new Error("boom");
			},
			abort() {},
		} as unknown as Agent;
		const errHandle = runPiTurn({
			agent: failingAgent,
			onError() {
				throw new Error("mapper failure");
			},
			onFinish() {
				throw new Error("save failure");
			},
			onSettleError() {
				throw new Error("settle mapper failure");
			},
		});
		const errWire = await piTurnResponse(errHandle).text();
		assert.match(errWire, /"type":"error","errorText":"An error occurred\."/);
		assert.ok(errWire.endsWith("data: [DONE]\n\n"));
	});
});
