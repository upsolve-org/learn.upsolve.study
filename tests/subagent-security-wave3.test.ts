/**
 * Wave 3 subagent & SSRF security hardening tests:
 *   1. SSRF hardening (`src/agent/tools/safe-fetch.ts`): IPv4 & IPv6 reserved /
 *      private / loopback / link-local / metadata / CGNAT / ULA / NAT64 /
 *      IPv4-mapped (dotted-quad & hex) / IPv4-compatible / IPv4-translated /
 *      zone-ID blocking, non-http(s) protocol rejection, pre-connect IP-literal
 *      and DNS lookup checks (no port-scan oracle), multi-hop redirect
 *      re-validation, redirect-loop capping, and cross-origin secret-header
 *      stripping.
 *   2. Hosted file-access & tenant jail (`src/agent/tools/file-access.ts`,
 *      `src/server/file-access.ts`): mandatory per-owner `/uploads/` jail in
 *      HOSTED_MODE, fail-closed unscoped denial, immunity to permissive
 *      settings.json overrides, cross-tenant & traversal blocking, canonical
 *      symlink/junction escape prevention, and dangling-symlink resolution.
 *   3. PDF reader & PDF ops hardening (`src/agent/subagents/pdf-reader.ts`,
 *      `src/agent/subagents/pdf-ops.ts`): hosted upload jail + TTL preservation
 *      + no host path disclosure, corrupt/empty/directory/oversized PDF
 *      rejection, strict `parsePageSpec`, ReDoS-safe `pdfSearch`, and bounded
 *      `pdf_extract`/`pdf_render`/`pdf_search` tool dispatch.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import http from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";

// Isolate LH_DATA_DIR and HOME before importing config/agent modules so nothing
// touches real developer files or data.
const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave3-sec-")));
const fakeHome = path.join(tmpRoot, "home");
const fakeDataDir = path.join(tmpRoot, "data");
const fakeAuthFile = path.join(tmpRoot, "auth.json");
const outsideDir = path.join(tmpRoot, "outside");
fs.mkdirSync(fakeHome, { recursive: true });
fs.mkdirSync(fakeDataDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(fakeAuthFile, "{}\n");

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"LH_DATA_DIR",
	"LH_AUTH_FILE",
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_BACKEND",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.LH_DATA_DIR = fakeDataDir;
process.env.LH_AUTH_FILE = fakeAuthFile;
delete process.env.HOSTED_MODE;

const FIXTURE_PDF = path.join(import.meta.dirname, "fixtures", "sample-3page.pdf");
const OUTSIDE_PDF = path.join(outsideDir, "secret-outside.pdf");
fs.copyFileSync(FIXTURE_PDF, OUTSIDE_PDF);
const OUTSIDE_TXT = path.join(outsideDir, "secret.txt");
fs.writeFileSync(OUTSIDE_TXT, "OUTSIDE_SECRET_CONTENT\n");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const {
	BlockedAddressError,
	createAddressCheckedAgent,
	isPublicAddress,
	safeFetch,
} = await import("../src/agent/tools/safe-fetch.ts");
const {
	fileAccessPolicy: agentFileAccessPolicy,
	guardSourcePath,
	realSourcePath,
	resolvePolicy,
	resolveUploadPath,
	setFileAccessPolicy,
	setUploadPathResolver,
} = await import("../src/agent/tools/file-access.ts");
const {
	expandFolder,
	fileAccessConfigurationError,
	fileAccessPolicy: serverFileAccessPolicy,
} = await import("../src/server/file-access.ts");
const { resolveSourcePath } = await import("../src/agent/tools/fs-shared.ts");
const {
	ATTACHMENT_TTL_MS,
	resolveUploadedAttachmentPath,
	saveUploadedAttachment,
} = await import("../src/server/attachments.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { ownerPaths } = await import("../config.ts");
const {
	MAX_PDF_FILE_BYTES,
	parsePageSpec,
	pdfExtract,
	pdfInfo,
	pdfProbe,
	pdfSearch,
	probePdf,
} = await import("../src/agent/subagents/pdf-ops.ts");
const { runPdfReaderAgent } = await import("../src/agent/subagents/pdf-reader.ts");

function restoreHostedEnv(): void {
	delete process.env.HOSTED_MODE;
	delete process.env.DATABASE_URL;
	delete process.env.BETTER_AUTH_SECRET;
	delete process.env.STORAGE_BACKEND;
}

function enableHostedEnv(): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused-wave3-test";
	process.env.BETTER_AUTH_SECRET = "wave3-test-secret-at-least-32-chars";
	process.env.STORAGE_BACKEND = "fs";
}

function fauxEngine(steps: FauxResponseStep[]): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

function fakeHeadless(): HeadlessApi & { calls: Array<{ pdfPath: string; pages: number[]; dpi?: number }> } {
	const calls: Array<{ pdfPath: string; pages: number[]; dpi?: number }> = [];
	return {
		calls,
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => { throw new Error("unused"); },
		renderSvg: async () => { throw new Error("unused"); },
		renderPdfPages: async (pdfPath, pages, opts) => {
			calls.push({ pdfPath, pages: [...pages], dpi: opts?.dpi });
			return pages.map((page) => ({ page, png: PNG_1PX }));
		},
	};
}

async function startHttpServer(host: string, handler: http.RequestListener) {
	const state = { hits: 0, port: 0, close: () => Promise.resolve() };
	const srv = http.createServer((req, res) => {
		state.hits++;
		handler(req, res);
	});
	await new Promise<void>((resolve) => srv.listen(0, host, resolve));
	state.port = (srv.address() as AddressInfo).port;
	state.close = () => new Promise<void>((resolve, reject) => srv.close((err) => (err ? reject(err) : resolve())));
	return state;
}

async function createDirLink(target: string, alias: string): Promise<void> {
	await fsp.symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
}

afterEach(() => {
	restoreHostedEnv();
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	setUploadPathResolver(null);
});

after(() => {
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	setUploadPathResolver(null);
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. SSRF hardening (src/agent/tools/safe-fetch.ts) ───────────────────────

describe("SSRF hardening: IPv4/IPv6 classification, protocols, DNS, and redirects", () => {
	it("blocks every private, loopback, link-local, metadata, CGNAT, ULA, NAT64, mapped, and reserved address", () => {
		const blocked = [
			// IPv4 loopback, RFC 1918, CGNAT, link-local / cloud metadata, unspecified, special
			"0.0.0.0", "0.255.255.255",
			"10.0.0.0", "10.0.0.1", "10.255.255.255",
			"100.64.0.0", "100.64.0.1", "100.127.255.255",
			"127.0.0.0", "127.0.0.1", "127.12.34.56", "127.255.255.255",
			"169.254.0.0", "169.254.169.254", "169.254.170.2", "169.254.255.255",
			"172.16.0.0", "172.16.0.1", "172.31.255.255",
			"192.0.0.1", "192.0.2.1", "192.88.99.1",
			"192.168.0.0", "192.168.1.1", "192.168.255.255",
			"198.18.0.1", "198.19.255.254", "198.51.100.1", "203.0.113.1",
			"224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
			// IPv6 unspecified, loopback, ULA, link-local, site-local, multicast, special
			"::", "[::]", "0:0:0:0:0:0:0:0",
			"::1", "[::1]", "0:0:0:0:0:0:0:1",
			"fc00::1", "fd00::1", "fdff:ffff::1",
			"fe80::1", "[fe80::1]", "febf::ffff",
			"fec0::1", "ff00::1", "ff02::1",
			"100::1", "2001::1", "2001:2::1", "2001:10::1", "2001:20::1",
			"2001:db8::1", "2002:7f00:1::", "3fff::1", "5f00::1",
			// IPv4-mapped IPv6: dotted-quad, hex-form, uppercase, expanded, bracketed
			"::ffff:127.0.0.1", "::FFFF:127.0.0.1", "[::ffff:127.0.0.1]",
			"::ffff:7f00:1", "::ffff:7f00:0001", "[::ffff:7f00:1]",
			"0:0:0:0:0:ffff:7f00:0001", "0000:0000:0000:0000:0000:ffff:7f00:0001",
			"::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "[::ffff:a9fe:a9fe]",
			"::ffff:10.0.0.1", "::ffff:0a00:0001",
			"::ffff:100.64.0.1", "::ffff:6440:0001",
			"::ffff:172.16.0.1", "::ffff:ac10:0001",
			"::ffff:192.168.1.1", "::ffff:c0a8:0101",
			"::ffff:0.0.0.0", "::ffff:0:0",
			// Deprecated IPv4-compatible (::/96) and IPv4-translated (::ffff:0:0:0/96)
			"::127.0.0.1", "::7f00:1", "::169.254.169.254", "::a9fe:a9fe",
			"::ffff:0:127.0.0.1", "::ffff:0:7f00:1", "::ffff:0:a9fe:a9fe",
			// NAT64 (64:ff9b::/96 and 64:ff9b:1::/48)
			"64:ff9b::127.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::8.8.8.8",
			"64:ff9b:1::1", "64:ff9b:1::7f00:1",
			// Zone-scoped IPv6 and malformed spellings
			"fe80::1%eth0", "[fe80::1%eth0]", "::1%lo0", "2606:4700:4700::1111%eth0",
			"", "not-an-ip", "[8.8.8.8", "8.8.8.8]", "[::1", "::1]",
			"0177.0.0.1", "2130706433", "0x7f000001",
		];
		for (const ip of blocked) {
			assert.equal(isPublicAddress(ip), false, `expected blocked: ${ip}`);
		}
	});

	it("allows legitimate public IPv4, IPv6, and public IPv4-mapped IPv6 addresses", () => {
		const allowed = [
			"1.1.1.1",
			"8.8.8.8",
			"93.184.215.14",
			"100.128.0.1",
			"169.253.255.255",
			"169.255.0.1",
			"172.32.0.1",
			"2606:4700:4700::1111",
			"[2606:4700:4700::1111]",
			"2a00:1450:4001:80b::200e",
			"::ffff:8.8.8.8",
			"::ffff:0808:0808",
			"::ffff:1.1.1.1",
			"::ffff:0101:0101",
		];
		for (const ip of allowed) {
			assert.equal(isPublicAddress(ip), true, `expected public: ${ip}`);
		}
	});

	it("rejects non-http(s) protocols and invalid URLs before touching the network", async () => {
		const badUrls = [
			"file:///etc/passwd",
			"data:text/plain;base64,SGVsbG8=",
			"data:text/html,<script>alert(1)</script>",
			"ftp://example.com/paper.pdf",
			"javascript:alert(1)",
			"gopher://127.0.0.1:6379/_INFO",
			"ws://example.com/socket",
			"not a url at all",
		];
		for (const url of badUrls) {
			await assert.rejects(
				() => safeFetch(url),
				(err: unknown) => err instanceof BlockedAddressError,
				`expected BlockedAddressError for ${url}`,
			);
		}
	});

	it("refuses private IP literals pre-connect (no port-scan oracle, including hex/numeric encodings)", async () => {
		// Reserve and immediately close an ephemeral port so it is a guaranteed
		// closed (non-bad-port) port — any TCP attempt would yield ECONNREFUSED.
		const probeSrv = await startHttpServer("127.0.0.1", (_req, res) => res.end());
		const closedPort = probeSrv.port;
		await probeSrv.close();

		const blockedUrls = [
			`http://127.0.0.1:${closedPort}/probe`,
			`http://0x7f000001:${closedPort}/probe`,
			`http://2130706433:${closedPort}/probe`,
			`http://0177.0.0.1:${closedPort}/probe`,
			`http://127.1:${closedPort}/probe`,
			`http://[::1]:${closedPort}/probe`,
			`http://[::ffff:127.0.0.1]:${closedPort}/probe`,
			`http://[::ffff:7f00:1]:${closedPort}/probe`,
			"http://[::ffff:a9fe:a9fe]:80/latest/meta-data/",
			"http://169.254.169.254/latest/meta-data/",
			"http://[64:ff9b::a9fe:a9fe]/latest/meta-data/",
			"http://[fe80::1]/probe",
			"http://[fc00::1]/probe",
			"http://100.64.0.1/probe",
			`http://0.0.0.0:${closedPort}/probe`,
		];
		for (const url of blockedUrls) {
			await assert.rejects(
				() => safeFetch(url),
				(err: unknown) => err instanceof BlockedAddressError && /refusing to connect to a private or local address/.test(err.message),
				`expected pre-connect BlockedAddressError for ${url}`,
			);
		}
	});

	it("filters mixed DNS lookup arrays and blocks all-private DNS lookups before TCP connect", async () => {
		const allowedSrv = await startHttpServer("::1", (_req, res) => res.end("allowed-v6"));
		const blockedSrv = await startHttpServer("127.0.0.1", (_req, res) => res.end("blocked-v4"));

		const mixedLookup: LookupFunction = (_hostname, options, callback) => {
			if (options.all) {
				callback(null, [
					{ address: "127.0.0.1", family: 4 },
					{ address: "::1", family: 6 },
				]);
			} else {
				callback(null, "::1", 6);
			}
		};
		const privateOnlyLookup: LookupFunction = (_hostname, options, callback) => {
			if (options.all) {
				callback(null, [{ address: "::ffff:a9fe:a9fe", family: 6 }]);
			} else {
				callback(null, "::ffff:a9fe:a9fe", 6);
			}
		};

		const mixedAgent = createAddressCheckedAgent((addr) => addr === "::1", { lookup: mixedLookup });
		const privateAgent = createAddressCheckedAgent(isPublicAddress, { lookup: privateOnlyLookup });
		try {
			const res = await safeFetch(`http://dual.invalid:${allowedSrv.port}/`, {}, mixedAgent);
			assert.equal(await res.text(), "allowed-v6");
			assert.equal(allowedSrv.hits, 1);
			assert.equal(blockedSrv.hits, 0);

			await assert.rejects(
				() => safeFetch(`http://metadata.invalid:${blockedSrv.port}/`, {}, privateAgent),
				(err: unknown) => err instanceof BlockedAddressError && /refusing to connect/.test(err.message),
			);
			assert.equal(blockedSrv.hits, 0);
		} finally {
			await Promise.all([mixedAgent.close(), privateAgent.close(), allowedSrv.close(), blockedSrv.close()]);
		}
	});

	it("re-validates every redirect hop: blocks private targets, hex mapped targets, bad protocols, loops, and strips cross-origin auth headers", async () => {
		const secret = await startHttpServer("127.0.0.1", (_req, res) => res.end("TOP_SECRET"));
		const seenHeaders: Array<{ auth?: string; cookie?: string }> = [];
		const dest = await startHttpServer("::1", (req, res) => {
			seenHeaders.push({
				auth: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
				cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
			});
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("final-public-body");
		});
		const bounce = await startHttpServer("::1", (req, res) => {
			if (req.url === "/to-hex-mapped") {
				res.writeHead(302, { location: `http://[::ffff:7f00:1]:${secret.port}/secret` });
				res.end();
				return;
			}
			if (req.url === "/to-file") {
				res.writeHead(302, { location: "file:///etc/passwd" });
				res.end();
				return;
			}
			if (req.url === "/to-data") {
				res.writeHead(302, { location: "data:text/plain,injected" });
				res.end();
				return;
			}
			if (req.url === "/chain-1") {
				res.writeHead(302, { location: "/chain-2" });
				res.end();
				return;
			}
			if (req.url === "/chain-2") {
				res.writeHead(302, { location: `http://127.0.0.1:${secret.port}/secret` });
				res.end();
				return;
			}
			if (req.url === "/loop") {
				res.writeHead(302, { location: "/loop" });
				res.end();
				return;
			}
			if (req.url === "/cross-origin") {
				res.writeHead(302, { location: `http://[::1]:${dest.port}/ok` });
				res.end();
				return;
			}
			res.writeHead(404);
			res.end();
		});

		// Treat ::1 as the "public" test network while 127.0.0.1 / ::ffff:7f00:1 remain blocked.
		const agent = createAddressCheckedAgent((addr) => addr === "::1");
		try {
			await assert.rejects(
				() => safeFetch(`http://[::1]:${bounce.port}/to-hex-mapped`, {}, agent),
				(err: unknown) => err instanceof BlockedAddressError && /refusing to connect/.test(err.message),
			);
			await assert.rejects(
				() => safeFetch(`http://[::1]:${bounce.port}/to-file`, {}, agent),
				(err: unknown) => err instanceof BlockedAddressError && /unsupported protocol/.test(err.message),
			);
			await assert.rejects(
				() => safeFetch(`http://[::1]:${bounce.port}/to-data`, {}, agent),
				(err: unknown) => err instanceof BlockedAddressError && /unsupported protocol/.test(err.message),
			);
			await assert.rejects(
				() => safeFetch(`http://[::1]:${bounce.port}/chain-1`, {}, agent),
				(err: unknown) => err instanceof BlockedAddressError && /refusing to connect/.test(err.message),
			);
			await assert.rejects(
				() => safeFetch(`http://[::1]:${bounce.port}/loop`, {}, agent),
				(err: unknown) => err instanceof BlockedAddressError && /exceeding 10 hops/.test(err.message),
			);
			assert.equal(secret.hits, 0, "no redirect hop may ever contact the blocked server");

			// Cross-origin redirect strips Authorization and Cookie headers
			const okRes = await safeFetch(
				`http://[::1]:${bounce.port}/cross-origin`,
				{ headers: { Authorization: "Bearer top-secret", Cookie: "session=abc" } },
				agent,
			);
			assert.equal(okRes.status, 200);
			assert.equal(await okRes.text(), "final-public-body");
			assert.deepEqual(seenHeaders, [{ auth: undefined, cookie: undefined }]);

			// Manual redirect mode returns the 302 directly without following
			const manual = await safeFetch(`http://[::1]:${bounce.port}/to-file`, { redirect: "manual" }, agent);
			assert.equal(manual.status, 302);
			assert.equal(manual.headers.get("location"), "file:///etc/passwd");
		} finally {
			await Promise.all([agent.close(), bounce.close(), dest.close(), secret.close()]);
		}
	});
});

// ─── 2. Hosted file-access & tenant jail ─────────────────────────────────────

describe("Hosted file-access and tenant jail hardening", () => {
	it("server and agent fileAccessPolicy lock HOSTED_MODE to the active owner's uploads dir and fail closed unscoped", async () => {
		enableHostedEnv();

		// Unscoped hosted mode fails closed with zero folders
		assert.deepEqual(serverFileAccessPolicy(), { restricted: true, folders: [] });
		assert.deepEqual(agentFileAccessPolicy(), { restricted: true, folders: [] });
		assert.equal(fileAccessConfigurationError(), null);

		// Even if settings.json tries to disable restriction or allow /etc, hosted mode ignores it
		const settingsPath = runAsOwner(OWNER_A, () => ownerPaths().settings);
		await fsp.mkdir(path.dirname(settingsPath), { recursive: true });
		await fsp.writeFile(
			settingsPath,
			JSON.stringify({ version: 1, agent: { fileAccess: { restricted: false, folders: [outsideDir, fakeHome] } } }),
		);
		// Even if a permissive provider is installed, agentFileAccessPolicy still enforces hosted jail
		setFileAccessPolicy(() => ({ restricted: false, folders: [outsideDir] }));

		const ownerAUploads = runAsOwner(OWNER_A, () => path.resolve(ownerPaths().uploads));
		runAsOwner(OWNER_A, () => {
			assert.deepEqual(serverFileAccessPolicy(), { restricted: true, folders: [ownerAUploads] });
			assert.deepEqual(agentFileAccessPolicy(), { restricted: true, folders: [ownerAUploads] });
			// resolvePolicy ignores any permissive caller-supplied policy argument in hosted mode
			const resolved = resolvePolicy({ restricted: false, folders: [outsideDir] });
			assert.equal(resolved.restricted, true);
			assert.ok(!resolved.folders.some((f) => f === outsideDir));
		});

		// Corrupt settings.json in hosted mode still reports null UI error (hosted jail is mandatory)
		await fsp.writeFile(settingsPath, "{not-valid-json");
		runAsOwner(OWNER_A, () => {
			assert.equal(fileAccessConfigurationError(), null);
			assert.deepEqual(serverFileAccessPolicy(), { restricted: true, folders: [ownerAUploads] });
		});

		// expandFolder rejects null bytes and relative paths
		assert.throws(() => expandFolder("/tmp/bad\0path", fakeHome), /Invalid file-access/);
		assert.throws(() => expandFolder("relative/dir", fakeHome), /Invalid file-access/);
	});

	it("guardSourcePath and resolveUploadPath enforce strict per-owner uploads jail and block traversal & symlink escapes", async () => {
		enableHostedEnv();
		setUploadPathResolver(resolveUploadedAttachmentPath);

		const pdfBytes = await fsp.readFile(FIXTURE_PDF);
		const savedA = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File([pdfBytes], "ownerA.pdf", { type: "application/pdf" })),
		);
		const savedB = await runAsOwner(OWNER_B, () =>
			saveUploadedAttachment(new File([pdfBytes], "ownerB.pdf", { type: "application/pdf" })),
		);

		const resolvedA = await runAsOwner(OWNER_A, () => resolveUploadPath(savedA.virtualPath));
		assert.ok(resolvedA, "Owner A resolves own upload");
		const resolvedB = await runAsOwner(OWNER_B, () => resolveUploadPath(savedB.virtualPath));
		assert.ok(resolvedB, "Owner B resolves own upload");

		// Unscoped hosted calls are denied everywhere
		assert.equal(await resolveUploadPath(savedA.virtualPath), null);
		assert.throws(() => guardSourcePath(resolvedA), /Access denied:.*owner scope/);
		assert.throws(() => resolveSourcePath(savedA.virtualPath), /Access denied:.*owner scope/);

		// Owner A can resolve own upload via virtual alias (used by jobs.ts synchronous admission) and canonical disk path
		runAsOwner(OWNER_A, () => {
			assert.equal(resolveSourcePath(savedA.virtualPath), resolvedA);
			assert.equal(guardSourcePath(resolvedA), resolvedA);
			// Even passing an explicitly open policy to guardSourcePath cannot bypass hosted jail
			assert.throws(
				() => guardSourcePath(OUTSIDE_PDF, { restricted: false, folders: [], unavailable: [] }),
				/Access denied:.*uploads directory/,
			);
			// Owner B's disk path and virtual upload path are both denied for Owner A
			assert.throws(() => resolveSourcePath(resolvedB), /Access denied/);
			assert.throws(() => resolveSourcePath(savedB.virtualPath), /Access denied/);
			// Owner A's own non-upload files (settings.json, chats) are denied
			assert.throws(() => resolveSourcePath(ownerPaths().settings), /Access denied/);
			// Traversal and null-byte attempts are denied
			assert.throws(() => resolveSourcePath("/uploads/../settings.json"), /Access denied/);
			assert.throws(() => resolveSourcePath(`/uploads/${savedA.id}/../../settings.json`), /Access denied/);
			assert.throws(() => guardSourcePath(`${resolvedA}\0.pdf`), /Access denied/);
		});

		// Cross-tenant virtual upload resolution returns null
		assert.equal(await runAsOwner(OWNER_A, () => resolveUploadPath(savedB.virtualPath)), null);
		assert.equal(await runAsOwner(OWNER_A, () => resolveUploadPath(`${savedA.virtualPath}\0`)), null);

		// Symlink/junction directory inside Owner A's uploads pointing to outsideDir or Owner B's uploads is blocked!
		const escapeUuid = randomUUID();
		const ownerAUploads = runAsOwner(OWNER_A, () => ownerPaths().uploads);
		const escapeDir = path.join(ownerAUploads, escapeUuid);
		await createDirLink(outsideDir, escapeDir);

		const crossTenantUuid = randomUUID();
		const ownerBUploads = runAsOwner(OWNER_B, () => ownerPaths().uploads);
		const crossLinkDir = path.join(ownerAUploads, crossTenantUuid);
		await createDirLink(path.join(ownerBUploads, savedB.id), crossLinkDir);

		try {
			// resolveUploadPath MUST catch symlink/junction escape even though resolveUploadedAttachmentPath only checks lexically
			assert.equal(
				await runAsOwner(OWNER_A, () => resolveUploadPath(`/uploads/${escapeUuid}/secret-outside.pdf`)),
				null,
				"resolveUploadPath blocks directory symlink/junction escape to outside dir",
			);
			assert.equal(
				await runAsOwner(OWNER_A, () => resolveUploadPath(`/uploads/${crossTenantUuid}/ownerB.pdf`)),
				null,
				"resolveUploadPath blocks directory symlink/junction escape to another tenant",
			);
			runAsOwner(OWNER_A, () => {
				assert.throws(
					() => resolveSourcePath(`/uploads/${escapeUuid}/secret-outside.pdf`),
					/Access denied/,
				);
				assert.throws(
					() => guardSourcePath(path.join(escapeDir, "secret-outside.pdf")),
					/Access denied/,
				);
				assert.throws(
					() => guardSourcePath(path.join(crossLinkDir, "ownerB.pdf")),
					/Access denied/,
				);
			});
		} finally {
			await fsp.rm(escapeDir, { force: true });
			await fsp.rm(crossLinkDir, { force: true });
		}
	});

	it("realSourcePath resolves dangling symlinks/junctions so they cannot bypass folder containment", async () => {
		const allowedDir = path.join(tmpRoot, "allowed-dangling");
		await fsp.mkdir(allowedDir, { recursive: true });
		const missingOutside = path.join(outsideDir, "nonexistent-target-dir");
		const danglingLink = path.join(allowedDir, "dangling-escape");
		await createDirLink(missingOutside, danglingLink);

		setFileAccessPolicy(() => ({ restricted: true, folders: [allowedDir] }));
		try {
			const resolved = realSourcePath(danglingLink);
			assert.equal(resolved, missingOutside, "dangling symlink resolves to its outside target");
			assert.throws(() => guardSourcePath(danglingLink), /Access denied:/);
			assert.throws(() => guardSourcePath(path.join(danglingLink, "secret.pdf")), /Access denied:/);
		} finally {
			await fsp.rm(danglingLink, { force: true });
			await fsp.rm(allowedDir, { recursive: true, force: true });
		}
	});
});

// ─── 3. PDF reader & PDF ops hardening ───────────────────────────────────────

describe("Hosted PDF reader tenant jail and path non-disclosure", () => {
	it("allows reading own uploaded PDF without disclosing host disk path, and denies cross-tenant, expired, host, and symlink paths", async () => {
		enableHostedEnv();
		setUploadPathResolver(resolveUploadedAttachmentPath);

		const pdfBytes = await fsp.readFile(FIXTURE_PDF);
		const now = Date.now();
		const savedA = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File([pdfBytes], "calculus.pdf", { type: "application/pdf" }), now),
		);
		const savedB = await runAsOwner(OWNER_B, () =>
			saveUploadedAttachment(new File([pdfBytes], "privateB.pdf", { type: "application/pdf" }), now),
		);

		// Legitimate hosted read by Owner A works and never leaks LH_DATA_DIR into prompt/info/result
		let seenContext = "";
		const engine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "i1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("pdf_extract", { pages: "1" }, { id: "e1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Page 1 covers calculus (p. 1). Pages consulted: 1")]),
		]);
		const origStream = engine.streamFn;
		engine.streamFn = (...args) => {
			seenContext = JSON.stringify(args[1]);
			return origStream(...args);
		};

		const ok = await runAsOwner(OWNER_A, () =>
			runPdfReaderAgent({ path: savedA.virtualPath, question: "Summarize page 1" }, { engine }),
		);
		assert.equal(ok.path, savedA.virtualPath, "hosted result preserves virtual path, never host disk path");
		assert.match(ok.brief, /calculus/);
		assert.deepEqual(ok.pagesRead, [1]);
		assert.deepEqual(ok.pagesConsulted, [1]);
		assert.ok(!seenContext.includes(fakeDataDir), "model prompt and pdf_info must not disclose host LH_DATA_DIR");
		assert.ok(seenContext.includes(savedA.virtualPath));

		// Every attack path below must fail upfront with ZERO model calls
		let modelCalls = 0;
		const forbidEngine = fauxEngine([]);
		forbidEngine.streamFn = () => {
			modelCalls++;
			throw new Error("model must never be called on denied paths");
		};

		// 1. Cross-tenant upload virtual path
		const crossTenant = await runAsOwner(OWNER_B, () =>
			runPdfReaderAgent({ path: savedA.virtualPath, question: "steal" }, { engine: forbidEngine }),
		);
		assert.match(crossTenant.brief, /^PDF failed: Access denied:/);

		// 2. Unscoped hosted invocation
		const unscoped = await runPdfReaderAgent({ path: savedA.virtualPath, question: "steal" }, { engine: forbidEngine });
		assert.match(unscoped.brief, /^PDF failed: Access denied:/);

		// 3. Direct host paths, traversal, Owner B disk path, null bytes, empty path
		const ownerBDiskPath = await runAsOwner(OWNER_B, () => resolveUploadPath(savedB.virtualPath));
		assert.ok(ownerBDiskPath);
		for (const hostilePath of [
			OUTSIDE_PDF,
			"/etc/passwd",
			"../../etc/passwd",
			"/uploads/../settings.json",
			`/uploads/${savedA.id}/../../settings.json`,
			ownerBDiskPath,
			`${savedA.virtualPath}\0.pdf`,
			"",
			"   ",
		]) {
			const res = await runAsOwner(OWNER_A, () =>
				runPdfReaderAgent({ path: hostilePath, question: "dump" }, { engine: forbidEngine }),
			);
			assert.match(res.brief, /^PDF failed: Access denied:/, `expected denial for ${JSON.stringify(hostilePath)}`);
			assert.deepEqual(res.pagesRead, []);
			assert.deepEqual(res.pagesConsulted, []);
		}

		// 4. Symlink/junction escape planted inside Owner A's uploads directory
		const escapeUuid = randomUUID();
		const escapeDir = path.join(runAsOwner(OWNER_A, () => ownerPaths().uploads), escapeUuid);
		await createDirLink(outsideDir, escapeDir);
		try {
			const escaped = await runAsOwner(OWNER_A, () =>
				runPdfReaderAgent({ path: `/uploads/${escapeUuid}/secret-outside.pdf`, question: "dump" }, { engine: forbidEngine }),
			);
			assert.match(escaped.brief, /^PDF failed: Access denied:/);
		} finally {
			await fsp.rm(escapeDir, { force: true });
		}

		// 5. Default retention keeps >7-day uploads readable; explicit TTL opt-in rejects cleanly without unverified disk access
		const persistedAfterSevenDays = await runAsOwner(OWNER_A, () =>
			resolveUploadedAttachmentPath(savedA.virtualPath, now + ATTACHMENT_TTL_MS + 60_000),
		);
		assert.ok(persistedAfterSevenDays, "uploads persist past 7 days by default");

		const expiredRes = await runAsOwner(OWNER_A, async () => {
			setUploadPathResolver((raw) => resolveUploadedAttachmentPath(raw, now + ATTACHMENT_TTL_MS + 60_000, ATTACHMENT_TTL_MS));
			return runPdfReaderAgent({ path: savedA.virtualPath, question: "expired" }, { engine: forbidEngine });
		});
		assert.match(expiredRes.brief, /^PDF failed: Access denied:/);

		assert.equal(modelCalls, 0, "no model call may occur on any denied path");
	});
});

describe("PDF robustness: corrupt/oversized PDFs, page specs, ReDoS search, and tool loop bounds", () => {
	it("rejects empty, directory, corrupt, and oversized (>50 MB) PDFs cleanly with zero model calls", async () => {
		const workDir = path.join(tmpRoot, "pdf-bad");
		await fsp.mkdir(workDir, { recursive: true });
		const emptyFile = path.join(workDir, "empty.pdf");
		const corruptHeader = path.join(workDir, "corrupt-header.pdf");
		const corruptBody = path.join(workDir, "corrupt-body.pdf");
		const oversizedFile = path.join(workDir, "oversized.pdf");

		await fsp.writeFile(emptyFile, "");
		await fsp.writeFile(corruptHeader, "this is definitely not a PDF file");
		await fsp.writeFile(corruptBody, "%PDF-1.7\n1 0 obj\n<< /Broken \n%%EOF\n");
		// Sparse file > MAX_PDF_FILE_BYTES (fast, minimal disk allocation)
		const handle = await fsp.open(oversizedFile, "w");
		try {
			await handle.write(Buffer.from("%PDF-1.7\n"), 0, 9, 0);
			await handle.truncate(MAX_PDF_FILE_BYTES + 1024);
		} finally {
			await handle.close();
		}

		let modelCalls = 0;
		const forbidEngine = fauxEngine([]);
		forbidEngine.streamFn = () => {
			modelCalls++;
			throw new Error("model must not be called");
		};

		try {
			// Direct pdf-ops rejections
			await assert.rejects(() => pdfProbe(emptyFile), /empty/);
			await assert.rejects(() => pdfProbe(workDir), /not a regular file|EISDIR/i);
			await assert.rejects(() => pdfProbe(corruptHeader), /Invalid PDF|missing %PDF-/i);
			await assert.rejects(() => probePdf(corruptBody));
			await assert.rejects(() => pdfProbe(oversizedFile), /size limit/i);
			await assert.rejects(() => pdfInfo(oversizedFile), /size limit/i);
			await assert.rejects(() => pdfExtract(oversizedFile, "1"), /size limit/i);
			await assert.rejects(() => pdfSearch(oversizedFile, "hello", { literal: true }), /size limit/i);

			// Upfront pdf-reader structured failures (no unhandled throw, 0 model calls)
			for (const badPath of [workDir, emptyFile, corruptHeader, corruptBody, oversizedFile]) {
				const res = await runPdfReaderAgent({ path: badPath, question: "read" }, { engine: forbidEngine });
				assert.match(res.brief, /^PDF failed:/, badPath);
				assert.deepEqual(res.pagesRead, []);
				assert.deepEqual(res.pagesConsulted, []);
			}
			assert.equal(modelCalls, 0);
		} finally {
			await fsp.rm(workDir, { recursive: true, force: true });
		}
	});

	it("parsePageSpec handles adversarial, negative, reversed, non-finite, and huge ranges safely", () => {
		assert.deepEqual(parsePageSpec("all", 3), [1, 2, 3]);
		assert.deepEqual(parsePageSpec("1-999999999", 3), [1, 2, 3]);
		assert.deepEqual(parsePageSpec("0-2", 3), [1, 2]);
		assert.deepEqual(parsePageSpec(" 3 , 1 , 2-3 ", 3), [1, 2, 3]);

		// Invalid, negative, reversed, malformed, and out-of-range specs yield []
		for (const badSpec of ["", "   ", "-5", "-1-3", "5-2", "0", "1-2-3", "abc", "1abc", "1.5", "NaN", "99-100", "a-b"]) {
			assert.deepEqual(parsePageSpec(badSpec, 3), [], `spec=${JSON.stringify(badSpec)}`);
		}
		// Non-string spec or invalid/non-finite total yields [] without throwing
		assert.deepEqual(parsePageSpec(undefined as unknown as string, 3), []);
		for (const badTotal of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			assert.deepEqual(parsePageSpec("all", badTotal), [], `total=${badTotal}`);
			assert.deepEqual(parsePageSpec("1-3", badTotal), [], `total=${badTotal}`);
		}
	});

	it("pdfSearch rejects empty, oversized, and ReDoS nested-quantifier regexes while allowing safe regexes and literal mode", async () => {
		await assert.rejects(() => pdfSearch(FIXTURE_PDF, ""), /must not be empty/);
		await assert.rejects(() => pdfSearch(FIXTURE_PDF, "a".repeat(501)), /exceeds 500/);

		for (const redos of ["(a+)+$", "([a-z]+)*b", "(a*)*x", "(a|aa)+$", "((a+)){2,}"]) {
			await assert.rejects(
				() => pdfSearch(FIXTURE_PDF, redos),
				/nested quantifiers/,
				`expected ReDoS rejection for ${redos}`,
			);
			// Literal mode treats the exact same string safely without error
			const lit = await pdfSearch(FIXTURE_PDF, redos, { literal: true });
			assert.deepEqual(lit.hits, []);
		}

		// Safe regexes and clamped contextLines continue working cleanly
		const ok = await pdfSearch(FIXTURE_PDF, "H2O|water", { contextLines: -5 });
		assert.equal(ok.hits.length, 1);
		assert.equal(ok.hits[0]!.page, 3);
	});

	it("pdf-reader loop handles 'all', huge ranges, invalid page specs, invalid DPI, and ReDoS searches gracefully", async () => {
		const headless = fakeHeadless();
		const engine = fauxEngine([
			// Bad tool inputs: invalid page specs, invalid DPI, ReDoS query — all must become clean ERROR tool results
			fauxAssistantMessage(
				[
					fauxToolCall("pdf_extract", { pages: "-5" }, { id: "bad-e1" }),
					fauxToolCall("pdf_extract", { pages: "99" }, { id: "bad-e2" }),
					fauxToolCall("pdf_render", { pages: "1", dpi: 99999 }, { id: "bad-r1" }),
					fauxToolCall("pdf_render", { pages: "1", dpi: -10 }, { id: "bad-r2" }),
					fauxToolCall("pdf_render", { pages: "99-100" }, { id: "bad-r3" }),
					fauxToolCall("pdf_search", { query: "(a+)+$" }, { id: "bad-s1" }),
					fauxToolCall("pdf_search", { query: "" }, { id: "bad-s2" }),
				],
				{ stopReason: "toolUse" },
			),
			// Valid calls: 'all' on extract, huge range on extract, and 'all' on render
			fauxAssistantMessage(
				[
					fauxToolCall("pdf_extract", { pages: "all" }, { id: "ok-e1" }),
					fauxToolCall("pdf_extract", { pages: "1-999999999" }, { id: "ok-e2" }),
					fauxToolCall("pdf_render", { pages: "all" }, { id: "ok-r1" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Covered all three pages (p. 1, p. 2, p. 3). Pages consulted: 1, 2, 3")]),
		]);

		let toolResultsTurn1: Array<{ toolCallId?: string; isError?: boolean; text: string }> = [];
		const origStream = engine.streamFn;
		let turn = 0;
		engine.streamFn = (...args) => {
			turn++;
			if (turn === 2) {
				const msgs = (args[1] as { messages?: Array<Record<string, unknown>> }).messages ?? [];
				toolResultsTurn1 = msgs
					.filter((m) => m.role === "toolResult")
					.map((m) => ({
						toolCallId: String(m.toolCallId ?? ""),
						isError: Boolean(m.isError),
						text: JSON.stringify(m.content),
					}));
			}
			return origStream(...args);
		};

		const result = await runPdfReaderAgent(
			{ path: FIXTURE_PDF, question: "Read everything" },
			{ engine, headless },
		);

		assert.equal(toolResultsTurn1.length, 7);
		for (const tr of toolResultsTurn1) {
			assert.equal(tr.isError, true, `expected isError=true for ${tr.toolCallId}`);
			assert.match(tr.text, /ERROR:/, `expected ERROR prefix for ${tr.toolCallId}`);
		}

		// Render was ONLY invoked once (for the valid 'all' call, rendering [1, 2, 3] — never [6] or bad calls)
		assert.equal(headless.calls.length, 1);
		assert.deepEqual(headless.calls[0]!.pages, [1, 2, 3]);
		assert.equal(headless.calls[0]!.dpi, 150);

		// Extracted & rendered pages reflect only real document pages [1, 2, 3]
		assert.deepEqual(result.pagesRead, [1, 2, 3]);
		assert.deepEqual(result.pagesConsulted, [1, 2, 3]);
		assert.match(result.brief, /Covered all three pages/);
	});
});
