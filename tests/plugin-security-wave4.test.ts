/**
 * Wave 4 plugin security & multi-tenant isolation test suite:
 *   1. Plugin asset serving: segment validation (empty, dot/dot-dot, NUL,
 *      backslashes, Windows drives, raw percent-encoding, trailing dots,
 *      Windows device names, depth/length bounds), canonical realpathSync.native
 *      confinement against symlink/junction escapes, regular-file & size caps,
 *      and XSS-safe MIME mapping (never serving active HTML inline while
 *      preserving JS/CSS/font/image/wasm types).
 *   2. Plugin transport & error hygiene: X-Content-Type-Options: nosniff and
 *      Cache-Control: no-store on all JSON & asset responses, strict plugin ID
 *      validation (400 before touching host), sanitized 500s in HOSTED_MODE
 *      (no host paths or stack traces), and hosted non-operator catalog
 *      redaction (empty directory, no conflicts, redacted startup errors).
 *   3. Proxy-exempt plugin document route & converter: mandatory verified
 *      session gating across all HTTP methods before params/body/host access,
 *      refusal of spoofed x-lh-owner/x-lh-operator headers, fail-closed hosted
 *      owner-id enforcement, empty PDF/text refusal, oversize fast-fail,
 *      malformed multipart 400s with slot cleanup, and filename sanitization.
 *   4. Plugin RPC (`call`) & lifecycle isolation: prototype-pollution
 *      operation blocking (`__proto__`, `constructor`, `prototype`), handler
 *      error isolation, fail-closed hosted owner scope on `/call` & `/assets`,
 *      and strict per-plugin + per-owner `ctx.ownerDirectory()` confinement.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it, mock, type TestContext } from "node:test";

import type { PluginHostDependencies } from "../src/server/plugin-host.ts";
import type { PluginTransportHost } from "../src/server/plugin-transport.ts";
import type { PluginBackendContext, PluginInference, PluginLearningData } from "../src/core/plugins.ts";
import type { PluginAgentService } from "../src/core/plugin-agents.ts";
import type { PluginWorkerService } from "../src/core/plugin-workers.ts";

// Isolate LH_DATA_DIR before importing config-dependent server modules.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-plugin-security-wave4-"));
const prevDataDir = process.env.LH_DATA_DIR;
const prevAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = tmpRoot;
process.env.LH_AUTH_FILE = path.join(tmpRoot, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const {
	createPluginHost,
	isPluginHostError,
	MAX_PLUGIN_ASSET_BYTES,
	PluginHostError,
} = await import("../src/server/plugin-host.ts");
const {
	createPluginDocumentRoute,
	createPluginTransport,
} = await import("../src/server/plugin-transport.ts");
const {
	createPluginDocumentConverter,
	MAX_DOCUMENT_MARKDOWN_BYTES,
} = await import("../src/server/plugin-documents.ts");
const { setAuthSessionResolver } = await import("../src/server/auth.ts");
const { OPERATOR_HEADER, OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { currentOwnerId, runAsOwner } = await import("../src/core/owner-scope.ts");
const { GET: getPluginsRoute, POST: postPluginsRoute } = await import("../app/api/plugins/route.ts");
const { PUT: putPluginRoute } = await import("../app/api/plugins/[id]/route.ts");
const { GET: getPluginAssetRoute } = await import("../app/api/plugins/[id]/assets/[...file]/route.ts");
const { POST: postPluginCallRoute } = await import("../app/api/plugins/[id]/call/route.ts");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OPERATOR_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ORIGIN = "http://localhost";

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"HOSTED_PILOT_EMAIL",
	"ADMIN_EMAIL",
	"LH_DESKTOP_SERVER",
	"LH_DESKTOP_API_SECRET",
	"LH_ALLOWED_HOSTS",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function enableHosted(admitted: string[], adminEmail = "operator@example.test"): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused-wave4";
	process.env.BETTER_AUTH_SECRET = "wave4-test-secret-at-least-32-chars";
	process.env.ADMIN_EMAIL = adminEmail;
	delete process.env.HOSTED_PILOT_EMAIL;
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
	delete process.env.LH_ALLOWED_HOSTS;
	fs.writeFileSync(
		path.join(tmpRoot, "admissions.json"),
		JSON.stringify({ version: 1, emails: admitted }),
	);
}

function disableHosted(): void {
	for (const key of ENV_KEYS) delete process.env[key];
}

function hostStatus(expected: number) {
	return (error: unknown) => isPluginHostError(error) && error.status === expected;
}

function createHostFixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpRoot, "host-"));
	const directory = path.join(root, "plugins");
	fs.mkdirSync(directory, { recursive: true });
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const deps: PluginHostDependencies = {
		directory,
		appVersion: "0.6.1",
		createServices() {
			return {
				learning: { directory: root } as unknown as PluginLearningData,
				inference: {} as PluginInference,
				agents: { dispose: async () => {} } as PluginAgentService,
				workers: { dispose: async () => {} } as PluginWorkerService,
				createBackgroundTool() {
					throw new Error("Unused in wave4 fixture");
				},
			};
		},
	};
	const host = createPluginHost(deps);
	t.after(() => host.dispose());
	function addPlugin(
		id = "sample-plugin",
		extra: Record<string, unknown> = {},
		backend?: string,
	) {
		const dist = path.join(directory, id, "dist");
		fs.mkdirSync(dist, { recursive: true });
		const manifest: Record<string, unknown> = {
			apiVersion: 1,
			id,
			name: id,
			version: "1.0.0",
			minAppVersion: "0.6.0",
			main: "main.js",
			...extra,
		};
		if (backend !== undefined) {
			manifest.backend = "backend.cjs";
			fs.writeFileSync(path.join(dist, "backend.cjs"), backend);
		}
		fs.writeFileSync(path.join(dist, "manifest.json"), JSON.stringify(manifest));
		if (manifest.main) {
			fs.writeFileSync(path.join(dist, String(manifest.main)), "export function activate() {}");
		}
		return dist;
	}
	return { root, directory, host, addPlugin };
}

function mockTransportHost(overrides: Partial<PluginTransportHost> = {}) {
	let getHostCalls = 0;
	const host: PluginTransportHost = {
		list: () => [],
		conflicts: () => [],
		refresh: async () => {},
		setEnabled: async () => {},
		call: async () => ({ ok: true }),
		convertDocument: async () => ({ name: "doc.txt", markdown: "ok", notices: [] }),
		asset: () => ({ bytes: new TextEncoder().encode("export {};"), contentType: "text/javascript; charset=utf-8" }),
		...overrides,
	};
	const transport = createPluginTransport({
		getHost: async () => {
			getHostCalls++;
			return host;
		},
		directory: "/srv/learn/data/plugins",
	});
	return { host, transport, getHostCalls: () => getHostCalls };
}

after(async () => {
	mock.restoreAll();
	setAuthSessionResolver(undefined);
	const globalPlugins = (globalThis as { __lhPlugins?: { host: { dispose(): Promise<void> } } }).__lhPlugins;
	if (globalPlugins) {
		await globalPlugins.host.dispose().catch(() => {});
		delete (globalThis as { __lhPlugins?: unknown }).__lhPlugins;
	}
	restoreEnv();
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	if (prevAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = prevAuthFile;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. Plugin Asset Serving Hardening ───────────────────────────────────────

describe("Plugin asset serving security", () => {
	beforeEach(() => disableHosted());
	afterEach(() => {
		mock.restoreAll();
		restoreEnv();
	});

	it("rejects traversal, NUL, backslash, drive prefix, raw percent-encoding, trailing dot, device names, and over-deep segments", async (t) => {
		const f = createHostFixture(t);
		const dist = f.addPlugin("asset-guard");
		fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
		fs.writeFileSync(path.join(dist, "assets", "ok.js"), "export const ok = 1;");
		await f.host.initialize();
		await f.host.setEnabled("asset-guard", true);

		const badSegments: string[][] = [
			[],
			[""],
			["assets", ""],
			["."],
			[".."],
			["assets", ".", "ok.js"],
			["assets", "..", "main.js"],
			["assets", "ok.js\0.txt"],
			["assets\\ok.js"],
			["assets", "sub\\ok.js"],
			["C:main.js"],
			["C:\\Windows\\win.ini"],
			["%2e%2e"],
			["assets", "%2e%2e", "main.js"],
			["assets", "ok%2fjs"],
			["main.js."],
			["assets", "ok.js."],
			["assets", "NUL"],
			["assets", "CON.js"],
			["assets", "aux.txt"],
			["assets", "COM1.js"],
			["assets", "a".repeat(256)],
			["assets", ...Array.from({ length: 33 }, (_, i) => `d${i}`)],
		];

		for (const segments of badSegments) {
			assert.throws(
				() => f.host.asset("asset-guard", segments),
				hostStatus(400),
				`host.asset must reject ${JSON.stringify(segments)} with 400`,
			);
		}

		// Transport rejects invalid segments with 400 + nosniff BEFORE calling getHost()
		const { transport, getHostCalls } = mockTransportHost();
		for (const segments of badSegments) {
			const res = await transport.asset("asset-guard", segments);
			assert.equal(res.status, 400, `transport.asset ${JSON.stringify(segments)}`);
			assert.equal(res.headers.get("Cache-Control"), "no-store");
			assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
		}
		assert.equal(getHostCalls(), 0, "invalid segments must never invoke getHost()");
	});

	it("blocks canonical realpathSync.native escapes (junction/symlink and mocked realpath breakout) and non-regular files", async (t) => {
		const f = createHostFixture(t);
		const dist = f.addPlugin("escape-guard");
		const assetsDir = path.join(dist, "assets");
		const nested = path.join(assetsDir, "sub");
		fs.mkdirSync(nested, { recursive: true });
		fs.writeFileSync(path.join(nested, "safe.js"), "export const safe = true;");
		const outside = path.join(f.root, "outside-secret");
		fs.mkdirSync(outside, { recursive: true });
		fs.writeFileSync(path.join(outside, "safe.js"), "SECRET_OUTSIDE");

		await f.host.initialize();
		await f.host.setEnabled("escape-guard", true);
		assert.equal(f.host.asset("escape-guard", ["assets", "sub", "safe.js"]).contentType, "text/javascript; charset=utf-8");

		// Simulate a canonical realpathSync.native escape (covers bind mounts / ancestor symlinks on every OS)
		const realNative = fs.realpathSync.native;
		const escapeMock = mock.method(fs.realpathSync, "native", (p: fs.PathLike) => {
			if (String(p).endsWith("safe.js")) return path.join(outside, "safe.js");
			return realNative(p);
		});
		assert.throws(
			() => f.host.asset("escape-guard", ["assets", "sub", "safe.js"]),
			hostStatus(404),
			"canonical path outside plugin root must fail closed",
		);
		escapeMock.mock.restore();

		// Replace asset file with a directory -> regular-file check fails closed
		fs.rmSync(path.join(nested, "safe.js"));
		fs.mkdirSync(path.join(nested, "safe.js"));
		assert.throws(
			() => f.host.asset("escape-guard", ["assets", "sub", "safe.js"]),
			hostStatus(404),
			"directory substituted for file must fail closed",
		);

		// Replace assets/sub with a directory symlink / Windows junction pointing outside
		fs.rmSync(nested, { recursive: true, force: true });
		fs.symlinkSync(outside, nested, process.platform === "win32" ? "junction" : "dir");
		assert.throws(
			() => f.host.asset("escape-guard", ["assets", "sub", "safe.js"]),
			hostStatus(404),
			"junction/symlink directory escape must fail closed",
		);
	});

	it("enforces bounded asset file size caps during discovery and at serve time", async (t) => {
		const f = createHostFixture(t);
		const oversizedDist = f.addPlugin("too-big");
		fs.mkdirSync(path.join(oversizedDist, "assets"), { recursive: true });
		// Sparse-allocate a file 1 byte past MAX_PLUGIN_ASSET_BYTES
		const fd = fs.openSync(path.join(oversizedDist, "assets", "huge.bin"), "w");
		try {
			fs.ftruncateSync(fd, MAX_PLUGIN_ASSET_BYTES + 1);
		} finally {
			fs.closeSync(fd);
		}

		const normalDist = f.addPlugin("normal-size");
		fs.mkdirSync(path.join(normalDist, "assets"), { recursive: true });
		fs.writeFileSync(path.join(normalDist, "assets", "data.bin"), "small");

		await f.host.initialize();
		const bigInfo = f.host.list().find((p) => p.id === "too-big");
		assert.equal(bigInfo?.status, "error");
		assert.match(bigInfo?.error ?? "", /maximum allowed size/i);

		await f.host.setEnabled("normal-size", true);
		assert.equal(f.host.asset("normal-size", ["assets", "data.bin"]).contentType, "application/octet-stream");

		// Grow the asset on disk past MAX_PLUGIN_ASSET_BYTES after discovery -> serve-time stat check rejects
		const swapFd = fs.openSync(path.join(normalDist, "assets", "data.bin"), "w");
		try {
			fs.ftruncateSync(swapFd, MAX_PLUGIN_ASSET_BYTES + 1);
		} finally {
			fs.closeSync(swapFd);
		}
		assert.throws(
			() => f.host.asset("normal-size", ["assets", "data.bin"]),
			hostStatus(404),
			"oversized swapped file must be rejected at serve time",
		);
	});

	it("never serves active HTML/XHTML inline and preserves JS/CSS/font/image/wasm MIME types", async (t) => {
		const f = createHostFixture(t);
		const dist = f.addPlugin("mime-test", { styles: "styles.css" });
		fs.writeFileSync(path.join(dist, "styles.css"), "body{}");
		const assets = path.join(dist, "assets");
		fs.mkdirSync(assets, { recursive: true });

		const expectedTypes: Array<[string, string]> = [
			["worker.js", "text/javascript; charset=utf-8"],
			["chunk.mjs", "text/javascript; charset=utf-8"],
			["fonts.css", "text/css; charset=utf-8"],
			["meta.json", "application/json; charset=utf-8"],
			["engine.wasm", "application/wasm"],
			["icon.svg", "image/svg+xml"],
			["pic.png", "image/png"],
			["pic.jpg", "image/jpeg"],
			["pic.jpeg", "image/jpeg"],
			["anim.gif", "image/gif"],
			["pic.webp", "image/webp"],
			["fav.ico", "image/x-icon"],
			["font.woff", "font/woff"],
			["font.woff2", "font/woff2"],
			["cmr10.ttf", "font/ttf"],
			["math.otf", "font/otf"],
			["readme.txt", "text/plain; charset=utf-8"],
			// Dangerous / active HTML & unknown extensions MUST fall back to application/octet-stream
			["xss.html", "application/octet-stream"],
			["xss.htm", "application/octet-stream"],
			["xss.xhtml", "application/octet-stream"],
			["feed.xml", "application/octet-stream"],
			["core.dump.gz", "application/octet-stream"],
			["unknown.customext", "application/octet-stream"],
			["LICENSE", "application/octet-stream"],
		];
		for (const [name] of expectedTypes) {
			fs.writeFileSync(path.join(assets, name), "fixture-bytes");
		}
		await f.host.initialize();
		await f.host.setEnabled("mime-test", true);

		const transport = createPluginTransport({ getHost: async () => f.host, directory: f.directory });
		for (const [name, expected] of expectedTypes) {
			const res = await transport.asset("mime-test", ["assets", name]);
			assert.equal(res.status, 200, name);
			assert.equal(res.headers.get("Content-Type"), expected, name);
			assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", name);
			assert.equal(res.headers.get("Cache-Control"), "no-store", name);
		}

		// Defense-in-depth: even if a custom host returns text/html, application/xhtml+xml, or CRLF, transport downgrades it
		for (const badMime of ["text/html", "text/html; charset=utf-8", "APPLICATION/XHTML+XML", "text/plain\r\nX-Injected: 1"]) {
			const { transport: custom } = mockTransportHost({
				asset: () => ({ bytes: new TextEncoder().encode("<script>alert(1)</script>"), contentType: badMime }),
			});
			const res = await custom.asset("mime-test", ["assets", "page.html"]);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get("Content-Type"), "application/octet-stream", `downgrade ${badMime}`);
			assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
			assert.equal(res.headers.get("Cache-Control"), "no-store");
		}
	});
});

// ─── 2. Plugin Transport, Validation & Hosted Info Hygiene ───────────────────

describe("Plugin transport hardening & hosted information hygiene", () => {
	beforeEach(() => disableHosted());
	afterEach(() => restoreEnv());

	it("validates plugin IDs (400 before getHost) and attaches nosniff + no-store on every JSON response", async () => {
		const { transport, getHostCalls } = mockTransportHost();
		const badIds = [
			"",
			"UPPERCASE",
			"has_underscore",
			"../etc",
			"a/b",
			"a\\b",
			"a\0b",
			"%2e%2e",
			"-leading-dash",
			"trailing-dash-",
			"a".repeat(129),
		];
		for (const id of badIds) {
			const setRes = await transport.setEnabled(id, new Request(`${ORIGIN}/api/plugins/${encodeURIComponent(id)}`, {
				method: "PUT",
				body: JSON.stringify({ enabled: true }),
			}));
			assert.equal(setRes.status, 400, `setEnabled ${JSON.stringify(id)}`);
			assert.equal(setRes.headers.get("X-Content-Type-Options"), "nosniff");
			assert.equal(setRes.headers.get("Cache-Control"), "no-store");

			const callRes = await transport.call(id, new Request(`${ORIGIN}/api/plugins/x/call`, {
				method: "POST",
				body: JSON.stringify({ operation: "ping" }),
			}));
			assert.equal(callRes.status, 400, `call ${JSON.stringify(id)}`);
			assert.equal(callRes.headers.get("X-Content-Type-Options"), "nosniff");
			assert.equal(callRes.headers.get("Cache-Control"), "no-store");

			const docRes = await transport.convertDocument(id, new Request(`${ORIGIN}/api/plugins/x/documents/markdown`, {
				method: "POST",
			}));
			assert.equal(docRes.status, 400, `convertDocument ${JSON.stringify(id)}`);
			assert.equal(docRes.headers.get("X-Content-Type-Options"), "nosniff");
			assert.equal(docRes.headers.get("Cache-Control"), "no-store");

			const assetRes = await transport.asset(id, ["main.js"]);
			assert.equal(assetRes.status, 400, `asset ${JSON.stringify(id)}`);
			assert.equal(assetRes.headers.get("X-Content-Type-Options"), "nosniff");
			assert.equal(assetRes.headers.get("Cache-Control"), "no-store");
		}
		assert.equal(getHostCalls(), 0, "invalid plugin IDs must be rejected before calling getHost()");

		// Valid responses also carry nosniff + no-store
		const listRes = await transport.list();
		assert.equal(listRes.status, 200);
		assert.equal(listRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal(listRes.headers.get("Cache-Control"), "no-store");
	});

	it("sanitizes unexpected 500 errors in HOSTED_MODE while preserving explicit PluginHostError & InputError messages", async () => {
		enableHosted(["learner@example.test"]);
		const leakyMessage = "ENOENT: no such file or directory, open '/srv/learn/data/hosted/secret/db.json'\n    at Object.openSync (node:fs:1:1)";
		const { transport } = mockTransportHost({
			list: () => {
				throw new Error(leakyMessage);
			},
			call: async (_id, operation) => {
				if (operation === "host-error") throw new PluginHostError(409, "Plugin is disabled or unavailable");
				if (operation === "boom") throw new Error(leakyMessage);
				return { ok: true };
			},
		});

		const list500 = await transport.list();
		assert.equal(list500.status, 500);
		assert.equal(list500.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal(list500.headers.get("Cache-Control"), "no-store");
		const listBody = (await list500.json()) as { error: string };
		assert.equal(listBody.error, "Plugin request failed");
		assert.doesNotMatch(listBody.error, /\/srv\/learn|ENOENT|openSync/);

		const call500 = await runAsOwner(OWNER_A, () => transport.call("example", new Request(`${ORIGIN}/api/plugins/example/call`, {
			method: "POST",
			body: JSON.stringify({ operation: "boom" }),
		})));
		assert.equal(call500.status, 500);
		assert.deepEqual(await call500.json(), { error: "Plugin request failed" });

		// Explicit PluginHostError & InputError messages are still preserved in HOSTED_MODE
		const call409 = await runAsOwner(OWNER_A, () => transport.call("example", new Request(`${ORIGIN}/api/plugins/example/call`, {
			method: "POST",
			body: JSON.stringify({ operation: "host-error" }),
		})));
		assert.equal(call409.status, 409);
		assert.deepEqual(await call409.json(), { error: "Plugin is disabled or unavailable" });

		const call400 = await runAsOwner(OWNER_A, () => transport.call("example", new Request(`${ORIGIN}/api/plugins/example/call`, {
			method: "POST",
			body: "not-json",
		})));
		assert.equal(call400.status, 400);
		assert.deepEqual(await call400.json(), { error: "Expected a JSON object" });
	});

	it("redacts host directory, conflicts, and internal plugin errors for hosted non-operators while keeping operator & desktop views intact", async () => {
		const { transport } = mockTransportHost({
			list: () => [
				{
					id: "flashcards",
					origin: "core",
					enabled: true,
					status: "active",
					revision: "rev1",
					manifest: { apiVersion: 1, id: "flashcards", name: "Flashcards", version: "1.0.0", minAppVersion: "0.6.0", main: "main.js" },
				},
				{
					id: "broken-plugin",
					origin: "community",
					enabled: false,
					status: "error",
					error: "Unsafe plugin data directory: /srv/learn/data/plugins/broken-plugin",
					revision: "",
				},
			],
			conflicts: () => [{ id: "flashcards", error: "Community package flashcards was skipped" }],
		});

		enableHosted(["learner@example.test", "operator@example.test"]);

		// Non-operator learner (no x-lh-operator header)
		const learnerRes = await transport.list(new Request(`${ORIGIN}/api/plugins`, {
			headers: { [OWNER_HEADER]: OWNER_A },
		}));
		assert.equal(learnerRes.status, 200);
		assert.equal(learnerRes.headers.get("X-Content-Type-Options"), "nosniff");
		const learnerBody = (await learnerRes.json()) as {
			plugins: Array<{ id: string; error?: string }>;
			directory: string;
			conflicts: unknown[];
		};
		assert.equal(learnerBody.directory, "", "hosted non-operator must never see server host path");
		assert.deepEqual(learnerBody.conflicts, [], "hosted non-operator must not see server conflict diagnostics");
		assert.equal(learnerBody.plugins.find((p) => p.id === "flashcards")?.error, undefined);
		assert.equal(learnerBody.plugins.find((p) => p.id === "broken-plugin")?.error, "Plugin unavailable.");
		assert.doesNotMatch(JSON.stringify(learnerBody), /\/srv\/learn/);

		// Hosted operator (Proxy-verified x-lh-operator: 1)
		const operatorRes = await transport.list(new Request(`${ORIGIN}/api/plugins`, {
			headers: { [OWNER_HEADER]: OPERATOR_ID, [OPERATOR_HEADER]: "1" },
		}));
		assert.equal(operatorRes.status, 200);
		const operatorBody = (await operatorRes.json()) as {
			plugins: Array<{ id: string; error?: string }>;
			directory: string;
			conflicts: Array<{ id: string }>;
		};
		assert.equal(operatorBody.directory, "/srv/learn/data/plugins");
		assert.equal(operatorBody.conflicts.length, 1);
		assert.match(operatorBody.plugins.find((p) => p.id === "broken-plugin")?.error ?? "", /\/srv\/learn/);

		// Desktop mode (HOSTED_MODE off) keeps directory and diagnostics unchanged
		disableHosted();
		const desktopRes = await transport.list();
		const desktopBody = (await desktopRes.json()) as { directory: string; conflicts: unknown[] };
		assert.equal(desktopBody.directory, "/srv/learn/data/plugins");
		assert.equal(desktopBody.conflicts.length, 1);
	});

	it("enforces operatorOnly on POST /api/plugins and PUT /api/plugins/[id], and redacts GET /api/plugins for hosted learners", async () => {
		enableHosted(["learner@example.test", "operator@example.test"]);

		const learnerRefresh = await postPluginsRoute(new Request(`${ORIGIN}/api/plugins`, {
			method: "POST",
			headers: { [OWNER_HEADER]: OWNER_A },
			body: JSON.stringify({ action: "refresh" }),
		}));
		assert.equal(learnerRefresh.status, 403);

		const learnerToggle = await putPluginRoute(
			new Request(`${ORIGIN}/api/plugins/flashcards`, {
				method: "PUT",
				headers: { [OWNER_HEADER]: OWNER_A },
				body: JSON.stringify({ enabled: false }),
			}),
			{ params: Promise.resolve({ id: "flashcards" }) },
		);
		assert.equal(learnerToggle.status, 403);

		// GET /api/plugins route forwards request so hosted learner receives redacted directory
		const learnerList = await getPluginsRoute(new Request(`${ORIGIN}/api/plugins`, {
			headers: { [OWNER_HEADER]: OWNER_A },
		}));
		assert.equal(learnerList.status, 200);
		assert.equal(learnerList.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal(learnerList.headers.get("Cache-Control"), "no-store");
		const listBody = (await learnerList.json()) as { directory: string; conflicts: unknown[] };
		assert.equal(listBody.directory, "");
		assert.deepEqual(listBody.conflicts, []);
	});
});

// ─── 3. Proxy-Exempt Plugin Document Route & Converter ───────────────────────

describe("Plugin document route & converter security", () => {
	let sessionUser: { id: string; email: string } | null = null;

	beforeEach(() => {
		sessionUser = null;
		enableHosted(["alice@example.test", "bob@example.test"]);
		setAuthSessionResolver(async () => sessionUser);
	});

	afterEach(() => {
		setAuthSessionResolver(undefined);
		restoreEnv();
	});

	it("rejects unauthenticated and unadmitted hosted requests across ALL methods before touching params, body, or host, even with spoofed headers", async () => {
		const { transport, getHostCalls } = mockTransportHost();
		const route = createPluginDocumentRoute(transport);
		const methods = ["POST", "GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

		// Case 1: unauthenticated with spoofed x-lh-owner & x-lh-operator -> 401
		// Case 2: signed-in but unadmitted with spoofed headers -> 403
		for (const scenario of [
			{ user: null, expectedStatus: 401 },
			{ user: { id: OWNER_A, email: "stranger@example.test" }, expectedStatus: 403 },
		]) {
			sessionUser = scenario.user;
			for (const method of methods) {
				let paramsTouched = 0;
				let bodyTouched = 0;
				const request = new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, {
					method,
					headers: {
						[OWNER_HEADER]: OWNER_A,
						[OPERATOR_HEADER]: "1",
					},
				});
				Object.defineProperty(request, "body", {
					get() {
						bodyTouched++;
						throw new Error("Body must never be accessed before auth");
					},
				});
				const context = {
					get params(): Promise<{ id: string }> {
						paramsTouched++;
						throw new Error("Params must never be accessed before auth");
					},
				};
				const res = method === "POST" ? await route.POST(request, context) : await route[method](request);
				assert.equal(res.status, scenario.expectedStatus, `${method} expected ${scenario.expectedStatus}`);
				assert.equal(res.headers.get("Cache-Control"), "no-store", method);
				assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff", method);
				assert.equal(paramsTouched, 0, method);
				assert.equal(bodyTouched, 0, method);
			}
		}
		assert.equal(getHostCalls(), 0);
	});

	it("fails closed when hosted identity lacks a valid owner UUID or throws, and sets security headers on 405/204", async () => {
		const { transport, getHostCalls } = mockTransportHost();

		for (const badOwner of ["", "not-a-uuid", "../escape"]) {
			const route = createPluginDocumentRoute(transport, async () => ({ owner: badOwner }));
			const res = await route.POST(
				new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, { method: "POST" }),
				{ params: Promise.resolve({ id: "flashcards" }) },
			);
			assert.equal(res.status, 403, `bad owner ${JSON.stringify(badOwner)}`);
			assert.equal(res.headers.get("Cache-Control"), "no-store");
			assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
		}

		const throwingRoute = createPluginDocumentRoute(transport, async () => {
			throw new Error("DB down at postgres://secret@internal:5432");
		});
		const res503 = await throwingRoute.POST(
			new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, { method: "POST" }),
			{ params: Promise.resolve({ id: "flashcards" }) },
		);
		assert.equal(res503.status, 503);
		assert.equal(res503.headers.get("Cache-Control"), "no-store");
		assert.equal(res503.headers.get("X-Content-Type-Options"), "nosniff");
		assert.deepEqual(await res503.json(), { error: "Authentication is temporarily unavailable." });
		assert.equal(getHostCalls(), 0);

		// Authenticated OPTIONS (204) and GET (405) carry nosniff + no-store + Allow
		sessionUser = { id: OWNER_A, email: "alice@example.test" };
		const route = createPluginDocumentRoute(transport);
		const opt = await route.OPTIONS(new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, { method: "OPTIONS" }));
		assert.equal(opt.status, 204);
		assert.equal(opt.headers.get("Allow"), "OPTIONS, POST");
		assert.equal(opt.headers.get("Cache-Control"), "no-store");
		assert.equal(opt.headers.get("X-Content-Type-Options"), "nosniff");

		const getRes = await route.GET(new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, { method: "GET" }));
		assert.equal(getRes.status, 405);
		assert.equal(getRes.headers.get("Allow"), "OPTIONS, POST");
		assert.equal(getRes.headers.get("Cache-Control"), "no-store");
		assert.equal(getRes.headers.get("X-Content-Type-Options"), "nosniff");

		// Authenticated POST with spoofed x-lh-owner runs in verified Alice's scope and rejects invalid plugin id with 400
		let observedOwner: string | undefined;
		const verifiedRoute = createPluginDocumentRoute(
			createPluginTransport({
				getHost: async () => ({
					list: () => [],
					conflicts: () => [],
					refresh: async () => {},
					setEnabled: async () => {},
					call: async () => null,
					asset: () => ({ bytes: new Uint8Array(), contentType: "application/octet-stream" }),
					convertDocument: async () => {
						observedOwner = currentOwnerId();
						return { name: "ok.txt", markdown: "hello", notices: [] };
					},
				}),
				directory: "/unused",
			}),
		);
		const badIdRes = await verifiedRoute.POST(
			new Request(`${ORIGIN}/api/plugins/bad/documents/markdown`, {
				method: "POST",
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
			{ params: Promise.resolve({ id: "../evil" }) },
		);
		assert.equal(badIdRes.status, 400);
		assert.equal(observedOwner, undefined);

		const okRes = await verifiedRoute.POST(
			new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, {
				method: "POST",
				headers: { [OWNER_HEADER]: OWNER_B, [OPERATOR_HEADER]: "1" },
			}),
			{ params: Promise.resolve({ id: "flashcards" }) },
		);
		assert.equal(okRes.status, 200);
		assert.equal(observedOwner, OWNER_A, "verified session owner must override spoofed x-lh-owner");
	});

	it("rejects empty PDFs without invoking converter, fast-fails oversized text, sanitizes filenames, and preserves BOM text", async () => {
		disableHosted();
		let pdfCalls = 0;
		const converter = createPluginDocumentConverter({
			convertPdf: async () => {
				pdfCalls++;
				return { kind: "converted", pages: [{ kind: "text", number: 1, markdown: "ok" }] };
			},
		});
		const sig = () => new AbortController().signal;
		const makeUpload = (content: string | Uint8Array<ArrayBuffer>, name: string) => {
			const form = new FormData();
			form.append("file", new File([content], name));
			return new Request(`${ORIGIN}/api/plugins/flashcards/documents/markdown`, { method: "POST", body: form });
		};

		// Empty .pdf must fail 400 BEFORE calling pdfConverter, and free the busy slot
		await assert.rejects(converter.convert(makeUpload(new Uint8Array(0), "empty.pdf"), sig()), hostStatus(400));
		assert.equal(pdfCalls, 0);

		// Empty .txt fails 400 and frees the slot
		await assert.rejects(converter.convert(makeUpload("", "empty.txt"), sig()), hostStatus(400));

		// Oversized non-PDF text (> 2 MiB + 3 bytes) fails fast 413 without OOMing and frees the slot
		const overText = new Uint8Array(MAX_DOCUMENT_MARKDOWN_BYTES + 100);
		overText.fill(0x61); // 'a'
		await assert.rejects(converter.convert(makeUpload(overText, "huge.txt"), sig()), hostStatus(413));

		// Exact 2 MiB ASCII text with 3-byte UTF-8 BOM still succeeds
		const bomMax = new Uint8Array(MAX_DOCUMENT_MARKDOWN_BYTES + 3);
		bomMax.set([0xef, 0xbb, 0xbf], 0);
		bomMax.fill(0x61, 3);
		const bomResult = await converter.convert(makeUpload(bomMax, "bom-max.txt"), sig());
		assert.equal(bomResult.markdown.length, MAX_DOCUMENT_MARKDOWN_BYTES);

		// Traversal & control characters in uploaded filenames are sanitized
		const traversal = await converter.convert(makeUpload("hello", "../../etc/passwd"), sig());
		assert.equal(traversal.name, "passwd");
		const winPath = await converter.convert(makeUpload("hello", "C:\\Windows\\System32\\notes.txt"), sig());
		assert.equal(winPath.name, "notes.txt");
		const ctrlName = await converter.convert(makeUpload("hello", "note\r\n\x00name.txt"), sig());
		assert.equal(ctrlName.name, "notename.txt");
		const dotOnly = await converter.convert(makeUpload("hello", ".."), sig());
		assert.equal(dotOnly.name, "document");

		// Malformed non-multipart body returns 400 (never 500) and frees the slot
		await assert.rejects(
			converter.convert(new Request(`${ORIGIN}/docs`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' }), sig()),
			hostStatus(400),
		);
		const recovered = await converter.convert(makeUpload("still alive", "ok.txt"), sig());
		assert.equal(recovered.markdown, "still alive");
	});
});

// ─── 4. Plugin RPC Prototype-Pollution & Multi-Tenant Owner Isolation ────────

describe("Plugin RPC security & multi-tenant owner isolation", () => {
	beforeEach(() => disableHosted());
	afterEach(() => restoreEnv());

	it("blocks prototype-pollution operation names in handle(), emit(), call(), and transport.call() and isolates handler errors", async (t) => {
		const f = createHostFixture(t);
		f.addPlugin("rpc-test", {}, `
			exports.activate = ctx => {
				ctx.handle('context', () => ctx);
				ctx.handle('echo', input => ({ input }));
				ctx.handle('explode', () => { throw new Error('sync boom /srv/learn/secret'); });
				ctx.handle('explode-async', async () => { throw new Error('async boom /srv/learn/secret'); });
			};
		`);
		await f.host.initialize();
		await f.host.setEnabled("rpc-test", true);

		const ctx = await f.host.call("rpc-test", "context") as PluginBackendContext;
		for (const badOp of ["__proto__", "constructor", "prototype", "a".repeat(129), "../bad", ""]) {
			assert.throws(() => ctx.handle(badOp, () => 1), /Invalid/, `ctx.handle(${JSON.stringify(badOp)})`);
			assert.throws(() => ctx.events.emit(badOp, {}), /Invalid/, `ctx.events.emit(${JSON.stringify(badOp)})`);
			await assert.rejects(f.host.call("rpc-test", badOp), hostStatus(400), `host.call(${JSON.stringify(badOp)})`);
		}

		// Unregistered Object.prototype properties return 404 and never invoke prototype methods
		for (const protoMethod of ["toString", "valueOf", "hasOwnProperty"]) {
			await assert.rejects(f.host.call("rpc-test", protoMethod), hostStatus(404), `host.call(${protoMethod})`);
		}

		// Transport rejects prototype-pollution operations with 400 before calling getHost()
		const { transport: spyTransport, getHostCalls } = mockTransportHost();
		for (const badOp of ["__proto__", "constructor", "prototype", "a".repeat(129)]) {
			const res = await spyTransport.call("rpc-test", new Request(`${ORIGIN}/api/plugins/rpc-test/call`, {
				method: "POST",
				body: JSON.stringify({ operation: badOp }),
			}));
			assert.equal(res.status, 400, `transport.call(${badOp})`);
			assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
		}
		assert.equal(getHostCalls(), 0);

		// Sync and async handler errors stay isolated without breaking subsequent RPC calls
		await assert.rejects(f.host.call("rpc-test", "explode"), /sync boom/);
		await assert.rejects(f.host.call("rpc-test", "explode-async"), /async boom/);
		assert.deepEqual(await f.host.call("rpc-test", "echo", { ok: true }), { input: { ok: true } });
		assert.equal(f.host.list().find((p) => p.id === "rpc-test")?.status, "active");
	});

	it("fails closed on unscoped hosted /call and /assets routes and enforces per-plugin + per-owner ctx.ownerDirectory isolation", async (t) => {
		enableHosted(["alice@example.test", "bob@example.test"]);

		// Direct route calls without valid x-lh-owner fail closed 401 before touching params/host
		for (const badHeader of [undefined, "", "not-a-uuid", "../../etc"]) {
			const headers: Record<string, string> = badHeader === undefined ? {} : { [OWNER_HEADER]: badHeader };
			const callRes = await postPluginCallRoute(
				new Request(`${ORIGIN}/api/plugins/flashcards/call`, {
					method: "POST",
					headers,
					body: JSON.stringify({ operation: "ping" }),
				}),
				{
					get params(): Promise<{ id: string }> {
						throw new Error("Must refuse before params");
					},
				},
			);
			assert.equal(callRes.status, 401, `call badHeader=${String(badHeader)}`);
			assert.equal(callRes.headers.get("Cache-Control"), "no-store");
			assert.equal(callRes.headers.get("X-Content-Type-Options"), "nosniff");

			const assetRes = await getPluginAssetRoute(
				new Request(`${ORIGIN}/api/plugins/flashcards/assets/main.js`, { headers }),
				{
					get params(): Promise<{ id: string; file: string[] }> {
						throw new Error("Must refuse before params");
					},
				},
			);
			assert.equal(assetRes.status, 401, `asset badHeader=${String(badHeader)}`);
			assert.equal(assetRes.headers.get("Cache-Control"), "no-store");
			assert.equal(assetRes.headers.get("X-Content-Type-Options"), "nosniff");
		}

		// Plugin host ctx.ownerDirectory enforces plugin self-ownership and hosted owner scope
		const f = createHostFixture(t);
		f.addPlugin("tenant-plugin", {}, `
			const fs = require('node:fs');
			const path = require('node:path');
			exports.activate = ctx => {
				ctx.handle('dir', input => ctx.ownerDirectory(input.pluginId));
				ctx.handle('write-note', input => {
					const dir = ctx.ownerDirectory('tenant-plugin');
					fs.writeFileSync(path.join(dir, 'note.txt'), input.value);
					return dir;
				});
				ctx.handle('read-note', () => {
					const dir = ctx.ownerDirectory('tenant-plugin');
					const file = path.join(dir, 'note.txt');
					return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
				});
			};
		`);
		await f.host.initialize();
		await f.host.setEnabled("tenant-plugin", true);

		// Cross-plugin ownerDirectory access is strictly denied
		await assert.rejects(
			runAsOwner(OWNER_A, () => f.host.call("tenant-plugin", "dir", { pluginId: "other-plugin" })),
			/cannot access another plugin's owner directory/,
		);
		await assert.rejects(
			runAsOwner(OWNER_A, () => f.host.call("tenant-plugin", "dir", { pluginId: "../etc" })),
			/cannot access another plugin's owner directory/,
		);

		// Unscoped ownerDirectory access in HOSTED_MODE fails closed instead of falling back to shared root
		await assert.rejects(
			f.host.call("tenant-plugin", "dir", { pluginId: "tenant-plugin" }),
			/Owner scope is required in hosted mode/,
		);

		// Concurrent/interleaved calls from Owner A and Owner B remain strictly isolated
		const [dirA, dirB] = await Promise.all([
			runAsOwner(OWNER_A, () => f.host.call("tenant-plugin", "write-note", { value: "secret-A" })),
			runAsOwner(OWNER_B, () => f.host.call("tenant-plugin", "write-note", { value: "secret-B" })),
		]);
		assert.notEqual(dirA, dirB);
		assert.equal(await runAsOwner(OWNER_A, () => f.host.call("tenant-plugin", "read-note")), "secret-A");
		assert.equal(await runAsOwner(OWNER_B, () => f.host.call("tenant-plugin", "read-note")), "secret-B");

		// Unscoped transport.call in HOSTED_MODE fails closed 401 before touching host
		const transport = createPluginTransport({ getHost: async () => f.host, directory: f.directory });
		const unscopedCall = await transport.call("tenant-plugin", new Request(`${ORIGIN}/api/plugins/tenant-plugin/call`, {
			method: "POST",
			body: JSON.stringify({ operation: "read-note" }),
		}));
		assert.equal(unscopedCall.status, 401);
		assert.equal(unscopedCall.headers.get("X-Content-Type-Options"), "nosniff");
	});
});
