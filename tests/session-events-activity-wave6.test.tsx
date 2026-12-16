import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import {
	createNotifyHub,
	openEventsChannel,
	ServerEventsProvider,
	wireSource,
	type NotifySource,
} from "../components/server-events.tsx";
import { SessionModel } from "../components/session-core.ts";
import { ActivitySection, type ActivityFeed } from "../components/activity-dock.tsx";
import type { LhMessage } from "../src/core/index.ts";

let root: Root | undefined;
let cleanupDom: (() => void) | undefined;
const originalFetch = globalThis.fetch;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function createFakeSource() {
	const events = new Map<string, Set<(data: string) => void>>();
	const opens = new Set<() => void>();
	const src: NotifySource & {
		push(name: string, payload: unknown): void;
		open(): void;
		closeCount: number;
	} = {
		closeCount: 0,
		close() {
			this.closeCount++;
		},
		onOpen(cb) {
			opens.add(cb);
		},
		onEvent(name, cb) {
			const set = events.get(name) ?? new Set();
			events.set(name, set);
			set.add(cb);
		},
		push(name, payload) {
			for (const cb of events.get(name) ?? []) cb(JSON.stringify(payload));
		},
		open() {
			for (const cb of opens) cb();
		},
	};
	return src;
}

function mountDom() {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	const globals: Record<string, unknown> = {
		React,
		window: dom.window,
		self: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		Event: dom.window.Event,
		MutationObserver: dom.window.MutationObserver,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	cleanupDom = () => {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	root = createRoot(dom.document.querySelector("#root")!);
	return {
		dom,
		async render(element: React.ReactNode) {
			await act(async () => {
				root!.render(element);
			});
		},
		async settle() {
			await act(async () => {
				for (let i = 0; i < 6; i++) await Promise.resolve();
				await new Promise((r) => setTimeout(r, 10));
			});
		},
	};
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root!.unmount();
		});
		root = undefined;
	}
	cleanupDom?.();
	cleanupDom = undefined;
	globalThis.fetch = originalFetch;
});

// ─── 1. Server Events Hub hardening ──────────────────────────────────────────

describe("server-events wave 6 hardening", () => {
	it("isolates throwing onResync callbacks so sibling views still heal on reconnect", () => {
		const hub = createNotifyHub();
		const src = createFakeSource();
		wireSource(src, hub);

		const healed: string[] = [];
		const origError = console.error;
		const logged: unknown[] = [];
		console.error = (...args: unknown[]) => {
			logged.push(args);
		};
		try {
			hub.onResync(() => healed.push("first"));
			hub.onResync(() => {
				throw new Error("broken resync listener");
			});
			hub.onResync(() => healed.push("third"));

			src.open();
			src.open();
		} finally {
			console.error = origError;
		}

		assert.deepEqual(healed, ["first", "third", "first", "third"]);
		assert.equal(logged.length, 2, "each throwing resync is logged without breaking siblings");
	});

	it("skips a listener unsubscribed mid-dispatch or mid-resync", () => {
		const hub = createNotifyHub();
		const src = createFakeSource();
		wireSource(src, hub);

		const seen: string[] = [];
		let offSecond!: () => void;
		hub.onResync(() => {
			seen.push("r1");
			offSecond();
		});
		offSecond = hub.onResync(() => seen.push("r2"));
		src.open();
		assert.deepEqual(seen, ["r1"]);

		const events: string[] = [];
		let offEventSecond!: () => void;
		hub.subscribe("chats-changed", () => {
			events.push("e1");
			offEventSecond();
		});
		offEventSecond = hub.subscribe("chats-changed", () => events.push("e2"));
		src.push("chats-changed", {});
		assert.deepEqual(events, ["e1"]);
	});

	it("ignores late frames and late resyncs after wireSource disconnect (idempotent close)", () => {
		const hub = createNotifyHub();
		const src = createFakeSource();
		const disconnect = wireSource(src, hub);

		let eventCount = 0;
		let resyncCount = 0;
		hub.subscribe("chats-changed", () => eventCount++);
		hub.onResync(() => resyncCount++);

		src.open();
		src.push("chats-changed", {});
		assert.equal(eventCount, 1);
		assert.equal(resyncCount, 1);

		disconnect();
		disconnect(); // idempotent
		assert.equal(src.closeCount, 1);

		// Late frames arriving from a source after unmount/close must be dropped.
		src.open();
		src.push("chats-changed", {});
		assert.equal(eventCount, 1);
		assert.equal(resyncCount, 1);
	});

	it("handles missing EventSource global gracefully in SSR/edge environments", async () => {
		const saved = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
		Reflect.deleteProperty(globalThis, "EventSource");
		try {
			const channel = openEventsChannel();
			assert.doesNotThrow(() => {
				channel.onOpen(() => {});
				channel.onEvent("chats-changed", () => {});
				channel.close();
			});

			const dom = mountDom();
			await dom.render(
				<ServerEventsProvider>
					<div data-testid="ssr-safe-child">ready</div>
				</ServerEventsProvider>,
			);
			assert.equal(document.querySelector("[data-testid='ssr-safe-child']")?.textContent, "ready");
		} finally {
			if (saved) Object.defineProperty(globalThis, "EventSource", saved);
		}
	});

	it("openEventsChannel removes EventSource listeners and drops late frames after close()", () => {
		const saved = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
		let removedCount = 0;
		let closedCount = 0;
		const mockState: { onopen: (() => void) | null } = { onopen: null };
		const mockListeners = new Map<string, Set<(ev: Event) => void>>();
		const fireEvent = (name: string, data: string) => {
			for (const fn of mockListeners.get(name) ?? []) fn({ data } as unknown as Event);
		};
		class MockEventSource {
			url: string;
			constructor(url: string) {
				this.url = url;
			}
			get onopen() {
				return mockState.onopen;
			}
			set onopen(fn: (() => void) | null) {
				mockState.onopen = fn;
			}
			addEventListener(name: string, fn: (ev: Event) => void) {
				const set = mockListeners.get(name) ?? new Set();
				mockListeners.set(name, set);
				set.add(fn);
			}
			removeEventListener(name: string, fn: (ev: Event) => void) {
				if (mockListeners.get(name)?.delete(fn)) removedCount++;
			}
			close() {
				closedCount++;
			}
		}
		Object.defineProperty(globalThis, "EventSource", { configurable: true, writable: true, value: MockEventSource });
		try {
			const channel = openEventsChannel();
			let opens = 0;
			const payloads: string[] = [];
			channel.onOpen(() => opens++);
			channel.onEvent("chats-changed", (raw) => payloads.push(raw));
			const capturedOpen = mockState.onopen;
			const capturedListeners = Array.from(mockListeners.get("chats-changed") ?? []);

			capturedOpen?.();
			fireEvent("chats-changed", '{"ok":true}');
			assert.equal(opens, 1);
			assert.deepEqual(payloads, ['{"ok":true}']);

			channel.close();
			channel.close();
			assert.equal(closedCount, 1);
			assert.equal(removedCount, 1);
			assert.equal(mockState.onopen, null);

			// Even if the platform invokes previously captured callbacks late, closed guard blocks them.
			capturedOpen?.();
			for (const fn of capturedListeners) fn({ data: '{"late":true}' } as unknown as Event);
			assert.equal(opens, 1);
			assert.deepEqual(payloads, ['{"ok":true}']);
		} finally {
			if (saved) Object.defineProperty(globalThis, "EventSource", saved);
			else Reflect.deleteProperty(globalThis, "EventSource");
		}
	});
});

// ─── 2. Session Engine hardening ─────────────────────────────────────────────

describe("SessionModel wave 6 hardening", () => {
	it("formats HTML 502/503 and non-JSON errors cleanly on send(), steer(), resumeStream(), and readRecord()", async () => {
		const html502 = "<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>";
		const html503 = "<html><body>Service Temporarily Unavailable</body></html>";

		// send() 502 HTML
		const sendModel = new SessionModel({
			chatId: "chat_502",
			initialMessages: [],
			fetch: async () => new Response(html502, { status: 502, headers: { "content-type": "text/html" } }),
		});
		assert.equal(await sendModel.send({ type: "text", text: "hello" }), false);
		assert.equal(sendModel.status, "error");
		assert.equal(sendModel.getState().error?.message, "The send failed (502).");
		assert.doesNotMatch(sendModel.getState().error!.message, /<html|SyntaxError/i);

		// send() 503 HTML (even without content-type header)
		const send503 = new SessionModel({
			chatId: "chat_503",
			initialMessages: [],
			fetch: async () => new Response(html503, { status: 503 }),
		});
		await send503.send({ type: "text", text: "hello" });
		assert.equal(send503.getState().error?.message, "The send failed (503).");

		// send() 200 OK unexpected text/html (e.g. login redirect)
		const sendHtml200 = new SessionModel({
			chatId: "chat_html200",
			initialMessages: [],
			fetch: async () => new Response(html502, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
		});
		let accepted = false;
		assert.equal(await sendHtml200.send({ type: "text", text: "hello" }, () => { accepted = true; }), false);
		assert.equal(accepted, false, "HTML login page must not count as accepted");
		assert.match(sendHtml200.getState().error!.message, /unexpected HTML response/i);

		// steer() 502 HTML and JSON error
		const steerModel = new SessionModel({
			chatId: "chat_steer_502",
			initialMessages: [],
			fetch: async () => new Response(html502, { status: 502, headers: { "content-type": "text/html" } }),
		});
		assert.equal(await steerModel.steer("change direction"), false);
		assert.equal(steerModel.getState().steerQueue.length, 0);
		assert.equal(steerModel.getState().error?.message, "The steer failed (502).");

		const steerJson = new SessionModel({
			chatId: "chat_steer_503",
			initialMessages: [],
			fetch: async () => Response.json({ error: "Turn queue overloaded" }, { status: 503 }),
		});
		assert.equal(await steerJson.steer("change direction"), false);
		assert.equal(steerJson.getState().error?.message, "Turn queue overloaded");

		// resumeStream() 502 HTML
		const attachModel = new SessionModel({
			chatId: "chat_attach_502",
			initialMessages: [],
			fetch: async () => new Response(html502, { status: 502, headers: { "content-type": "text/html" } }),
		});
		await attachModel.resumeStream(false);
		assert.equal(attachModel.status, "error");
		assert.equal(attachModel.getState().error?.message, "Failed to attach to the running turn (502).");

		// readRecord() 200 OK HTML must NOT throw SyntaxError: Unexpected token '<'
		const readHtml = new SessionModel({
			chatId: "chat_read_html",
			initialMessages: [],
			fetch: async () => new Response("<!DOCTYPE html><html><body>Login</body></html>", { status: 200, headers: { "content-type": "text/html" } }),
		});
		await assert.rejects(
			() => readHtml.readRecord(),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.equal(err.message, "Could not sync the saved session.");
				assert.doesNotMatch(err.message, /Unexpected token|SyntaxError/i);
				return true;
			},
		);

		// readRecord() 502 HTML
		const read502 = new SessionModel({
			chatId: "chat_read_502",
			initialMessages: [],
			fetch: async () => new Response(html502, { status: 502 }),
		});
		await assert.rejects(() => read502.readRecord(), /Could not sync the saved session \(502\)\./);
	});

	it("dispose() cancels the active SSE reader immediately and isolates all late chunks/fetches", async () => {
		let readerCancelled = 0;
		let streamController!: ReadableStreamDefaultController<Uint8Array>;
		let startedRead!: () => void;
		const reading = new Promise<void>((r) => { startedRead = r; });

		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				streamController = controller;
			},
			pull() {
				startedRead();
			},
			cancel() {
				readerCancelled++;
			},
		});

		let onChangeCalls = 0;
		let settledCalls = 0;
		const m = new SessionModel({
			chatId: "chat_old",
			initialMessages: [{ id: "u0", role: "user", content: "initial", timestamp: 1 } as LhMessage],
			onChange: () => { onChangeCalls++; },
			onReattachSettled: () => { settledCalls++; },
			fetch: async (url) => {
				if (String(url).endsWith("/stream")) return new Response(body, { status: 200 });
				return Response.json({ messages: [{ id: "u_late", role: "user", content: "late", timestamp: 2 }] });
			},
		});

		const attaching = m.resumeStream(false);
		await reading;
		const changesBeforeDispose = onChangeCalls;

		m.dispose();
		assert.equal(m.isDisposed, true);
		await attaching;

		assert.equal(readerCancelled, 1, "active SSE reader is cancelled on dispose so sockets do not leak");
		assert.equal(onChangeCalls, changesBeforeDispose, "dispose never fires stale onChange notifications");
		assert.equal(settledCalls, 0);
		assert.deepEqual(m.getState().nativeMessages.map((msg) => msg.id), ["u0"]);

		// Further calls on a disposed model are safe no-ops.
		assert.equal(m.applyWireEvent({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "ghost" }] } }), false);
		assert.equal(await m.send({ type: "text", text: "after dispose" }), false);
		assert.equal(await m.steer("after dispose"), false);
		assert.equal(await m.readRecord(), undefined);
		assert.equal(await m.reconcile(), false);
		assert.equal(onChangeCalls, changesBeforeDispose);
		void streamController;
	});

	it("dispose() blocks late send() / steer() / readRecord() resolutions from mutating state", async () => {
		const pendingSend = deferred<Response>();
		const pendingSteer = deferred<Response>();
		const pendingRead = deferred<Response>();
		let sendBodyCancelled = 0;
		let steerBodyCancelled = 0;
		let onChangeCalls = 0;

		const m = new SessionModel({
			chatId: "chat_switch",
			initialMessages: [],
			onChange: () => { onChangeCalls++; },
			fetch: async (url) => {
				const href = String(url);
				if (href === "/api/chat") return pendingSend.promise;
				if (href.endsWith("/steer")) return pendingSteer.promise;
				return pendingRead.promise;
			},
		});

		let sendAccepted = 0;
		let sendSettled = 0;
		const s = m.send({ type: "text", text: "leaving soon" }, () => sendAccepted++, undefined, () => sendSettled++);
		const st = m.steer("late steer");
		const rd = m.readRecord();

		const changesBefore = onChangeCalls;
		m.dispose();

		pendingSend.resolve(
			new Response(
				new ReadableStream({
					cancel() { sendBodyCancelled++; },
				}),
				{ status: 200 },
			),
		);
		pendingSteer.resolve(
			new Response(
				new ReadableStream({
					cancel() { steerBodyCancelled++; },
				}),
				{ status: 200 },
			),
		);
		pendingRead.resolve(Response.json({ messages: [{ id: "u_late", role: "user", content: "late", timestamp: 1 }] }));

		assert.equal(await s, false);
		assert.equal(await st, false);
		assert.equal(await rd, undefined);
		assert.equal(sendAccepted, 0, "disposed model does not fire late onAccepted");
		assert.equal(sendSettled, 1, "delivery callback still settles so callers do not hang");
		assert.equal(sendBodyCancelled, 1);
		assert.equal(steerBodyCancelled, 1);
		assert.equal(onChangeCalls, changesBefore);
		assert.equal(m.getState().error, null);
		assert.equal(m.getState().steerQueue.length, 0);
	});

	it("cancels stream reader in finally on mid-stream error and ignores late chunks after stop()", async () => {
		// 1. Mid-stream error cancels the underlying ReadableStream cleanly.
		let cancelledOnError = 0;
		const badStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: {broken-json}\n\n"));
			},
			cancel() {
				cancelledOnError++;
			},
		});
		const errModel = new SessionModel({
			chatId: "chat_cancel_err",
			initialMessages: [],
			fetch: async () => new Response(badStream, { status: 200 }),
		});
		await errModel.resumeStream(false);
		assert.equal(errModel.status, "error");
		assert.equal(cancelledOnError, 1, "reader.cancel() runs in finally when stream errors mid-read");

		// 2. Direct consumeStream(res) with null consumeAbort respects stop() generation.
		let enqueueLate!: (chunk: string) => void;
		let closeLate!: () => void;
		let readStarted!: () => void;
		const reading = new Promise<void>((r) => { readStarted = r; });
		const directBody = new ReadableStream<Uint8Array>({
			start(controller) {
				const enc = new TextEncoder();
				enqueueLate = (chunk) => controller.enqueue(enc.encode(chunk));
				closeLate = () => controller.close();
			},
			pull() {
				readStarted();
			},
		});
		let settled = 0;
		const directModel = new SessionModel({
			chatId: "chat_direct",
			initialMessages: [],
			onReattachSettled: () => { settled++; },
			fetch: async () => Response.json({ messages: [] }),
		});
		const consuming = directModel.consumeStream(new Response(directBody, { status: 200 }));
		await reading;
		directModel.stop();
		enqueueLate('data: {"type":"message_start","message":{"role":"assistant","content":[{"type":"text","text":"stale chunk"}]}}\n\ndata: [DONE]\n\n');
		closeLate();
		await consuming;
		assert.equal(directModel.getState().nativeMessages.length, 0, "late SSE chunk after stop() cannot corrupt messages");
		assert.equal(settled, 0, "late [DONE] after stop() cannot fire onReattachSettled");
	});
});

// ─── 3. Activity Dock hardening ──────────────────────────────────────────────

describe("ActivitySection wave 6 hardening", () => {
	function sampleFeed(): ActivityFeed {
		const now = Date.now();
		return {
			jobs: [
				{
					id: "job_1",
					kind: "research",
					chatId: "chat_1",
					toolCallId: "tc_1",
					status: "running",
					activity: "Searching literature on spectral theorem",
					createdAt: new Date(now - 15_000).toISOString(),
					updatedAt: new Date(now - 1_000).toISOString(),
					title: "VeryLongSessionTitleWithoutSpacesToVerifyNarrowViewportTruncation",
					contextLimit: 128_000,
					costUsd: 0.0025,
				},
			],
			extractions: [],
		};
	}

	it("blocks same-tick rapid double-clicks on End/Abort via synchronous ref latch", async () => {
		const dom = mountDom();
		const inflight = deferred<Response>();
		let abortCalls = 0;
		globalThis.fetch = (async (url) => {
			if (String(url) === "/api/activity/abort") {
				abortCalls++;
				return inflight.promise;
			}
			return Response.json({ ok: true });
		}) as typeof fetch;

		await dom.render(<ActivitySection feed={sampleFeed()} />);
		const abortBtn = document.querySelector<HTMLButtonElement>("[data-testid='activity-abort']")!;
		assert.ok(abortBtn);

		// Two synchronous clicks in the same tick before React disables the button.
		await act(async () => {
			abortBtn.click();
			abortBtn.click();
		});
		assert.equal(abortCalls, 1, "double-click latch guarantees only one POST /api/activity/abort");
		assert.equal(abortBtn.disabled, true);
		assert.equal(abortBtn.getAttribute("aria-busy"), "true");

		await act(async () => {
			inflight.resolve(Response.json({ ok: true }));
		});
		await dom.settle();
		assert.equal(abortCalls, 1);
	});

	it("surfaces accessible role=alert on HTTP 502 / network failure, supports dismiss and retry recovery", async () => {
		const dom = mountDom();
		let attempt = 0;
		globalThis.fetch = (async () => {
			attempt++;
			if (attempt === 1) return new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "content-type": "text/html" } });
			if (attempt === 2) throw new TypeError("offline");
			return Response.json({ ok: true });
		}) as typeof fetch;

		await dom.render(<ActivitySection feed={sampleFeed()} />);
		const abortBtn = document.querySelector<HTMLButtonElement>("[data-testid='activity-abort']")!;

		// Attempt 1: 502 HTML -> role=alert visible EVEN WITHOUT expanding details, button re-enabled for retry.
		await act(async () => {
			abortBtn.click();
		});
		await dom.settle();
		const alert1 = document.querySelector<HTMLElement>("[data-testid='activity-abort-error']")!;
		assert.ok(alert1, "error alert is visible even when detail panel is collapsed");
		assert.equal(alert1.getAttribute("role"), "alert");
		assert.match(alert1.textContent ?? "", /Abort failed \(502\)/);
		assert.doesNotMatch(alert1.textContent ?? "", /<html>/i);
		assert.equal(abortBtn.disabled, false, "failed abort must not permanently disable the End button");

		// Dismiss clears the alert cleanly.
		const dismissBtn = document.querySelector<HTMLButtonElement>("[data-testid='activity-abort-dismiss']")!;
		assert.ok(dismissBtn);
		await act(async () => {
			dismissBtn.click();
		});
		assert.equal(document.querySelector("[data-testid='activity-abort-error']"), null);

		// Attempt 2: network throw -> accessible alert with Retry button.
		await act(async () => {
			abortBtn.click();
		});
		await dom.settle();
		const alert2 = document.querySelector<HTMLElement>("[data-testid='activity-abort-error']")!;
		assert.equal(alert2.getAttribute("role"), "alert");
		assert.match(alert2.textContent ?? "", /network error/i);

		// Attempt 3: Retry button recovers and clears the error alert.
		const retryBtn = document.querySelector<HTMLButtonElement>("[data-testid='activity-abort-retry']")!;
		await act(async () => {
			retryBtn.click();
		});
		await dom.settle();
		assert.equal(attempt, 3);
		assert.equal(document.querySelector("[data-testid='activity-abort-error']"), null);
	});

	it("renders keyboard focus rings, accessible labels, and narrow-viewport min-w-0 truncate classes", () => {
		const html = renderToStaticMarkup(<ActivitySection feed={sampleFeed()} />);
		const doc = parseHTML(html).document;

		const expandBtn = doc.querySelector("button[aria-expanded]");
		assert.ok(expandBtn);
		assert.match(expandBtn.getAttribute("aria-label") ?? "", /Show details for Researcher/);
		assert.ok(expandBtn.className.includes("focus-visible:ring-1"));
		assert.ok(expandBtn.className.includes("min-w-0"));

		const abortBtn = doc.querySelector("[data-testid='activity-abort']");
		assert.ok(abortBtn);
		assert.match(abortBtn.getAttribute("aria-label") ?? "", /End Researcher/);
		assert.ok(abortBtn.className.includes("focus-visible:ring-1"));

		assert.ok(html.includes("min-w-0"));
		assert.ok(html.includes("truncate"));
	});
});

// ─── 4. Production deploy config hardening ───────────────────────────────────

describe("deploy configs wave 6 hardening", () => {
	const rootDir = process.cwd();

	it("Caddyfile includes clickjacking and permissions-policy headers while preserving microphone=(self)", () => {
		const caddy = readFileSync(join(rootDir, "deploy", "Caddyfile"), "utf8");
		assert.match(caddy, /Strict-Transport-Security\s+"max-age=31536000; includeSubDomains"/);
		assert.match(caddy, /X-Content-Type-Options\s+"nosniff"/);
		assert.match(caddy, /X-Frame-Options\s+"SAMEORIGIN"/);
		assert.match(caddy, /Referrer-Policy\s+"strict-origin-when-cross-origin"/);
		assert.match(caddy, /Permissions-Policy\s+"camera=\(\), geolocation=\(\), payment=\(\), microphone=\(self\)"/);
		assert.match(caddy, /^\s*-Server\s*$/m);
	});

	it("learn-worker.service adds safe kernel/privilege hardening without breaking /srv/learn writes", () => {
		const unit = readFileSync(join(rootDir, "deploy", "learn-worker.service"), "utf8");
		assert.match(unit, /^NoNewPrivileges=yes$/m);
		assert.match(unit, /^PrivateTmp=yes$/m);
		assert.match(unit, /^ProtectKernelTunables=yes$/m);
		assert.match(unit, /^ProtectKernelModules=yes$/m);
		assert.match(unit, /^ProtectControlGroups=yes$/m);
		assert.match(unit, /^RestrictSUIDSGID=yes$/m);
		assert.doesNotMatch(unit, /^ProtectSystem=strict$/m, "do not block /srv/learn/data writes");
	});
});
