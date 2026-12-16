import React, { act, useRef } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { DeleteSessionBody, DeleteSessionDialog } from "../components/delete-session-dialog.tsx";
import { DeleteSourceBody, DeleteSourceDialog } from "../components/delete-source-dialog.tsx";
import { DraftShell, NewSession } from "../components/new-session.tsx";
import { KnowledgeSummary, MinimalHome } from "../components/minimal-home.tsx";
import { Composer } from "../components/composer.tsx";
import { ComposerActions, NodePickerControl } from "../components/composer-actions.tsx";
import { AppShell, RenameRow, SessionRow, SidebarProvider } from "../components/sidebar.tsx";
import { SessionFind } from "../components/session-find.tsx";
import { isEditableEventTarget, KeyboardShortcuts } from "../components/keyboard-shortcuts.tsx";
import { InteractionLayersProvider, useInteractionLayers, type InteractionLayersController } from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { installModalDom } from "./modal-dom.ts";
import type { ChatListItem } from "../src/core/index.ts";

let root: Root | undefined;
let cleanup: (() => void) | undefined;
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

function createDomFixture({ innerWidth = 1200 }: { innerWidth?: number } = {}) {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const storage = new Map<string, string>();
	Object.defineProperty(dom.window, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => { storage.set(key, String(value)); },
			removeItem: (key: string) => { storage.delete(key); },
			clear: () => storage.clear(),
		},
	});
	const sessionStore = new Map<string, string>();
	Object.defineProperty(dom.window, "sessionStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => sessionStore.get(key) ?? null,
			setItem: (key: string, value: string) => { sessionStore.set(key, String(value)); },
			removeItem: (key: string) => { sessionStore.delete(key); },
			clear: () => sessionStore.clear(),
		},
	});
	const selection = {
		anchorNode: null as Node | null,
		anchorOffset: 0,
		focusNode: null as Node | null,
		focusOffset: 0,
		setBaseAndExtent(anchorNode: Node, anchorOffset: number, focusNode: Node, focusOffset: number) {
			Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
		},
	};
	Object.assign(dom.document, { getSelection: () => selection });
	const restoreModal = installModalDom(dom);
	Object.assign(dom.window, { innerWidth, innerHeight: 800, getSelection: () => selection });
	const inputProto = dom.window.HTMLInputElement.prototype;
	const originalSelect = inputProto.select;
	if (!originalSelect) inputProto.select = () => {};
	const htmlProto = dom.window.HTMLElement.prototype;
	const originalScrollIntoView = htmlProto.scrollIntoView;
	if (!originalScrollIntoView) htmlProto.scrollIntoView = () => {};
	class StubResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const globals: Record<string, unknown> = {
		React,
		window: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		MutationObserver: dom.window.MutationObserver,
		ResizeObserver: StubResizeObserver,
		NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
		CSS: { highlights: new Map() },
		sessionStorage: dom.window.sessionStorage,
		localStorage: dom.window.localStorage,
		self: globalThis,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	cleanup = () => {
		if (!originalSelect) Reflect.deleteProperty(inputProto, "select");
		if (!originalScrollIntoView) Reflect.deleteProperty(htmlProto, "scrollIntoView");
		restoreModal();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	root = createRoot(dom.document.querySelector("#root")!);
	let controller!: InteractionLayersController;
	function Probe() {
		controller = useInteractionLayers();
		return null;
	}
	const routerCalls: string[] = [];
	const router = {
		bfcacheId: "wave5-fixture",
		push(href: string) { routerCalls.push(href); },
		replace() {},
		refresh() {},
		back() {},
		forward() {},
		prefetch() {},
	};
	const silentConnect = () => ({ close() {}, onOpen() {}, onEvent() {} });
	return {
		dom,
		storage,
		router,
		routerCalls,
		controller: () => controller,
		async render(children: React.ReactNode) {
			await act(async () => {
				root!.render(
					<AppRouterContext.Provider value={router}>
						<ServerEventsProvider connect={silentConnect}>
							<InteractionLayersProvider>
								<Probe />
								{children}
							</InteractionLayersProvider>
						</ServerEventsProvider>
					</AppRouterContext.Provider>,
				);
			});
		},
		async renderWithSidebar(children: React.ReactNode) {
			await act(async () => {
				root!.render(
					<AppRouterContext.Provider value={router}>
						<ServerEventsProvider connect={silentConnect}>
							<SidebarProvider>
								<AppShell>{children}</AppShell>
							</SidebarProvider>
						</ServerEventsProvider>
					</AppRouterContext.Provider>,
				);
			});
		},
		async settle() {
			await act(async () => {
				for (let i = 0; i < 6; i++) await Promise.resolve();
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
		},
		async key(target: EventTarget, key: string, extra: Record<string, unknown> = {}) {
			const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(event, { key, ...extra });
			await act(async () => {
				controller?.captureKeyDown(event as unknown as KeyboardEvent);
				target.dispatchEvent(event);
			});
			return event;
		},
	};
}

function byTest(id: string): HTMLElement {
	const node = document.querySelector<HTMLElement>(`[data-testid='${id}']`);
	assert.ok(node, `missing data-testid="${id}"`);
	return node;
}

async function setInputValue(input: HTMLInputElement, value: string) {
	const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
	assert.ok(propsKey, "missing react props key on input");
	const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
	const props = (input as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[propsKey]!;
	await act(async () => {
		setter?.call(input, value);
		props.onChange?.({ target: { value } });
	});
}

afterEach(async () => {
	await act(async () => { root?.unmount(); });
	root = undefined;
	await new Promise((resolve) => setTimeout(resolve, 5));
	cleanup?.();
	cleanup = undefined;
	globalThis.fetch = originalFetch;
});

describe("DeleteSessionDialog — double-submit latch, error recovery, and narrow layout", () => {
	it("prevents concurrent double-submit via ref latch and handles non-JSON HTTP errors + retry", async () => {
		const f = createDomFixture();
		const first = deferred<Response>();
		let calls = 0;
		const deleted: Array<{ id: string; rev: number }> = [];
		globalThis.fetch = (async () => {
			calls++;
			if (calls === 1) return first.promise;
			if (calls === 2) return new Response("<html>Bad Gateway</html>", { status: 502 });
			return Response.json({ ok: true, graphRevision: 7 });
		}) as typeof fetch;

		await f.render(
			<DeleteSessionDialog
				chat={{ id: "c_1", title: "VeryLongSessionNameWithoutSpacesForOverflowTesting" }}
				onClose={() => {}}
				onDeleted={(id, _mode, rev) => deleted.push({ id, rev })}
			/>,
		);

		const confirm = byTest("delete-confirm") as HTMLButtonElement;
		// Synchronous double-click before React re-renders disabled state.
		await act(async () => {
			confirm.click();
			confirm.click();
		});
		assert.equal(calls, 1, "ref latch blocks same-tick double submit");
		assert.equal(confirm.disabled, true);

		// First attempt fails with 409 JSON conflict.
		await act(async () => {
			first.resolve(Response.json({ code: "turn_in_flight", error: "Wait for the running turn to finish." }, { status: 409 }));
		});
		const alert = byTest("delete-failure");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.match(alert.textContent ?? "", /Wait for the running turn/);
		assert.equal(confirm.disabled, false, "dialog recovers and stays usable after error");

		// Second attempt returns non-JSON 502 HTML page: must report HTTP status instead of network error.
		await act(async () => { byTest("delete-retry").click(); });
		await f.settle();
		assert.match(byTest("delete-failure").textContent ?? "", /Delete failed \(502\)/);
		assert.equal(confirm.disabled, false);

		// Third attempt succeeds.
		await act(async () => { byTest("delete-retry").click(); });
		await f.settle();
		assert.deepEqual(deleted, [{ id: "c_1", rev: 7 }]);
	});

	it("handles network errors cleanly and wraps long session names on mobile", async () => {
		const f = createDomFixture();
		globalThis.fetch = (async () => {
			throw new TypeError("offline");
		}) as typeof fetch;

		await f.render(
			<DeleteSessionDialog
				chat={{ id: "c_net", title: "Offline session" }}
				onClose={() => {}}
				onDeleted={() => {}}
			/>,
		);
		await act(async () => { byTest("delete-confirm").click(); });
		await f.settle();
		const alert = byTest("delete-failure");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.match(alert.textContent ?? "", /network error/i);
		assert.equal((byTest("delete-cancel") as HTMLButtonElement).disabled, false);

		const html = renderToStaticMarkup(
			<DeleteSessionBody
				chat={{ id: "c_1", title: "LongTitle" }}
				traces={false}
				busy={false}
				failure={null}
				onTraces={() => {}}
				onClose={() => {}}
				onRun={() => {}}
			/>,
		);
		assert.ok(html.includes("max-h-[calc(100dvh-2rem)]"));
		assert.ok(html.includes("break-words"));
	});
});

describe("DeleteSourceDialog — double-submit latch and non-empty alert fallback", () => {
	it("deduplicates same-tick clicks and falls back to an accessible alert on empty error messages", async () => {
		const f = createDomFixture();
		const first = deferred<void>();
		let calls = 0;
		let closed = 0;
		const onDelete = async () => {
			calls++;
			if (calls === 1) return first.promise;
			if (calls === 2) throw new Error("");
		};

		await f.render(
			<DeleteSourceDialog
				open
				sources={[{ id: "s1", kind: "notes", label: "notes.pdf", createdAt: "now" }]}
				folders={[]}
				onDelete={onDelete}
				onClose={() => { closed++; }}
			/>,
		);

		const confirm = byTest("source-delete-confirm") as HTMLButtonElement;
		await act(async () => {
			confirm.click();
			confirm.click();
		});
		assert.equal(calls, 1, "ref latch prevents duplicate onDelete calls");
		assert.equal(confirm.disabled, true);

		await act(async () => { first.reject(new Error("Temporary lock")); });
		const alert = byTest("source-delete-failure");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.equal(alert.textContent, "Temporary lock");
		assert.equal(confirm.textContent, "Try again");
		assert.equal(closed, 0);

		// Empty Error("") must still surface a visible fallback alert.
		await act(async () => { confirm.click(); });
		await f.settle();
		assert.equal(byTest("source-delete-failure").getAttribute("role"), "alert");
		assert.ok((byTest("source-delete-failure").textContent ?? "").trim().length > 0);
		assert.equal(closed, 0);

		// Next retry succeeds and closes.
		await act(async () => { confirm.click(); });
		await f.settle();
		assert.equal(closed, 1);

		const html = renderToStaticMarkup(
			<DeleteSourceBody
				sources={[{ id: "s1", kind: "notes", label: "very_long_filename.pdf", createdAt: "now" }]}
				folders={[]}
				deleteSessions={false}
				onDeleteSessions={() => {}}
				busy={false}
				failure=""
				onClose={() => {}}
				onRun={() => {}}
			/>,
		);
		assert.ok(html.includes("max-h-[calc(100dvh-2rem)]"));
		assert.ok(html.includes("break-words"));
	});
});

describe("NewSession & DraftShell — busy send guard, picker error recovery, and mobile layout", () => {
	it("disables Send and NodePickerControl while busy without morphing into a dead Stop button", () => {
		const html = renderToStaticMarkup(
			<InteractionLayersProvider>
				<DraftShell
					busy
					text="Explain eigenvectors"
					onChange={() => {}}
					onSend={() => {}}
					mode="practice"
					picks={[{ id: "n1", name: "Eigen", statement: "Av = lv" }]}
				/>
			</InteractionLayersProvider>,
		);
		const doc = parseHTML(html).document;
		const sendBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
		assert.ok(sendBtn, "keeps Send button while creating session");
		assert.equal(sendBtn.hasAttribute("disabled"), true, "Send button disabled while busy");
		assert.equal(doc.querySelector('button[aria-label="Stop"]'), null, "never shows a broken Stop button on draft");
		assert.equal(doc.querySelector('[data-testid="practice-props-chip"]')?.hasAttribute("disabled"), true);
		assert.equal(doc.querySelector('[data-testid="practice-props-clear"]')?.hasAttribute("disabled"), true);
		assert.equal(doc.querySelector('[data-attachment-composer]')?.getAttribute("aria-busy"), "true");
		assert.ok(html.includes("px-3 sm:px-4"));
		assert.ok(html.includes("overflow-x-clip"));
	});

	it("surfaces role=alert when practice node picker fetch fails and recovers on retry", async () => {
		const f = createDomFixture();
		const pending = deferred<Response>();
		let graphCalls = 0;
		globalThis.fetch = (async (input) => {
			const url = String(input);
			if (url === "/api/graph") {
				graphCalls++;
				if (graphCalls === 1) return pending.promise;
				return Response.json({ propositions: [], chains: [], sessions: {}, fileSources: {} });
			}
			if (url === "/api/graph/sources") {
				return Response.json({ organization: { version: 1, folders: [], placements: {} }, sources: [] });
			}
			if (url === "/api/models") {
				return Response.json({ providers: [{ id: "p", keyPresent: true }], models: [], slots: {} });
			}
			return Response.json({});
		}) as typeof fetch;

		await f.render(<NewSession initialConfigured mode="practice" />);
		const chip = byTest("practice-props-chip");
		// Double-click while graph fetch is in flight should coalesce to one request.
		await act(async () => {
			chip.click();
			chip.click();
		});
		assert.equal(graphCalls, 1, "concurrent picker fetches deduplicated");

		await act(async () => {
			pending.resolve(Response.json({ error: "Database down" }, { status: 500 }));
		});
		await f.settle();
		const alert = byTest("draft-picker-error");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.match(alert.textContent ?? "", /knowledge graph/i);

		// Retry succeeds: alert clears and chain table opens.
		await act(async () => { chip.click(); });
		await f.settle();
		assert.equal(graphCalls, 2);
		assert.equal(document.querySelector('[data-testid="draft-picker-error"]'), null);
	});

	it("NewSession deduplicates in-flight POST /api/chats and surfaces role=alert on create failure", async () => {
		const f = createDomFixture();
		const createCall = deferred<Response>();
		let postCalls = 0;
		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url === "/api/chats" && init?.method === "POST") {
				postCalls++;
				if (postCalls === 1) return createCall.promise;
				return Response.json({ id: "c_created" }, { status: 201 });
			}
			if (url === "/api/models") {
				return Response.json({
					providers: [{ id: "p", keyPresent: true }],
					models: [{ provider: "p", id: "m", name: "M", input: ["text"], reasoning: false, supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
					slots: { strong: { model: { provider: "p", id: "m" } }, cheap: { model: { provider: "p", id: "m" } }, vision: { model: { provider: "p", id: "m" } } },
				});
			}
			return Response.json({});
		}) as typeof fetch;

		await f.render(<NewSession initialConfigured />);
		await f.settle();

		const editor = document.querySelector<HTMLElement>("[data-file-path-input]")!;
		await act(async () => {
			editor.replaceChildren(document.createTextNode("Teach me group theory"));
			editor.dispatchEvent(new f.dom.window.Event("input", { bubbles: true }));
		});
		const form = byTest("composer");
		await act(async () => {
			form.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true }));
			form.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});
		assert.equal(postCalls, 1, "same-tick double submit sends only one POST /api/chats");
		assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled, true);

		// Simulate server failure -> accessible error alert & retryable draft
		await act(async () => { createCall.resolve(Response.json({ error: "Server busy" }, { status: 503 })); });
		await f.settle();
		const alert = byTest("draft-start-error");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled, false);

		// Retry succeeds and pushes /chat/c_created
		await act(async () => {
			form.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});
		await f.settle();
		assert.equal(postCalls, 2);
		assert.deepEqual(f.routerCalls, ["/chat/c_created"]);
	});
});

describe("MinimalHome — crash-proof error handling and mobile wrapping", () => {
	it("survives HTTP 500 error JSON without crashing, shows role=alert, and recovers on retry", async () => {
		const f = createDomFixture();
		let fail = true;
		globalThis.fetch = (async (input) => {
			const url = String(input);
			if (fail) return Response.json({ error: "Upstream unavailable" }, { status: 500 });
			if (url === "/api/graph") return Response.json({ propositions: [{ id: "p1", name: "P1", statement: "S1", aliases: [], provenance: [], createdAt: "now" }], chains: [], sessions: {}, fileSources: {} });
			if (url === "/api/graph/costs") return Response.json({ totalCost: 0, runs: [] });
			if (url === "/api/chats") return Response.json({ chats: [{ id: "c1", kind: "teach", title: "T", createdAt: "now", updatedAt: "now" }] });
			return Response.json({});
		}) as typeof fetch;

		await f.render(<MinimalHome />);
		await f.settle();
		const alert = byTest("minimal-home-error");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.match(byTest("knowledge-summary").textContent ?? "", /0 propositions/);

		fail = false;
		await act(async () => { byTest("minimal-home-retry").click(); });
		await f.settle();
		assert.equal(document.querySelector('[data-testid="minimal-home-error"]'), null);
		assert.match(byTest("knowledge-summary").textContent ?? "", /1 proposition/);
		assert.match(byTest("knowledge-summary").textContent ?? "", /1 teaching session/);
	});

	it("preserves KnowledgeSummary constraints while adding narrow-screen horizontal padding", () => {
		const html = renderToStaticMarkup(
			<KnowledgeSummary propositions={2} chains={1} teachSessions={1} practiceSessions={0} importedNotes={0} />,
		);
		assert.ok(html.includes("px-4"));
		assert.ok(!html.includes("truncate"));
	});
});

describe("Composer & ComposerActions — double-submit/repeat protection, ARIA, and mobile wrapping", () => {
	it("ignores key-repeat Enter and same-tick double submit, and supports accessible error alert", async () => {
		const f = createDomFixture();
		let sends = 0;
		await f.render(
			<Composer
				busy={false}
				value="Check this proof"
				onChange={() => {}}
				onSend={() => { sends++; }}
				onStop={() => {}}
				canSend
				error="Message could not be sent."
			/>,
		);

		const form = byTest("composer");
		assert.ok(form.classList.contains("flex-wrap"), "composer allows narrow-screen wrapping");
		assert.ok(form.classList.contains("min-w-0"));

		const errorEl = byTest("composer-error");
		assert.equal(errorEl.getAttribute("role"), "alert");
		assert.equal(errorEl.textContent, "Message could not be sent.");
		const editor = document.querySelector<HTMLElement>("[data-file-path-input]")!;
		assert.equal(editor.getAttribute("aria-invalid"), "true");
		assert.equal(editor.getAttribute("aria-describedby"), errorEl.id);

		// Held Enter (repeat: true) must be prevented without invoking onSend.
		const repeatEvent = await f.key(editor, "Enter", { repeat: true });
		assert.equal(repeatEvent.defaultPrevented, true);
		assert.equal(sends, 0);

		// Two synchronous form submits in the exact same tick invoke onSend once.
		await act(async () => {
			form.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true }));
			form.dispatchEvent(new f.dom.window.Event("submit", { bubbles: true, cancelable: true }));
		});
		assert.equal(sends, 1);
	});

	it("NodePickerControl exposes disabled styling and screen-reader label on Clear", () => {
		const html = renderToStaticMarkup(
			<ComposerActions picker={<NodePickerControl count={2} disabled />} />,
		);
		const doc = parseHTML(html).document;
		const clear = doc.querySelector('[data-testid="practice-props-clear"]')!;
		const chip = doc.querySelector('[data-testid="practice-props-chip"]')!;
		assert.equal(clear.getAttribute("aria-label"), "Clear selected nodes");
		assert.equal(clear.textContent, "Clear");
		assert.ok(chip.className.includes("disabled:opacity-40"));
		assert.ok(clear.className.includes("disabled:opacity-40"));
	});
});

describe("Sidebar — mobile drawer defaults, inert closed state, RenameRow Escape safety, and error feedback", () => {
	it("starts closed with inert on narrow 360px mobile viewports and opens as a dismissible drawer", async () => {
		const f = createDomFixture({ innerWidth: 360 });
		globalThis.fetch = (async () => Response.json({ chats: [] })) as typeof fetch;

		await f.renderWithSidebar(<div data-testid="page-content" />);
		await f.settle();

		const aside = document.querySelector("aside")!;
		assert.equal(aside.getAttribute("aria-hidden"), "true");
		assert.equal(aside.hasAttribute("inert"), true, "collapsed sidebar must be inert");
		assert.equal(document.querySelector('[data-testid="sidebar-mobile-backdrop"]'), null);

		// Opening via keyboard shortcut toggle reveals mobile backdrop and removes inert.
		await act(async () => {
			window.dispatchEvent(new CustomEvent("lh:kbd-toggle-sidebar"));
		});
		await f.settle();
		assert.equal(aside.getAttribute("aria-hidden"), "false");
		assert.equal(aside.hasAttribute("inert"), false);
		const backdrop = byTest("sidebar-mobile-backdrop");
		await act(async () => { backdrop.click(); });
		assert.equal(aside.getAttribute("aria-hidden"), "true");
	});

	it("surfaces load-error alert on initial /api/chats failure and exposes aria-pressed on kind filters", async () => {
		const f = createDomFixture({ innerWidth: 1200 });
		let fail = true;
		globalThis.fetch = (async (input) => {
			if (String(input).startsWith("/api/chats")) {
				if (fail) return Response.json({ error: "DB down" }, { status: 500 });
				return Response.json({
					chats: [{
						id: "c1", title: "Linear algebra", kind: "teach",
						createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
						messageCount: 1, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false,
					}],
				});
			}
			return Response.json({});
		}) as typeof fetch;

		await f.renderWithSidebar(<div />);
		await f.settle();

		const group = byTest("session-kind-filter");
		assert.equal(group.getAttribute("role"), "group");
		assert.equal(byTest("kind-filter-all").getAttribute("aria-pressed"), "true");
		assert.equal(byTest("kind-filter-teach").getAttribute("aria-pressed"), "false");

		const loadAlert = byTest("sidebar-load-error");
		assert.equal(loadAlert.getAttribute("role"), "alert");
		assert.ok(!document.body.textContent?.includes("No sessions yet."), "failed load must not pretend list is empty");

		fail = false;
		await act(async () => { byTest("sidebar-load-retry").click(); });
		await f.settle();
		assert.equal(document.querySelector('[data-testid="sidebar-load-error"]'), null);
		assert.match(document.body.textContent ?? "", /Linear algebra/);
	});

	it("RenameRow never commits on blur after Escape and commits once on Enter + blur", async () => {
		const f = createDomFixture();
		const chat: ChatListItem = {
			id: "c1", title: "Original", kind: "teach",
			createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z",
			messageCount: 1, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false,
		};
		let commits = 0;
		let cancels = 0;
		await f.render(<RenameRow chat={chat} onCommit={() => { commits++; }} onCancel={() => { cancels++; }} />);
		const input = byTest("session-rename-input") as HTMLInputElement;
		await f.key(input, "Escape");
		await act(async () => { input.dispatchEvent(new f.dom.window.Event("blur", { bubbles: true })); });
		assert.equal(cancels, 1);
		assert.equal(commits, 0, "blur after Escape must not commit cancelled rename");

		commits = 0;
		await f.render(<RenameRow key="second" chat={chat} onCommit={() => { commits++; }} onCancel={() => {}} />);
		const input2 = byTest("session-rename-input") as HTMLInputElement;
		await f.key(input2, "Enter");
		await act(async () => { input2.dispatchEvent(new f.dom.window.Event("blur", { bubbles: true })); });
		assert.equal(commits, 1, "Enter followed by blur commits only once");

		const rowHtml = renderToStaticMarkup(<SessionRow chat={chat} active onOpen={() => {}} />);
		assert.ok(rowHtml.includes('aria-current="page"'));
	});
});

describe("SessionFind — accessible count, 0-match state, clear button, and Escape focus restore", () => {
	it("announces 'X of Y' and 'No matches', disables nav at 0 matches, clears query, and restores focus on Escape", async () => {
		const f = createDomFixture();
		function Harness() {
			const scopeRef = useRef<HTMLDivElement>(null);
			const scrollRef = useRef(null);
			return (
				<>
					<button type="button" data-testid="opener">Opener</button>
					<SessionFind scopeRef={scopeRef} scrollContextRef={scrollRef} />
					<div ref={scopeRef} data-session-find-root="">
						<p>Chain rule applies to composite functions. The chain rule is foundational.</p>
					</div>
				</>
			);
		}
		await f.render(<Harness />);
		const opener = byTest("opener");
		opener.focus();
		assert.equal(document.activeElement, opener);

		await act(async () => {
			window.dispatchEvent(new CustomEvent("lh:kbd-find"));
		});
		const bar = byTest("session-find");
		assert.equal(bar.getAttribute("role"), "search");
		const input = bar.querySelector<HTMLInputElement>('input[aria-label="Find in session"]')!;
		const count = byTest("session-find-count");
		assert.equal(count.getAttribute("aria-live"), "polite");
		assert.equal(count.getAttribute("aria-atomic"), "true");
		const prevBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="Previous match"]')!;
		const nextBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!;
		assert.equal(prevBtn.disabled, true);
		assert.equal(nextBtn.disabled, true);

		// Matching query
		await setInputValue(input, "chain rule");
		assert.equal(count.textContent, "1 of 2");
		assert.equal(prevBtn.disabled, false);
		assert.equal(nextBtn.disabled, false);

		await act(async () => { nextBtn.click(); });
		assert.equal(count.textContent, "2 of 2");

		// Zero matches
		await setInputValue(input, "nonexistent-needle");
		assert.equal(count.textContent, "No matches");
		assert.equal(prevBtn.disabled, true);
		assert.equal(nextBtn.disabled, true);

		// Clear query button empties query and returns focus to the input
		const clearBtn = byTest("session-find-clear");
		assert.equal(clearBtn.getAttribute("aria-label"), "Clear find query");
		await act(async () => { clearBtn.click(); });
		assert.equal(input.value, "");
		assert.equal(count.textContent, "");
		assert.equal(document.activeElement, input);

		// Escape closes Find and restores focus to opener
		await f.key(input, "Escape");
		assert.equal(document.querySelector('[data-testid="session-find"]'), null);
		assert.equal(document.activeElement, opener);
	});
});

describe("KeyboardShortcuts — editable surface, nested contentEditable, Shadow DOM, and repeat/AltGraph guards", () => {
	it("never hijacks bare '?' inside input, textarea, select, nested contentEditable, ARIA textbox, or Shadow DOM", async () => {
		const f = createDomFixture();
		await f.render(
			<>
				<KeyboardShortcuts />
				<input data-testid="ed-input" />
				<textarea data-testid="ed-textarea" />
				<select data-testid="ed-select"><option>A</option></select>
				<div
					contentEditable="true"
					suppressContentEditableWarning
					data-testid="ed-ce"
					dangerouslySetInnerHTML={{
						__html: '<span data-testid="ed-ce-child">nested</span><span contenteditable="false"><button type="button" data-testid="ed-ce-island-btn">btn</button></span>',
					}}
				/>
				<div contentEditable="plaintext-only" suppressContentEditableWarning data-testid="ed-plain" />
				<div role="textbox" data-testid="ed-aria" />
				<div data-testid="shadow-host" />
			</>,
		);

		for (const id of ["ed-input", "ed-textarea", "ed-select", "ed-ce", "ed-ce-child", "ed-plain", "ed-aria"]) {
			const el = byTest(id);
			el.focus();
			await f.key(el, "?", { code: "Slash" });
			assert.equal(document.querySelector('[data-testid="cheat-sheet"]'), null, `must not hijack typing in ${id}`);
		}

		// Simulated Shadow DOM retargeting: event.target is the shadow host, composedPath()[0] is the inner <input>.
		const host = byTest("shadow-host");
		const innerInput = document.createElement("input");
		const fakeShadowRoot = { nodeType: 11, host } as unknown as EventTarget;
		await f.key(host, "?", {
			code: "Slash",
			composedPath: () => [innerInput, fakeShadowRoot, host, document.body, document, window],
		});
		assert.equal(document.querySelector('[data-testid="cheat-sheet"]'), null, "must not hijack typing inside Shadow DOM input");
		assert.equal(
			isEditableEventTarget({
				target: host,
				composedPath: () => [innerInput, fakeShadowRoot, host],
			}),
			true,
		);

		// AltGraph and key-repeat must not fire registry shortcuts.
		await f.key(document.body, "?", { code: "Slash", repeat: true });
		assert.equal(document.querySelector('[data-testid="cheat-sheet"]'), null);
		await f.key(document.body, "?", { code: "Slash", getModifierState: (m: string) => m === "AltGraph" });
		assert.equal(document.querySelector('[data-testid="cheat-sheet"]'), null);

		// Non-editable island button inside contentEditable="false" is NOT treated as an editable surface.
		assert.equal(isEditableEventTarget({ target: byTest("ed-ce-island-btn") }), false);
		await f.key(byTest("ed-ce-island-btn"), "?", { code: "Slash" });
		assert.ok(byTest("cheat-sheet"), "cheat sheet opens from non-editable control");

		// Touch/click close button dismisses cheat sheet cleanly.
		const closeBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Close keyboard shortcuts"]')!;
		assert.ok(closeBtn);
		await act(async () => { closeBtn.click(); });
		assert.equal(document.querySelector('[data-testid="cheat-sheet"]'), null);
	});
});
