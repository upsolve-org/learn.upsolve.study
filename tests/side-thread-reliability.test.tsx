import React, { act, useState } from "react";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { LhMessage, SideChatThread } from "../src/core/index.ts";
import { ServerEventsProvider, type NotifySource } from "../components/server-events.tsx";
import { sideThreadReducer, useSideThread, type SideThreadState } from "../components/use-side-thread.ts";
import { SideThreadBody } from "../components/side-thread.tsx";
import { PracticeDock } from "../components/practice-dock.tsx";

let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
	await dispose?.();
	dispose = undefined;
});

function installDom(extra: Record<string, unknown> = {}) {
	const dom = parseHTML("<html><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const previous = new Map<string, PropertyDescriptor | undefined>();
	const bindings: Record<string, unknown> = {
		React,
		window: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		navigator: { userAgent: "", platform: "" },
		IS_REACT_ACT_ENVIRONMENT: true,
		...extra,
	};
	for (const [key, value] of Object.entries(bindings)) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	const restore = () => {
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	return { dom, restore };
}

function ndjsonResponse(events: unknown[]): Response {
	const encoded = new TextEncoder().encode(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoded);
			controller.close();
		},
	});
	return new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
}

describe("useSideThread uncertain requestId scoping", () => {
	it("reuses requestId only for the same open thread/segment/text/quote and clears on switch or close", async () => {
		const posts: Array<Record<string, unknown>> = [];
		const fakeFetch: typeof fetch = async (_url, options) => {
			if (options?.method === "POST") {
				posts.push(JSON.parse(String(options.body)) as Record<string, unknown>);
				throw new Error("Network timeout");
			}
			return Response.json({ threads: [], answering: {} });
		};
		const { restore } = installDom({ fetch: fakeFetch });
		const source: NotifySource = { close() {}, onOpen() {}, onEvent() {} };
		const messages: LhMessage[] = [
			{ ...fauxAssistantMessage("First explanation."), id: "seg_a" },
			{ id: "u1", role: "user", content: "Next", timestamp: 1 },
			{ ...fauxAssistantMessage("Second explanation."), id: "seg_b" },
		];
		let side!: ReturnType<typeof useSideThread>;
		function Harness() {
			side = useSideThread("chat_scope", messages);
			return null;
		}
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};

		await act(async () => root.render(<ServerEventsProvider connect={() => source}><Harness /></ServerEventsProvider>));
		await act(async () => side.open({ sourceMessageId: "seg_a", anchor: { kind: "composer" } }));

		// Uncertain failed ask reuses the same ask_ requestId on identical resend.
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		const firstId = String(posts[0]!.requestId);
		assert.match(firstId, /^ask_/);
		assert.equal(posts[1]!.requestId, firstId, "identical uncertain resend reuses requestId");

		// Switching segments clears uncertain state even after returning to seg_a.
		await act(async () => side.open({ sourceMessageId: "seg_b", anchor: { kind: "composer" } }));
		await act(async () => side.open({ sourceMessageId: "seg_a", anchor: { kind: "composer" } }));
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		const afterSwitchId = String(posts[2]!.requestId);
		assert.match(afterSwitchId, /^ask_/);
		assert.notEqual(afterSwitchId, firstId, "switching segments clears uncertain requestId");

		// Closing and reopening clears uncertain state.
		await act(async () => side.close());
		await act(async () => side.open({ sourceMessageId: "seg_a", anchor: { kind: "composer" } }));
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		const afterCloseId = String(posts[3]!.requestId);
		assert.match(afterCloseId, /^ask_/);
		assert.notEqual(afterCloseId, afterSwitchId, "closing clears uncertain requestId");

		// Changing the quoted passage on the same segment and text produces a new requestId.
		await act(async () => side.open({
			sourceMessageId: "seg_a",
			anchor: { kind: "composer" },
			passage: { text: "First explanation.", sourceMessageId: "seg_a", selector: { start: 0, end: 18, prefix: "", suffix: "" } },
		}));
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		const quotedId = String(posts[4]!.requestId);
		assert.match(quotedId, /^ask_/);
		assert.notEqual(quotedId, afterCloseId, "different quote never reuses an unquoted requestId");
	});

	it("does not reuse requestId across different threadIds for the same segmentId", async () => {
		const posts: Array<Record<string, unknown>> = [];
		const callbacks = new Map<string, (raw: string) => void>();
		const source: NotifySource = { close() {}, onOpen() {}, onEvent(name, cb) { callbacks.set(name, cb); } };
		const customThread: SideChatThread = {
			id: "side_custom_seg_a",
			anchor: { messageId: "seg_a", partId: "seg_a-t0", blockIndex: 0, blockText: "First explanation." },
			open: true,
			createdAt: "2026-11-06T00:00:00Z",
			messages: [{ id: "q0", role: "user", text: "Earlier", at: "2026-11-06T00:00:01Z" }],
		};
		let listCalls = 0;
		const fakeFetch: typeof fetch = async (url, options) => {
			if (options?.method === "POST") {
				posts.push(JSON.parse(String(options.body)) as Record<string, unknown>);
				throw new Error("Network timeout");
			}
			if (String(url).endsWith(`/side-chats/${customThread.id}`)) {
				return ndjsonResponse([{ type: "thread", thread: customThread }, { type: "done", thread: customThread }]);
			}
			listCalls++;
			return Response.json({ threads: listCalls === 1 ? [] : [customThread], answering: {} });
		};
		const { restore } = installDom({ fetch: fakeFetch });
		const messages: LhMessage[] = [{ ...fauxAssistantMessage("First explanation."), id: "seg_a" }];
		let side!: ReturnType<typeof useSideThread>;
		function Harness() {
			side = useSideThread("chat_thread_scope", messages);
			return null;
		}
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};

		await act(async () => root.render(<ServerEventsProvider connect={() => source}><Harness /></ServerEventsProvider>));
		await act(async () => side.open({ sourceMessageId: "seg_a", anchor: { kind: "composer" } }));
		assert.equal(side.state!.threadId, "side_seg_a");
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		const initialId = String(posts[0]!.requestId);

		// A server refresh introduces a thread with a different threadId on the same segmentId.
		await act(async () => callbacks.get("side-chats-changed")!(JSON.stringify({ chatId: "chat_thread_scope" })));
		await act(async () => side.open({ sourceMessageId: "seg_a", anchor: { kind: "composer" } }));
		assert.equal(side.state!.threadId, "side_custom_seg_a");
		await act(async () => { assert.equal(await side.ask("Why?"), false); });
		assert.notEqual(posts[1]!.requestId, initialId, "different threadId on the same segment must not reuse requestId");
	});

	it("uses fresh retry_ requestIds on retry without touching uncertain state or pendingPassage", async () => {
		const posts: Array<Record<string, unknown>> = [];
		const failedThread: SideChatThread = {
			id: "side_seg_a",
			anchor: { messageId: "seg_a", partId: "seg_a-t0", blockIndex: 0, blockText: "First explanation." },
			open: true,
			createdAt: "2026-11-06T00:00:00Z",
			messages: [
				{ id: "q1", role: "user", text: "Initial question", at: "2026-11-06T00:00:01Z" },
				{ id: "a1", role: "assistant", text: "Partial...", error: "Model timeout", at: "2026-11-06T00:00:02Z" },
			],
		};
		let postCall = 0;
		const fakeFetch: typeof fetch = async (url, options) => {
			if (options?.method === "POST") {
				const body = JSON.parse(String(options.body)) as Record<string, unknown>;
				posts.push(body);
				postCall++;
				if (postCall <= 3) return Response.json({ error: "Temporary outage" }, { status: 503 });
				return ndjsonResponse([{ type: "thread", thread: failedThread }, { type: "done", thread: failedThread }]);
			}
			if (String(url).endsWith(`/side-chats/${failedThread.id}`)) {
				return ndjsonResponse([{ type: "thread", thread: failedThread }, { type: "done", thread: failedThread }]);
			}
			return Response.json({ threads: [failedThread], answering: {} });
		};
		const { restore } = installDom({ fetch: fakeFetch });
		const source: NotifySource = { close() {}, onOpen() {}, onEvent() {} };
		const messages: LhMessage[] = [{ ...fauxAssistantMessage("First explanation."), id: "seg_a" }];
		let side!: ReturnType<typeof useSideThread>;
		function Harness() {
			side = useSideThread("chat_retry", messages);
			return null;
		}
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};

		await act(async () => root.render(<ServerEventsProvider connect={() => source}><Harness /></ServerEventsProvider>));
		await act(async () => side.open({
			sourceMessageId: "seg_a",
			anchor: { kind: "composer" },
			passage: { text: "First explanation.", sourceMessageId: "seg_a", selector: { start: 0, end: 18, prefix: "", suffix: "" } },
		}));

		// 1. A non-retry ask fails -> populates uncertain.current with an ask_ id.
		await act(async () => { assert.equal(await side.ask("Follow-up?"), false); });
		const uncertainAskId = String(posts[0]!.requestId);
		assert.match(uncertainAskId, /^ask_/);

		// 2. First retry fails -> gets a fresh retry_ id, never reuses uncertainAskId.
		await act(async () => { assert.equal(await side.ask("", true), false); });
		const retryId1 = String(posts[1]!.requestId);
		assert.match(retryId1, /^retry_/);
		assert.notEqual(retryId1, uncertainAskId);
		assert.equal(posts[1]!.retry, true);

		// 3. Second retry after retry failure -> gets a NEW retry_ id (never reuses retryId1).
		await act(async () => { assert.equal(await side.ask("", true), false); });
		const retryId2 = String(posts[2]!.requestId);
		assert.match(retryId2, /^retry_/);
		assert.notEqual(retryId2, retryId1);
		assert.notEqual(retryId2, uncertainAskId);

		// 4. Successful retry preserves pendingPassage and leaves uncertainAskId intact when not in thread.
		await act(async () => { assert.equal(await side.ask("", true), true); });
		const retryId3 = String(posts[3]!.requestId);
		assert.match(retryId3, /^retry_/);
		assert.notEqual(retryId3, retryId2);
		assert.equal(side.state!.pendingPassage?.text, "First explanation.");

		// 5. Resending the earlier uncertain follow-up still reuses uncertainAskId.
		await act(async () => { assert.equal(await side.ask("Follow-up?"), true); });
		assert.equal(posts[4]!.requestId, uncertainAskId);
	});

	it("keeps state.error on snapshot refresh when the last assistant message still has an error", () => {
		const failedThread: SideChatThread = {
			id: "side_seg_a",
			anchor: { messageId: "seg_a", partId: "seg_a-t0", blockIndex: 0, blockText: "Lesson" },
			open: true,
			createdAt: "2026-11-06T00:00:00Z",
			messages: [
				{ id: "q1", role: "user", text: "Why?", at: "2026-11-06T00:00:01Z" },
				{ id: "a1", role: "assistant", text: "Partial", error: "Earlier error", at: "2026-11-06T00:00:02Z" },
			],
		};
		let state = sideThreadReducer(null, { type: "open", segmentId: "seg_a", anchor: { kind: "composer" }, thread: failedThread });
		state = sideThreadReducer(state, { type: "error", threadId: failedThread.id, error: "Retry disconnected" });
		state = sideThreadReducer(state, { type: "snapshot", thread: failedThread, answering: false, text: "" });
		assert.equal(state?.error, "Retry disconnected");
	});
});

describe("SideThreadBody accessibility and retry recovery", () => {
	it("links the dictation error alert to the side dictation button via aria-describedby", async () => {
		const { restore } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};
		const baseState: SideThreadState = {
			threadId: "side_lesson",
			segmentId: "lesson",
			messages: [],
			answering: false,
			streamText: "",
			mode: "popover",
			anchor: { kind: "composer" },
		};
		const handlers = { onAsk: async () => true, onStop() {}, onExpand() {}, onFloat() {}, onClose() {} };

		await act(async () => root.render(
			<SideThreadBody
				state={baseState}
				dictation={{ phase: "idle", active: false, blocked: false, error: null, toggle() {}, finish: async () => {} }}
				{...handlers}
			/>,
		));
		const idleButton = document.querySelector<HTMLButtonElement>('[data-testid="side-dictation-toggle"]')!;
		assert.equal(idleButton.getAttribute("aria-describedby"), null);

		await act(async () => root.render(
			<SideThreadBody
				state={baseState}
				dictation={{ phase: "idle", active: false, blocked: false, error: "Microphone permission denied", toggle() {}, finish: async () => {} }}
				{...handlers}
			/>,
		));
		const errorButton = document.querySelector<HTMLButtonElement>('[data-testid="side-dictation-toggle"]')!;
		const describedBy = errorButton.getAttribute("aria-describedby");
		assert.ok(describedBy, "side dictation button sets aria-describedby when an error is shown");
		const alert = document.getElementById(describedBy);
		assert.ok(alert, "aria-describedby resolves to the rendered error alert");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.equal(alert.textContent, "Microphone permission denied");
	});

	it("recovers cleanly from retry rejections and false returns without stranding the user", async () => {
		const { restore } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};

		let attempts = 0;
		let resolvePending!: (value: boolean) => void;
		const baseState: SideThreadState = {
			threadId: "side_lesson",
			segmentId: "lesson",
			messages: [
				{ id: "q1", role: "user", text: "Why?", at: "2026-11-06T00:00:01Z" },
				{ id: "a1", role: "assistant", text: "Partial", error: "Upstream error", at: "2026-11-06T00:00:02Z" },
			],
			answering: false,
			streamText: "",
			mode: "popover",
			anchor: { kind: "composer" },
		};

		function Harness() {
			const [state, setState] = useState(baseState);
			return (
				<SideThreadBody
					state={state}
					onAsk={async (_question, retry) => {
						assert.equal(retry, true);
						attempts++;
						if (attempts === 1) throw new Error("Network offline");
						if (attempts === 2) {
							return await new Promise<boolean>((resolve) => { resolvePending = resolve; });
						}
						setState((prev) => ({
							...prev,
							error: undefined,
							messages: [...prev.messages, { id: "a2", role: "assistant", text: "Recovered answer", at: "2026-11-06T00:00:03Z" }],
						}));
						return true;
					}}
					onStop={() => {}}
					onExpand={() => {}}
					onFloat={() => {}}
					onClose={() => {}}
				/>
			);
		}

		await act(async () => root.render(<Harness />));
		const retryButton = () => Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Retry answer");

		// 1. Rejected retry surfaces error alert and keeps Retry answer clickable.
		await act(async () => { retryButton()!.click(); });
		assert.equal(attempts, 1);
		assert.equal(retryButton()!.disabled, false);
		assert.ok(Array.from(document.querySelectorAll('[role="alert"]')).some((el) => el.textContent === "Network offline"));

		// 2. While a retry is in-flight, duplicate clicks are ignored; returning false re-enables retry.
		await act(async () => {
			retryButton()!.click();
			retryButton()!.click();
		});
		assert.equal(attempts, 2, "in-flight retry ignores duplicate clicks");
		assert.equal(retryButton()!.disabled, true);
		await act(async () => { resolvePending(false); });
		assert.equal(retryButton()!.disabled, false, "failed retry re-enables button so user is never stranded");
		assert.ok(Array.from(document.querySelectorAll('[role="alert"]')).some((el) => el.textContent === "The side answer retry failed."));

		// 3. Subsequent retry succeeds cleanly and clears the retry button.
		await act(async () => { retryButton()!.click(); });
		assert.equal(attempts, 3);
		assert.equal(retryButton(), undefined);
		assert.match(document.body.textContent ?? "", /Recovered answer/);
	});
});

describe("PracticeDock focused Submit button Enter", () => {
	it("submits only once when Enter is pressed on the focused Submit button (with onPrepareSubmission)", async () => {
		const { dom, restore } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};

		const prepared: string[] = [];
		await act(async () => root.render(
			<PracticeDock
				problemCallId="call_p1"
				input={{ statement: "Prove the claim." }}
				expanded={true}
				onExpand={() => {}}
				onSubmit={() => assert.fail("onPrepareSubmission owns submission")}
				onPrepareSubmission={(capture) => { prepared.push(capture()); }}
			/>,
		));

		await act(async () => {
			const editor = document.querySelector<HTMLElement>('[data-file-path-input]')!;
			editor.textContent = "Assume the contrary.";
			editor.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});

		const sendButton = document.querySelector<HTMLButtonElement>('[data-testid="practice-send"]')!;
		assert.equal(sendButton.disabled, false);
		sendButton.focus();

		// Simulate a real browser pressing Enter on the focused Submit button:
		// keydown("Enter") must stop before window useEnterSubmits (0 submits, defaultPrevented=false),
		// leaving native button click to submit exactly once.
		const enter = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
		await act(async () => { sendButton.dispatchEvent(enter); });
		assert.equal(enter.defaultPrevented, false, "native button activation remains intact");
		assert.equal(prepared.length, 0, "window useEnterSubmits must not fire for Enter on the focused Submit button");
		await act(async () => { sendButton.click(); });
		assert.deepEqual(prepared, ["Assume the contrary."], "focused Submit button Enter must submit once, never twice");

		// Pressing Enter outside the button / typing surface still submits via window useEnterSubmits.
		const bodyEnter = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
		await act(async () => { document.body.dispatchEvent(bodyEnter); });
		assert.equal(bodyEnter.defaultPrevented, true);
		assert.equal(prepared.length, 2);
	});

	it("submits once on focused Submit button Enter and once on PathInput Enter with onSubmit", async () => {
		const { dom, restore } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(document.getElementById("root")!);
		dispose = async () => {
			await act(async () => root.unmount());
			restore();
		};

		const submitted: string[] = [];
		await act(async () => root.render(
			<PracticeDock
				problemCallId="call_p2"
				input={{ statement: "Find x." }}
				expanded={true}
				onExpand={() => {}}
				onSubmit={(text) => { submitted.push(text); }}
			/>,
		));

		const editor = document.querySelector<HTMLElement>('[data-file-path-input]')!;
		await act(async () => {
			editor.textContent = "x = 4";
			editor.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});

		const sendButton = document.querySelector<HTMLButtonElement>('[data-testid="practice-send"]')!;
		sendButton.focus();
		const buttonEnter = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
		await act(async () => {
			sendButton.dispatchEvent(buttonEnter);
			if (!buttonEnter.defaultPrevented) sendButton.click();
		});
		assert.deepEqual(submitted, ["x = 4"]);

		await act(async () => {
			editor.textContent = "x = 5";
			editor.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		});
		const editorEnter = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
		await act(async () => { editor.dispatchEvent(editorEnter); });
		assert.deepEqual(submitted, ["x = 4", "x = 5"]);
	});
});
