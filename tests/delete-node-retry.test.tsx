import React, { act } from "react";
import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { HostDialog } from "../components/host-dialog.tsx";
import { DeleteNodeDialog } from "../components/delete-node-dialog.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";

let root: Root | undefined, restore: (() => void) | undefined;
const originalFetch = globalThis.fetch;

function fixture() {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	const globals = { React, window: dom.window, document: dom.document, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true };
	const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	Object.assign(globalThis, globals);
	const restoreModalDom = installModalDom(dom);
	restore = () => {
		restoreModalDom();
		for (const [key, value] of saved) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); }
	};
	root = createRoot(dom.document.querySelector("#root")!);
	return {
		async render(children: React.ReactNode) { await act(async () => root!.render(<InteractionLayersProvider><HostDialog open onClose={() => {}} layerId="parent"><h2>Parent</h2>{children}</HostDialog></InteractionLayersProvider>)); },
	};
}
const byTest = (id: string) => {
	const node = document.querySelector<HTMLElement>(`[data-testid='${id}']`);
	assert(node, `missing ${id}`);
	return node;
};
async function click(node: HTMLElement) {
	await act(async () => {
		node.click();
		// Let the whole request chain (fetch → JSON → state) settle.
		for (let i = 0; i < 6; i++) await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	await new Promise(resolve => setTimeout(resolve, 5));
	restore?.(); restore = undefined;
	globalThis.fetch = originalFetch;
});

const NODES = [
	{ id: "alpha", name: "Alpha" },
	{ id: "beta", name: "Beta" },
	{ id: "gamma", name: "Gamma" },
];

it("a mid-batch failure retries only the remaining nodes", async () => {
	const f = fixture();
	// beta fails with a 409 on the first attempt; alpha already died.
	const fresh = new Set<string>();
	let conflict = true;
	const calls: string[] = [];
	globalThis.fetch = (async (input) => {
		const id = decodeURIComponent(String(input).split("/").pop()!);
		calls.push(id);
		if (id === "beta" && conflict) { conflict = false; return Response.json({ code: "extraction_running", error: "An extraction is running." }, { status: 409 }); }
		if (!fresh.has(id)) { fresh.add(id); return Response.json({ ok: true, graphRevision: fresh.size }); }
		return new Response("{}", { status: 404 });
	}) as typeof fetch;
	let deleted: string[] = [];
	await f.render(<DeleteNodeDialog nodes={NODES} onClose={() => {}} onDeleted={(ids) => { deleted = ids; }} />);
	await click(byTest("node-delete-confirm"));
	assert.deepEqual(calls, ["alpha", "beta"], "the failure stops the run at beta");
	assert.deepEqual(deleted, ["alpha"]);
	assert.ok(byTest("node-delete-failure"), "the failure line stands");
	await click(byTest("node-delete-retry"));
	assert.deepEqual(calls, ["alpha", "beta", "beta", "gamma"], "alpha is never re-sent; the rest of the batch completes");
	assert.deepEqual(deleted, ["beta", "gamma"], "everything this attempt killed is reported");
});

it("a 404 on retry (lost response) is skipped, not a hard failure", async () => {
	const f = fixture();
	const calls: string[] = [];
	let conflict = true;
	// alpha's DELETE lands but its response is lost — the retry sees 404.
	globalThis.fetch = (async (input) => {
		const id = decodeURIComponent(String(input).split("/").pop()!);
		calls.push(id);
		if (id === "alpha" && calls.filter((c) => c === "alpha").length === 1) return new Response("{}", { status: 404 });
		if (conflict) { conflict = false; return Response.json({ code: "extraction_running", error: "An extraction is running." }, { status: 409 }); }
		return Response.json({ ok: true, graphRevision: 2 });
	}) as typeof fetch;
	let deleted: string[] = [];
	await f.render(<DeleteNodeDialog nodes={NODES} onClose={() => {}} onDeleted={(ids) => { deleted = ids; }} />);
	await click(byTest("node-delete-confirm"));
	assert.deepEqual(calls, ["alpha", "beta"], "a first-attempt 404 still states itself");
	assert.ok(byTest("node-delete-failure"));
	await click(byTest("node-delete-retry"));
	assert.deepEqual(calls, ["alpha", "beta", "beta", "gamma"], "the retry runs the rest of the batch");
	assert.deepEqual(deleted, ["beta", "gamma"], "the 404 node counts as gone; the rest still report");
});

it("a fresh opening deletes from the top again — the remembered ids die with the dialog", async () => {
	const f = fixture();
	const calls: string[] = [];
	let conflict = true;
	globalThis.fetch = (async (input) => {
		const id = decodeURIComponent(String(input).split("/").pop()!);
		calls.push(id);
		if (id === "beta" && conflict) { conflict = false; return Response.json({ code: "extraction_running", error: "An extraction is running." }, { status: 409 }); }
		return Response.json({ ok: true, graphRevision: 1 });
	}) as typeof fetch;
	const closed = () => {};
	await f.render(<DeleteNodeDialog nodes={NODES} onClose={closed} onDeleted={() => {}} />);
	await click(byTest("node-delete-confirm"));
	// Close (null nodes)…
	await f.render(<DeleteNodeDialog nodes={null} onClose={closed} onDeleted={() => {}} />);
	assert.equal(document.querySelector("[data-testid='delete-node-dialog']"), null);
	// …and open again on the same targets: alpha is genuinely back.
	await f.render(<DeleteNodeDialog nodes={[...NODES]} onClose={closed} onDeleted={() => {}} />);
	await click(byTest("node-delete-confirm"));
	assert.deepEqual(calls, ["alpha", "beta", "alpha", "beta", "gamma"]);
});