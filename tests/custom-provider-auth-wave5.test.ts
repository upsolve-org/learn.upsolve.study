import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, describe, it, mock } from "node:test";
import { createRequire } from "node:module";
import type { SettingsStore } from "../src/core/ports.ts";
import type { UserSettings } from "../src/core/settings.ts";

// Must be set before importing any Next.js server module (`next/cache`) so
// Next's workAsyncStorage binds a real AsyncLocalStorage instance in node:test.
(globalThis as Record<string, unknown>).AsyncLocalStorage ??= AsyncLocalStorage;

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave5-cp-auth-"));
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

process.env.LH_DATA_DIR = scratch;
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.LH_IGNORE_ENV_KEYS = "1";
delete process.env.LH_DESKTOP_SERVER;
delete process.env.LH_DESKTOP_API_SECRET;
delete process.env.HOSTED_MODE;
delete process.env.APP_ORIGIN;
delete process.env.HOSTED_DEFAULT_BASE_URL;
delete process.env.HOSTED_DEFAULT_MODEL;
delete process.env.HOSTED_DEFAULT_API_KEY;
fs.writeFileSync(path.join(scratch, "auth.json"), "{}");

const route = await import("../app/api/custom-provider/route.ts");
const {
	configureStores,
	invalidateCachedSettings,
	effectiveSettings,
} = await import("../src/server/stores.ts");
const {
	customProviderAvailable,
	discoverModels,
	isBlockedCustomProviderHost,
} = await import("../src/server/custom-provider.ts");
const { persistCustomAuth } = await import("../src/server/custom-provider-auth.ts");
const { piModels } = await import("../src/agent/models.ts");
const {
	approveAccount,
	buildApprovalEmailContent,
	escapeHtml,
	provisionAccount,
	sendApprovalEmail,
} = await import("../src/server/approval-email.ts");
const {
	MAX_PENDING_SIGNUPS,
	admittedEmails,
	approveSignup,
	normalizeEmail,
	pendingSignups,
	requestSignup,
} = await import("../src/core/hosted-admission.ts");
const { issuedCredentials, recordIssued } = await import("../src/core/hosted-credentials.ts");
const { requestAccountAction } = await import("../app/auth/signup/actions.ts");
const { signOutAction } = await import("../app/auth/actions.ts");

const require = createRequire(import.meta.url);
const { workAsyncStorage } = require("next/dist/server/app-render/work-async-storage.external.js") as {
	workAsyncStorage: { run<T>(store: Record<string, unknown>, fn: () => T): T };
};
const { getURLFromRedirectError } = require("next/dist/client/components/redirect.js") as {
	getURLFromRedirectError(error: unknown): string | null;
};

const settingsFile = path.join(scratch, "settings.json");
const authFile = path.join(scratch, "auth.json");
const signupsFile = path.join(scratch, "signups.json");
const admissionsFile = path.join(scratch, "admissions.json");
const credentialsFile = path.join(scratch, "issued-credentials.json");

let restoreStores: (() => void) | undefined;

function resetScratch() {
	for (const file of [settingsFile, signupsFile, admissionsFile, credentialsFile]) {
		fs.rmSync(file, { force: true });
	}
	fs.writeFileSync(authFile, "{}");
}

function assertSecurityHeaders(res: Response, label: string) {
	assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: missing nosniff`);
	assert.equal(res.headers.get("cache-control"), "no-store", `${label}: missing no-store`);
}

function createAsyncMemorySettingsStore(initial: UserSettings | null = null) {
	let current: UserSettings | null = initial ? structuredClone(initial) : null;
	let reads = 0;
	let writes = 0;
	const store: SettingsStore = {
		async readSettings() {
			reads++;
			await Promise.resolve();
			return current ? structuredClone(current) : null;
		},
		async writeSettings(settings) {
			writes++;
			await Promise.resolve();
			current = structuredClone(settings);
		},
	};
	return {
		store,
		get current() { return current; },
		get reads() { return reads; },
		get writes() { return writes; },
	};
}

beforeEach(() => {
	mock.restoreAll();
	restoreStores?.();
	restoreStores = undefined;
	globalThis.fetch = originalFetch;
	process.env.LH_DATA_DIR = scratch;
	process.env.LH_AUTH_FILE = authFile;
	process.env.LH_IGNORE_ENV_KEYS = "1";
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
	delete process.env.HOSTED_MODE;
	delete process.env.APP_ORIGIN;
	delete process.env.DATABASE_URL;
	delete process.env.BETTER_AUTH_SECRET;
	delete process.env.ADMIN_EMAIL;
	delete process.env.HOSTED_PILOT_EMAIL;
	delete process.env.HOSTED_DEFAULT_BASE_URL;
	delete process.env.HOSTED_DEFAULT_MODEL;
	delete process.env.HOSTED_DEFAULT_API_KEY;
	resetScratch();
	invalidateCachedSettings();
});

afterEach(() => {
	mock.restoreAll();
	restoreStores?.();
	restoreStores = undefined;
	globalThis.fetch = originalFetch;
});

after(() => {
	mock.restoreAll();
	restoreStores?.();
	globalThis.fetch = originalFetch;
	for (const key of Object.keys(process.env)) {
		if (!(key in originalEnv)) delete process.env[key];
	}
	Object.assign(process.env, originalEnv);
	fs.rmSync(scratch, { recursive: true, force: true });
});

// ─── 1. Custom Provider Postgres Wiring & HTTP Hardening ────────────────────

describe("custom-provider Postgres wiring through stores.settingsStore", () => {
	it("persists POST, GET, PATCH, and DELETE in async Postgres settingsStore without writing settings.json and syncs piModels", async () => {
		const pg = createAsyncMemorySettingsStore({
			version: 1,
			appearance: { theme: "catppuccin-mocha" },
		});
		restoreStores = configureStores({ settingsStore: pg.store });
		await effectiveSettings();

		globalThis.fetch = async () => Response.json({
			data: [{ id: "pg-model", context_length: 32768 }],
		});

		const initialGet = await route.GET(new Request("http://localhost/api/custom-provider"));
		assert.equal(initialGet.status, 200);
		assertSecurityHeaders(initialGet, "PG initial GET");
		const initialEtag = initialGet.headers.get("etag")!;
		assert.ok(initialEtag);
		assert.equal(pg.reads >= 1, true);

		// POST writes to async settingsStore, NOT disk settings.json
		const postRes = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: {
				origin: "http://localhost",
				"content-type": "application/json",
				"if-match": initialEtag,
			},
			body: JSON.stringify({
				baseUrl: "http://pg-endpoint.invalid/v1",
				authMode: "apiKey",
				key: "pg-secret-key",
			}),
		}));
		assert.equal(postRes.status, 200);
		assertSecurityHeaders(postRes, "PG POST");
		assert.equal(fs.existsSync(settingsFile), false, "Postgres mode must not write data/settings.json");
		assert.equal(pg.writes, 1);
		assert.equal(pg.current?.customProvider?.baseUrl, "http://pg-endpoint.invalid/v1");
		assert.deepEqual(pg.current?.appearance, { theme: "catppuccin-mocha" });
		assert.equal(customProviderAvailable(), true, "piModels synced from Postgres settings cache");
		assert.equal(piModels().getModel("custom", "pg-model")?.contextWindow, 32768);

		// GET reflects the Postgres record
		const afterPostGet = await route.GET(new Request("http://localhost/api/custom-provider"));
		assert.equal(afterPostGet.status, 200);
		assertSecurityHeaders(afterPostGet, "PG after POST GET");
		const afterPostBody = (await afterPostGet.json()) as {
			baseUrl: string;
			authMode: string;
			keyPresent: boolean;
			models: Array<{ id: string }>;
		};
		assert.equal(afterPostBody.baseUrl, "http://pg-endpoint.invalid/v1");
		assert.equal(afterPostBody.authMode, "apiKey");
		assert.equal(afterPostBody.keyPresent, true);
		assert.deepEqual(afterPostBody.models.map((m) => m.id), ["pg-model"]);

		// PATCH updates overrides in Postgres and refreshes piModels limits
		const patchRes = await route.PATCH(new Request("http://localhost/api/custom-provider", {
			method: "PATCH",
			headers: {
				origin: "http://localhost",
				"content-type": "application/json",
				"if-match": afterPostGet.headers.get("etag")!,
			},
			body: JSON.stringify({
				overrides: { "pg-model": { context: 131072, maxTokens: 8192, reasoning: true } },
			}),
		}));
		assert.equal(patchRes.status, 200);
		assertSecurityHeaders(patchRes, "PG PATCH");
		assert.equal(fs.existsSync(settingsFile), false);
		assert.deepEqual(pg.current?.customProvider?.overrides?.["pg-model"], {
			context: 131072,
			maxTokens: 8192,
			reasoning: true,
		});
		assert.equal(piModels().getModel("custom", "pg-model")?.contextWindow, 131072);
		assert.equal(piModels().getModel("custom", "pg-model")?.maxTokens, 8192);
		assert.equal(piModels().getModel("custom", "pg-model")?.reasoning, true);

		// DELETE removes customProvider from Postgres while preserving unrelated settings
		const delRes = await route.DELETE(new Request("http://localhost/api/custom-provider", {
			method: "DELETE",
			headers: {
				origin: "http://localhost",
				"content-type": "application/json",
				"if-match": patchRes.headers.get("etag")!,
			},
			body: "{}",
		}));
		assert.equal(delRes.status, 200);
		assertSecurityHeaders(delRes, "PG DELETE");
		assert.equal(pg.current?.customProvider, undefined);
		assert.deepEqual(pg.current?.appearance, { theme: "catppuccin-mocha" });
		assert.equal(customProviderAvailable(), false, "disconnect removes provider from piModels");
	});

	it("returns sanitized 500 with security headers if async settingsStore read fails on GET", async () => {
		const failingStore: SettingsStore = {
			async readSettings() {
				throw new Error("pg_password=super-secret connection failed");
			},
			async writeSettings() {
				throw new Error("pg_password=super-secret write failed");
			},
		};
		restoreStores = configureStores({ settingsStore: failingStore });

		const res = await route.GET(new Request("http://localhost/api/custom-provider"));
		assert.equal(res.status, 500);
		assertSecurityHeaders(res, "PG GET 500");
		const text = await res.text();
		assert.ok(!text.includes("super-secret"));
		assert.ok(!text.includes("pg_password"));
	});
});

describe("custom-provider HTTP headers, SSRF/timeout safety, and key redaction", () => {
	it("sets nosniff and no-store on all error responses including operatorOnly 403, 400, 409, 413, 415, 502", async () => {
		const etag = route.GET(new Request("http://localhost/api/custom-provider")).headers.get("etag")!;

		// 403 cross-origin
		const crossOrigin = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://evil.invalid", "content-type": "application/json", "if-match": etag },
			body: "{}",
		}));
		assert.equal(crossOrigin.status, 403);
		assertSecurityHeaders(crossOrigin, "403 cross-origin");

		// 415 wrong content-type
		const wrongType = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://localhost", "content-type": "text/plain", "if-match": etag },
			body: "{}",
		}));
		assert.equal(wrongType.status, 415);
		assertSecurityHeaders(wrongType, "415");

		// 409 stale etag
		const staleRes = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://localhost", "content-type": "application/json", "if-match": '"stale"' },
			body: JSON.stringify({ baseUrl: "http://h/v1", authMode: "keyless" }),
		}));
		assert.equal(staleRes.status, 409);
		assertSecurityHeaders(staleRes, "409");

		// 400 invalid URL
		const badUrl = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://localhost", "content-type": "application/json", "if-match": etag },
			body: JSON.stringify({ baseUrl: "ftp://example.invalid/v1", authMode: "keyless" }),
		}));
		assert.equal(badUrl.status, 400);
		assertSecurityHeaders(badUrl, "400 invalid URL");

		// 413 oversized body
		const tooLarge = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://localhost", "content-type": "application/json", "if-match": etag },
			body: JSON.stringify({ baseUrl: "x".repeat(70_000), authMode: "keyless" }),
		}));
		assert.equal(tooLarge.status, 413);
		assertSecurityHeaders(tooLarge, "413");

		// 502 upstream error never leaks API key
		const secretKey = "sk-never-echo-this-key-12345";
		globalThis.fetch = async () => new Response(`Upstream error echoing ${secretKey}`, { status: 401 });
		const upstreamErr = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://localhost", "content-type": "application/json", "if-match": etag },
			body: JSON.stringify({ baseUrl: "http://h/v1", authMode: "apiKey", key: secretKey }),
		}));
		assert.equal(upstreamErr.status, 502);
		assertSecurityHeaders(upstreamErr, "502 upstream");
		const upstreamText = await upstreamErr.text();
		assert.ok(!upstreamText.includes(secretKey), "API key must never appear in 502 response");

		// 403 operatorOnly in hosted mode
		process.env.HOSTED_MODE = "on";
		process.env.DATABASE_URL = "postgresql://unused";
		process.env.BETTER_AUTH_SECRET = "secret";
		const nonOperator = await route.POST(new Request("http://localhost/api/custom-provider", {
			method: "POST",
			headers: { origin: "http://localhost", "content-type": "application/json", "if-match": etag },
			body: JSON.stringify({ baseUrl: "http://h/v1", authMode: "keyless" }),
		}));
		assert.equal(nonOperator.status, 403);
		assertSecurityHeaders(nonOperator, "403 operatorOnly");
	});

	it("blocks cloud metadata SSRF hosts and control characters before fetching, while allowing localhost/LAN", async () => {
		let fetched = 0;
		globalThis.fetch = async () => {
			fetched++;
			return Response.json({ data: [{ id: "m" }] });
		};

		const blockedHosts = [
			"http://169.254.169.254/latest/meta-data",
			"http://169.254.170.2/v2/credentials",
			"http://metadata.google.internal/computeMetadata/v1",
			"http://metadata.google.internal./v1",
			"http://metadata.goog/v1",
			"http://100.100.100.200/latest",
			"http://[fd00:ec2::254]/latest",
			"http://[::ffff:169.254.169.254]/latest",
			"http://2852039166/latest", // decimal form of 169.254.169.254
		];
		for (const url of blockedHosts) {
			assert.equal(isBlockedCustomProviderHost(url), true, `expected blocked: ${url}`);
			const res = await discoverModels(url);
			assert.equal(res.ok, false);
			if (!res.ok) assert.equal(res.fatal, true);
		}

		// Control characters in baseUrl or apiKey are rejected before fetch
		assert.equal((await discoverModels("http://h/v1\r\nX-Inject: 1")).ok, false);
		assert.equal((await discoverModels("http://h/v1", "sk-valid\r\nX-Inject: 1")).ok, false);
		assert.equal((await discoverModels("http://h/v1", "sk-null\x00byte")).ok, false);
		assert.equal(fetched, 0, "blocked hosts and control-char inputs must never trigger fetch");

		// Route rejects blocked metadata host and control-char API keys even with manualModels
		const etag = route.GET(new Request("http://localhost/api/custom-provider")).headers.get("etag")!;
		for (const payload of [
			{ baseUrl: "http://169.254.169.254/v1", authMode: "keyless", manualModels: "m1" },
			{ baseUrl: "http://h/v1\r\n", authMode: "keyless", manualModels: "m1" },
			{ baseUrl: "http://h/v1", authMode: "apiKey", key: "bad\r\nkey", manualModels: "m1" },
		]) {
			const res = await route.POST(new Request("http://localhost/api/custom-provider", {
				method: "POST",
				headers: { origin: "http://localhost", "content-type": "application/json", "if-match": etag },
				body: JSON.stringify(payload),
			}));
			assert.equal(res.status, 400);
			assertSecurityHeaders(res, "400 blocked/control");
		}
		assert.equal(fetched, 0);

		// persistCustomAuth rejects control chars in key directly
		assert.throws(() => persistCustomAuth(undefined, "bad\nkey"), /control characters/i);

		// Legitimate local & LAN endpoints stay allowed
		assert.equal(isBlockedCustomProviderHost("http://localhost:11434/v1"), false);
		assert.equal(isBlockedCustomProviderHost("http://127.0.0.1:8000/v1"), false);
		assert.equal(isBlockedCustomProviderHost("http://192.168.1.50:8000/v1"), false);
		assert.equal((await discoverModels("http://localhost:11434/v1")).ok, true);
		assert.equal(fetched, 1);
	});

	it("enforces bounded discovery timeout on stalled fetch and stalled response stream without leaking API keys", async () => {
		const secretKey = "sk-timeout-secret-99999";

		// 1. Stalled response headers
		globalThis.fetch = async (_url, init) => new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => {
				reject(new Error(`Aborted while using Bearer ${secretKey}`));
			}, { once: true });
		});
		const headerTimeout = await discoverModels("http://h/v1", secretKey, { timeoutMs: 25 });
		assert.equal(headerTimeout.ok, false);
		if (!headerTimeout.ok) {
			assert.equal(headerTimeout.error, "Endpoint timed out");
			assert.ok(!headerTimeout.error.includes(secretKey));
		}

		// 2. Stalled streaming body (headers arrive immediately, body never finishes)
		globalThis.fetch = async () => new Response(new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"data":['));
				// Never closes!
			},
		}), { status: 200 });
		const bodyTimeout = await discoverModels("http://h/v1", secretKey, { timeoutMs: 25 });
		assert.equal(bodyTimeout.ok, false);
		if (!bodyTimeout.ok) {
			assert.equal(bodyTimeout.error, "Endpoint timed out");
			assert.ok(!bodyTimeout.error.includes(secretKey));
		}

		// 3. Network error throwing the API key never echoes the key
		globalThis.fetch = async () => {
			throw new Error(`connect ECONNREFUSED with key=${secretKey}`);
		};
		const netErr = await discoverModels("http://h/v1", secretKey);
		assert.equal(netErr.ok, false);
		if (!netErr.ok) {
			assert.equal(netErr.error, "Discovery request failed");
			assert.ok(!netErr.error.includes(secretKey));
		}
	});
});

// ─── 2. Approval Email Hardening ────────────────────────────────────────────

describe("approval-email escaping, header injection rejection, and timeout safety", () => {
	const mailEnv = {
		HOSTED_MODE: "on",
		DATABASE_URL: "postgresql://unused",
		BETTER_AUTH_SECRET: "secret",
		RESEND_API_KEY: "re_test_secret_key_abc",
		RESEND_FROM: "UPsolve <noreply@upsolve.study>",
		APP_ORIGIN: "https://learn.upsolve.study/",
	};

	it("HTML-escapes email, password, and login URL in approval emails", async () => {
		assert.equal(
			escapeHtml(`<script>"a"&'b'</script>`),
			"&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;",
		);

		const rendered = buildApprovalEmailContent({
			email: `learner+<b>"x"&'y'@example.test`,
			password: `P<a&"'>123`,
			loginUrl: `https://learn.upsolve.study/auth/login?a="1"&b=<2>`,
		});
		assert.ok(!rendered.html.includes("<b>"));
		assert.ok(!rendered.html.includes("<a&"));
		assert.ok(rendered.html.includes("&lt;b&gt;&quot;x&quot;&amp;&#39;y&#39;@example.test"));
		assert.ok(rendered.html.includes("P&lt;a&amp;&quot;&#39;&gt;123"));
		assert.ok(rendered.html.includes("href=\"https://learn.upsolve.study/auth/login?a=&quot;1&quot;&amp;b=&lt;2&gt;\""));

		const specialEmail = `o'reilly+<img@example.test`;
		recordIssued({
			email: specialEmail,
			password: `Pass<"1">&'2'`,
			userId: "user-escape",
			issuedAt: "2026-12-16T00:00:00.000Z",
		});

		let sentBody: { text?: string; html?: string; to?: string[]; from?: string; subject?: string } | undefined;
		let receivedSignal: AbortSignal | null | undefined;
		mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
			sentBody = JSON.parse(String(init?.body));
			receivedSignal = init?.signal;
			return Response.json({ id: "email-escaped-1" });
		});

		const delivery = await sendApprovalEmail(specialEmail, mailEnv);
		assert.equal(delivery.status, "accepted");
		assert.ok(receivedSignal instanceof AbortSignal, "outbound Resend call must carry AbortSignal");
		assert.deepEqual(sentBody?.to, [specialEmail]);
		assert.ok(sentBody?.text?.includes("Sign in: https://learn.upsolve.study/auth/login"));
		assert.ok(sentBody?.html?.includes("o&#39;reilly+&lt;img@example.test"));
		assert.ok(sentBody?.html?.includes("Pass&lt;&quot;1&quot;&gt;&amp;&#39;2&#39;"));
		assert.ok(!sentBody?.html?.includes("<img"));
	});

	it("rejects CR/LF and control characters in email, RESEND_FROM, RESEND_API_KEY, APP_ORIGIN, and stored credentials", async () => {
		const fetchMock = mock.method(globalThis, "fetch", async () => {
			throw new Error("Must not call fetch for control-char inputs");
		});

		// Email with CRLF / NUL rejected across approveAccount, provisionAccount, sendApprovalEmail
		for (const badEmail of [
			"victim@example.test\r\nBcc: evil@attacker.test",
			"\r\nvictim@example.test",
			"victim\n@example.test",
			"victim\x00@example.test",
			"victim\t@example.test",
		]) {
			assert.equal((await approveAccount(badEmail, mailEnv, async () => ({ ok: true as const, userId: "u" }))).ok, false);
			assert.equal((await provisionAccount(badEmail, mailEnv, async () => ({ ok: true as const, userId: "u" }))).ok, false);
			assert.equal((await sendApprovalEmail(badEmail, mailEnv)).status, "failed");
		}

		// Valid stored credential, but malicious env headers
		recordIssued({
			email: "valid@example.test",
			password: "SafePassword123",
			userId: "user-1",
			issuedAt: "2026-12-16T00:00:00.000Z",
		});

		const badFrom = await sendApprovalEmail("valid@example.test", {
			...mailEnv,
			RESEND_FROM: "UPsolve <noreply@upsolve.study>\r\nBcc: evil@attacker.test",
		});
		assert.equal(badFrom.status, "failed");

		const badKey = await sendApprovalEmail("valid@example.test", {
			...mailEnv,
			RESEND_API_KEY: "re_secret_123\r\nX-Injected: yes",
		});
		assert.equal(badKey.status, "failed");
		assert.ok(!JSON.stringify(badKey).includes("re_secret_123"));

		const badOrigin = await sendApprovalEmail("valid@example.test", {
			...mailEnv,
			APP_ORIGIN: "https://learn.upsolve.study\r\nX-Injected: yes",
		});
		assert.equal(badOrigin.status, "failed");

		const queryOrigin = await sendApprovalEmail("valid@example.test", {
			...mailEnv,
			APP_ORIGIN: "https://learn.upsolve.study/?redirect=https://evil.test",
		});
		assert.equal(queryOrigin.status, "failed");

		// Corrupted stored password on disk containing CRLF
		recordIssued({
			email: "tampered@example.test",
			password: "Good\r\nInjectedHeader: 1",
			userId: "user-2",
			issuedAt: "2026-12-16T00:00:00.000Z",
		});
		const tampered = await sendApprovalEmail("tampered@example.test", mailEnv);
		assert.equal(tampered.status, "failed");
		assert.equal(fetchMock.mock.calls.length, 0);
	});

	it("rejects oversized or control-char Resend responses and never leaks RESEND_API_KEY on failure", async () => {
		recordIssued({
			email: "bounds@example.test",
			password: "Password123456",
			userId: "user-bounds",
			issuedAt: "2026-12-16T00:00:00.000Z",
		});

		// Oversized 200 response (>64 KiB)
		mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ id: "ok", pad: "x".repeat(70_000) }), { status: 200 }));
		const tooBig = await sendApprovalEmail("bounds@example.test", mailEnv);
		assert.equal(tooBig.status, "failed");
		assert.ok(!JSON.stringify(tooBig).includes(mailEnv.RESEND_API_KEY));

		// Control char in returned message id
		mock.restoreAll();
		mock.method(globalThis, "fetch", async () => Response.json({ id: "msg-1\r\nspoof" }));
		const badId = await sendApprovalEmail("bounds@example.test", mailEnv);
		assert.equal(badId.status, "failed");
		assert.equal(issuedCredentials().find((c) => c.email === "bounds@example.test")?.emailDelivery?.status, "failed");
	});
});

// ─── 3. Hosted Admission & Signup Action Hardening ──────────────────────────

describe("hosted-admission email bounds, control-char rejection, queue cap, and atomic writes", () => {
	it("enforces RFC length bounds (<=254 total, <=64 local, <=63 per label) and rejects control chars and whitespace", () => {
		// Exact boundaries pass
		const local64 = "a".repeat(64);
		assert.equal(normalizeEmail(`${local64}@example.com`), `${local64}@example.com`);
		const domain189 = `${"b".repeat(61)}.${"c".repeat(61)}.${"d".repeat(61)}.com`; // 61+1+61+1+61+1+3 = 189; 64+1+189 = 254
		assert.equal(`${local64}@${domain189}`.length, 254);
		assert.equal(normalizeEmail(`${local64}@${domain189}`), `${local64}@${domain189}`);

		// Over boundaries fail
		assert.equal(normalizeEmail(`${"a".repeat(65)}@example.com`), undefined, "local part > 64 rejected");
		const domain190 = `${"b".repeat(62)}.${"c".repeat(61)}.${"d".repeat(61)}.com`; // 64+1+190 = 255
		assert.equal(`${local64}@${domain190}`.length, 255);
		assert.equal(normalizeEmail(`${local64}@${domain190}`), undefined, "total > 254 rejected");
		assert.equal(normalizeEmail(`a@${"x".repeat(64)}.com`), undefined, "domain label > 63 rejected");

		// Malformed domain labels
		for (const bad of [
			"a@.example.com",
			"a@example.com.",
			"a@sub..example.com",
			"a@b@c.com",
			"a b@example.com",
			"a\tb@example.com",
			"a\nb@example.com",
			"a\rb@example.com",
			"\r\na@example.com",
			"a@example.com\r\n",
			"a\x00@example.com",
			"a\x1b@example.com",
			"a\x7f@example.com",
		]) {
			assert.equal(normalizeEmail(bad), undefined, `must reject: ${JSON.stringify(bad)}`);
		}
	});

	it("caps pending signups at MAX_PENDING_SIGNUPS and surfaces a clean error in requestAccountAction", async () => {
		const requests = Array.from({ length: MAX_PENDING_SIGNUPS }, (_, i) => ({
			email: `user${i}@example.test`,
			requestedAt: "2026-12-01T00:00:00.000Z",
		}));
		fs.writeFileSync(signupsFile, JSON.stringify({ version: 1, requests }));
		approveSignup("admitted@example.test");
		// Re-seed full 5000 queue after approveSignup cleaned signups.json
		fs.writeFileSync(signupsFile, JSON.stringify({ version: 1, requests }));

		assert.equal(pendingSignups().length, MAX_PENDING_SIGNUPS);
		assert.equal(requestSignup("overflow@example.test"), "queue-full");
		assert.equal(pendingSignups().length, MAX_PENDING_SIGNUPS, "queue must not grow past cap");
		assert.equal(requestSignup("user0@example.test"), "already-pending", "existing pending check still works at cap");
		assert.equal(requestSignup("admitted@example.test"), "already-admitted", "existing admitted check still works at cap");

		// Server Action returns clean error (never a false success outcome) when full
		const fullForm = new FormData();
		fullForm.set("email", "overflow2@example.test");
		const fullResult = await requestAccountAction({}, fullForm);
		assert.equal(fullResult.outcome, undefined);
		assert.match(fullResult.error ?? "", /temporarily full/i);

		// Server Action rejects control chars and oversized local parts cleanly
		for (const bad of ["evil@example.test\r\nBcc: x@y.z", `${"a".repeat(65)}@example.test`]) {
			const form = new FormData();
			form.set("email", bad);
			const res = await requestAccountAction({}, form);
			assert.equal(res.outcome, undefined);
			assert.equal(res.error, "Enter a valid email address.");
		}
	});

	it("ignores malformed signups.json entries without crashing and writes atomically with unique temp cleanup", () => {
		fs.writeFileSync(signupsFile, JSON.stringify({
			version: 1,
			requests: [
				{ email: "valid@example.test", requestedAt: "2026-12-01T00:00:00.000Z" },
				{ email: "missing-ts@example.test" },
				{ email: "bad\r\n@example.test", requestedAt: "2026-12-01T00:00:01.000Z" },
				null,
			],
		}));
		assert.deepEqual(pendingSignups(), [
			{ email: "valid@example.test", requestedAt: "2026-12-01T00:00:00.000Z" },
		]);

		// Simulate rename failure: original signups.json stays intact and temp file is cleaned up
		const beforeBytes = fs.readFileSync(signupsFile, "utf-8");
		const realRename = fs.renameSync;
		const seenTempPaths: string[] = [];
		mock.method(fs, "renameSync", (oldPath: fs.PathLike, newPath: fs.PathLike) => {
			if (String(newPath) === signupsFile) {
				seenTempPaths.push(String(oldPath));
				throw new Error("simulated rename failure");
			}
			return realRename(oldPath, newPath);
		});

		assert.throws(() => requestSignup("second@example.test"), /simulated rename failure/);
		assert.equal(seenTempPaths.length, 1);
		assert.match(seenTempPaths[0]!, /\.tmp-[0-9a-f-]{36}$/, "uses unique UUID temp filename");
		assert.equal(fs.existsSync(seenTempPaths[0]!), false, "failed temp file is cleaned up");
		assert.equal(fs.readFileSync(signupsFile, "utf-8"), beforeBytes, "original file untouched on rename failure");
		assert.equal(admittedEmails().length, 0);
	});
});

// ─── 4. Auth signOutAction Origin Normalization ─────────────────────────────

describe("signOutAction APP_ORIGIN normalization", () => {
	async function runSignOut(): Promise<string> {
		try {
			await workAsyncStorage.run(
				{ incrementalCache: {}, pendingRevalidatedTags: [] },
				() => signOutAction(),
			);
		} catch (error) {
			const url = getURLFromRedirectError(error);
			if (url !== null) return url;
			throw error;
		}
		assert.fail("signOutAction must always redirect");
	}

	it("falls back to relative /auth/login when HOSTED_MODE=on and APP_ORIGIN is unset instead of localhost", async () => {
		process.env.HOSTED_MODE = "on";
		process.env.DATABASE_URL = "postgresql://unused";
		process.env.BETTER_AUTH_SECRET = "secret";
		delete process.env.APP_ORIGIN;

		const target = await runSignOut();
		assert.equal(target, "/auth/login");
		assert.ok(!target.includes("localhost"), "must never leak internal localhost origin when APP_ORIGIN is unset");
	});

	it("normalizes valid http/https APP_ORIGIN (stripping trailing slashes) and rejects unsafe origins", async () => {
		process.env.HOSTED_MODE = "on";
		process.env.DATABASE_URL = "postgresql://unused";
		process.env.BETTER_AUTH_SECRET = "secret";

		process.env.APP_ORIGIN = "  https://learn.upsolve.study///  ";
		assert.equal(await runSignOut(), "https://learn.upsolve.study/auth/login");

		process.env.APP_ORIGIN = "http://staging.upsolve.study:8080/";
		assert.equal(await runSignOut(), "http://staging.upsolve.study:8080/auth/login");

		for (const badOrigin of [
			"",
			"   ",
			"javascript:alert(1)",
			"ftp://evil.example",
			"https://user:pass@evil.example",
			"https://learn.upsolve.study?next=https://evil.example",
			"https://learn.upsolve.study#frag",
			"https://learn.upsolve.study\r\nX-Injected: 1",
			"not-a-url",
		]) {
			process.env.APP_ORIGIN = badOrigin;
			assert.equal(await runSignOut(), "/auth/login", `unsafe APP_ORIGIN must fall back to /auth/login: ${JSON.stringify(badOrigin)}`);
		}

		// HOSTED_MODE off ignores APP_ORIGIN and uses relative /auth/login
		delete process.env.HOSTED_MODE;
		process.env.APP_ORIGIN = "https://learn.upsolve.study";
		assert.equal(await runSignOut(), "/auth/login");
	});
});
