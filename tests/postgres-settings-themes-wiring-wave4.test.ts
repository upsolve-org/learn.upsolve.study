/**
 * Regression suite for PostgreSQL storage wiring of Settings, Themes, and
 * Prompt Overrides through `stores.*` (`configureStores(...)`).
 *
 * Every test double below is strictly ASYNCHRONOUS (yields across a microtask
 * before resolving) and stores state purely in memory keyed by active owner —
 * NEVER touching the isolated temp `LH_DATA_DIR`. Any missing `await` or raw
 * filesystem bypass immediately fails: an unawaited Promise serializes to `{}`
 * in JSON, breaks `=== null` orphan/theme checks, or writes/reads local disk.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import type {
	ChatStore,
	PromptOverrideStore,
	SettingsStore,
	ThemeStore,
} from "../src/core/ports.ts";
import type { ChatRecord, ChatSettings } from "../src/core/contracts.ts";
import type { UserSettings } from "../src/core/settings.ts";
import type { Theme, ThemeFile } from "../src/core/themes.ts";

// Isolate LH_DATA_DIR BEFORE any config-loading import so we can also assert
// zero filesystem leakage when async Postgres doubles are configured.
const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-pg-settings-wiring-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { SETTINGS_FILE, THEMES_DIR, PROMPTS_OVERRIDE_DIR } = await import("../config.ts");
const {
	configureStores,
	currentOwnerId,
	effectiveSettings,
	promptOverrides,
	readThemeBoot,
	settingsStore,
	stores,
	themeStore,
	withOwner,
} = await import("../src/server/index.ts");
const { BUILTIN_THEMES, isBuiltinThemeId, isThemeId, sanitizeUserSettings } = await import("../src/core/index.ts");
const { GET: getSettings } = await import("../app/api/settings/route.ts");
const { PUT: putSettingsSection } = await import("../app/api/settings/[section]/route.ts");
const { GET: getPromptSegments } = await import("../app/api/settings/prompts/route.ts");
const { PUT: putPromptText, DELETE: deletePromptText } = await import("../app/api/settings/prompts/[...segment]/route.ts");
const { GET: getThemes, POST: postTheme } = await import("../app/api/themes/route.ts");
const { DELETE: deleteTheme } = await import("../app/api/themes/[id]/route.ts");
const { POST: postChat } = await import("../app/api/chats/route.ts");

after(() => {
	fs.rmSync(TMP_DATA, { recursive: true, force: true });
});

const tick = () => new Promise<void>((resolve) => { queueMicrotask(resolve); });
const ownerKey = () => currentOwnerId() ?? "__default__";

const CUSTOM_THEME_FILE: ThemeFile = {
	name: "Ocean Postgres",
	mode: "dark",
	colors: {
		background: "#0d1620",
		surface: "#13202e",
		border: "#22384f",
		text: "#e3eef8",
		textMuted: "#7d98b3",
		accent: "#4da3ff",
		bold: "#80c0ff",
		italic: "#7ce0c3",
		code: "#f0c674",
		error: "#ff6b6b",
		success: "#5cd68d",
		warning: "#f5b841",
	},
};

interface AsyncDoubles {
	settingsByOwner: Map<string, UserSettings>;
	themesByOwner: Map<string, Map<string, Theme>>;
	promptsByOwner: Map<string, Map<string, string>>;
	chatsByOwner: Map<string, Map<string, ChatRecord>>;
	calls: {
		readSettings: number;
		writeSettings: number;
		listThemes: number;
		readTheme: number;
		writeTheme: number;
		deleteTheme: number;
		listOverrides: number;
		readOverride: number;
		writeOverride: number;
		deleteOverride: number;
	};
	settingsStore: SettingsStore;
	themeStore: ThemeStore;
	promptOverrides: PromptOverrideStore;
	chatStore: ChatStore;
}

function createAsyncDoubles(): AsyncDoubles {
	const settingsByOwner = new Map<string, UserSettings>();
	const themesByOwner = new Map<string, Map<string, Theme>>();
	const promptsByOwner = new Map<string, Map<string, string>>();
	const chatsByOwner = new Map<string, Map<string, ChatRecord>>();
	const calls = {
		readSettings: 0,
		writeSettings: 0,
		listThemes: 0,
		readTheme: 0,
		writeTheme: 0,
		deleteTheme: 0,
		listOverrides: 0,
		readOverride: 0,
		writeOverride: 0,
		deleteOverride: 0,
	};

	const themesOf = (owner: string) => {
		let m = themesByOwner.get(owner);
		if (!m) { m = new Map(); themesByOwner.set(owner, m); }
		return m;
	};
	const promptsOf = (owner: string) => {
		let m = promptsByOwner.get(owner);
		if (!m) { m = new Map(); promptsByOwner.set(owner, m); }
		return m;
	};
	const chatsOf = (owner: string) => {
		let m = chatsByOwner.get(owner);
		if (!m) { m = new Map(); chatsByOwner.set(owner, m); }
		return m;
	};

	const asyncSettingsStore: SettingsStore = {
		async readSettings() {
			calls.readSettings++;
			await tick();
			const raw = settingsByOwner.get(ownerKey());
			return raw ? structuredClone(raw) : null;
		},
		async writeSettings(settings: UserSettings) {
			calls.writeSettings++;
			await tick();
			const clean = sanitizeUserSettings(settings);
			if (!clean) throw new Error("settings record must be a JSON object");
			settingsByOwner.set(ownerKey(), structuredClone(clean));
		},
	};

	const asyncThemeStore: ThemeStore = {
		async listThemes() {
			calls.listThemes++;
			await tick();
			return [...themesOf(ownerKey()).values()]
				.map((t) => structuredClone(t))
				.sort((a, b) => a.id.localeCompare(b.id));
		},
		async readTheme(id: string) {
			calls.readTheme++;
			await tick();
			if (!isThemeId(id) || isBuiltinThemeId(id)) return null;
			const found = themesOf(ownerKey()).get(id);
			return found ? structuredClone(found) : null;
		},
		async writeTheme(id: string, theme: ThemeFile) {
			calls.writeTheme++;
			await tick();
			if (!isThemeId(id) || isBuiltinThemeId(id)) throw new Error(`Invalid custom theme id "${id}"`);
			themesOf(ownerKey()).set(id, {
				id,
				builtin: false,
				name: theme.name,
				mode: theme.mode,
				colors: { ...theme.colors },
			});
		},
		async deleteTheme(id: string) {
			calls.deleteTheme++;
			await tick();
			themesOf(ownerKey()).delete(id);
		},
	};

	const asyncPromptOverrides: PromptOverrideStore = {
		async listOverrides() {
			calls.listOverrides++;
			await tick();
			return [...promptsOf(ownerKey()).keys()].sort();
		},
		async readOverride(segmentPath: string) {
			calls.readOverride++;
			await tick();
			return promptsOf(ownerKey()).get(segmentPath) ?? null;
		},
		async writeOverride(segmentPath: string, text: string) {
			calls.writeOverride++;
			await tick();
			promptsOf(ownerKey()).set(segmentPath, text);
		},
		async deleteOverride(segmentPath: string) {
			calls.deleteOverride++;
			await tick();
			promptsOf(ownerKey()).delete(segmentPath);
		},
	};

	let chatSeq = 0;
	const asyncChatStore = {
		async createChat(title: string, kind?: "teach" | "practice"): Promise<ChatRecord> {
			await tick();
			chatSeq++;
			const now = new Date().toISOString();
			const record: ChatRecord = {
				id: `chat_pg_${chatSeq}`,
				title,
				...(kind ? { kind } : {}),
				createdAt: now,
				updatedAt: now,
				messages: [],
				version: 2,
			};
			chatsOf(ownerKey()).set(record.id, record);
			return structuredClone(record);
		},
		async getChat(id: string): Promise<ChatRecord | null> {
			await tick();
			const found = chatsOf(ownerKey()).get(id);
			return found ? structuredClone(found) : null;
		},
		async saveSettings(id: string, settings: ChatSettings): Promise<void> {
			await tick();
			const found = chatsOf(ownerKey()).get(id);
			if (!found) throw new Error(`missing chat ${id}`);
			found.settings = structuredClone(settings);
		},
	} as unknown as ChatStore;

	return {
		settingsByOwner,
		themesByOwner,
		promptsByOwner,
		chatsByOwner,
		calls,
		settingsStore: asyncSettingsStore,
		themeStore: asyncThemeStore,
		promptOverrides: asyncPromptOverrides,
		chatStore: asyncChatStore,
	};
}

function assertSecurityHeaders(res: Response) {
	assert.equal(res.headers.get("Cache-Control"), "private, no-store");
	assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
}

function assertNoDiskSideEffects() {
	assert.equal(fs.existsSync(SETTINGS_FILE), false, "settings.json must not be written on local disk");
	assert.equal(fs.existsSync(THEMES_DIR), false, "themes dir must not be written on local disk");
	assert.equal(fs.existsSync(PROMPTS_OVERRIDE_DIR), false, "prompts dir must not be written on local disk");
}

const putSection = (section: string, body: unknown) =>
	putSettingsSection(
		new Request(`http://test/api/settings/${section}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
		{ params: Promise.resolve({ section }) },
	);

describe("PostgreSQL async store wiring for settings, themes, prompts, theme-boot, and chats", () => {
	let doubles: AsyncDoubles;
	let restore: (() => void) | undefined;

	beforeEach(() => {
		fs.rmSync(SETTINGS_FILE, { force: true });
		fs.rmSync(THEMES_DIR, { recursive: true, force: true });
		fs.rmSync(PROMPTS_OVERRIDE_DIR, { recursive: true, force: true });
		doubles = createAsyncDoubles();
		restore = configureStores({
			settingsStore: doubles.settingsStore,
			themeStore: doubles.themeStore,
			promptOverrides: doubles.promptOverrides,
			chatStore: doubles.chatStore,
		});
	});

	afterEach(() => {
		restore?.();
		restore = undefined;
	});

	it("server barrel live proxies delegate to configureStores() async doubles", async () => {
		assert.equal(settingsStore, stores.settingsStore);
		assert.equal(themeStore, stores.themeStore);
		assert.equal(promptOverrides, stores.promptOverrides);

		await settingsStore.writeSettings({ version: 1, general: { autoUpdate: false } });
		assert.deepEqual(await settingsStore.readSettings(), { version: 1, general: { autoUpdate: false } });

		await themeStore.writeTheme("ocean-postgres", CUSTOM_THEME_FILE);
		assert.equal((await themeStore.readTheme("ocean-postgres"))?.name, "Ocean Postgres");

		await promptOverrides.writeOverride("teacher/20-teaching.md", "async prompt");
		assert.equal(await promptOverrides.readOverride("teacher/20-teaching.md"), "async prompt");
		assert.deepEqual(await promptOverrides.listOverrides(), ["teacher/20-teaching.md"]);
		assertNoDiskSideEffects();
	});

	it("GET /api/settings awaits async stores.settingsStore.readSettings() and never serializes a Promise as {}", async () => {
		const emptyRes = await getSettings(new Request("http://test/api/settings"));
		assert.equal(emptyRes.status, 200);
		assertSecurityHeaders(emptyRes);
		const emptyBody = (await emptyRes.json()) as { settings: UserSettings | null };
		assert.equal(emptyBody.settings, null, "absent record must be null, never an unawaited {} Promise");

		const seeded: UserSettings = {
			version: 1,
			appearance: { theme: "catppuccin-mocha", proseFontSize: 18 },
			general: { autoUpdate: false },
		};
		doubles.settingsByOwner.set("__default__", seeded);

		const populatedRes = await getSettings(new Request("http://test/api/settings"));
		assert.equal(populatedRes.status, 200);
		assertSecurityHeaders(populatedRes);
		const populatedBody = (await populatedRes.json()) as { settings: UserSettings | null };
		assert.deepEqual(populatedBody.settings, seeded);
		assert.ok(doubles.calls.readSettings >= 2);
		assertNoDiskSideEffects();
	});

	it("PUT /api/settings/appearance persists to async stores.settingsStore.writeSettings() and refreshes effectiveSettings()", async () => {
		assert.equal((await effectiveSettings()).appearance.theme, "default");

		const res = await putSection("appearance", { theme: "catppuccin-latte", background: "#101010", proseFontSize: 19 });
		assert.equal(res.status, 200);
		assertSecurityHeaders(res);
		const body = (await res.json()) as { settings: UserSettings };
		assert.deepEqual(body.settings, {
			version: 1,
			appearance: { theme: "catppuccin-latte", background: "#101010", proseFontSize: 19 },
		});
		assert.equal(doubles.calls.writeSettings, 1);
		assert.deepEqual(doubles.settingsByOwner.get("__default__"), body.settings);

		const eff = await effectiveSettings();
		assert.equal(eff.appearance.theme, "catppuccin-latte");
		assert.equal(eff.appearance.background, "#101010");
		assert.equal(eff.appearance.proseFontSize, 19);

		// Unknown custom theme returns 400 with security headers and does not write
		const badRes = await putSection("appearance", { theme: "missing-custom-theme" });
		assert.equal(badRes.status, 400);
		assertSecurityHeaders(badRes);
		assert.equal(doubles.calls.writeSettings, 1);
		assertNoDiskSideEffects();
	});

	it("GET/POST /api/themes and DELETE /api/themes/[id] (including active fallback to default) use async stores", async () => {
		// POST imports into async themeStore
		const postRes = await postTheme(new Request("http://test/api/themes", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(CUSTOM_THEME_FILE),
		}));
		assert.equal(postRes.status, 201);
		assertSecurityHeaders(postRes);
		const created = ((await postRes.json()) as { theme: Theme }).theme;
		assert.equal(created.id, "ocean-postgres");
		assert.equal(doubles.calls.writeTheme, 1);

		// GET lists builtins + async custom theme
		const listRes = await getThemes(new Request("http://test/api/themes"));
		assert.equal(listRes.status, 200);
		assertSecurityHeaders(listRes);
		const listed = ((await listRes.json()) as { themes: Theme[] }).themes;
		assert.deepEqual(listed.map((t) => t.id), [...BUILTIN_THEMES.map((t) => t.id), "ocean-postgres"]);

		// Select the custom theme via PUT /api/settings/appearance
		const selectRes = await putSection("appearance", { theme: "ocean-postgres", colors: { warning: "#123456" } });
		assert.equal(selectRes.status, 200);
		assert.equal((await effectiveSettings()).appearance.theme, "ocean-postgres");

		// DELETE removes custom theme AND resets active theme in async settingsStore + effectiveSettings()
		const delRes = await deleteTheme(
			new Request("http://test/api/themes/ocean-postgres", { method: "DELETE" }),
			{ params: Promise.resolve({ id: "ocean-postgres" }) },
		);
		assert.equal(delRes.status, 200);
		assertSecurityHeaders(delRes);
		assert.equal(doubles.calls.deleteTheme, 1);
		assert.equal(await stores.themeStore.readTheme("ocean-postgres"), null);
		assert.deepEqual(doubles.settingsByOwner.get("__default__")?.appearance, {
			theme: "default",
			colors: { warning: "#123456" },
		});
		assert.equal((await effectiveSettings()).appearance.theme, "default");

		// Deleting unknown theme returns 404 with security headers
		const missingRes = await deleteTheme(
			new Request("http://test/api/themes/ocean-postgres", { method: "DELETE" }),
			{ params: Promise.resolve({ id: "ocean-postgres" }) },
		);
		assert.equal(missingRes.status, 404);
		assertSecurityHeaders(missingRes);
		assertNoDiskSideEffects();
	});

	it("GET/PUT/DELETE /api/settings/prompts and PUT /api/settings/agent orphan-heal use async stores", async () => {
		const segment = "teacher/20-teaching.md";
		const overrideText = "CUSTOM POSTGRES TEACHING DOCTRINE";

		// PUT prompt text into async stores.promptOverrides
		const putRes = await putPromptText(
			new Request("http://test/api/settings/prompts/teacher/20-teaching.md", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text: overrideText }),
			}),
			{ params: Promise.resolve({ segment: ["teacher", "20-teaching.md"] }) },
		);
		assert.equal(putRes.status, 200);
		assertSecurityHeaders(putRes);
		assert.equal(doubles.calls.writeOverride, 1);
		assert.equal(doubles.promptsByOwner.get("__default__")?.get(segment), overrideText);

		// Enable valid override + include a missing-override orphan in the same PUT /api/settings/agent
		const missingSegment = "teacher/10-planning.md";
		const agentRes = await putSection("agent", {
			tools: { research: false },
			prompts: {
				[segment]: true,
				[missingSegment]: true,
				"teacher/99-vanished.md": true,
			},
		});
		assert.equal(agentRes.status, 200);
		assertSecurityHeaders(agentRes);
		const agentBody = (await agentRes.json()) as { settings: UserSettings };
		assert.deepEqual(agentBody.settings.agent?.prompts, { [segment]: true }, "valid async override stays ON; missing/vanished orphans heal OFF");
		assert.equal(agentBody.settings.agent?.tools?.research, false);

		// GET /api/settings/prompts reads switches from async settingsStore and text from async promptOverrides
		const getRes = await getPromptSegments(new Request("http://test/api/settings/prompts"));
		assert.equal(getRes.status, 200);
		assertSecurityHeaders(getRes);
		const promptView = (await getRes.json()) as {
			teacher: Array<{ path: string; overrideText: string | null; enabled: boolean }>;
		};
		const teachingRow = promptView.teacher.find((s) => s.path === segment);
		assert.ok(teachingRow);
		assert.equal(teachingRow.overrideText, overrideText);
		assert.equal(teachingRow.enabled, true);
		const planningRow = promptView.teacher.find((s) => s.path === missingSegment);
		assert.ok(planningRow);
		assert.equal(planningRow.overrideText, null);
		assert.equal(planningRow.enabled, false);

		// DELETE /api/settings/prompts/[...segment] clears switch in async settingsStore, refreshes effectiveSettings, and deletes override
		const delRes = await deletePromptText(
			new Request("http://test/api/settings/prompts/teacher/20-teaching.md", { method: "DELETE" }),
			{ params: Promise.resolve({ segment: ["teacher", "20-teaching.md"] }) },
		);
		assert.equal(delRes.status, 200);
		assertSecurityHeaders(delRes);
		const delBody = (await delRes.json()) as { path: string; deleted: boolean; switchCleared: boolean };
		assert.deepEqual(delBody, { path: segment, deleted: true, switchCleared: true });
		assert.equal(doubles.calls.deleteOverride, 1);
		assert.equal(doubles.promptsByOwner.get("__default__")?.has(segment), false);
		assert.equal(doubles.settingsByOwner.get("__default__")?.agent?.prompts?.[segment], undefined);
		assert.equal((await effectiveSettings()).agent.prompts[segment], undefined);
		assert.equal((await effectiveSettings()).agent.tools.research, false);

		// GET /api/settings/prompts now reflects deleted override and disabled switch
		const afterView = (await (await getPromptSegments(new Request("http://test/api/settings/prompts"))).json()) as {
			teacher: Array<{ path: string; overrideText: string | null; enabled: boolean }>;
		};
		const afterRow = afterView.teacher.find((s) => s.path === segment);
		assert.ok(afterRow);
		assert.equal(afterRow.overrideText, null);
		assert.equal(afterRow.enabled, false);
		assertNoDiskSideEffects();
	});

	it("readThemeBoot() reads appearance and custom theme from async stores.settingsStore and stores.themeStore", async () => {
		const ownerA = "11111111-1111-4111-8111-111111111111";
		const ownerB = "22222222-2222-4222-8222-222222222222";

		await withOwner(ownerA, async () => {
			await stores.themeStore.writeTheme("ocean-postgres", CUSTOM_THEME_FILE);
			await stores.settingsStore.writeSettings({
				version: 1,
				appearance: { theme: "ocean-postgres", colors: { warning: "#abcdef" } },
			});
		});
		await withOwner(ownerB, async () => {
			await stores.settingsStore.writeSettings({
				version: 1,
				appearance: { theme: "rose-pine-dawn" },
			});
		});

		const bootA = await withOwner(ownerA, () => readThemeBoot());
		assert.equal(bootA.theme.id, "ocean-postgres");
		assert.equal(bootA.theme.mode, "dark");
		assert.equal(bootA.vars["--background"], "#0d1620");
		assert.equal(bootA.vars["--lh-warning"], "#abcdef");

		const bootB = await withOwner(ownerB, () => readThemeBoot());
		assert.equal(bootB.theme.id, "rose-pine-dawn");
		assert.equal(bootB.theme.mode, "light");
		assert.equal(doubles.calls.listThemes, 0, "readThemeBoot must only read the active custom theme, never list all");
		assertNoDiskSideEffects();
	});

	it("POST /api/chats reads the strong model birth stamp from async stores.settingsStore", async () => {
		doubles.settingsByOwner.set("__default__", {
			version: 1,
			models: {
				strong: {
					model: { provider: "openrouter", id: "anthropic/claude-sonnet-4" },
					thinkingLevel: "medium",
				},
			},
		});

		const res = await postChat(new Request("http://test/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Postgres strong model birth stamp" }),
		}));
		assert.equal(res.status, 200);
		const { id } = (await res.json()) as { id: string };
		const saved = await doubles.chatStore.getChat(id);
		assert.ok(saved);
		assert.deepEqual(saved.settings, {
			model: { provider: "openrouter", id: "anthropic/claude-sonnet-4" },
			thinkingLevel: "medium",
		});
		assertNoDiskSideEffects();
	});
});
