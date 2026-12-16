import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { renderWithInteractionLayers as renderToStaticMarkup } from "./interaction-layer-render.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { installModalDom } from "./modal-dom.ts";
import { createNotesImportQueue } from "../components/notes-import-queue.ts";
import {
	clearNotesImportFeedback,
	NotesImportControl,
	NotesImportFeedback,
	useNotesImport,
	type NotesImportResult,
} from "../components/notes-import.tsx";
import { graphSnapshot } from "../src/core/graph.ts";
import type { ChatRecord, ChatSummary, GraphNode, NotesSource } from "../src/core/contracts.ts";
import type { ChatStore, GraphStore } from "../src/core/ports.ts";

const dom = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.document,
	HTMLElement: dom.window.HTMLElement,
	Element: dom.window.Element,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const restoreModalDom = installModalDom(dom);
after(restoreModalDom);

const tick = () => new Promise<void>((done) => setImmediate(done));
const originalFetch = globalThis.fetch;
let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(async () => {
	clearNotesImportFeedback();
	await act(async () => {
		root?.unmount();
	});
	root = undefined;
	host?.remove();
	host = undefined;
	globalThis.fetch = originalFetch;
});

describe("notes import queue clearFeedback", () => {
	const ok = (filePath: string, notice?: string): NotesImportResult => ({
		requestIndex: 0,
		filePath,
		ok: true,
		outcome: "completed",
		stats: { nodes: 1, chains: 0 },
		...(notice ? { notice } : {}),
	});

	it("clears both failures and notices without bumping completion", async () => {
		const queue = createNotesImportQueue(async ([file]) => {
			if (file!.name === "bad.md") {
				return [{ requestIndex: 0, filePath: "bad.md", ok: false, outcome: "failed", error: "Extract failed" }];
			}
			return [ok(file!.name, "Scanned pages may have errors.")];
		});
		let notifications = 0;
		const unsubscribe = queue.subscribe(() => {
			notifications++;
		});
		queue.append([new File(["a"], "bad.md"), new File(["b"], "scan.pdf")]);
		await tick();

		const before = queue.getSnapshot();
		assert.deepEqual(before.errors, ["bad.md: Extract failed"]);
		assert.deepEqual(before.notices, ["scan.pdf: Scanned pages may have errors."]);
		assert.equal(before.completion, 1);

		const notificationsBeforeClear = notifications;
		queue.clearFeedback();
		const afterClear = queue.getSnapshot();
		assert.deepEqual(afterClear.errors, []);
		assert.deepEqual(afterClear.notices, []);
		assert.equal(afterClear.importing, false);
		assert.equal(afterClear.completion, 1, "dismissing feedback must not look like a new completed import");
		assert.equal(notifications, notificationsBeforeClear + 1);

		queue.clearFeedback();
		assert.equal(notifications, notificationsBeforeClear + 1, "clearing when already empty is a no-op");
		unsubscribe();
	});

	it("clears existing feedback safely while another file is still importing", async () => {
		let resolveSlow!: (rows: NotesImportResult[]) => void;
		const queue = createNotesImportQueue(() => new Promise((resolve) => {
			resolveSlow = resolve;
		}));
		queue.append([new File(["ok"], "slow.md"), new File(["bad"], "deck.pptx")]);
		assert.equal(queue.getSnapshot().importing, true);
		assert.equal(queue.getSnapshot().errors.length, 1);

		queue.clearFeedback();
		assert.equal(queue.getSnapshot().importing, true, "active import stays in flight");
		assert.deepEqual(queue.getSnapshot().errors, []);
		assert.equal(queue.getSnapshot().completion, 0);

		resolveSlow([ok("slow.md", "Finished with caveat.")]);
		await tick();
		assert.equal(queue.getSnapshot().importing, false);
		assert.equal(queue.getSnapshot().completion, 1);
		assert.deepEqual(queue.getSnapshot().notices, ["slow.md: Finished with caveat."]);
	});
});

describe("NotesImportFeedback & useNotesImport dismissal", () => {
	it("renders nothing when there are no errors or notices", () => {
		assert.equal(renderToStaticMarkup(<NotesImportFeedback errors={[]} notices={[]} onClear={() => {}} />), "");
	});

	it("renders errors and notices with a Clear button that dismisses both without re-running onFinish", async () => {
		let finishes = 0;
		let hook!: ReturnType<typeof useNotesImport>;
		globalThis.fetch = async (_url, init) => {
			const file = (init!.body as FormData).get("files") as File;
			if (file.name === "fail.md") {
				return Response.json({
					results: [{ requestIndex: 0, filePath: "fail.md", ok: false, outcome: "failed", error: "Model timed out" }],
				});
			}
			return Response.json({
				results: [{
					requestIndex: 0,
					filePath: file.name,
					ok: true,
					outcome: "completed",
					stats: { nodes: 1, chains: 0 },
					notice: "Scanned pages may have errors.",
				}],
			});
		};

		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		function Harness() {
			hook = useNotesImport({ onFinish: () => { finishes++; } });
			return (
				<NotesImportFeedback
					errors={hook.errors}
					notices={hook.notices}
					onClear={hook.clearFeedback}
				/>
			);
		}

		await act(async () => {
			root!.render(<Harness />);
		});
		assert.equal(host.querySelector('[data-testid="notes-import-feedback"]'), null);

		await act(async () => {
			hook.onImportFiles([new File(["a"], "fail.md"), new File(["b"], "scan.pdf")] as unknown as FileList);
		});
		assert.equal(finishes, 1);
		assert.ok(host.querySelector('[data-testid="notes-import-feedback"]'));
		assert.match(host.textContent ?? "", /fail\.md: Model timed out/);
		assert.match(host.textContent ?? "", /scan\.pdf: Scanned pages may have errors\./);

		const clearButton = host.querySelector<HTMLButtonElement>('[data-testid="clear-import-feedback"]')!;
		assert.ok(clearButton, "Clear button renders on feedback banner");
		assert.match(clearButton.textContent ?? "", /Clear/);
		await act(async () => {
			clearButton.click();
		});

		assert.deepEqual(hook.errors, []);
		assert.deepEqual(hook.notices, []);
		assert.equal(host.querySelector('[data-testid="notes-import-feedback"]'), null);
		assert.equal(finishes, 1, "clearing feedback does not trigger onFinish");
	});

	it("NotesImportControl menu mentions PDF, Markdown, or plain text without changing exact hint/menuitem text", async () => {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
		await act(async () => {
			root!.render(
				<InteractionLayersProvider>
					<NotesImportControl importing={false} onImportFiles={() => {}} />
				</InteractionLayersProvider>,
			);
		});
		const trigger = host.querySelector<HTMLButtonElement>('[data-testid="import-notes"]')!;
		await act(async () => {
			trigger.click();
		});
		const menu = host.querySelector('[role="menu"]')!;
		assert.match(menu.textContent ?? "", /PDF, Markdown, or plain text/);
		assert.equal(menu.querySelector("p")!.textContent, "For lessons, attach material to a session instead.");
	});
});

describe("graphSnapshot chat provenance lookup optimization", () => {
	const makeNode = (id: string, chatId: string): GraphNode => ({
		id,
		name: `Node ${id}`,
		statement: `Statement for ${id}`,
		aliases: [],
		createdAt: "2026-09-23T00:00:00.000Z",
		provenance: [{ chatId, messageId: "m1" }],
	});

	const makeSummary = (id: string, title: string): ChatSummary => ({
		id,
		title,
		kind: "teach",
		createdAt: "2026-09-20T00:00:00.000Z",
		updatedAt: "2026-09-21T00:00:00.000Z",
		messageCount: 2,
		phase: "teach",
		pendingQuestion: false,
		pendingProblem: false,
	});

	it("resolves chat titles in a single listChats() call with zero getChat() calls", async () => {
		const nodes: GraphNode[] = [
			makeNode("n1", "chat_1"),
			makeNode("n2", "chat_1"),
			makeNode("n3", "chat_1"),
			makeNode("n4", "chat_2"),
			makeNode("n5", "chat_3"),
			makeNode("n6", "src_notes_a"),
			makeNode("n7", "src_notes_b"),
			makeNode("n8", "chat_deleted"),
			makeNode("n9", "chat_deleted"),
			makeNode("n10", "chat_deleted"),
		];
		const sources: NotesSource[] = [
			{ id: "chat_2", filePath: "/vault/should-not-win.md", importedAt: "2026-09-20T00:00:00.000Z", extractions: [] },
			{ id: "src_notes_a", filePath: "/vault/calculus.md", importedAt: "2026-09-20T00:00:00.000Z", extractions: [] },
			{ id: "src_notes_b", filePath: "/vault/linear.pdf", importedAt: "2026-09-20T00:00:00.000Z", extractions: [] },
		];
		let listCalls = 0;
		let getCalls = 0;
		const chatStore = {
			listChats: async () => {
				listCalls++;
				return [
					makeSummary("chat_1", "Calculus I"),
					makeSummary("chat_2", "Linear Algebra"),
					makeSummary("chat_3", "Probability"),
				];
			},
			getChat: async () => {
				getCalls++;
				throw new Error("getChat should not be called when listChats resolves all chat titles");
			},
		} as unknown as ChatStore;
		const graphStore = {
			readNodes: () => nodes,
			readChains: () => [],
			readSources: () => sources,
			readPositions: () => ({}),
		} as unknown as GraphStore;

		const snap = await graphSnapshot({ chatStore, graphStore });
		assert.equal(listCalls, 1, "listChats is called once per snapshot");
		assert.equal(getCalls, 0, "no N+1 getChat calls occur");
		assert.deepEqual(snap.sessions, {
			chat_1: "Calculus I",
			chat_2: "Linear Algebra",
			chat_3: "Probability",
		});
		assert.deepEqual(snap.fileSources, {
			src_notes_a: "/vault/calculus.md",
			src_notes_b: "/vault/linear.pdf",
		});
		assert.equal(snap.nodeSessions["n8"], undefined, "deleted chat is omitted from nodeSessions");
		assert.deepEqual(snap.nodeSessions["n4"], ["chat_2"], "chat takes precedence over colliding source id");
		const clusterById = new Map(snap.clusters.map((c) => [c.id, c]));
		assert.equal(clusterById.get("chat_1")?.label, "Calculus I");
		assert.equal(clusterById.get("chat_deleted")?.label, null, "deleted birth session stays unlabeled");
	});

	it("skips listChats() and getChat() on an empty graph", async () => {
		let listCalls = 0;
		let getCalls = 0;
		const chatStore = {
			listChats: () => {
				listCalls++;
				return [];
			},
			getChat: () => {
				getCalls++;
				return null;
			},
		} as unknown as ChatStore;
		const graphStore = {
			readNodes: () => [],
			readChains: () => [],
			readSources: () => [],
			readPositions: () => ({}),
		} as unknown as GraphStore;

		const snap = await graphSnapshot({ chatStore, graphStore });
		assert.equal(listCalls, 0);
		assert.equal(getCalls, 0);
		assert.deepEqual(snap.sessions, {});
		assert.deepEqual(snap.fileSources, {});
	});

	it("falls back to getChat() when listChats is absent or omits title", async () => {
		const record = (id: string, title: string): ChatRecord => ({
			id,
			title,
			createdAt: "2026-09-20T00:00:00.000Z",
			updatedAt: "2026-09-21T00:00:00.000Z",
			messages: [],
		});

		let fallbackWithoutList = 0;
		const snapWithoutList = await graphSnapshot({
			chatStore: {
				getChat: (id: string) => {
					fallbackWithoutList++;
					return id === "chat_only" ? record(id, "Fallback Title") : null;
				},
			} as unknown as ChatStore,
			graphStore: {
				readNodes: () => [makeNode("n1", "chat_only")],
				readChains: () => [],
				readSources: () => [],
				readPositions: () => ({}),
			} as unknown as GraphStore,
		});
		assert.equal(fallbackWithoutList, 1);
		assert.deepEqual(snapWithoutList.sessions, { chat_only: "Fallback Title" });

		let fallbackPartial = 0;
		const snapPartial = await graphSnapshot({
			chatStore: {
				listChats: () => [{ id: "chat_partial", kind: "teach" }],
				getChat: (id: string) => {
					fallbackPartial++;
					return id === "chat_partial" ? record(id, "Hydrated Title") : null;
				},
			} as unknown as ChatStore,
			graphStore: {
				readNodes: () => [makeNode("n1", "chat_partial")],
				readChains: () => [],
				readSources: () => [],
				readPositions: () => ({}),
			} as unknown as GraphStore,
		});
		assert.equal(fallbackPartial, 1);
		assert.deepEqual(snapPartial.sessions, { chat_partial: "Hydrated Title" });
	});
});
