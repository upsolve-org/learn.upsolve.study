import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AdminEntry } from "../components/admin-entry.tsx";
import { AdminStatsTable } from "../components/admin-stats-table.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { KeysSection } from "../components/settings/keys-section.tsx";
import type { AdminUserStatsRow } from "../src/core/admin-stats.ts";

// config.ts resolves LH_DATA_DIR at module load, so set up an isolated scratch
// root before dynamically importing server modules.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-hosted-settings-admin-"));
const originalDataDir = process.env.LH_DATA_DIR;
const originalAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = dataDir;
process.env.LH_AUTH_FILE = path.join(dataDir, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { GET: getKeysRoute } = await import("../app/api/keys/route.ts");
const { GET: getAdminStatusRoute } = await import("../app/api/admin/status/route.ts");
const { setAuthSessionResolver } = await import("../src/server/auth.ts");
const { OPERATOR_HEADER, OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { requestSignup } = await import("../src/core/hosted-admission.ts");

const ENV_KEYS = [
	"HOSTED_MODE",
	"ADMIN_EMAIL",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"HOSTED_PILOT_EMAIL",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

const OWNER_ID = "9d0409ac-ee31-4944-8cc8-56ef5eb1bed5";
const OPERATOR_EMAIL = "operator@example.test";
const LEARNER_EMAIL = "learner@example.test";

const dom = parseHTML("<html><body></body></html>");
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
	localStorage: { getItem: () => null, setItem() {} },
};
const savedDomGlobals = new Map(
	Object.keys(domGlobals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
Object.assign(globalThis, domGlobals);

let root: Root | undefined;
let host: HTMLDivElement | undefined;

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
	});
}

function enableHostedEnv() {
	Object.assign(process.env, {
		HOSTED_MODE: "on",
		DATABASE_URL: "postgresql://unused",
		BETTER_AUTH_SECRET: "test-secret-of-sufficient-length",
		ADMIN_EMAIL: OPERATOR_EMAIL,
	});
}

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
	fs.rmSync(path.join(dataDir, "signups.json"), { force: true });
	fs.rmSync(path.join(dataDir, "admissions.json"), { force: true });
	setAuthSessionResolver(undefined);
});

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	host?.remove();
	root = undefined;
	host = undefined;
	globalThis.fetch = originalFetch;
	setAuthSessionResolver(undefined);
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

after(() => {
	for (const [key, descriptor] of savedDomGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	if (originalDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = originalDataDir;
	if (originalAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = originalAuthFile;
	fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("GET /api/keys managedByOperator", () => {
	it("returns managedByOperator: true with empty keys/providers and no-store for hosted learners", async () => {
		enableHostedEnv();
		const res = await getKeysRoute(new Request("http://localhost/api/keys", {
			headers: { [OWNER_HEADER]: OWNER_ID },
		}));
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await res.json(), { keys: [], providers: [], managedByOperator: true });
	});

	it("omits managedByOperator and returns real catalog for hosted operators and desktop users", async () => {
		enableHostedEnv();
		const opRes = await getKeysRoute(new Request("http://localhost/api/keys", {
			headers: { [OWNER_HEADER]: OWNER_ID, [OPERATOR_HEADER]: "1" },
		}));
		assert.equal(opRes.status, 200);
		const opBody = (await opRes.json()) as {
			keys: unknown[];
			providers: unknown[];
			managedByOperator?: boolean;
		};
		assert.equal(opBody.managedByOperator, undefined);
		assert.ok(Array.isArray(opBody.keys));
		assert.ok(opBody.providers.length > 0);

		delete process.env.HOSTED_MODE;
		const localRes = await getKeysRoute(new Request("http://localhost/api/keys"));
		assert.equal(localRes.status, 200);
		const localBody = (await localRes.json()) as {
			keys: unknown[];
			providers: unknown[];
			managedByOperator?: boolean;
		};
		assert.equal(localBody.managedByOperator, undefined);
		assert.ok(localBody.providers.length > 0);
	});
});

describe("KeysSection operator-managed mode", () => {
	it("shows the operator-managed notice and hides Custom Endpoint, Add provider, and key-editing controls", async () => {
		const requestedUrls: string[] = [];
		globalThis.fetch = async (input) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url === "/api/keys") {
				return Response.json({ keys: [], providers: [], managedByOperator: true });
			}
			if (url === "/api/settings") {
				return Response.json({ settings: { version: 1 } });
			}
			return Response.json({});
		};

		await mount(<KeysSection initialRow="DEEPGRAM_API_KEY" />);

		const notice = document.querySelector('[data-testid="operator-managed-keys-notice"]');
		assert.ok(notice, "operator-managed notice is rendered");
		assert.equal(
			notice.textContent,
			"Model API keys and custom endpoints are managed by the operator — the default model is already configured.",
		);

		assert.equal(document.querySelector('[data-testid="add-provider"]'), null, "Add provider control is hidden");
		assert.equal(document.querySelector('[data-testid="custom-endpoint-row"]'), null, "Custom endpoint row is hidden");
		assert.equal(document.querySelector('[data-testid="custom-endpoint-editor"]'), null, "Custom endpoint editor is hidden");
		assert.equal(document.querySelector('[data-testid="key-deepgram_api_key"]'), null, "Deepgram key row is hidden");
		assert.equal(document.querySelector('[data-testid="key-deepgram_api_key-editor"]'), null, "Deepgram inline editor cannot unfold");
		assert.equal(document.querySelector('[data-testid="dictation-setup-hint"]'), null, "Deepgram setup hint is hidden");
		assert.equal(document.querySelector('[data-testid="key-tavily_api_key"]'), null, "Search key rows are hidden");
		assert.ok(document.querySelector('[data-testid="dictation-language"]'), "Dictation language preference remains available");
		assert.equal(
			requestedUrls.some((url) => url.startsWith("/api/custom-provider")),
			false,
			"does not fetch /api/custom-provider when managed by operator",
		);
	});

	it("keeps non-hosted and operator views completely unchanged when managedByOperator is absent", async () => {
		globalThis.fetch = async (input) => {
			const url = String(input);
			if (url === "/api/keys") {
				return Response.json({
					keys: [],
					providers: [{ id: "openai", envVar: "OPENAI_API_KEY", label: "OpenAI" }],
				});
			}
			if (url.startsWith("/api/custom-provider")) {
				return Response.json(
					{
						baseUrl: "http://fixture.invalid/v1",
						authMode: "keyless",
						keySource: "none",
						keyPresent: false,
						keyReuseRequired: false,
						models: [{ id: "m1" }],
						overrides: {},
						manualModels: [],
					},
					{ headers: { etag: '"rev1"' } },
				);
			}
			if (url === "/api/settings") {
				return Response.json({ settings: { version: 1 } });
			}
			return Response.json({});
		};

		await mount(<KeysSection />);

		assert.equal(document.querySelector('[data-testid="operator-managed-keys-notice"]'), null);
		assert.ok(document.querySelector('[data-testid="add-provider"]'), "Add provider control stays visible");
		assert.ok(document.querySelector('[data-testid="custom-endpoint-row"]'), "Custom endpoint row stays visible");
		assert.ok(document.querySelector('[data-testid="key-deepgram_api_key"]'), "Dictation key row stays visible");
		assert.ok(document.querySelector('[data-testid="key-tavily_api_key"]'), "Search key row stays visible");
	});
});

describe("GET /api/admin/status pendingCount isolation", () => {
	it("never leaks pendingCount to non-operators or unauthenticated callers", async () => {
		enableHostedEnv();
		requestSignup("pending-1@example.test");
		requestSignup("pending-2@example.test");

		setAuthSessionResolver(async () => ({ id: OWNER_ID, email: LEARNER_EMAIL }));
		const learnerRes = await getAdminStatusRoute(new Request("http://localhost/api/admin/status"));
		assert.equal(learnerRes.status, 200);
		assert.equal(learnerRes.headers.get("Cache-Control"), "no-store");
		const learnerBody = (await learnerRes.json()) as Record<string, unknown>;
		assert.deepEqual(learnerBody, { operator: false });
		assert.equal("pendingCount" in learnerBody, false);

		setAuthSessionResolver(async () => null);
		const anonRes = await getAdminStatusRoute(new Request("http://localhost/api/admin/status"));
		assert.equal(anonRes.status, 200);
		assert.equal(anonRes.headers.get("Cache-Control"), "no-store");
		const anonBody = (await anonRes.json()) as Record<string, unknown>;
		assert.deepEqual(anonBody, { operator: false });
		assert.equal("pendingCount" in anonBody, false);
	});

	it("returns pendingCount to the operator accurately (both positive and zero)", async () => {
		enableHostedEnv();
		setAuthSessionResolver(async () => ({ id: OWNER_ID, email: OPERATOR_EMAIL }));

		const zeroRes = await getAdminStatusRoute(new Request("http://localhost/api/admin/status"));
		assert.equal(zeroRes.status, 200);
		assert.equal(zeroRes.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await zeroRes.json(), { operator: true, pendingCount: 0 });

		requestSignup("one@example.test");
		requestSignup("two@example.test");

		const positiveRes = await getAdminStatusRoute(new Request("http://localhost/api/admin/status"));
		assert.equal(positiveRes.status, 200);
		assert.equal(positiveRes.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await positiveRes.json(), { operator: true, pendingCount: 2 });
	});
});

describe("AdminEntry sidebar link and pending badge", () => {
	it("renders nothing for non-operators", async () => {
		globalThis.fetch = async () => Response.json({ operator: false });
		await mount(<AdminEntry />);
		assert.equal(document.querySelector('[data-testid="admin-entry"]'), null);
	});

	it("renders Admin link without badge when pendingCount is 0", async () => {
		globalThis.fetch = async () => Response.json({ operator: true, pendingCount: 0 });
		await mount(<AdminEntry />);
		const link = document.querySelector<HTMLAnchorElement>('[data-testid="admin-entry"]');
		assert.ok(link, "admin link is rendered");
		assert.equal(link.getAttribute("href"), "/admin");
		assert.equal(link.textContent, "Admin");
		assert.equal(document.querySelector('[data-testid="admin-pending-badge"]'), null);
	});

	it("renders Admin link with compact numeric pill badge when pendingCount > 0", async () => {
		globalThis.fetch = async () => Response.json({ operator: true, pendingCount: 4 });
		await mount(<AdminEntry />);
		const link = document.querySelector<HTMLAnchorElement>('[data-testid="admin-entry"]');
		const badge = document.querySelector<HTMLElement>('[data-testid="admin-pending-badge"]');
		assert.ok(link, "admin link is rendered");
		assert.ok(badge, "pending count pill badge is rendered");
		assert.equal(badge.textContent, "4");
		assert.equal(badge.getAttribute("aria-label"), "4 pending account requests");
		assert.ok(link.textContent?.includes("Admin"));
		assert.ok(!link.textContent?.includes("Requests"));
	});
});

describe("AdminStatsTable invited state", () => {
	const ZERO_TOKENS = { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };

	it("renders an invited badge and dashes for admitted-never-signed-in rows, while signed-in rows keep numeric counts", () => {
		const users: AdminUserStatsRow[] = [
			{
				userId: "u-alice",
				email: "alice@example.test",
				sessions: 3,
				tokens: { total: 1500, input: 1000, output: 400, cacheRead: 100, cacheWrite: 0, reasoning: 50 },
				lastActiveAt: "2026-11-26T10:00:00.000Z",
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

		const html = renderToStaticMarkup(<AdminStatsTable users={users} />);
		const parsed = parseHTML(html).document;
		const rows = [...parsed.querySelectorAll("tbody tr")];
		assert.equal(rows.length, 3);

		const cellsOf = (row: Element) => [...row.querySelectorAll("td")].map((td) => td.textContent?.trim() ?? "");
		const rowByEmail = (email: string) => {
			const match = rows.find((row) => row.querySelector("td")?.getAttribute("title") === email);
			assert.ok(match, `missing row for ${email}`);
			return match;
		};

		// Active signed-in user (sorted first by total tokens desc)
		const aliceRow = rowByEmail("alice@example.test");
		assert.equal(rows[0]?.querySelector("td")?.getAttribute("title"), "alice@example.test");
		assert.equal(Boolean(aliceRow.querySelector('[data-testid="admin-user-invited-badge"]')), false);
		assert.deepEqual(cellsOf(aliceRow), [
			"alice@example.test",
			"3",
			"1.5K",
			"1K",
			"400",
			"100",
			"0",
			"50",
			"2026-11-26 10:00 UTC",
		]);

		// Signed-in user with zero activity — no invited badge, keeps "0" counts
		const bobRow = rowByEmail("bob@example.test");
		assert.equal(Boolean(bobRow.querySelector('[data-testid="admin-user-invited-badge"]')), false);
		assert.deepEqual(cellsOf(bobRow), [
			"bob@example.test",
			"0",
			"0",
			"0",
			"0",
			"0",
			"0",
			"0",
			"—",
		]);

		// Admitted-never-signed-in row — subtle invited badge + "—" for sessions & token columns
		const charlieRow = rowByEmail("charlie@example.test");
		const badge = charlieRow.querySelector('[data-testid="admin-user-invited-badge"]');
		assert.ok(badge, "invited badge is rendered for userId === null");
		assert.equal(badge.textContent?.trim(), "invited");
		const charlieCells = cellsOf(charlieRow);
		assert.ok(charlieCells[0]?.includes("charlie@example.test"));
		assert.ok(charlieCells[0]?.includes("invited"));
		assert.deepEqual(charlieCells.slice(1), ["—", "—", "—", "—", "—", "—", "—", "—"]);
	});

	it("preserves numeric counts if a userId === null row unexpectedly has non-zero activity", () => {
		const users: AdminUserStatsRow[] = [
			{
				userId: null,
				email: "edge@example.test",
				sessions: 1,
				tokens: { total: 20, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
				lastActiveAt: null,
			},
		];

		const html = renderToStaticMarkup(<AdminStatsTable users={users} />);
		const parsed = parseHTML(html).document;
		const row = parsed.querySelector("tbody tr")!;
		assert.ok(row.querySelector('[data-testid="admin-user-invited-badge"]'));
		const cells = [...row.querySelectorAll("td")].map((td) => td.textContent?.trim() ?? "");
		assert.deepEqual(cells.slice(1), ["1", "20", "10", "10", "0", "0", "0", "—"]);
	});
});
