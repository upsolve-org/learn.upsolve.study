/**
 * Wave 6 regression tests — async PostgreSQL ChatStore + PromptOverrideStore
 * wiring across agent tools and live turn prompt composition:
 *
 *   1. `plan_init` (`src/agent/tools/plan.ts`):
 *      - awaits async `chatStore.getChat` (missing chat resolving `null` fails cleanly)
 *      - awaits async `chatStore.saveTree` BEFORE resolving its tool result
 *      - propagates async `saveTree` rejections cleanly (no unhandled rejection)
 *   2. `createPracticeGate` / `practiceTools` / `createPracticeAgent` (`src/agent/tools/practice.ts`, `src/agent/teacher-agent.ts`):
 *      - detects active problem when `chatStore.getChat` is async via `initialRecord`
 *      - rejects duplicate `problem` poses and allows `conclude` -> `problem`
 *      - guards `isPromiseLike` when `initialRecord` is omitted (never reads `.messages` off a Promise, observes rejected promises cleanly)
 *      - preserves sync FS `chatStore.getChat` behavior
 *   3. `show_image` (`src/agent/tools/show-image.ts`):
 *      - awaits async `chatStore.saveImageSnapshot` BEFORE resolving its tool result
 *      - propagates async `saveImageSnapshot` rejections cleanly (no unhandled rejection)
 *   4. PostgreSQL `promptOverrides` in live turns (`teacher-agent.ts`, `agent/side-chat.ts`, `server/chat-handler.ts`, `server/side-chat.ts`):
 *      - `composeInstructions` & `createTeacherAgent` / `createProberAgent` / `createPracticeAgent` apply preloaded async `promptOverrides` without reading local disk
 *      - `composeSideChatInstructions` applies preloaded async `promptOverrides` without reading local disk
 *      - `handleChatInput` & `sideChats` load overrides asynchronously via `stores.promptOverrides` and ignore conflicting local disk files
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type AssistantMessage,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ChatRecord, ImageSnapshot, PlanTree, ShowImageDetails } from "../src/core/contracts.ts";
import type { ChatStore, PromptOverrideStore, SettingsStore } from "../src/core/ports.ts";
import type { UserSettings } from "../src/core/settings.ts";
import {
	PRACTICE_PROBLEM_TOOL,
	newUserMessage,
	type LhMessage,
} from "../src/core/native-messages.ts";

// Isolate LH_DATA_DIR and LH_AUTH_FILE before any config-loading import.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "lh-agent-tools-pg-wave6-"));
const prevDataDir = process.env.LH_DATA_DIR;
const prevAuthFile = process.env.LH_AUTH_FILE;
const prevOpenRouterKey = process.env.OPENROUTER_API_KEY;
const prevOpenAiKey = process.env.OPENAI_API_KEY;
process.env.LH_DATA_DIR = TMP_ROOT;
process.env.LH_AUTH_FILE = path.join(TMP_ROOT, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");

const { PROMPTS_OVERRIDE_DIR } = await import("../config.ts");
const { planTools } = await import("../src/agent/tools/plan.ts");
const {
	concludeTool,
	createPracticeGate,
	practiceTools,
	problemTool,
} = await import("../src/agent/tools/practice.ts");
const { createShowImageTool } = await import("../src/agent/tools/show-image.ts");
const { setFileAccessPolicy } = await import("../src/agent/tools/file-access.ts");
const {
	composeInstructions,
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
} = await import("../src/agent/teacher-agent.ts");
const { composeSideChatInstructions } = await import("../src/agent/side-chat.ts");
const { handleChatInput } = await import("../src/server/chat-handler.ts");
const { createSideChatService, sideChats } = await import("../src/server/side-chat.ts");
const { configureStores, effectiveSettings, readPromptOverridesMap } = await import("../src/server/stores.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");

const TINY_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const IMG_SCRATCH = path.join(TMP_ROOT, "learner-images");
fs.mkdirSync(IMG_SCRATCH, { recursive: true });

// Track any unhandled rejections emitted during this test file.
const unhandledRejections: unknown[] = [];
const onUnhandledRejection = (reason: unknown) => {
	unhandledRejections.push(reason);
};
process.on("unhandledRejection", onUnhandledRejection);

afterEach(() => {
	assert.deepEqual(unhandledRejections, [], "no unhandled promise rejections may occur");
	unhandledRejections.length = 0;
	if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
	else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
	if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
	else process.env.OPENAI_API_KEY = prevOpenAiKey;
});

after(() => {
	process.off("unhandledRejection", onUnhandledRejection);
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	if (prevAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = prevAuthFile;
	if (prevOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
	else process.env.OPENROUTER_API_KEY = prevOpenRouterKey;
	if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
	else process.env.OPENAI_API_KEY = prevOpenAiKey;
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 15));
}

function makeChatRecord(overrides: Partial<ChatRecord> = {}): ChatRecord {
	const now = new Date().toISOString();
	return {
		id: "chat_pg_1",
		title: "Postgres async test chat",
		createdAt: now,
		updatedAt: now,
		messages: [],
		...overrides,
	};
}

const STAMPS = {
	api: "faux",
	provider: "test",
	model: "test-model",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
} as const;

function activeProblemMessages(): LhMessage[] {
	const pose: LhMessage & AssistantMessage = {
		id: "msg_pose_1",
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: "call_problem_1",
				name: PRACTICE_PROBLEM_TOOL,
				arguments: { statement: "Prove n(n+1) is even." },
			},
		],
		timestamp: 1,
		...STAMPS,
	};
	const ack: LhMessage & ToolResultMessage = {
		id: "msg_ack_1",
		role: "toolResult",
		toolCallId: "call_problem_1",
		toolName: PRACTICE_PROBLEM_TOOL,
		content: [{ type: "text", text: "Problem posed — the turn ends here." }],
		details: null,
		isError: false,
		timestamp: 2,
	};
	return [pose, ack];
}

const PROBLEM_INPUT = {
	statement: "Show that the sum of two odd integers is even.",
	mode: "recall",
	modelSolution: "Write (2a+1)+(2b+1)=2(a+b+1).",
} as const;

const CONCLUDE_INPUT = {
	outcome: "solved",
	verdict: "Clean algebraic proof.",
	rung: null,
	missClass: null,
	retest: false,
} as const;

function writeDiskOverride(segmentPath: string, text: string): () => void {
	const full = path.join(PROMPTS_OVERRIDE_DIR, ...segmentPath.split("/"));
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, text, "utf-8");
	return () => {
		fs.rmSync(full, { force: true });
	};
}

function makeAsyncPromptOverrideStore(entries: Record<string, string>): PromptOverrideStore & {
	listCalls: number;
	readCalls: string[];
} {
	const map = new Map(Object.entries(entries));
	const store = {
		listCalls: 0,
		readCalls: [] as string[],
		async listOverrides(): Promise<string[]> {
			store.listCalls++;
			await flushMicrotasks();
			return [...map.keys()].sort();
		},
		async readOverride(segmentPath: string): Promise<string | null> {
			store.readCalls.push(segmentPath);
			await flushMicrotasks();
			return map.get(segmentPath) ?? null;
		},
		async writeOverride(segmentPath: string, text: string): Promise<void> {
			await flushMicrotasks();
			map.set(segmentPath, text);
		},
		async deleteOverride(segmentPath: string): Promise<void> {
			await flushMicrotasks();
			map.delete(segmentPath);
		},
	};
	return store;
}

function makeAsyncChatStore(initial: ChatRecord[]): ChatStore {
	const records = new Map<string, ChatRecord>(initial.map((r) => [r.id, structuredClone(r)]));
	return {
		async createChat(title, kind) {
			await flushMicrotasks();
			const record = makeChatRecord({
				id: `chat_async_${records.size + 1}`,
				title,
				...(kind ? { kind } : {}),
			});
			records.set(record.id, structuredClone(record));
			return structuredClone(record);
		},
		async getChat(id) {
			await flushMicrotasks();
			const found = records.get(id);
			return found ? structuredClone(found) : null;
		},
		async listChats() {
			await flushMicrotasks();
			return [...records.values()].map(({ id, title, createdAt, updatedAt, kind, messages }) => ({
				id,
				title,
				createdAt,
				updatedAt,
				kind: kind ?? "teach",
				messageCount: messages.length,
				phase: "probe" as const,
				pendingQuestion: false,
				pendingProblem: false,
			}));
		},
		async saveMessages(id, messages) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.messages = structuredClone(messages);
			found.updatedAt = new Date().toISOString();
		},
		async saveImageSnapshot(id, snapshotId, image) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.imageSnapshots = { ...(found.imageSnapshots ?? {}), [snapshotId]: image };
		},
		async saveTree(id, tree) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.tree = structuredClone(tree);
		},
		async appendTurnUsage(id, entry) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.turns = [...(found.turns ?? []), entry];
		},
		async appendExtractionUsage(id, entry) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.extractions = [...(found.extractions ?? []), entry];
		},
		async saveSettings(id, settings) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.settings = structuredClone(settings);
		},
		async renameChat(id, title) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) throw new Error(`Chat not found: ${id}`);
			found.title = title;
			return structuredClone(found);
		},
		async deleteChat(id) {
			await flushMicrotasks();
			return records.delete(id);
		},
		async updateSideChats(id, update) {
			await flushMicrotasks();
			const found = records.get(id);
			if (!found) return null;
			const next = update(structuredClone(found.sideChats ?? []));
			found.sideChats = next.length ? next : undefined;
			return structuredClone(next);
		},
	};
}

function makeAsyncSettingsStore(settings: UserSettings | null): SettingsStore {
	let current = settings ? structuredClone(settings) : null;
	return {
		async readSettings() {
			await flushMicrotasks();
			return current ? structuredClone(current) : null;
		},
		async writeSettings(next) {
			await flushMicrotasks();
			current = structuredClone(next);
		},
	};
}

// ─── 1. plan_init async ChatStore ────────────────────────────────────────────

describe("plan_init awaits async PostgreSQL ChatStore", () => {
	const VALID_MERMAID = "graph TD\n  basics[Basics] --> chain[Chain rule]";

	it("awaits async getChat and returns an error when getChat resolves to null", async () => {
		let saveTreeCalls = 0;
		const asyncStore = {
			async getChat() {
				await flushMicrotasks();
				return null;
			},
			async saveTree() {
				saveTreeCalls++;
			},
		} as unknown as ChatStore;

		const { plan_init } = planTools({ chatId: "missing-chat", chatStore: asyncStore });
		const res = await plan_init!.execute("call_plan_missing", { mermaid: VALID_MERMAID });
		assert.deepEqual(res.details, { ok: false, error: "Chat not found: missing-chat" });
		assert.equal(saveTreeCalls, 0, "saveTree must not run when async getChat resolves null");
	});

	it("awaits async saveTree BEFORE resolving the tool result", async () => {
		const saveStarted = deferred<void>();
		const saveGate = deferred<void>();
		let savedTree: PlanTree | undefined;
		let saveFinished = false;
		let toolSettled = false;

		const asyncStore = {
			async getChat(id: string) {
				await flushMicrotasks();
				return makeChatRecord({ id });
			},
			async saveTree(_id: string, tree: PlanTree) {
				savedTree = tree;
				saveStarted.resolve();
				await saveGate.promise;
				saveFinished = true;
			},
		} as unknown as ChatStore;

		const { plan_init } = planTools({ chatId: "chat_pg_plan", chatStore: asyncStore });
		const pending = plan_init!.execute("call_plan_save", { mermaid: VALID_MERMAID }).then((res) => {
			toolSettled = true;
			return res;
		});

		await saveStarted.promise;
		await flushMicrotasks();
		assert.ok(savedTree, "saveTree should have been invoked with the validated tree");
		assert.equal(saveFinished, false, "saveTree is still pending");
		assert.equal(toolSettled, false, "plan_init must NOT resolve before async saveTree finishes");

		saveGate.resolve();
		const result = await pending;
		assert.equal(saveFinished, true);
		assert.equal(toolSettled, true);
		const details = result.details as { ok: boolean; tree: PlanTree };
		assert.equal(details.ok, true);
		assert.deepEqual(
			details.tree.nodes.map((n) => n.id),
			["basics", "chain"],
		);
		const textPayload = JSON.parse((result.content[0] as { text: string }).text) as {
			ok: boolean;
			nodeIds: string[];
		};
		assert.equal(textPayload.ok, true);
		assert.deepEqual(textPayload.nodeIds, ["basics", "chain"]);
	});

	it("propagates async saveTree rejections cleanly instead of unhandled rejections", async () => {
		const asyncStore = {
			async getChat(id: string) {
				await flushMicrotasks();
				return makeChatRecord({ id });
			},
			async saveTree() {
				await flushMicrotasks();
				throw new Error("PG connection reset during saveTree");
			},
		} as unknown as ChatStore;

		const { plan_init } = planTools({ chatId: "chat_pg_err", chatStore: asyncStore });
		await assert.rejects(
			() => plan_init!.execute("call_plan_err", { mermaid: VALID_MERMAID }),
			/PG connection reset during saveTree/,
		);
		await flushMicrotasks();
		assert.deepEqual(unhandledRejections, []);
	});
});

// ─── 2. Practice gate + createPracticeAgent with async ChatStore ─────────────

describe("createPracticeGate and createPracticeAgent handle async PostgreSQL ChatStore", () => {
	it("detects an active problem via initialRecord when chatStore.getChat is async and rejects duplicate poses", async () => {
		let getChatCalls = 0;
		const asyncChatStore = {
			async getChat(_id: string) {
				getChatCalls++;
				await flushMicrotasks();
				return makeChatRecord({ kind: "practice", messages: activeProblemMessages() });
			},
		};

		const initialRecord = makeChatRecord({
			id: "chat_prac_1",
			kind: "practice",
			messages: activeProblemMessages(),
		});
		const gate = createPracticeGate({
			chatId: initialRecord.id,
			chatStore: asyncChatStore,
			initialRecord,
		});
		assert.equal(gate.problemActive, true, "gate must detect active problem from initialRecord");
		assert.equal(getChatCalls, 0, "createPracticeGate must not invoke async chatStore.getChat when initialRecord is provided");

		const duplicate = await problemTool(gate).execute("call_dup", PROBLEM_INPUT as never);
		assert.equal(duplicate.isError, true);
		assert.deepEqual((duplicate.details as { problems: string[] }).problems, [
			"a problem is already active — call conclude on it before posing the next one",
		]);

		const concluded = await concludeTool(gate).execute("call_conclude", CONCLUDE_INPUT as never);
		assert.equal(concluded.isError, undefined);
		assert.equal(gate.problemActive, false);

		const nextPose = await problemTool(gate).execute("call_next", PROBLEM_INPUT as never);
		assert.equal(nextPose.isError, undefined);
		assert.equal(nextPose.terminate, true);
		assert.equal(gate.problemActive, true);
	});

	it("handles initialRecord: null cleanly without calling async chatStore.getChat", async () => {
		let getChatCalls = 0;
		const asyncChatStore = {
			async getChat() {
				getChatCalls++;
				return null;
			},
		};
		const gate = createPracticeGate({
			chatId: "chat_prac_null",
			chatStore: asyncChatStore,
			initialRecord: null,
		});
		assert.equal(gate.problemActive, false);
		assert.equal(getChatCalls, 0);
	});

	it("createPracticeAgent forwards initialRecord and rejects duplicate problem poses mid-turn", async () => {
		let getChatCalls = 0;
		const asyncChatStore = {
			async getChat() {
				getChatCalls++;
				return makeChatRecord({ kind: "practice", messages: activeProblemMessages() });
			},
		};
		const initialRecord = makeChatRecord({
			id: "chat_prac_agent",
			kind: "practice",
			messages: activeProblemMessages(),
		});

		const faux = createFauxCore({});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("problem", { ...PROBLEM_INPUT }, { id: "call_dup_pose" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("Let me help you with the active problem first.")]),
		]);
		const engine = { model: faux.getModel(), streamFn: faux.streamSimple };

		const agent = createPracticeAgent(
			{ chatId: initialRecord.id, chatStore: asyncChatStore, initialRecord },
			{ engine, messages: [...initialRecord.messages] },
		);
		assert.equal(getChatCalls, 0);

		await agent.prompt("Give me another problem");
		const dupResult = agent.state.messages.find(
			(m) => m.role === "toolResult" && m.toolCallId === "call_dup_pose",
		) as ToolResultMessage | undefined;
		assert.ok(dupResult, "duplicate problem tool call should have a toolResult");
		assert.equal(dupResult.isError, true, "duplicate problem pose must be rejected while a problem is active");
		assert.match(
			(dupResult.content[0] as { text: string }).text,
			/a problem is already active/,
		);
	});

	it("guards isPromiseLike when initialRecord is omitted on an async store (never reads .messages on a Promise or leaks rejections)", async () => {
		const resolvingAsyncStore = {
			async getChat() {
				return makeChatRecord({ kind: "practice", messages: activeProblemMessages() });
			},
		};
		assert.throws(
			() => createPracticeGate({ chatId: "chat_missing_initial", chatStore: resolvingAsyncStore }),
			/initialRecord/,
		);

		const rejectingAsyncStore = {
			async getChat() {
				throw new Error("simulated postgres timeout");
			},
		};
		assert.throws(
			() => createPracticeGate({ chatId: "chat_reject_initial", chatStore: rejectingAsyncStore }),
			/initialRecord/,
		);

		await flushMicrotasks();
		assert.deepEqual(unhandledRejections, [], "rejected getChat promise must be observed");
	});

	it("preserves synchronous chatStore.getChat behavior when initialRecord is omitted", () => {
		const syncActive = {
			getChat: () => ({ messages: activeProblemMessages(), kind: "practice" }),
		};
		assert.equal(createPracticeGate({ chatId: "c_sync", chatStore: syncActive }).problemActive, true);
		const tools = practiceTools({ chatId: "c_sync", chatStore: syncActive });
		assert.ok(tools.problem && tools.conclude);
	});
});

// ─── 3. show_image async ChatStore ───────────────────────────────────────────

describe("show_image awaits async PostgreSQL + S3 saveImageSnapshot", () => {
	it("awaits saveImageSnapshot BEFORE resolving its tool result", async () => {
		setFileAccessPolicy(() => ({ restricted: true, folders: [IMG_SCRATCH] }));
		const imagePath = path.join(IMG_SCRATCH, "diagram.gif");
		fs.writeFileSync(imagePath, TINY_GIF);

		const saveStarted = deferred<void>();
		const saveGate = deferred<void>();
		let savedSnapshot: ImageSnapshot | undefined;
		let savedSnapshotId: string | undefined;
		let saveFinished = false;
		let toolSettled = false;

		const asyncStore: Pick<ChatStore, "saveImageSnapshot"> = {
			async saveImageSnapshot(_chatId, snapshotId, image) {
				savedSnapshotId = snapshotId;
				savedSnapshot = image;
				saveStarted.resolve();
				await saveGate.promise;
				saveFinished = true;
			},
		};

		const tool = createShowImageTool({ chatId: "chat_img_1", chatStore: asyncStore });
		const pending = tool.execute("call_img_1", { path: imagePath, caption: "Async upload" }).then((res) => {
			toolSettled = true;
			return res;
		});

		await saveStarted.promise;
		await flushMicrotasks();
		assert.ok(savedSnapshot, "saveImageSnapshot should have been called after loading image");
		assert.equal(saveFinished, false, "S3/DB snapshot save is still pending");
		assert.equal(toolSettled, false, "show_image must NOT resolve before saveImageSnapshot completes");

		saveGate.resolve();
		const res = await pending;
		assert.equal(saveFinished, true);
		assert.equal(toolSettled, true);
		const details = res.details as ShowImageDetails;
		assert.equal(details.snapshotId, savedSnapshotId);
		assert.equal(details.caption, "Async upload");
		assert.match((res.content[0] as { text: string }).text, /Shown to the learner:/);
	});

	it("propagates async saveImageSnapshot rejections cleanly instead of unhandled rejections", async () => {
		setFileAccessPolicy(() => ({ restricted: true, folders: [IMG_SCRATCH] }));
		const imagePath = path.join(IMG_SCRATCH, "diagram-fail.gif");
		fs.writeFileSync(imagePath, TINY_GIF);

		const failingStore: Pick<ChatStore, "saveImageSnapshot"> = {
			async saveImageSnapshot() {
				await flushMicrotasks();
				throw new Error("RustFS putObject failed: 503");
			},
		};

		const tool = createShowImageTool({ chatId: "chat_img_fail", chatStore: failingStore });
		await assert.rejects(
			() => tool.execute("call_img_fail", { path: imagePath }),
			/RustFS putObject failed: 503/,
		);
		await flushMicrotasks();
		assert.deepEqual(unhandledRejections, []);
	});
});

// ─── 4. PostgreSQL promptOverrides in live turns & side-chat ─────────────────

describe("PostgreSQL promptOverrides in composeInstructions, side-chat, chat-handler, and server/side-chat", () => {
	it("composeInstructions and agent factories apply preloaded promptOverrides maps without reading local disk", () => {
		const cleanups = [
			writeDiskOverride("system-prompt.md", "DISK DECOY BASE — MUST NOT APPEAR"),
			writeDiskOverride("teacher/20-teaching.md", "DISK DECOY TEACHING — MUST NOT APPEAR"),
			writeDiskOverride("practice/00-base.md", "DISK DECOY PRACTICE — MUST NOT APPEAR"),
			writeDiskOverride("shared/10-voice.md", "DISK DECOY VOICE — MUST NOT APPEAR"),
		];
		try {
			const pgOverrides = new Map<string, string | null>([
				["system-prompt.md", "PG OVERRIDE BASE TEXT"],
				["teacher/20-teaching.md", "PG OVERRIDE TEACHING TEXT"],
				["practice/00-base.md", "PG OVERRIDE PRACTICE TEXT"],
				["shared/10-voice.md", null],
			]);
			const switches = {
				"system-prompt.md": true,
				"teacher/20-teaching.md": true,
				"practice/00-base.md": true,
				"shared/10-voice.md": true,
			};

			const teacherPrompt = composeInstructions("teacher", switches, pgOverrides);
			assert.ok(teacherPrompt.includes("PG OVERRIDE BASE TEXT"));
			assert.ok(teacherPrompt.includes("PG OVERRIDE TEACHING TEXT"));
			assert.ok(!teacherPrompt.includes("DISK DECOY"), "must ignore local disk overrides when promptOverrides map is passed");

			const proberPrompt = composeInstructions("prober", switches, pgOverrides);
			assert.ok(proberPrompt.includes("PG OVERRIDE BASE TEXT"));
			assert.ok(!proberPrompt.includes("DISK DECOY"));

			const practicePrompt = composeInstructions("practice", switches, pgOverrides);
			assert.ok(practicePrompt.includes("PG OVERRIDE PRACTICE TEXT"));
			assert.ok(!practicePrompt.includes("DISK DECOY"));

			// Passing an empty map with enabled switches also ignores local disk completely.
			const emptyMapPrompt = composeInstructions("teacher", switches, new Map());
			assert.ok(!emptyMapPrompt.includes("DISK DECOY"));

			// Omitting promptOverrides preserves the sync local disk fallback.
			const syncDiskPrompt = composeInstructions("teacher", { "teacher/20-teaching.md": true });
			assert.ok(syncDiskPrompt.includes("DISK DECOY TEACHING"));

			// Agent factories thread promptOverrides through AgentBuildOptions.
			const faux = createFauxCore({});
			const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
			const syncEmptyStore = { getChat: () => null };

			const teacher = createTeacherAgent(undefined, {
				engine,
				promptSwitches: switches,
				promptOverrides: pgOverrides,
			});
			assert.ok(teacher.state.systemPrompt.includes("PG OVERRIDE TEACHING TEXT"));
			assert.ok(!teacher.state.systemPrompt.includes("DISK DECOY"));

			const prober = createProberAgent(
				{
					chatId: "c_prober",
					chatStore: syncEmptyStore as unknown as ChatStore,
					deliver: () => {},
					jobStore: null as never,
					spawn: () => {},
				},
				{ engine, promptSwitches: switches, promptOverrides: pgOverrides },
			);
			assert.ok(prober.state.systemPrompt.includes("PG OVERRIDE BASE TEXT"));
			assert.ok(!prober.state.systemPrompt.includes("DISK DECOY"));

			const practice = createPracticeAgent(
				{ chatId: "c_practice", chatStore: syncEmptyStore, initialRecord: null },
				{ engine, promptSwitches: switches, promptOverrides: pgOverrides },
			);
			assert.ok(practice.state.systemPrompt.includes("PG OVERRIDE PRACTICE TEXT"));
			assert.ok(!practice.state.systemPrompt.includes("DISK DECOY"));
		} finally {
			for (const cleanup of cleanups) cleanup();
		}
	});

	it("composeSideChatInstructions applies preloaded promptOverrides without reading local disk", () => {
		const cleanup = writeDiskOverride("shared/10-voice.md", "DISK DECOY SIDE VOICE — MUST NOT APPEAR");
		try {
			const pgOverrides = new Map<string, string | null>([
				["shared/10-voice.md", "PG OVERRIDE SIDE VOICE"],
			]);
			const prompt = composeSideChatInstructions({ "shared/10-voice.md": true }, pgOverrides);
			assert.ok(prompt.includes("PG OVERRIDE SIDE VOICE"));
			assert.ok(!prompt.includes("DISK DECOY SIDE VOICE"));
			assert.ok(
				prompt.indexOf("## Side-answer brevity") > prompt.indexOf("PG OVERRIDE SIDE VOICE"),
				"side-specific brevity fragment remains last",
			);

			// Empty map ignores local disk even when switch is enabled.
			const emptyMap = composeSideChatInstructions({ "shared/10-voice.md": true }, new Map());
			assert.ok(!emptyMap.includes("DISK DECOY SIDE VOICE"));

			// Switch off ignores map override.
			const switchOff = composeSideChatInstructions({ "shared/10-voice.md": false }, pgOverrides);
			assert.ok(!switchOff.includes("PG OVERRIDE SIDE VOICE"));

			// Omitting promptOverrides preserves sync disk fallback.
			const diskFallback = composeSideChatInstructions({ "shared/10-voice.md": true });
			assert.ok(diskFallback.includes("DISK DECOY SIDE VOICE"));
		} finally {
			cleanup();
		}
	});

	it("handleChatInput preloads async stores.promptOverrides and threads them into live turns", async () => {
		process.env.OPENROUTER_API_KEY = "wave6-test-key";
		const cleanupDisk = writeDiskOverride("teacher/20-teaching.md", "DISK DECOY IN CHAT HANDLER");

		const chat = makeChatRecord({
			id: "chat_pg_prompt_live",
			settings: { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } },
		});
		const asyncChatStore = makeAsyncChatStore([chat]);
		const asyncSettings = makeAsyncSettingsStore({
			version: 1,
			agent: { prompts: { "teacher/20-teaching.md": true } },
		});
		const asyncPrompts = makeAsyncPromptOverrideStore({
			"teacher/20-teaching.md": "LIVE PG TEACHING OVERRIDE",
		});

		const restore = configureStores({
			chatStore: asyncChatStore,
			settingsStore: asyncSettings,
			promptOverrides: asyncPrompts,
		});
		try {
			const faux = createFauxCore({});
			let seenSystemPrompt = "";
			faux.setResponses([
				(context: TranscriptContext) => {
					seenSystemPrompt = JSON.stringify(context.messages.find((m) => m.role === "system") ?? "");
					return fauxAssistantMessage([fauxText("Live turn completed.")]);
				},
			]);
			const engine = { model: faux.getModel(), streamFn: faux.streamSimple };

			let receivedMap: ReadonlyMap<string, string | null> | undefined;
			const res = await handleChatInput(
				chat.id,
				{ type: "text", text: "Teach me derivatives" },
				(opts) => {
					receivedMap = opts.promptOverrides;
					return createTeacherAgent(undefined, {
						...opts,
						engine,
					});
				},
			);
			assert.equal(res.status, 200);
			const liveTurn = runningTurn(chat.id);
			if (liveTurn) await new Response(liveTurn.subscribe()).text();

			assert.ok(asyncPrompts.listCalls >= 1, "handleChatInput must load overrides from stores.promptOverrides");
			assert.ok(receivedMap instanceof Map, "agentOpts.promptOverrides must be populated");
			assert.equal(receivedMap?.get("teacher/20-teaching.md"), "LIVE PG TEACHING OVERRIDE");
			assert.ok(seenSystemPrompt.includes("LIVE PG TEACHING OVERRIDE"), "model prompt must use PostgreSQL override");
			assert.ok(!seenSystemPrompt.includes("DISK DECOY IN CHAT HANDLER"), "model prompt must ignore local disk override");
		} finally {
			restore();
			cleanupDisk();
		}
	});

	it("server/side-chat loads async stores.promptOverrides for both createSideChatService and production sideChats", async () => {
		process.env.OPENAI_API_KEY = "wave6-test-key";
		const cleanupDisk = writeDiskOverride("shared/10-voice.md", "DISK DECOY IN SIDE CHAT");

		const proseMsg: LhMessage = {
			...fauxAssistantMessage("The derivative is the instantaneous rate of change."),
			id: "msg_a_side_1",
		};
		const chat = makeChatRecord({
			id: "chat_pg_side_prompt",
			settings: { model: { provider: "openai", id: "gpt-4o-mini" } },
			messages: [newUserMessage("Explain derivatives"), proseMsg],
		});
		const asyncChatStore = makeAsyncChatStore([chat]);
		const asyncSettings = makeAsyncSettingsStore({
			version: 1,
			agent: { prompts: { "shared/10-voice.md": true } },
		});
		const asyncPrompts = makeAsyncPromptOverrideStore({
			"shared/10-voice.md": "LIVE PG SIDE CHAT VOICE OVERRIDE",
		});

		const restore = configureStores({
			chatStore: asyncChatStore,
			settingsStore: asyncSettings,
			promptOverrides: asyncPrompts,
		});
		try {
			// 1. Verify exact system prompt delivered through async readPromptOverridesMap + composeSideChatInstructions.
			const faux = createFauxCore({});
			const contexts: TranscriptContext[] = [];
			faux.setResponses([
				(context: TranscriptContext) => {
					contexts.push(context);
					return fauxAssistantMessage("Because h approaches 0.");
				},
			]);
			const engine = { model: faux.getModel(), streamFn: faux.streamSimple };
			const svc = createSideChatService({
				chatStore: asyncChatStore,
				engineFor: async () => engine,
				instructions: async () => {
					const [effective, overrides] = await Promise.all([
						effectiveSettings(),
						readPromptOverridesMap(),
					]);
					return composeSideChatInstructions(effective.agent.prompts, overrides);
				},
			});
			const askRes = await svc.ask(chat.id, {
				anchor: {
					messageId: proseMsg.id,
					partId: `${proseMsg.id}-t0`,
					blockIndex: 0,
					blockText: "The derivative is the instantaneous rate of change.",
				},
				text: "Why instantaneous?",
				quotes: [],
			});
			assert.equal(askRes.status, 200);
			await askRes.text();
			const systemText = JSON.stringify(contexts[0]?.messages.find((m) => m.role === "system") ?? "");
			assert.ok(systemText.includes("LIVE PG SIDE CHAT VOICE OVERRIDE"));
			assert.ok(!systemText.includes("DISK DECOY IN SIDE CHAT"));

			// 2. Verify the production `sideChats` singleton itself reads async `stores.promptOverrides`
			//    (using an oversized PG override so context-budget validation fires before any network call).
			const oversizedPrompts = makeAsyncPromptOverrideStore({
				"shared/10-voice.md": "X".repeat(2_000_000),
			});
			const restoreOversized = configureStores({
				chatStore: asyncChatStore,
				settingsStore: asyncSettings,
				promptOverrides: oversizedPrompts,
			});
			try {
				const prodRes = await sideChats.ask(chat.id, {
					anchor: {
						messageId: proseMsg.id,
						partId: `${proseMsg.id}-t0`,
						blockIndex: 0,
						blockText: "The derivative is the instantaneous rate of change.",
					},
					text: "Does prod sideChats read PG overrides?",
					quotes: [],
				});
				assert.equal(prodRes.status, 400, "production sideChats must compose the oversized PG override and refuse before streaming");
				const body = (await prodRes.json()) as { error: string };
				assert.match(body.error, /exceed the selected model's context window/);
				assert.ok(oversizedPrompts.listCalls >= 1, "production sideChats must query stores.promptOverrides.listOverrides");
				assert.ok(oversizedPrompts.readCalls.includes("shared/10-voice.md"), "production sideChats must query stores.promptOverrides.readOverride");
			} finally {
				sideChats.stopAll(chat.id);
				restoreOversized();
			}
		} finally {
			restore();
			cleanupDisk();
		}
	});
});
