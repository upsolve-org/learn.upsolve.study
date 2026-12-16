/**
 * Wave 3 hardening tests for Search API & providers, SkillMap robustness &
 * accessibility, and Citation popover fallback anchoring & accessibility.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { installModalDom } from "./modal-dom.ts";

// Isolate LH_DATA_DIR & LH_AUTH_FILE before importing server modules.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave3-search-citation-skillmap-"));
const prevDataDir = process.env.LH_DATA_DIR;
const prevAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = path.join(tmpRoot, "data");
process.env.LH_AUTH_FILE = path.join(tmpRoot, "auth.json");

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_BACKEND",
	"TAVILY_API_KEY",
	"BRAVE_API_KEY",
	"EXA_API_KEY",
	"FIRECRAWL_API_KEY",
	"OLLAMA_API_KEY",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of ENV_KEYS) delete process.env[key];

const { GET: getSearchRoute } = await import("../app/api/search/route.ts");
const {
	MAX_SEARCH_QUERY_LENGTH,
	braveProvider,
	exaProvider,
	firecrawlProvider,
	normalizeSearchQuery,
	ollamaProvider,
	resolveSearchEngineFor,
	tavilyProvider,
} = await import("../src/server/search.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { configureStores } = await import("../src/server/stores.ts");
const { settingsStore, writeSettings } = await import("../src/store/settings.ts");
const { parseSkillMap, SkillMap } = await import("../components/skill-map.tsx");
const { CitationChip, CitationQuoteCard, resolveQuoteCardAnchorRect } = await import("../components/citation-chip.tsx");
const { CitationCommentPopover, resolveCitationPopoverRect } = await import("../components/citation-comment-popover.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { computeMenuPlacement } = await import("../components/menu-shell.tsx");
import type { TutorCitation } from "../src/core/citations.ts";

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function clearSearchEnv(): void {
	for (const key of ENV_KEYS) delete process.env[key];
}

after(() => {
	restoreEnv();
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	if (prevAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = prevAuthFile;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. GET /api/search hardening ────────────────────────────────────────────

describe("GET /api/search hardening (ownerScoped, Cache-Control, query bounds)", () => {
	beforeEach(() => {
		clearSearchEnv();
	});

	afterEach(() => {
		clearSearchEnv();
	});

	it("returns Cache-Control: private, no-store, nosniff, and never leaks API keys", async () => {
		const secret = "tvly-wave3-super-secret-token";
		process.env.TAVILY_API_KEY = secret;

		for (const res of [
			await getSearchRoute(),
			await getSearchRoute(new Request("http://localhost/api/search")),
		]) {
			assert.equal(res.status, 200);
			assert.equal(res.headers.get("cache-control"), "private, no-store");
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
			const text = await res.text();
			assert.ok(!text.includes(secret), "API key must never appear in response body");
			const body = JSON.parse(text) as { available: boolean; engine: string | null; reason: string };
			assert.equal(body.available, true);
			assert.equal(body.engine, "tavily");
		}
	});

	it("enforces ownerScoped tenant isolation in hosted mode (sync & async settings stores)", async () => {
		process.env.HOSTED_MODE = "on";
		process.env.DATABASE_URL = "postgresql://unused-wave3-search";
		process.env.BETTER_AUTH_SECRET = "wave3-test-secret-at-least-32-chars";
		process.env.STORAGE_BACKEND = "fs";
		process.env.TAVILY_API_KEY = "tvly-wave3-key-0001";
		process.env.BRAVE_API_KEY = "brave-wave3-key-0001";
		process.env.EXA_API_KEY = "exa-wave3-key-0001";

		runAsOwner(OWNER_A, () => writeSettings({ version: 1, agent: { search: { engine: "brave" } } }));
		runAsOwner(OWNER_B, () => writeSettings({ version: 1, agent: { search: { engine: "exa" } } }));

		const resA = await getSearchRoute(new Request("http://localhost/api/search", {
			headers: { [OWNER_HEADER]: OWNER_A },
		}));
		assert.equal(resA.status, 200);
		assert.equal(resA.headers.get("cache-control"), "private, no-store");
		assert.equal(((await resA.json()) as { engine: string | null }).engine, "brave");

		const resB = await getSearchRoute(new Request("http://localhost/api/search", {
			headers: { [OWNER_HEADER]: OWNER_B },
		}));
		assert.equal(resB.status, 200);
		assert.equal(((await resB.json()) as { engine: string | null }).engine, "exa");

		// Verify async settings store (PostgreSQL shape) is hydrated per owner before reading status
		const restore = configureStores({
			settingsStore: {
				...settingsStore,
				readSettings: (() => Promise.resolve(settingsStore.readSettings())) as unknown as typeof settingsStore.readSettings,
			},
		});
		try {
			const asyncA = await getSearchRoute(new Request("http://localhost/api/search", {
				headers: { [OWNER_HEADER]: OWNER_A },
			}));
			assert.equal(((await asyncA.json()) as { engine: string | null }).engine, "brave");

			const asyncB = await getSearchRoute(new Request("http://localhost/api/search", {
				headers: { [OWNER_HEADER]: OWNER_B },
			}));
			assert.equal(((await asyncB.json()) as { engine: string | null }).engine, "exa");
		} finally {
			restore();
		}
	});

	it("handles empty, whitespace, and special-character q queries cleanly with 200", async () => {
		const safeQueries = [
			"",
			"   \t\n  ",
			"O(n^2) + [a-z]+ & (a+)+$",
			'"exact phrase" <script>alert(1)</script>',
			"日本語 クエリ 🚀",
			"a".repeat(MAX_SEARCH_QUERY_LENGTH),
		];
		for (const q of safeQueries) {
			const res = await getSearchRoute(new Request(`http://localhost/api/search?q=${encodeURIComponent(q)}`));
			assert.equal(res.status, 200, `q=${q.slice(0, 30)}`);
			assert.equal(res.headers.get("cache-control"), "private, no-store");
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		}
	});

	it("rejects oversized or null-byte q queries with 400 and private, no-store without slow backtracking", async () => {
		const start = performance.now();
		const huge = `${"a".repeat(50_000)} ${" ".repeat(50_000)}!`;
		const badUrls = [
			`http://localhost/api/search?q=${encodeURIComponent("a".repeat(MAX_SEARCH_QUERY_LENGTH + 1))}`,
			`http://localhost/api/search?q=${encodeURIComponent(huge)}`,
			`http://localhost/api/search?q=${encodeURIComponent(" ".repeat(MAX_SEARCH_QUERY_LENGTH + 1))}`,
			`http://localhost/api/search?q=ok&q=${encodeURIComponent("x".repeat(MAX_SEARCH_QUERY_LENGTH + 1))}`,
			`http://localhost/api/search?q=${encodeURIComponent("hello\0world")}`,
		];
		for (const url of badUrls) {
			const res = await getSearchRoute(new Request(url));
			assert.equal(res.status, 400, url.slice(0, 60));
			assert.equal(res.headers.get("cache-control"), "private, no-store");
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
			const body = (await res.json()) as { error?: string };
			assert.ok(typeof body.error === "string" && body.error.length > 0);
		}
		assert.ok(performance.now() - start < 500, "query validation must run in linear time without backtracking");
	});
});

// ─── 2. src/server/search.ts normalization & adapter hardening ───────────────

describe("src/server/search.ts query/count/adapter hardening", () => {
	it("normalizeSearchQuery trims, collapses whitespace, strips control chars, preserves special chars & surrogate pairs, and caps length fast", () => {
		assert.equal(normalizeSearchQuery(""), "");
		assert.equal(normalizeSearchQuery("   \t\r\n\u00a0\u3000  "), "");
		assert.equal(normalizeSearchQuery("\0\x01\x07\x1f\x7f"), "");
		assert.equal(normalizeSearchQuery("  hello\0\tworld\n\nC++  (a+)+$  "), "hello world C++ (a+)+$");

		// Capping never splits a trailing UTF-16 surrogate pair
		const nearCap = `${"a".repeat(MAX_SEARCH_QUERY_LENGTH - 1)}🚀tail`;
		const capped = normalizeSearchQuery(nearCap);
		assert.equal(capped.length, MAX_SEARCH_QUERY_LENGTH - 1);
		assert.doesNotMatch(capped, /[\uD800-\uDFFF]/);

		// Multi-hundred-KB input finishes in milliseconds with zero backtracking
		const t0 = performance.now();
		const huge = normalizeSearchQuery(`${" ".repeat(100_000)}${"abc ".repeat(100_000)}`);
		assert.ok(performance.now() - t0 < 100);
		assert.ok(huge.length <= MAX_SEARCH_QUERY_LENGTH);
		assert.ok(huge.startsWith("abc abc"));
	});

	it("all five adapters short-circuit blank queries, cap oversized queries, and clamp malformed counts", async () => {
		const factories = [
			{
				name: "tavily",
				create: tavilyProvider,
				okBody: { results: [] },
				max: 20,
				readRequest: (_url: string, init: RequestInit) => {
					const body = JSON.parse(init.body as string) as { query: string; max_results: number };
					return { query: body.query, count: body.max_results };
				},
			},
			{
				name: "brave",
				create: braveProvider,
				okBody: { web: { results: [] } },
				max: 20,
				readRequest: (url: string) => {
					const parsed = new URL(url);
					return { query: parsed.searchParams.get("q") ?? "", count: Number(parsed.searchParams.get("count")) };
				},
			},
			{
				name: "exa",
				create: exaProvider,
				okBody: { results: [] },
				max: 100,
				readRequest: (_url: string, init: RequestInit) => {
					const body = JSON.parse(init.body as string) as { query: string; numResults: number };
					return { query: body.query, count: body.numResults };
				},
			},
			{
				name: "firecrawl",
				create: firecrawlProvider,
				okBody: { success: true, data: { web: [] } },
				max: 100,
				readRequest: (_url: string, init: RequestInit) => {
					const body = JSON.parse(init.body as string) as { query: string; limit: number };
					return { query: body.query, count: body.limit };
				},
			},
			{
				name: "ollama",
				create: ollamaProvider,
				okBody: { results: [] },
				max: 10,
				readRequest: (_url: string, init: RequestInit) => {
					const body = JSON.parse(init.body as string) as { query: string; max_results: number };
					return { query: body.query, count: body.max_results };
				},
			},
		] as const;

		for (const adapter of factories) {
			const seen: Array<{ query: string; count: number }> = [];
			const provider = adapter.create("secret-key", async (url, init) => {
				seen.push(adapter.readRequest(url, init));
				return new Response(JSON.stringify(adapter.okBody), { status: 200 });
			});

			// Blank / control-only queries make zero upstream requests
			assert.deepEqual(await provider.search("", 5), [], `${adapter.name} empty`);
			assert.deepEqual(await provider.search("   \n\t ", 5), [], `${adapter.name} whitespace`);
			assert.deepEqual(await provider.search("\0\x07", 5), [], `${adapter.name} control-only`);
			assert.equal(seen.length, 0, `${adapter.name} must not fetch for blank queries`);

			// Oversized query is capped cleanly
			await provider.search("x".repeat(5_000), 5);
			assert.equal(seen.at(-1)!.query.length, MAX_SEARCH_QUERY_LENGTH, `${adapter.name} query cap`);

			// Special characters survive cleanly
			await provider.search('  "chain rule" & C++ #1 (a+)+$  ', 3);
			assert.equal(seen.at(-1)!.query, '"chain rule" & C++ #1 (a+)+$', `${adapter.name} special chars`);

			// Counts clamp cleanly for 0, negative, float, NaN, Infinity, oversized
			seen.length = 0;
			for (const count of [0, -5, 2.9, Number.NaN, Number.POSITIVE_INFINITY, 999]) {
				await provider.search("q", count);
			}
			assert.deepEqual(
				seen.map((item) => item.count),
				[1, 1, 2, 5, adapter.max, adapter.max],
				`${adapter.name} count clamping`,
			);
		}
	});

	it("Tavily and Brave filter unsafe URLs/null rows, handle invalid JSON, and redact keys in errors", async () => {
		const tavKey = "tvly-secret-leak-check-123";
		const tav = tavilyProvider(tavKey, async () =>
			new Response(JSON.stringify({
				results: [
					null,
					42,
					{ title: "XSS", url: "javascript:alert(1)", content: "bad" },
					{ title: "Local", url: "file:///etc/passwd", content: "bad" },
					{ title: "Valid", url: "https://example.org/doc", content: "line1\n  line2" },
				],
			}), { status: 200 }),
		);
		assert.deepEqual(await tav.search("q", 5), [
			{ title: "Valid", url: "https://example.org/doc", snippet: "line1 line2" },
		]);

		const tavBadJson = tavilyProvider(tavKey, async () => new Response("<html>502</html>", { status: 200 }));
		await assert.rejects(tavBadJson.search("q", 5), /Tavily search API returned an invalid response/);

		const tavEchoKey = tavilyProvider(tavKey, async () =>
			new Response(JSON.stringify({ detail: { error: `Bad key ${tavKey}` } }), { status: 401 }),
		);
		await assert.rejects(tavEchoKey.search("q", 5), (err: Error) =>
			err.message.includes("Tavily search API 401") && !err.message.includes(tavKey) && err.message.includes("[redacted]"),
		);

		const braveKey = "brave-secret-leak-check-456";
		const brave = braveProvider(braveKey, async () =>
			new Response(JSON.stringify({
				web: {
					results: [
						null,
						{ title: "XSS", url: "javascript:alert(1)", description: "bad" },
						{ title: "Data", url: "data:text/html,hi", description: "bad" },
						{ title: "Valid", url: "https://example.com/page", description: "ok\ttext" },
					],
				},
			}), { status: 200 }),
		);
		assert.deepEqual(await brave.search("q", 5), [
			{ title: "Valid", url: "https://example.com/page", snippet: "ok text" },
		]);

		const braveBadJson = braveProvider(braveKey, async () => new Response("not-json", { status: 200 }));
		await assert.rejects(braveBadJson.search("q", 5), /Brave search API returned an invalid response/);

		const braveEchoKey = braveProvider(braveKey, async () => new Response(`rejected ${braveKey}`, { status: 403 }));
		await assert.rejects(braveEchoKey.search("q", 5), (err: Error) =>
			err.message.includes("Brave search API 403") && !err.message.includes(braveKey) && err.message.includes("[redacted]"),
		);

		// Unknown pinned engine never formats "undefined"
		const unknown = resolveSearchEngineFor("bogus" as never, { tavily: "k" });
		assert.equal(unknown.available, false);
		assert.equal(unknown.engine, null);
		assert.ok(!unknown.reason.includes("undefined"));
	});
});

// ─── 3. SkillMap robustness & accessibility ──────────────────────────────────

describe("components/skill-map.tsx parsing, clamping, layout & accessibility", () => {
	it("clamps out-of-range numeric levels to 0..5 for fenced skill-map and legacy blocks", () => {
		const parsed = parseSkillMap(
			"SKILL-MAP",
			[
				"Topic: Linear Algebra    overall: 60%",
				"Vector spaces    7/5 <- current focus",
				"Eigenvalues    -3/5",
				"Orthogonality    2.5/5 * keep practicing",
				"Determinants    999/5",
			].join("\n"),
		);
		assert.ok(parsed);
		assert.equal(parsed.topic, "Linear Algebra");
		assert.equal(parsed.overall, 60);
		assert.deepEqual(
			parsed.skills.map((s) => ({ label: s.label, level: s.level, focus: s.focus, note: s.note })),
			[
				{ label: "Vector spaces", level: 5, focus: true, note: "" },
				{ label: "Eigenvalues", level: 0, focus: false, note: "" },
				{ label: "Orthogonality", level: 2.5, focus: false, note: "keep practicing" },
				{ label: "Determinants", level: 5, focus: false, note: "" },
			],
		);

		const legacy = parseSkillMap(
			"text",
			"Topic: Calculus overall: [██  ] 40%\n---\nDerivatives  [█████] 8/5\nIntegrals  [░░░░░] -1/5\n",
		);
		assert.ok(legacy);
		assert.deepEqual(legacy.skills.map((s) => s.level), [5, 0]);
	});

	it("returns null cleanly on empty blocks, malformed percentages, blank topics, and invalid rows without ReDoS", () => {
		const invalidBlocks = [
			"",
			"   \n\t\n  ",
			"Topic: Empty overall: 50%",
			"Topic: Only dividers overall: 50%\n---\n===",
			"Topic:    overall: 50%\nSkill A 2/5",
			"Topic: Bad overall: abc%\nSkill A 2/5",
			"Topic: Bad overall: NaN%\nSkill A 2/5",
			"Topic: Bad overall: Infinity%\nSkill A 2/5",
			"Topic: Bad overall: -10%\nSkill A 2/5",
			"Topic: Bad overall: 150%\nSkill A 2/5",
			"Topic: Bad overall: 100.1%\nSkill A 2/5",
			"Topic: Bad overall: %\nSkill A 2/5",
			"Topic: Bad overall: 50%%\nSkill A 2/5",
			"Topic: Bad overall: 50\nSkill A 2/5",
			"Topic: Bad overall: 50% extra\nSkill A 2/5",
			"Topic: Bad overall: 50%\nSkill A 2/50",
			"Topic: Bad overall: 50%\nSkill A abc/5",
			"Topic: Bad overall: 50%\nconsole.log(1)",
		];
		for (const source of invalidBlocks) {
			assert.equal(parseSkillMap("skill-map", source), null, `should reject: ${JSON.stringify(source)}`);
		}
		assert.equal(parseSkillMap("javascript", "Topic: X overall: 50%\nSkill 2/5"), null);

		// ReDoS check: huge whitespace run after overall: without %
		const t0 = performance.now();
		assert.equal(parseSkillMap("skill-map", `Topic: X overall: ${" ".repeat(50_000)}abc\nSkill 2/5`), null);
		assert.ok(performance.now() - t0 < 100, "header parse must stay linear without backtracking");
	});

	it("renders clamped ARIA progressbars, safe wrapping for long skill names, and survives extreme prop values", () => {
		const longSkill = `SuperLongUnbrokenSkillIdentifier_${"Segment".repeat(30)}`;
		const longTopic = `SuperLongUnbrokenTopicName_${"Topic".repeat(25)}`;
		const html = renderToStaticMarkup(
			<SkillMap
				map={{
					topic: longTopic,
					overall: 145,
					skills: [
						{ label: longSkill, level: 9, focus: true, note: "ExtraNote".repeat(20) },
						{ label: "Negative skill", level: -4, focus: false, note: "" },
						{ label: "NaN skill", level: Number.NaN, focus: false, note: "" },
						{ label: "   ", level: 2.5, focus: false, note: "" },
					],
				}}
			/>,
		);
		const { document } = parseHTML(`<html><body>${html}</body></html>`);
		const section = document.querySelector("section")!;
		assert.equal(section.getAttribute("aria-label"), longTopic);
		assert.ok(section.className.includes("min-w-0"));

		const bars = [...document.querySelectorAll('[role="progressbar"]')];
		assert.equal(bars.length, 5);

		// Overall bar clamped to 100
		assert.equal(bars[0]!.getAttribute("aria-label"), `${longTopic} overall`);
		assert.equal(bars[0]!.getAttribute("aria-valuemin"), "0");
		assert.equal(bars[0]!.getAttribute("aria-valuemax"), "100");
		assert.equal(bars[0]!.getAttribute("aria-valuenow"), "100");
		assert.equal(bars[0]!.getAttribute("aria-valuetext"), "100%");
		assert.equal(bars[0]!.firstElementChild?.getAttribute("style"), "width:100%");

		// Skill bars clamped to [0, 5] with complete ARIA attributes
		assert.deepEqual(
			bars.slice(1).map((bar) => ({
				now: bar.getAttribute("aria-valuenow"),
				min: bar.getAttribute("aria-valuemin"),
				max: bar.getAttribute("aria-valuemax"),
				label: bar.getAttribute("aria-label"),
				width: bar.firstElementChild?.getAttribute("style"),
			})),
			[
				{ now: "5", min: "0", max: "5", label: longSkill, width: "width:100%" },
				{ now: "0", min: "0", max: "5", label: "Negative skill", width: "width:0%" },
				{ now: "0", min: "0", max: "5", label: "NaN skill", width: "width:0%" },
				{ now: "2.5", min: "0", max: "5", label: "Skill 4", width: "width:50%" },
			],
		);

		// Grid items carry min-w-0 and text spans wrap arbitrarily long tokens
		const gridItems = [...section.querySelectorAll(".grid > div")];
		assert.equal(gridItems.length, 4);
		for (const item of gridItems) {
			assert.ok(item.className.includes("min-w-0"), "grid child must include min-w-0 to avoid horizontal overflow");
		}
		assert.ok(html.includes("[overflow-wrap:anywhere]"));
		assert.ok(html.includes("100% overall"));
		assert.ok(html.includes("5/5"));

		// Direct render with empty skills & NaN overall renders cleanly without crashing
		const emptyHtml = renderToStaticMarkup(<SkillMap map={{ topic: "   ", overall: Number.NaN, skills: [] }} />);
		const emptyDoc = parseHTML(`<html><body>${emptyHtml}</body></html>`).document;
		assert.equal(emptyDoc.querySelector("section")?.getAttribute("aria-label"), "Skill map");
		assert.equal(emptyDoc.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"), "0");
	});
});

// ─── 4. Citation Popover placement fallback & accessibility ──────────────────

describe("CitationCommentPopover & CitationChip placement fallback and accessibility", () => {
	const baseCitation: TutorCitation = {
		version: 1,
		chatId: "chat_1",
		messageId: "msg_1",
		text: "The chain rule multiplies outer and inner derivatives.",
		start: 0,
		end: 54,
		prefix: "",
		suffix: "",
	};

	it("resolveCitationPopoverRect anchors to visible source, falls back when source is null/off-screen/clipped, and clamps within viewport", () => {
		const viewport = { width: 1280, height: 800 };

		// 1. Visible source rect wins and preserves exact coordinates when inside safe bounds
		const visible = resolveCitationPopoverRect({
			sourceRects: [{ top: 200, bottom: 220, left: 400, right: 620 }],
			transcriptRect: { top: 60, bottom: 680, left: 0, right: 1280 },
			chipRect: { top: 720, bottom: 744, left: 400, right: 540 },
			composerRect: { top: 700, bottom: 780, left: 200, right: 1080 },
			viewport,
		});
		assert.deepEqual(visible, { top: 200, bottom: 220, left: 400, right: 620 });

		// 2. Source scrolled above viewport -> falls back to visible chip rect
		const aboveViewport = resolveCitationPopoverRect({
			sourceRects: [{ top: -300, bottom: -280, left: 400, right: 620 }],
			chipRect: { top: 720, bottom: 744, left: 420, right: 560 },
			composerRect: { top: 700, bottom: 780, left: 200, right: 1080 },
			viewport,
		});
		assert.deepEqual(aboveViewport, { top: 720, bottom: 744, left: 420, right: 560 });

		// 3. Source clipped outside scrollable transcript bounds -> falls back to visible chip rect
		const clippedByTranscript = resolveCitationPopoverRect({
			sourceRects: [{ top: 10, bottom: 30, left: 400, right: 620 }],
			transcriptRect: { top: 80, bottom: 680, left: 0, right: 1280 },
			chipRect: { top: 720, bottom: 744, left: 420, right: 560 },
			viewport,
		});
		assert.deepEqual(clippedByTranscript, { top: 720, bottom: 744, left: 420, right: 560 });

		// 4. Null source (compacted message) + null chip -> falls back to composer rect
		const toComposer = resolveCitationPopoverRect({
			sourceRects: null,
			chipRect: null,
			composerRect: { top: 700, bottom: 780, left: 240, right: 980 },
			viewport,
		});
		assert.deepEqual(toComposer, { top: 700, bottom: 780, left: 240, right: 980 });

		// 5. All anchors missing / zero-sized / off-screen -> safe in-viewport centered fallback
		const fallback = resolveCitationPopoverRect({
			sourceRects: [],
			chipRect: { top: 0, bottom: 0, left: 0, right: 0 },
			composerRect: { top: 1200, bottom: 1260, left: 0, right: 500 },
			viewport,
		});
		assert.ok(fallback.top >= 8 && fallback.bottom <= viewport.height - 8);
		assert.ok(fallback.left >= 8 && fallback.right <= viewport.width - 8);
		const placed = computeMenuPlacement(fallback, viewport, 140, "down", "right");
		assert.ok(Number(placed.style.right) >= 8 && Number(placed.style.right) + 320 <= viewport.width - 8);
		assert.ok(Number(placed.style.top) >= 8 && Number(placed.style.top) + 140 <= viewport.height - 8);

		// 6. Far-left source rect is clamped so a right-aligned 320px popover never clips off left edge
		const farLeft = resolveCitationPopoverRect({
			sourceRects: [{ top: 200, bottom: 220, left: 16, right: 80 }],
			viewport,
		});
		assert.equal(farLeft.right, 328); // EDGE(8) + POPOVER_WIDTH(320)
		const leftPlacement = computeMenuPlacement(farLeft, viewport, 140, "down", "right");
		const popoverLeftEdge = viewport.width - Number(leftPlacement.style.right) - 320;
		assert.equal(popoverLeftEdge, 8, "popover must stay 8px inside the left viewport edge");

		// 7. Narrow mobile viewport (320px wide) stays cleanly bounded
		const mobile = resolveCitationPopoverRect({
			sourceRects: null,
			chipRect: null,
			composerRect: null,
			viewport: { width: 320, height: 568 },
		});
		assert.ok(mobile.left >= 8 && mobile.right <= 312);
		assert.ok(mobile.top >= 8 && mobile.bottom <= 560);
	});

	it("resolveQuoteCardAnchorRect clamps far-right chips and falls back in-viewport when detached", () => {
		const viewport = { width: 1280, height: 800 };
		const farRight = resolveQuoteCardAnchorRect({
			anchorRect: { top: 400, bottom: 424, left: 1140, right: 1260 },
			viewport,
		});
		assert.equal(farRight.left, 952); // 1280 - 8 - 320

		const detached = resolveQuoteCardAnchorRect({ anchorRect: null, viewport });
		assert.ok(detached.left >= 8 && detached.right <= viewport.width - 8);
		assert.ok(detached.top >= 8 && detached.bottom <= viewport.height - 8);
	});

	it("CitationCommentPopover renders visibly inside viewport when resolveCitationRange is null and composer is null", async () => {
		const dom = parseHTML("<!doctype html><html><body><div id='root'></div><div id='transcript'></div></body></html>");
		Object.assign(dom.window, {
			getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }),
		});
		const globals = {
			React,
			window: dom.window,
			document: dom.document,
			HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element,
			IS_REACT_ACT_ENVIRONMENT: true,
		};
		const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		const restoreModalDom = installModalDom(dom);
		const root = createRoot(document.getElementById("root")!);
		let closed = 0;

		try {
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<CitationCommentPopover
							target={{ citation: baseCitation, start: 0, link: "[Tutor quote](lh-citation://v1/chat_1/msg_1)" }}
							transcript={document.getElementById("transcript")}
							composer={() => null}
							onClose={() => { closed++; }}
							onSend={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});

			const popover = document.querySelector<HTMLElement>('[data-testid="citation-comment-popover"]');
			assert.ok(popover, "popover must mount even when source message is compacted and composer is null");
			assert.notEqual(popover.style.visibility, "hidden", "popover must not remain stuck hidden on null anchors");
			const dialog = popover.querySelector('[role="dialog"]');
			assert.ok(dialog);
			assert.equal(dialog.getAttribute("aria-label"), "Add citation comment");
			assert.ok(popover.className.includes("max-w-[calc(100vw-1rem)]"));

			// Top/right coordinates must land cleanly inside the 1280x800 viewport
			const top = Number.parseFloat(popover.style.top);
			const right = Number.parseFloat(popover.style.right);
			assert.ok(Number.isFinite(top) && top >= 8 && top < 800, `expected visible top, got ${popover.style.top}`);
			assert.ok(Number.isFinite(right) && right >= 8 && right < 1280, `expected visible right, got ${popover.style.right}`);

			// Escape still closes cleanly
			const escapeEvent = Object.assign(new dom.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
			await act(async () => {
				document.querySelector("textarea")!.dispatchEvent(escapeEvent);
			});
			assert.equal(closed, 1);
		} finally {
			await act(async () => root.unmount());
			restoreModalDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	it("CitationCommentPopover falls back to visible chip host when source range exists but is scrolled off-screen", async () => {
		const dom = parseHTML(
			"<!doctype html><html><body><div id='root'></div><div id='transcript'><div data-source-message-id='msg_1'>The chain rule multiplies outer and inner derivatives.</div></div><div id='composer'><span id='chip'></span></div></body></html>",
		);
		Object.assign(dom.window, {
			getSelection: () => ({ anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, rangeCount: 0 }),
		});
		const globals = {
			React,
			window: dom.window,
			document: dom.document,
			HTMLElement: dom.window.HTMLElement,
			Element: dom.window.Element,
			IS_REACT_ACT_ENVIRONMENT: true,
		};
		const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
		Object.assign(globalThis, globals);
		const restoreModalDom = installModalDom(dom);

		// Simulate a live Range whose client rect has scrolled far above the viewport
		const origCreateRange = dom.document.createRange.bind(dom.document);
		dom.document.createRange = () => {
			const r = origCreateRange();
			(r as unknown as { getClientRects: () => DOMRect[] }).getClientRects = () => [
				{ top: -600, bottom: -580, left: 100, right: 300, width: 200, height: 20, x: 100, y: -600, toJSON: () => ({}) } as DOMRect,
			];
			return r;
		};
		const chip = dom.document.getElementById("chip")!;
		chip.getBoundingClientRect = () =>
			({ top: 700, bottom: 724, left: 420, right: 560, width: 140, height: 24, x: 420, y: 700, toJSON: () => ({}) } as DOMRect);

		const root = createRoot(document.getElementById("root")!);
		try {
			await act(async () => {
				root.render(
					<InteractionLayersProvider>
						<CitationCommentPopover
							target={{ citation: { ...baseCitation, comment: "existing note" }, start: 0, link: "", host: chip as unknown as HTMLElement }}
							transcript={document.getElementById("transcript")}
							composer={() => document.getElementById("composer")}
							onClose={() => {}}
							onSend={() => {}}
						/>
					</InteractionLayersProvider>,
				);
			});

			const popover = document.querySelector<HTMLElement>('[data-testid="citation-comment-popover"]')!;
			assert.ok(popover);
			assert.notEqual(popover.style.visibility, "hidden");
			assert.equal(popover.querySelector('[role="dialog"]')?.getAttribute("aria-label"), "Edit citation comment");
			// Anchored to the visible chip (right=560 -> style.right=1280-560=720), NOT to top=-600!
			assert.equal(popover.style.right, "720px");
			const top = Number.parseFloat(popover.style.top || "0");
			assert.ok(top >= 0, `popover must never jump to negative top (${popover.style.top})`);
		} finally {
			await act(async () => root.unmount());
			restoreModalDom();
			for (const [key, descriptor] of saved) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
	});

	it("CitationChip and CitationQuoteCard provide dialog semantics, safe wrapping, and clamped popover placement", () => {
		const longQuote = `https://example.org/${"longpath".repeat(30)}`;
		const markup = renderToStaticMarkup(
			<CitationChip citation={{ ...baseCitation, text: longQuote }} variant="transcript" />,
		);
		const doc = parseHTML(`<html><body>${markup}</body></html>`).document;
		const trigger = doc.querySelector("button")!;
		assert.equal(trigger.getAttribute("aria-haspopup"), "dialog");
		assert.equal(trigger.getAttribute("aria-expanded"), "false");

		const cardMarkup = renderToStaticMarkup(
			<CitationQuoteCard citation={{ ...baseCitation, text: longQuote, comment: "LongComment".repeat(25) }} onOpenSource={() => {}} />,
		);
		const cardDoc = parseHTML(`<html><body>${cardMarkup}</body></html>`).document;
		assert.ok(cardDoc.querySelector("blockquote")!.className.includes("[overflow-wrap:anywhere]"));
		assert.ok(cardDoc.querySelector("p")!.className.includes("[overflow-wrap:anywhere]"));
	});
});
