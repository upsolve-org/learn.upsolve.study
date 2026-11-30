/**
 * Session search CLEAR (2026-11-30): the sidebar's search box carries a
 * compact × when it has a query. Clicking it empties the query and puts
 * focus back in the box — clearing is usually step one of a new search.
 * Mounted because both behaviours are stateful; the real sidebar renders
 * with its real providers (neighbouring search-walk tests pin the box).
 */
import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AppShell, SidebarProvider } from "../components/sidebar.tsx";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { installModalDom } from "./modal-dom.ts";

let root: Root | undefined, restore: (() => void) | undefined;
const originalFetch = globalThis.fetch;

function fixture() {
	const dom = parseHTML("<html><head></head><body></body></html>");
	// Linkedom has no native oninput property; advertise modern input
	// support so React does not select its legacy IE value-change polyfill.
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const store = new Map<string, string>();
	Object.defineProperty(dom.window, "localStorage", { configurable: true, value: {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => { store.set(key, String(value)); },
		removeItem: (key: string) => { store.delete(key); },
		clear: () => store.clear(),
	} });
	const globals = {
		React, window: dom.window, document: dom.document, Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true,
		// Next's router idles through globalThis.self.
		self: globalThis,
	};
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModalDom = installModalDom(dom);
	restore = () => {
		restoreModalDom();
		for (const [key, value] of saved) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); }
	};
	globalThis.fetch = (async (input) => {
		const url = String(input);
		if (url.startsWith("/api/chats")) return Response.json({ chats: [
			{ id: "c1", title: "Partial derivatives", kind: "teach", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", messageCount: 2, phase: "probe", pendingQuestion: false, pendingProblem: false, busy: false, compacting: false },
		] });
		return Response.json({});
	}) as typeof fetch;
	root = createRoot(dom.document.body);
	return dom;
}

const search = () => document.querySelector<HTMLInputElement>('[data-testid="session-search"]');
const clear = () => document.querySelector<HTMLButtonElement>('[aria-label="Clear search"]');

/**
 * Type into the box. React's event delegation for `input` does not reach
 * `onChange` under linkedom (no ports, no tracker callbacks), so this does
 * what the browser does in order: write the value, then hand React the
 * change it would have synthesized.
 */
async function type(value: string) {
	const input = search()!;
	const propsKey = Object.keys(input).find(key => key.startsWith("__reactProps$"))!;
	const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
	const props = (input as unknown as Record<string, { onChange(e: { target: { value: string } }): void }>)[propsKey]!;
	await act(async () => {
		setter.call(input, value);
		props.onChange({ target: { value } });
	});
}

/** Let the chats fetch + state land (the list hydrates a tick later). */
async function settle() {
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
}

const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {}, bfcacheId: "test" };
const silentSource = { close() {}, onOpen() {}, onEvent() {} };
const connect = () => silentSource;

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	globalThis.fetch = originalFetch;
	restore?.();
	restore = undefined;
});

it("the × appears only with a query, clears it, and returns focus to the search", async () => {
	fixture();
	await act(async () => root!.render(<AppRouterContext.Provider value={router}><ServerEventsProvider connect={connect}><SidebarProvider><AppShell><div /></AppShell></SidebarProvider></ServerEventsProvider></AppRouterContext.Provider>));
	assert.ok(search(), "the search box renders");
	assert.equal(clear(), null, "no × on an empty box");
	await settle();
	assert.equal(search()!.value, "");
	assert.equal(clear(), null, "no × with an empty query");

	await type("deriv");
	assert.equal(search()!.value, "deriv");
	assert.match(document.body.textContent ?? "", /Partial derivatives/);
	const button = clear();
	assert.ok(button, "the × appears with a query");
	assert.equal(button!.getAttribute("type"), "button");

	await act(async () => button!.click());
	assert.equal(search()!.value, "", "the click empties the query");
	assert.equal(document.activeElement, search(), "focus returns to the box");
	assert.equal(clear(), null, "the × goes away again");

	// The cleared list is the full one again, not an empty result.
	assert.match(document.body.textContent ?? "", /Partial derivatives/);
});

it("the × clears without losing the field's own affordances", async () => {
	fixture();
	await act(async () => root!.render(<AppRouterContext.Provider value={router}><ServerEventsProvider connect={connect}><SidebarProvider><AppShell><div /></AppShell></SidebarProvider></ServerEventsProvider></AppRouterContext.Provider>));
	await type("deriv");
	const button = clear()!;
	assert.equal(button.textContent, "", "icon-only: the × is the svg, no caption");
	assert.equal(button.querySelectorAll("svg").length, 1);
	assert.equal(button.getAttribute("aria-label"), "Clear search", "named for screen readers");
	assert.equal(search()!.getAttribute("aria-label"), "Search sessions", "the box keeps its own name");
});