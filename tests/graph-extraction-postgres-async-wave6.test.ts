/**
 * Wave 6 PostgreSQL async & multi-tenant regression tests for:
 *   - src/agent/tools/graph.ts (loadGraphNodes, prepareAuditorReviewAsync,
 *     find_candidates, list_sessions, list_propositions, proberGraphTools)
 *   - src/agent/subagents/extraction.ts (awaited getChat / appendExtractionUsage /
 *     appendSourceUsage / upsertSource, owner-scoped extractionStatuses,
 *     abortExtraction, inFlight, and per-owner audit lock).
 *
 * Every store double returns genuine delayed Promises (simulating
 * createPostgresGraphStore / createPostgresChatStore) so any sync assumption
 * (`expectSync`, missing `await`, `!Promise` truthiness bug, unhandled
 * rejection) fails immediately.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
	type FauxResponseStep,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import {
	abortExtraction,
	createExtractionPipeline,
	extractionStatuses,
	NotesImportError,
} from "../src/agent/subagents/extraction.ts";
import {
	prepareAuditorReview,
	prepareAuditorReviewAsync,
	proberGraphTools,
	type AuditorCandidateBatch,
} from "../src/agent/tools/graph.ts";
import type {
	ChatRecord,
	ChatSummary,
	CoverageEntry,
	ExtractionRunUsage,
	GraphChain,
	GraphNode,
	NotesSource,
	Position,
	SessionCheckpoint,
} from "../src/core/contracts.ts";
import type { LhMessage } from "../src/core/native-messages.ts";
import { runAsOwner } from "../src/core/owner-scope.ts";
import type { ChatStore, GraphStore } from "../src/core/ports.ts";

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";

const delay = (ms = 2) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function asyncVal<T>(value: T, ms = 1): Promise<T> {
	await delay(ms);
	return value;
}

async function until(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error("until() timed out");
		await delay(5);
	}
}

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({});
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function submitModel(toolName: string, payload: unknown, onCall?: () => void): PiEngine {
	return fauxEngine([
		() => {
			onCall?.();
			return fauxAssistantMessage(
				[fauxToolCall(toolName, payload as ToolCall["arguments"])],
				{ stopReason: "toolUse" },
			);
		},
	]);
}

function teacherMessage(id: string, text: string): LhMessage {
	return {
		id,
		role: "assistant",
		content: [{ type: "text", text }],
		api: "faux",
		provider: "faux",
		model: "faux",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	} as unknown as LhMessage;
}

function makeChat(id: string, title: string, messages: LhMessage[]): ChatRecord {
	const now = "2026-10-01T10:00:00.000Z";
	return {
		id,
		title,
		createdAt: now,
		updatedAt: now,
		messages,
	};
}

function makeNode(
	id: string,
	name: string,
	statement: string,
	chatId: string,
	aliases: string[] = [],
): GraphNode {
	return {
		id,
		name,
		statement,
		aliases,
		createdAt: "2026-10-01T00:00:00.000Z",
		provenance: [{ chatId, messageId: "m1" }],
	};
}

interface AsyncStoreHooks {
	upsertSourceDelayMs?: number;
	appendSourceUsageDelayMs?: number;
	appendExtractionUsageDelayMs?: number;
	onUpsertSourceStart?: (source: NotesSource) => void;
	onUpsertSourceDone?: (source: NotesSource) => void;
	onAppendExtractionUsage?: (chatId: string, entry: ExtractionRunUsage) => Promise<void> | void;
	onAppendSourceUsage?: (sourceId: string, entry: ExtractionRunUsage) => Promise<void> | void;
	onGetChat?: (chatId: string, record: ChatRecord | null) => Promise<ChatRecord | null> | ChatRecord | null;
}

/** Fully async (Promise-returning) GraphStore + ChatStore double simulating PostgreSQL. */
function createAsyncStores(
	initial: {
		nodes?: GraphNode[];
		chains?: GraphChain[];
		chats?: ChatRecord[];
		sources?: NotesSource[];
	} = {},
	hooks: AsyncStoreHooks = {},
) {
	const nodes: GraphNode[] = (initial.nodes ?? []).map((n) => structuredClone(n));
	const chains: GraphChain[] = (initial.chains ?? []).map((c) => structuredClone(c));
	const checkpoints: SessionCheckpoint[] = [];
	const coverage: CoverageEntry[] = [];
	const sources = new Map<string, NotesSource>((initial.sources ?? []).map((s) => [s.id, structuredClone(s)]));
	const positions = new Map<string, Position>();
	const chats = new Map<string, ChatRecord>((initial.chats ?? []).map((c) => [c.id, structuredClone(c)]));

	const graphStore: GraphStore = {
		async appendNode(n: GraphNode) {
			await delay(1);
			nodes.push(structuredClone(n));
		},
		async readNodes() {
			return asyncVal(nodes.map((n) => structuredClone(n)));
		},
		async appendChain(c: GraphChain) {
			await delay(1);
			chains.push(structuredClone(c));
		},
		async readChains() {
			return asyncVal(chains.map((c) => structuredClone(c)));
		},
		async appendCheckpoint(cp: SessionCheckpoint) {
			await delay(1);
			checkpoints.push(structuredClone(cp));
		},
		async readCheckpoints() {
			return asyncVal(checkpoints.map((cp) => structuredClone(cp)));
		},
		async appendCoverage(entry: CoverageEntry) {
			await delay(1);
			coverage.push(structuredClone(entry));
		},
		async readCoverage() {
			return asyncVal(coverage.map((entry) => structuredClone(entry)));
		},
		async upsertSource(source: NotesSource) {
			hooks.onUpsertSourceStart?.(source);
			await delay(hooks.upsertSourceDelayMs ?? 1);
			const prev = sources.get(source.id);
			sources.set(source.id, { ...structuredClone(source), extractions: structuredClone(prev?.extractions ?? []) });
			hooks.onUpsertSourceDone?.(source);
		},
		async readSources() {
			return asyncVal([...sources.values()].map((s) => structuredClone(s)));
		},
		async deleteSources(ids: ReadonlySet<string>) {
			await delay(1);
			let count = 0;
			for (const id of ids) if (sources.delete(id)) count++;
			return count;
		},
		async appendSourceUsage(id: string, entry: ExtractionRunUsage) {
			await delay(hooks.appendSourceUsageDelayMs ?? 1);
			await hooks.onAppendSourceUsage?.(id, entry);
			const source = sources.get(id);
			if (!source) return;
			if (!source.extractions?.some((r) => r.startedAt === entry.startedAt)) {
				source.extractions = [...(source.extractions ?? []), structuredClone(entry)];
			}
		},
		async readPositions() {
			return asyncVal(Object.fromEntries([...positions].map(([k, v]) => [k, { ...v }])));
		},
		async writePositions(next: Record<string, Position>) {
			await delay(1);
			positions.clear();
			for (const [k, v] of Object.entries(next)) positions.set(k, { ...v });
		},
		async rewriteLedgers(next) {
			await delay(1);
			if (next.nodes) nodes.splice(0, nodes.length, ...next.nodes.map((n) => structuredClone(n)));
			if (next.chains) chains.splice(0, chains.length, ...next.chains.map((c) => structuredClone(c)));
			if (next.coverage) coverage.splice(0, coverage.length, ...next.coverage.map((c) => structuredClone(c)));
			if (next.checkpoints) checkpoints.splice(0, checkpoints.length, ...next.checkpoints.map((c) => structuredClone(c)));
		},
	};

	const chatStore: ChatStore = {
		async createChat(title, kind) {
			await delay(1);
			const now = new Date().toISOString();
			const record: ChatRecord = {
				id: `chat_${Math.random().toString(36).slice(2, 10)}`,
				title,
				createdAt: now,
				updatedAt: now,
				messages: [],
				...(kind === "practice" ? { kind: "practice" as const } : {}),
			};
			chats.set(record.id, structuredClone(record));
			return record;
		},
		async getChat(id) {
			await delay(1);
			const found = chats.get(id);
			const clone = found ? structuredClone(found) : null;
			return hooks.onGetChat ? await hooks.onGetChat(id, clone) : clone;
		},
		async listChats() {
			return asyncVal(
				[...chats.values()].map((c): ChatSummary => ({
					id: c.id,
					title: c.title,
					kind: c.kind === "practice" ? "practice" : "teach",
					createdAt: c.createdAt,
					updatedAt: c.updatedAt,
					messageCount: c.messages.length,
					phase: "teach",
					pendingQuestion: false,
					pendingProblem: false,
				})),
			);
		},
		async saveMessages(id, messages) {
			await delay(1);
			const record = chats.get(id);
			if (!record) throw new Error(`Chat not found: ${id}`);
			record.messages = structuredClone(messages);
		},
		async saveImageSnapshot() {
			await delay(1);
		},
		async saveTree() {
			await delay(1);
		},
		async appendTurnUsage() {
			await delay(1);
		},
		async appendExtractionUsage(id, entry) {
			await delay(hooks.appendExtractionUsageDelayMs ?? 1);
			await hooks.onAppendExtractionUsage?.(id, entry);
			const record = chats.get(id);
			if (!record) throw new Error(`Chat not found: ${id}`);
			if (!record.extractions?.some((r) => r.startedAt === entry.startedAt)) {
				record.extractions = [...(record.extractions ?? []), structuredClone(entry)];
			}
		},
		async saveSettings() {
			await delay(1);
		},
		async renameChat(id, title) {
			await delay(1);
			const record = chats.get(id);
			if (!record) throw new Error(`Chat not found: ${id}`);
			record.title = title;
			return structuredClone(record);
		},
		async deleteChat(id) {
			await delay(1);
			return chats.delete(id);
		},
		async updateSideChats() {
			return asyncVal(null);
		},
	};

	return {
		graphStore,
		chatStore,
		state: { nodes, chains, checkpoints, coverage, sources, positions, chats },
	};
}

// ─── 1. Auditor & prober graph tools with async PostgreSQL-like stores ───────

describe("graph tools with async PostgreSQL-like stores", () => {
	it("prepareAuditorReviewAsync supports find_candidates, list_sessions, and list_propositions without expectSync crash", async () => {
		const seedNodes = [
			makeNode("n1", "Will to power", "The will to power is Nietzsche's central drive.", "c1", ["power drive"]),
			makeNode("n2", "Eternal recurrence", "Eternal recurrence asks whether one would affirm living the same life again.", "c1"),
		];
		const { chatStore, graphStore } = createAsyncStores({
			nodes: seedNodes,
			chats: [makeChat("c1", "Nietzsche seminar", [])],
		});

		const review = await prepareAuditorReviewAsync({ chatStore, graphStore }, [
			{ id: "p1", name: "Power drive", statement: "power drive", aliases: [] },
		]);

		assert.deepEqual(review.initialCandidates.matches[0]?.candidateIds, ["n1"]);
		assert.equal(review.initialCandidates.candidates[0]?.statement, seedNodes[0]!.statement);

		const findOut = (
			await review.tools.find_candidates!.execute!("tc_find", {
				propositions: [{ id: "p1", hints: ["living again"] }],
			})
		).details as AuditorCandidateBatch;
		assert.ok(findOut.matches[0]!.candidateIds.includes("n1"));
		assert.ok(findOut.matches[0]!.candidateIds.includes("n2"));

		const sessionsOut = (await review.tools.list_sessions!.execute!("tc_sess", {})).details as string;
		assert.match(sessionsOut, /1 session\(s\):/);
		assert.match(sessionsOut, /Nietzsche seminar \(chat, 2 propositions\) — id: c1/);

		const propsOut = (
			await review.tools.list_propositions!.execute!("tc_props", { session: "c1" })
		).details as string;
		assert.match(propsOut, /2 proposition\(s\) born in this session:/);
		assert.match(propsOut, /- n1 :: Will to power/);
		assert.match(propsOut, /statement: The will to power is Nietzsche's central drive\./);
		assert.match(propsOut, /- n2 :: Eternal recurrence/);
	});

	it("prepareAuditorReview with empty propositions or preloaded nodes also works with async stores", async () => {
		const seedNodes = [makeNode("n1", "Entropy", "Entropy measures unavailable energy in a closed system.", "c1")];
		const { chatStore, graphStore } = createAsyncStores({
			nodes: seedNodes,
			chats: [makeChat("c1", "Thermodynamics", [])],
		});

		const emptyReview = prepareAuditorReview({ chatStore, graphStore });
		assert.deepEqual(emptyReview.initialCandidates, { matches: [], candidates: [] });
		const propsOut = (
			await emptyReview.tools.list_propositions!.execute!("tc_p", { session: "c1" })
		).details as string;
		assert.match(propsOut, /Entropy measures unavailable energy/);

		const preloadedReview = prepareAuditorReview(
			{ chatStore, graphStore },
			[{ id: "p1", name: "Entropy", statement: "unavailable energy", aliases: [] }],
			seedNodes,
		);
		assert.deepEqual(preloadedReview.initialCandidates.matches[0]?.candidateIds, ["n1"]);
		const findOut = (
			await preloadedReview.tools.find_candidates!.execute!("tc_f", { propositions: [{ id: "p1" }] })
		).details as AuditorCandidateBatch;
		assert.deepEqual(findOut, preloadedReview.initialCandidates);
	});

	it("proberGraphTools works with async GraphStore and ChatStore", async () => {
		const { chatStore, graphStore } = createAsyncStores({
			nodes: [makeNode("n1", "Water cycle", "Water circulates continuously.", "c1")],
			chats: [makeChat("c1", "Hydrology", [])],
		});
		const tools = proberGraphTools({ chatStore, graphStore });
		const sessions = (await tools.list_sessions!.execute!("tc1", {})).details as string;
		assert.match(sessions, /Hydrology \(chat, 1 proposition/);
		const props = (await tools.list_propositions!.execute!("tc2", { session: "c1" })).details as string;
		assert.match(props, /- Water cycle/);
		assert.ok(!props.includes("Water circulates continuously."));
	});
});

// ─── 2. extraction.ts async ChatStore / GraphStore awaits ───────────────────

describe("extraction pipeline with async PostgreSQL-like stores", () => {
	it("runs full chat extraction where the auditor calls find_candidates, list_sessions, and list_propositions and awaits appendExtractionUsage", async () => {
		let usageWriteDone = false;
		const existing = makeNode(
			"n_existing",
			"Derivative",
			"The derivative is the instantaneous rate of change.",
			"chat_prev",
			["instantaneous rate of change"],
		);
		const chat = makeChat("chat_async_full", "Calculus", [
			teacherMessage("m1", "The derivative measures instantaneous rate of change, and the chain rule differentiates compositions."),
		]);
		const { chatStore, graphStore, state } = createAsyncStores(
			{
				nodes: [existing],
				chats: [makeChat("chat_prev", "Limits", []), chat],
			},
			{
				appendExtractionUsageDelayMs: 25,
				onAppendExtractionUsage: () => {
					usageWriteDone = true;
				},
			},
		);

		const extractor = submitModel("submit_findings", {
			propositions: [
				{
					id: "p1",
					name: "Rate of change",
					statement: "Instantaneous rate of change of a function",
					aliases: [],
					messageId: "m1",
				},
				{
					id: "p2",
					name: "Chain rule",
					statement: "The derivative of f(g(x)) equals f'(g(x)) * g'(x).",
					aliases: [],
					messageId: "m1",
				},
			],
			chains: [{ premises: ["p1"], conclusion: "p2" }],
		});

		const auditor = fauxEngine([
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("find_candidates", { propositions: [{ id: "p1" }] }),
						fauxToolCall("list_sessions", {}),
						fauxToolCall("list_propositions", { session: "chat_prev" }),
					],
					{ stopReason: "toolUse" },
				),
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("submit_review", {
							links: [{ id: "p1", linkTo: "n_existing" }],
						}),
					],
					{ stopReason: "toolUse" },
				),
		]);

		const pipeline = createExtractionPipeline({ chatStore, graphStore, extractor, auditor });
		const stats = await pipeline.runExtraction(chat.id);

		assert.equal(stats.nodes, 1, "p1 linked to n_existing; p2 created");
		assert.equal(stats.chains, 1);
		assert.equal(usageWriteDone, true, "appendExtractionUsage was awaited before runExtraction resolved");
		const storedChat = state.chats.get(chat.id)!;
		assert.equal(storedChat.extractions?.length, 1, "usage entry persisted durably");
		assert.equal(storedChat.extractions?.[0]?.stats?.nodes, 1);
	});

	it("awaits chatStore.getChat in persistRunUsage and skips appendExtractionUsage when the chat was deleted mid-run", async () => {
		let appendCalled = 0;
		const chat = makeChat("chat_deleted_midrun", "Ephemeral", [
			teacherMessage("m1", "Thermodynamics describes heat and work."),
		]);
		const { chatStore, graphStore, state } = createAsyncStores(
			{ chats: [chat] },
			{
				onAppendExtractionUsage: () => {
					appendCalled++;
					throw new Error("appendExtractionUsage must not be called for a deleted chat");
				},
			},
		);

		const extractor = submitModel("submit_findings", {
			propositions: [
				{
					id: "p1",
					name: "First law",
					statement: "Energy is conserved in isolated systems.",
					aliases: [],
					messageId: "m1",
				},
			],
			chains: [],
		});
		const auditor = submitModel("submit_review", { links: [] }, () => {
			// Simulate the user deleting the chat while the auditor is running.
			state.chats.delete(chat.id);
		});

		const pipeline = createExtractionPipeline({ chatStore, graphStore, extractor, auditor });
		const stats = await pipeline.runExtraction(chat.id);

		assert.deepEqual(stats, { nodes: 0, chains: 0 }, "deleted chat aborts merge cleanly");
		assert.equal(appendCalled, 0, "await chatStore.getChat saw null and skipped appendExtractionUsage");
		assert.equal(state.nodes.length, 0, "nothing merged for deleted chat");
	});

	it("ignores TOCTOU chat disappearance between getChat and appendExtractionUsage without unhandled rejection", async () => {
		const chat = makeChat("chat_toctou", "Raced deletion", [
			teacherMessage("m1", "Noether's theorem links symmetries and conservation laws."),
		]);
		let getChatCalls = 0;
		const { chatStore, graphStore, state } = createAsyncStores(
			{ chats: [chat] },
			{
				onGetChat: (_id, record) => {
					getChatCalls++;
					// Call 1: runExtraction start, Call 2: pre-merge liveness guard,
					// Call 3: persistRunUsage pre-check -> pretend still present, then delete right before append!
					if (getChatCalls === 3) state.chats.delete(chat.id);
					return record;
				},
			},
		);

		const pipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			extractor: submitModel("submit_findings", {
				propositions: [
					{
						id: "p1",
						name: "Noether's theorem",
						statement: "Continuous symmetries imply conservation laws.",
						aliases: [],
						messageId: "m1",
					},
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [] }),
		});

		const stats = await pipeline.runExtraction(chat.id);
		assert.equal(stats.nodes, 1);
		assert.ok(getChatCalls >= 4, "re-checked chat existence after append threw Chat not found");
	});

	it("awaits graphStore.upsertSource BEFORE running notes extraction and awaits graphStore.appendSourceUsage before resolving", async () => {
		const events: string[] = [];
		const { chatStore, graphStore, state } = createAsyncStores(
			{},
			{
				upsertSourceDelayMs: 25,
				appendSourceUsageDelayMs: 25,
				onUpsertSourceStart: () => events.push("upsert:start"),
				onUpsertSourceDone: () => events.push("upsert:done"),
				onAppendSourceUsage: () => {
					events.push("usage:done");
				},
			},
		);

		const extractor = submitModel(
			"submit_findings",
			{
				propositions: [
					{
						id: "p1",
						name: "Bayes' theorem",
						statement: "Posterior probability is proportional to likelihood times prior.",
						aliases: [],
					},
				],
				chains: [],
			},
			() => events.push("extractor:start"),
		);
		const auditor = submitModel("submit_review", { links: [] });

		const pipeline = createExtractionPipeline({ chatStore, graphStore, extractor, auditor });
		const stats = await pipeline.importNotes({
			filePath: "probability/bayes.md",
			text: "Bayes theorem relates conditional probabilities.",
		});

		assert.deepEqual(stats, { nodes: 1, chains: 0 });
		assert.deepEqual(events, ["upsert:start", "upsert:done", "extractor:start", "usage:done"]);
		const [source] = [...state.sources.values()];
		assert.ok(source, "source was persisted");
		assert.equal(source.extractions?.length, 1, "source usage persisted before importNotes resolved");
	});

	it("catches async upsertSource rejection cleanly as NotesImportError and releases inFlight for retry", async () => {
		let failOnce = true;
		const { chatStore, graphStore, state } = createAsyncStores({});
		const flakyGraphStore: GraphStore = {
			...graphStore,
			async upsertSource(source) {
				await delay(5);
				if (failOnce) {
					failOnce = false;
					throw new Error("postgres upsert timeout");
				}
				return graphStore.upsertSource(source);
			},
		};

		const pipeline = createExtractionPipeline({
			chatStore,
			graphStore: flakyGraphStore,
			extractor: submitModel("submit_findings", { propositions: [], chains: [] }),
			auditor: submitModel("submit_review", { links: [] }),
		});

		await assert.rejects(
			pipeline.importNotes({ filePath: "async-fail.md", text: "hello" }),
			(err: unknown) => {
				assert.ok(err instanceof NotesImportError);
				assert.equal(err.outcome, "failed");
				assert.match(err.message, /postgres upsert timeout/);
				return true;
			},
		);

		// Retry succeeds: inFlight lock was released properly.
		const retry = await pipeline.importNotes({ filePath: "async-fail.md", text: "hello" });
		assert.deepEqual(retry, { nodes: 0, chains: 0 });
		assert.equal(state.sources.size, 1);
	});

	it("catches async appendSourceUsage rejection cleanly as NotesImportError without unhandled rejection", async () => {
		const { chatStore, graphStore } = createAsyncStores(
			{},
			{
				appendSourceUsageDelayMs: 5,
				onAppendSourceUsage: () => {
					throw new Error("postgres appendSourceUsage failure");
				},
			},
		);

		const pipeline = createExtractionPipeline({
			chatStore,
			graphStore,
			extractor: submitModel("submit_findings", {
				propositions: [
					{ id: "p1", name: "Entropy", statement: "Disorder increases in closed systems.", aliases: [] },
				],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [] }),
		});

		await assert.rejects(
			pipeline.importNotes({ filePath: "usage-fail.md", text: "entropy notes" }),
			(err: unknown) => {
				assert.ok(err instanceof NotesImportError);
				assert.equal(err.outcome, "failed");
				assert.equal(err.partialStats.nodes, 1, "already merged node retained in partialStats");
				assert.match(err.message, /postgres appendSourceUsage failure/);
				return true;
			},
		);
	});
});

// ─── 3. Multi-tenant owner isolation for active extraction runs ─────────────

describe("multi-tenant owner isolation in extraction status & control", () => {
	it("isolates extractionStatuses(), abortExtraction(), and same-path notes inFlight between Owner A and Owner B", async () => {
		let releaseA!: () => void;
		const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
		let releaseB!: () => void;
		const gateB = new Promise<void>((resolve) => { releaseB = resolve; });

		const storesA = createAsyncStores({
			chats: [makeChat("chat_a", "Alice private topic", [teacherMessage("m1", "Alice secret lesson")])],
		});
		const storesB = createAsyncStores({
			chats: [makeChat("chat_b", "Bob private topic", [teacherMessage("m1", "Bob lesson")])],
		});

		const gatedExtractor = (gate: Promise<void>, messageId?: string) =>
			fauxEngine([
				async () => {
					await gate;
					return fauxAssistantMessage(
						[
							fauxToolCall("submit_findings", {
								propositions: [
									{
										id: "p1",
										name: "Idea",
										statement: "A core idea.",
										aliases: [],
										...(messageId ? { messageId } : {}),
									},
								],
								chains: [],
							}),
						],
						{ stopReason: "toolUse" },
					);
				},
			]);

		const pipelineA = createExtractionPipeline({
			chatStore: storesA.chatStore,
			graphStore: storesA.graphStore,
			extractor: gatedExtractor(gateA, "m1"),
			auditor: submitModel("submit_review", { links: [] }),
		});
		const pipelineANotes = createExtractionPipeline({
			chatStore: storesA.chatStore,
			graphStore: storesA.graphStore,
			extractor: gatedExtractor(gateA),
			auditor: submitModel("submit_review", { links: [] }),
		});
		const pipelineBNotes = createExtractionPipeline({
			chatStore: storesB.chatStore,
			graphStore: storesB.graphStore,
			extractor: gatedExtractor(gateB),
			auditor: submitModel("submit_review", { links: [] }),
		});

		const runAChat = runAsOwner(OWNER_A, () => pipelineA.runExtraction("chat_a"));
		const runANotes = runAsOwner(OWNER_A, () =>
			pipelineANotes.importNotes({ filePath: "shared-name.md", text: "Alice notes" }),
		);
		// Attach rejection observer immediately since abortExtraction rejects runANotes
		// while we still await runBNotes and runAChat.
		const runANotesOutcome = runANotes.then(
			(value) => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		);

		try {
			await until(() => runAsOwner(OWNER_A, () => extractionStatuses().length === 2));

			// Owner A sees both of Owner A's runs; Owner B sees NOTHING.
			const statusA = runAsOwner(OWNER_A, () => extractionStatuses());
			const statusB = runAsOwner(OWNER_B, () => extractionStatuses());
			assert.equal(statusA.length, 2);
			assert.deepEqual(statusB, [], "Owner B must not see Owner A's running chat or notes extractions");

			const notesSrcId = statusA.find((r) => r.kind === "notes")!.chatId;

			// Owner B cannot abort Owner A's chat or notes extractions even knowing the IDs.
			assert.equal(runAsOwner(OWNER_B, () => abortExtraction("chat_a")), false);
			assert.equal(runAsOwner(OWNER_B, () => abortExtraction(notesSrcId)), false);
			assert.equal(
				runAsOwner(OWNER_A, () => extractionStatuses().every((r) => !r.controller.signal.aborted)),
				true,
				"Owner A's runs stay un-aborted after cross-tenant abort attempts",
			);

			// Owner B can concurrently import a notes file with the EXACT SAME filePath!
			const runBNotes = runAsOwner(OWNER_B, () =>
				pipelineBNotes.importNotes({ filePath: "shared-name.md", text: "Bob notes" }),
			);
			await until(() => runAsOwner(OWNER_B, () => extractionStatuses().length === 1));
			assert.equal(runAsOwner(OWNER_A, () => extractionStatuses().length), 2, "Owner A still sees only Owner A's 2 runs");
			assert.equal(runAsOwner(OWNER_B, () => extractionStatuses().length), 1, "Owner B sees only Owner B's 1 run");

			// Owner A aborting its own notes source does NOT abort Owner B's identical-path notes import.
			assert.equal(runAsOwner(OWNER_A, () => abortExtraction(notesSrcId)), true);
			assert.equal(
				runAsOwner(OWNER_B, () => extractionStatuses()[0]?.controller.signal.aborted),
				false,
				"Owner B's same-path import is unaffected by Owner A's abort",
			);

			releaseB();
			const statsB = await runBNotes;
			assert.deepEqual(statsB, { nodes: 1, chains: 0 });
		} finally {
			releaseA();
			releaseB();
		}

		await runAChat;
		const notesA = await runANotesOutcome;
		assert.equal(notesA.ok, false);
		assert.ok(notesA.error instanceof NotesImportError && notesA.error.outcome === "aborted");
		assert.deepEqual(runAsOwner(OWNER_A, () => extractionStatuses()), []);
		assert.deepEqual(runAsOwner(OWNER_B, () => extractionStatuses()), []);
	});

	it("per-owner audit lock prevents Owner A's slow auditor from blocking Owner B's extraction", async () => {
		let releaseAuditA!: () => void;
		const gateAuditA = new Promise<void>((resolve) => { releaseAuditA = resolve; });

		const storesA = createAsyncStores({});
		const storesB = createAsyncStores({});

		const pipelineA = createExtractionPipeline({
			chatStore: storesA.chatStore,
			graphStore: storesA.graphStore,
			extractor: submitModel("submit_findings", {
				propositions: [{ id: "p1", name: "Alpha", statement: "Alpha claim.", aliases: [] }],
				chains: [],
			}),
			auditor: fauxEngine([
				async () => {
					await gateAuditA;
					return fauxAssistantMessage([fauxToolCall("submit_review", { links: [] })], { stopReason: "toolUse" });
				},
			]),
		});
		const pipelineB = createExtractionPipeline({
			chatStore: storesB.chatStore,
			graphStore: storesB.graphStore,
			extractor: submitModel("submit_findings", {
				propositions: [{ id: "p1", name: "Beta", statement: "Beta claim.", aliases: [] }],
				chains: [],
			}),
			auditor: submitModel("submit_review", { links: [] }),
		});

		const runA = runAsOwner(OWNER_A, () => pipelineA.importNotes({ filePath: "lock-test.md", text: "alpha" }));
		try {
			await until(() => runAsOwner(OWNER_A, () => extractionStatuses().some((r) => r.phase === "auditing")));
			// Owner B completes its entire extract -> audit -> merge while Owner A is STILL inside auditing.
			const statsB = await runAsOwner(OWNER_B, () => pipelineB.importNotes({ filePath: "lock-test.md", text: "beta" }));
			assert.deepEqual(statsB, { nodes: 1, chains: 0 });
			assert.equal(runAsOwner(OWNER_A, () => extractionStatuses().some((r) => r.phase === "auditing")), true);
		} finally {
			releaseAuditA();
		}
		assert.deepEqual(await runA, { nodes: 1, chains: 0 });
	});
});
