import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import type { Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { AdminStatsTable } from "../components/admin-stats-table.tsx";
import { formatAdminStatsCsv, type AdminUserStatsRow } from "../src/core/index.ts";

const ZERO_TOKENS = {
	total: 0,
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	reasoning: 0,
};

const SAMPLE_USERS: AdminUserStatsRow[] = [
	{
		userId: "u-alice",
		email: "alice@example.test",
		sessions: 4,
		tokens: { total: 2400, input: 1500, output: 600, cacheRead: 200, cacheWrite: 100, reasoning: 120 },
		lastActiveAt: "2026-11-26T10:00:00.000Z",
	},
	{
		userId: "u-dana",
		email: "dana@example.test",
		sessions: 1,
		tokens: { ...ZERO_TOKENS },
		lastActiveAt: "2026-11-25T08:30:00.000Z",
	},
	{
		userId: "u-bob",
		email: "bob@example.test",
		sessions: 0,
		tokens: { ...ZERO_TOKENS },
		lastActiveAt: null,
	},
	{
		userId: null,
		email: "charlie@example.test",
		sessions: 0,
		tokens: { ...ZERO_TOKENS },
		lastActiveAt: null,
	},
];

const dom = parseHTML("<html><body></body></html>");
// React checks `"oninput" in document` at module load to wire controlled input onChange handlers.
Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
const domGlobals = {
	window: dom.window,
	self: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLInputElement: dom.window.HTMLInputElement,
	Node: dom.window.Node,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
};
const savedDomGlobals = new Map(
	Object.keys(domGlobals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
Object.assign(globalThis, domGlobals);

const { createRoot } = await import("react-dom/client");

let root: Root | undefined;
let host: HTMLDivElement | undefined;

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(node);
	});
}

async function setInputValue(input: HTMLInputElement, value: string) {
	await act(async () => {
		const nativeSetter = Object.getOwnPropertyDescriptor(
			dom.window.HTMLInputElement.prototype,
			"value",
		)?.set;
		if (nativeSetter) nativeSetter.call(input, value);
		else input.value = value;
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
	});
}

async function clickElement(el: Element) {
	await act(async () => {
		el.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
	});
}

function visibleRowEmails(): string[] {
	return [...document.querySelectorAll("tbody tr")]
		.map((tr) => tr.querySelector("td")?.getAttribute("title"))
		.filter((title): title is string => title !== null && title !== undefined);
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	host?.remove();
	root = undefined;
	host = undefined;
});

after(() => {
	for (const [key, descriptor] of savedDomGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

describe("formatAdminStatsCsv", () => {
	const EXPECTED_HEADER =
		"email,status,sessions,total_tokens,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,reasoning_tokens,last_active_utc";

	it("returns only the header row for an empty user list", () => {
		assert.equal(formatAdminStatsCsv([]), EXPECTED_HEADER);
	});

	it("formats active, inactive, invited, and token-only rows with CRLF line endings", () => {
		const tokenOnlyActive: AdminUserStatsRow = {
			userId: null,
			email: "edge@example.test",
			sessions: 0,
			tokens: { total: 50, input: 30, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 5 },
			lastActiveAt: "2026-11-26T09:15:00.000Z",
		};
		const csv = formatAdminStatsCsv([...SAMPLE_USERS, tokenOnlyActive]);
		const lines = csv.split("\r\n");

		assert.equal(lines.length, 6);
		assert.equal(lines[0], EXPECTED_HEADER);
		assert.equal(
			lines[1],
			"alice@example.test,active,4,2400,1500,600,200,100,120,2026-11-26T10:00:00.000Z",
		);
		assert.equal(lines[2], "dana@example.test,active,1,0,0,0,0,0,0,2026-11-25T08:30:00.000Z");
		assert.equal(lines[3], "bob@example.test,inactive,0,0,0,0,0,0,0,");
		assert.equal(lines[4], "charlie@example.test,invited,0,0,0,0,0,0,0,");
		assert.equal(lines[5], "edge@example.test,active,0,50,30,20,0,0,5,2026-11-26T09:15:00.000Z");
	});

	it("applies strict RFC 4180 escaping for commas, quotes, and line breaks", () => {
		const rows: AdminUserStatsRow[] = [
			{
				userId: "u-comma",
				email: "first,last@example.test",
				sessions: 1,
				tokens: { ...ZERO_TOKENS },
				lastActiveAt: null,
			},
			{
				userId: "u-quote",
				email: 'alice"quoted"@example.test',
				sessions: 1,
				tokens: { ...ZERO_TOKENS },
				lastActiveAt: null,
			},
			{
				userId: "u-newline",
				email: "line1\nline2@example.test",
				sessions: 1,
				tokens: { ...ZERO_TOKENS },
				lastActiveAt: null,
			},
		];

		const csv = formatAdminStatsCsv(rows);
		assert.equal(
			csv,
			[
				EXPECTED_HEADER,
				'"first,last@example.test",active,1,0,0,0,0,0,0,',
				'"alice""quoted""@example.test",active,1,0,0,0,0,0,0,',
				'"line1\nline2@example.test",active,1,0,0,0,0,0,0,',
			].join("\r\n"),
		);
	});

	it("neutralizes spreadsheet formula-injection prefixes before RFC 4180 quoting", () => {
		const payloads = [
			{ raw: "=SUM(A1:A2)", expected: "'=SUM(A1:A2)" },
			{ raw: "+1+1@example.test", expected: "'+1+1@example.test" },
			{ raw: "-2+3@example.test", expected: "'-2+3@example.test" },
			{ raw: "@SUM(1,2)", expected: `"'@SUM(1,2)"` },
			{ raw: "\tcmd@example.test", expected: "'\tcmd@example.test" },
			{ raw: "\rcmd@example.test", expected: `"'\rcmd@example.test"` },
			{
				raw: '=HYPERLINK("https://evil.test","click")',
				expected: `"'=HYPERLINK(""https://evil.test"",""click"")"`,
			},
		];

		const rows: AdminUserStatsRow[] = payloads.map((payload, idx) => ({
			userId: `u-${idx}`,
			email: payload.raw,
			sessions: 0,
			tokens: { ...ZERO_TOKENS },
			lastActiveAt: idx === 0 ? "=NOW()" : null,
		}));

		const csv = formatAdminStatsCsv(rows);
		const expectedLines = [
			EXPECTED_HEADER,
			...payloads.map(
				(payload, idx) => `${payload.expected},inactive,0,0,0,0,0,0,0,${idx === 0 ? "'=NOW()" : ""}`,
			),
		];
		assert.equal(csv, expectedLines.join("\r\n"));
	});
});

describe("AdminStatsTable filtering, active-only toggle, and CSV export", () => {
	it("hides the toolbar when users list is empty", async () => {
		await mount(<AdminStatsTable users={[]} />);
		assert.equal(document.querySelector('[data-testid="admin-stats-toolbar"]'), null);
		assert.ok(document.body.textContent?.includes("No users found yet."));
	});

	it("filters by email case-insensitively, shows match count, and clears with the × button", async () => {
		await mount(<AdminStatsTable users={SAMPLE_USERS} />);

		const searchInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="Filter users by email"]',
		)!;
		assert.ok(searchInput, "search input is rendered");
		assert.equal(searchInput.getAttribute("placeholder"), "Filter by email...");
		assert.equal(document.querySelector('[data-testid="admin-stats-search-clear"]'), null);
		assert.equal(document.querySelector('[data-testid="admin-stats-match-count"]'), null);
		assert.deepEqual(visibleRowEmails(), [
			"alice@example.test",
			"dana@example.test",
			"charlie@example.test",
			"bob@example.test",
		]);

		// Case-insensitive search with surrounding whitespace
		await setInputValue(searchInput, "  ALICE ");
		assert.deepEqual(visibleRowEmails(), ["alice@example.test"]);
		assert.equal(
			document.querySelector('[data-testid="admin-stats-match-count"]')?.textContent?.trim(),
			"Showing 1 of 4",
		);

		const clearButton = document.querySelector<HTMLButtonElement>(
			'[data-testid="admin-stats-search-clear"]',
		)!;
		assert.ok(clearButton, "clear button appears when query is non-empty");
		assert.equal(clearButton.textContent?.trim(), "×");

		// Clicking clear restores all rows and hides clear button & match count
		await clickElement(clearButton);
		assert.equal(searchInput.value, "");
		assert.equal(document.querySelector('[data-testid="admin-stats-search-clear"]'), null);
		assert.equal(document.querySelector('[data-testid="admin-stats-match-count"]'), null);
		assert.deepEqual(visibleRowEmails(), [
			"alice@example.test",
			"dana@example.test",
			"charlie@example.test",
			"bob@example.test",
		]);

		// Pressing Escape also clears non-empty query; invited badge and dashes remain intact
		await setInputValue(searchInput, "CHARLIE");
		assert.deepEqual(visibleRowEmails(), ["charlie@example.test"]);
		const charlieRow = document.querySelector("tbody tr")!;
		assert.ok(charlieRow.querySelector('[data-testid="admin-user-invited-badge"]'));
		const charlieCells = [...charlieRow.querySelectorAll("td")].map((td) => td.textContent?.trim() ?? "");
		assert.deepEqual(charlieCells.slice(1), ["—", "—", "—", "—", "—", "—", "—", "—"]);

		const escapeEvent = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(escapeEvent, "key", { value: "Escape" });
		await act(async () => {
			searchInput.dispatchEvent(escapeEvent);
		});
		assert.equal(searchInput.value, "");
		assert.equal(visibleRowEmails().length, 4);
	});

	it("toggles Active only via aria-pressed and filters out zero-session & zero-token rows", async () => {
		const usersWithTokenOnly: AdminUserStatsRow[] = [
			...SAMPLE_USERS,
			{
				userId: "u-erin",
				email: "erin@example.test",
				sessions: 0,
				tokens: { total: 42, input: 30, output: 12, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
				lastActiveAt: "2026-11-26T09:00:00.000Z",
			},
		];

		await mount(<AdminStatsTable users={usersWithTokenOnly} />);

		const activeToggle = document.querySelector<HTMLButtonElement>(
			'[data-testid="admin-stats-active-only"]',
		)!;
		assert.ok(activeToggle);
		assert.equal(activeToggle.textContent?.trim(), "Active only");
		assert.equal(activeToggle.getAttribute("aria-pressed"), "false");

		await clickElement(activeToggle);
		assert.equal(activeToggle.getAttribute("aria-pressed"), "true");
		assert.deepEqual(visibleRowEmails(), [
			"alice@example.test",
			"erin@example.test",
			"dana@example.test",
		]);
		assert.equal(
			document.querySelector('[data-testid="admin-stats-match-count"]')?.textContent?.trim(),
			"Showing 3 of 5",
		);

		// Combine Active only with email search
		const searchInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="Filter users by email"]',
		)!;
		await setInputValue(searchInput, "dana");
		assert.deepEqual(visibleRowEmails(), ["dana@example.test"]);
		assert.equal(
			document.querySelector('[data-testid="admin-stats-match-count"]')?.textContent?.trim(),
			"Showing 1 of 5",
		);

		// Turning Active only off keeps email search active
		await clickElement(activeToggle);
		assert.equal(activeToggle.getAttribute("aria-pressed"), "false");
		assert.deepEqual(visibleRowEmails(), ["dana@example.test"]);

		// Clearing email search returns all 5 rows
		await clickElement(document.querySelector('[data-testid="admin-stats-search-clear"]')!);
		assert.equal(visibleRowEmails().length, 5);
		assert.equal(document.querySelector('[data-testid="admin-stats-match-count"]'), null);
	});

	it("renders a clean empty state inside the table and disables Export CSV when 0 rows match", async () => {
		await mount(<AdminStatsTable users={SAMPLE_USERS} />);

		const searchInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="Filter users by email"]',
		)!;
		await setInputValue(searchInput, "nobody-matches-this");

		assert.equal(
			document.querySelector('[data-testid="admin-stats-match-count"]')?.textContent?.trim(),
			"Showing 0 of 4",
		);
		const rows = [...document.querySelectorAll("tbody tr")];
		assert.equal(rows.length, 1);
		const emptyCell = rows[0]!.querySelector("td")!;
		assert.equal(emptyCell.getAttribute("colSpan") ?? emptyCell.getAttribute("colspan"), "9");
		assert.equal(emptyCell.textContent?.trim(), "No matching users.");

		const exportBtn = document.querySelector<HTMLButtonElement>(
			'[data-testid="admin-stats-export-csv"]',
		)!;
		assert.equal(exportBtn.hasAttribute("disabled"), true);
	});

	it("exports the currently filtered and sorted rows as upsolve-admin-stats.csv via Blob download", async () => {
		await mount(<AdminStatsTable users={SAMPLE_USERS} />);

		// Enable Active only (alice + dana), then sort by User email ascending -> alice, dana; click again -> dana, alice
		await clickElement(document.querySelector('[data-testid="admin-stats-active-only"]')!);
		const userSortBtn = [...document.querySelectorAll("thead th button")].find(
			(btn) => btn.textContent?.includes("User"),
		)!;
		assert.ok(userSortBtn, "User column sort button exists");
		await clickElement(userSortBtn); // email asc: alice, dana
		await clickElement(userSortBtn); // email desc: dana, alice
		assert.deepEqual(visibleRowEmails(), ["dana@example.test", "alice@example.test"]);

		// Intercept Blob URL creation, anchor click, and revocation
		let capturedBlob: Blob | null = null;
		const revokedUrls: string[] = [];
		const clickedAnchors: { href: string | null; download: string | null }[] = [];

		const origCreateObjectURL = URL.createObjectURL;
		const origRevokeObjectURL = URL.revokeObjectURL;
		const origCreateElement = document.createElement.bind(document);

		URL.createObjectURL = (obj: Blob | MediaSource) => {
			capturedBlob = obj as Blob;
			return "blob:upsolve-test-csv";
		};
		URL.revokeObjectURL = (url: string) => {
			revokedUrls.push(url);
		};
		document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
			const el = origCreateElement(tagName, options);
			if (tagName.toLowerCase() === "a") {
				const anchor = el as HTMLAnchorElement;
				anchor.click = () => {
					clickedAnchors.push({
						href: anchor.getAttribute("href"),
						download: anchor.getAttribute("download"),
					});
				};
			}
			return el;
		}) as typeof document.createElement;

		try {
			const exportBtn = document.querySelector<HTMLButtonElement>(
				'[data-testid="admin-stats-export-csv"]',
			)!;
			assert.equal(exportBtn.hasAttribute("disabled"), false);
			await clickElement(exportBtn);
		} finally {
			URL.createObjectURL = origCreateObjectURL;
			URL.revokeObjectURL = origRevokeObjectURL;
			document.createElement = origCreateElement;
		}

		assert.ok(capturedBlob, "Blob was created");
		assert.equal((capturedBlob as Blob).type, "text/csv;charset=utf-8");
		assert.deepEqual(clickedAnchors, [
			{ href: "blob:upsolve-test-csv", download: "upsolve-admin-stats.csv" },
		]);
		assert.deepEqual(revokedUrls, ["blob:upsolve-test-csv"]);
		assert.equal(document.querySelector('a[download="upsolve-admin-stats.csv"]'), null);

		const csvText = await (capturedBlob as Blob).text();
		assert.equal(csvText, formatAdminStatsCsv([SAMPLE_USERS[1]!, SAMPLE_USERS[0]!]));
	});
});
