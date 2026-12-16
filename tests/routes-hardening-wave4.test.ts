/**
 * Wave 4 API routes hardening tests:
 *   1. STT routes (GET /api/stt/token, POST /api/stt/transcribe):
 *      force-dynamic, Cache-Control: no-store, X-Content-Type-Options: nosniff,
 *      AbortSignal timeout, Deepgram API key redaction in error details,
 *      non-JSON 502 handling, empty-file 400, filename sanitization, and
 *      504/502 timeout vs unreachable handling without leaking internal URLs.
 *   2. Graph routes (coverage/extract, graph, costs, import, nodes/[id],
 *      positions, render-settings, sources, status):
 *      force-dynamic, private no-store + nosniff headers, null/array/primitive
 *      JSON body guards (400 instead of 500), chat/node ID validation, and
 *      ownerScoped tenant isolation.
 *   3. Activity & Jobs routes (GET /api/activity, POST /api/activity/abort,
 *      GET /api/jobs):
 *      force-dynamic, private no-store + nosniff headers, non-object body
 *      guards, bounded id/chatId lengths, and owner isolation.
 *   4. Chat mutation routes (steer, dismiss, settings, artifact-ui):
 *      force-dynamic, private no-store + nosniff headers, chat [id] format
 *      validation, malformed/null/primitive/array JSON body 400s (never 500),
 *      artifact-ui array/empty-messageId guards, and owner isolation.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

// Isolate LH_DATA_DIR and LH_AUTH_FILE before any config-loading import.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-routes-hardening-wave4-"));
const prevDataDir = process.env.LH_DATA_DIR;
const prevAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = tmpRoot;
process.env.LH_AUTH_FILE = path.join(tmpRoot, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}\n");

const sttTokenRoute = await import("../app/api/stt/token/route.ts");
const sttTranscribeRoute = await import("../app/api/stt/transcribe/route.ts");
const graphRoute = await import("../app/api/graph/route.ts");
const graphCostsRoute = await import("../app/api/graph/costs/route.ts");
const graphExtractRoute = await import("../app/api/graph/coverage/extract/route.ts");
const graphImportRoute = await import("../app/api/graph/import/route.ts");
const graphNodeRoute = await import("../app/api/graph/nodes/[id]/route.ts");
const graphPositionsRoute = await import("../app/api/graph/positions/route.ts");
const graphRenderSettingsRoute = await import("../app/api/graph/render-settings/route.ts");
const graphSourcesRoute = await import("../app/api/graph/sources/route.ts");
const graphStatusRoute = await import("../app/api/graph/status/route.ts");
const activityRoute = await import("../app/api/activity/route.ts");
const activityAbortRoute = await import("../app/api/activity/abort/route.ts");
const jobsRoute = await import("../app/api/jobs/route.ts");
const chatSteerRoute = await import("../app/api/chats/[id]/steer/route.ts");
const chatDismissRoute = await import("../app/api/chats/[id]/dismiss/route.ts");
const chatSettingsRoute = await import("../app/api/chats/[id]/settings/route.ts");
const chatArtifactUiRoute = await import("../app/api/chats/[id]/artifact-ui/route.ts");

const { buildSubagentSteer } = await import("../src/core/contracts.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { extraction, OWNER_HEADER, stores } = await import("../src/server/index.ts");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_BACKEND",
	"STT_GATEWAY_URL",
	"STT_GATEWAY_MODEL",
	"DEEPGRAM_API_KEY",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const originalRunExtraction = extraction.runExtraction;
const originalImportNotes = extraction.importNotes;

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function enableHosted(): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused-wave4-test";
	process.env.BETTER_AUTH_SECRET = "wave4-test-secret-at-least-32-chars";
	process.env.STORAGE_BACKEND = "fs";
}

function disableHosted(): void {
	delete process.env.HOSTED_MODE;
	delete process.env.DATABASE_URL;
	delete process.env.STORAGE_BACKEND;
}

function assertPrivateSecurityHeaders(res: Response, label: string): void {
	assert.equal(res.headers.get("cache-control"), "private, no-store", `${label}: Cache-Control`);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: X-Content-Type-Options`);
}

function assertSttNoStoreHeaders(res: Response, label: string): void {
	assert.equal(res.headers.get("cache-control"), "no-store", `${label}: Cache-Control`);
	assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: X-Content-Type-Options`);
}

const BAD_JSON_RAW_BODIES = [
	"{not valid json",
	"",
	"null",
	"[]",
	"123",
	'"a string"',
	"true",
	"false",
] as const;

const INVALID_CHAT_IDS = [
	"",
	"../secret",
	"chat.json",
	"foo/bar",
	"chat with space",
	"bad\0id",
	"a".repeat(129),
] as const;

afterEach(() => {
	globalThis.fetch = originalFetch;
	extraction.runExtraction = originalRunExtraction;
	extraction.importNotes = originalImportNotes;
	restoreEnv();
});

after(() => {
	globalThis.fetch = originalFetch;
	extraction.runExtraction = originalRunExtraction;
	extraction.importNotes = originalImportNotes;
	restoreEnv();
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	if (prevAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = prevAuthFile;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 0. Dynamic export audit ──────────────────────────────────────────────────

describe("all wave 4 routes export dynamic = 'force-dynamic'", () => {
	it("pins force-dynamic across all 18 audited routes", () => {
		const routes: Array<[string, { dynamic?: string }]> = [
			["stt/token", sttTokenRoute],
			["stt/transcribe", sttTranscribeRoute],
			["graph", graphRoute],
			["graph/costs", graphCostsRoute],
			["graph/coverage/extract", graphExtractRoute],
			["graph/import", graphImportRoute],
			["graph/nodes/[id]", graphNodeRoute],
			["graph/positions", graphPositionsRoute],
			["graph/render-settings", graphRenderSettingsRoute],
			["graph/sources", graphSourcesRoute],
			["graph/status", graphStatusRoute],
			["activity", activityRoute],
			["activity/abort", activityAbortRoute],
			["jobs", jobsRoute],
			["chats/[id]/steer", chatSteerRoute],
			["chats/[id]/dismiss", chatDismissRoute],
			["chats/[id]/settings", chatSettingsRoute],
			["chats/[id]/artifact-ui", chatArtifactUiRoute],
		];
		for (const [name, mod] of routes) {
			assert.equal(mod.dynamic, "force-dynamic", `${name} must export dynamic = "force-dynamic"`);
		}
	});
});

// ─── 1. STT routes hardening ──────────────────────────────────────────────────

describe("STT routes hardening (/api/stt/token and /api/stt/transcribe)", () => {
	beforeEach(() => {
		disableHosted();
		delete process.env.STT_GATEWAY_URL;
		delete process.env.DEEPGRAM_API_KEY;
	});

	it("GET /api/stt/token sets no-store + nosniff across local, unconfigured, and Deepgram success paths", async () => {
		// Unconfigured -> 503 with headers
		const missing = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(missing.status, 503);
		assertSttNoStoreHeaders(missing, "token 503");

		// Local gateway -> 200 with headers
		process.env.STT_GATEWAY_URL = "http://127.0.0.1:8792";
		const local = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(local.status, 200);
		assertSttNoStoreHeaders(local, "token local 200");
		assert.deepEqual(await local.json(), { mode: "local" });

		// Deepgram grant happy path passes AbortSignal and sets no-store + nosniff
		delete process.env.STT_GATEWAY_URL;
		process.env.DEEPGRAM_API_KEY = "dg-secret-key-xyz";
		let seenSignal: AbortSignal | undefined;
		let seenAuth: string | undefined;
		globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			seenSignal = init?.signal ?? undefined;
			seenAuth = new Headers(init?.headers).get("authorization") ?? undefined;
			return Response.json({ access_token: "ephemeral-dg-token" });
		}) as typeof fetch;

		const ok = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(ok.status, 200);
		assertSttNoStoreHeaders(ok, "token deepgram 200");
		assert.deepEqual(await ok.json(), { token: "ephemeral-dg-token" });
		assert.equal(seenAuth, "Token dg-secret-key-xyz");
		assert.ok(seenSignal instanceof AbortSignal, "Deepgram fetch must carry an AbortSignal timeout");
	});

	it("GET /api/stt/token redacts echoed API key and handles non-JSON, empty-token, timeout, and network errors", async () => {
		const secretKey = "dg_live_super_secret_token+slash/value";
		process.env.DEEPGRAM_API_KEY = secretKey;

		// Non-2xx echoing raw and URL-encoded secret key (even near/past char 200 boundary)
		globalThis.fetch = (async () =>
			new Response(
				`Invalid credentials for ${secretKey} and encoded ${encodeURIComponent(secretKey)} ${"x".repeat(160)}${secretKey}`,
				{ status: 403 },
			)) as typeof fetch;
		const failed = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(failed.status, 502);
		assertSttNoStoreHeaders(failed, "token upstream 403");
		const failedBody = (await failed.json()) as { message: string };
		assert.equal(failedBody.message.includes(secretKey), false, "raw secret key must never leak");
		assert.equal(failedBody.message.includes(encodeURIComponent(secretKey)), false, "encoded key must never leak");
		assert.equal(failedBody.message.includes("dg_live_super"), false, "truncated key prefix must never leak");
		assert.match(failedBody.message, /\[redacted\]/);

		// Non-JSON 200 body -> 502 cleanly
		globalThis.fetch = (async () => new Response("<html>Bad Gateway</html>", { status: 200 })) as typeof fetch;
		const nonJson = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(nonJson.status, 502);
		assertSttNoStoreHeaders(nonJson, "token non-JSON");

		// Null / non-object / missing access_token -> 502 cleanly
		for (const payload of ["null", "[]", "{}", JSON.stringify({ access_token: "" }), JSON.stringify({ access_token: 42 })]) {
			globalThis.fetch = (async () => new Response(payload, { status: 200 })) as typeof fetch;
			const noTok = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
			assert.equal(noTok.status, 502, payload);
			assertSttNoStoreHeaders(noTok, `token payload=${payload}`);
		}

		// Timeout -> 504; generic network error -> 502
		globalThis.fetch = (async () => {
			throw new DOMException("The operation timed out", "TimeoutError");
		}) as typeof fetch;
		const timedOut = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(timedOut.status, 504);
		assertSttNoStoreHeaders(timedOut, "token timeout");

		globalThis.fetch = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		const unreachable = await sttTokenRoute.GET(new Request("http://localhost/api/stt/token"));
		assert.equal(unreachable.status, 502);
		assertSttNoStoreHeaders(unreachable, "token unreachable");
	});

	it("POST /api/stt/transcribe rejects empty files (400), sanitizes forwarded filenames, and sets no-store + nosniff", async () => {
		process.env.STT_GATEWAY_URL = "http://127.0.0.1:8792";

		// Invalid multipart -> 400
		const badMultipart = await sttTranscribeRoute.POST(
			new Request("http://localhost/api/stt/transcribe", { method: "POST", body: "not-multipart" }),
		);
		assert.equal(badMultipart.status, 400);
		assertSttNoStoreHeaders(badMultipart, "transcribe bad multipart");

		// Empty 0-byte audio file -> 400 without calling upstream fetch
		let fetchCalls = 0;
		globalThis.fetch = (async () => {
			fetchCalls++;
			return Response.json({ text: "should not run" });
		}) as typeof fetch;

		const emptyForm = new FormData();
		emptyForm.append("file", new File([], "empty.wav", { type: "audio/wav" }));
		const emptyRes = await sttTranscribeRoute.POST(
			new Request("http://localhost/api/stt/transcribe", { method: "POST", body: emptyForm }),
		);
		assert.equal(emptyRes.status, 400);
		assertSttNoStoreHeaders(emptyRes, "transcribe empty file");
		assert.equal(fetchCalls, 0, "empty audio must be rejected before contacting gateway");

		// Filename sanitization cases
		const cases: Array<[string, string]> = [
			["../../etc/passwd", "passwd"],
			["C:\\Users\\alice\\clip.wav", "clip.wav"],
			['bad"quote\r\n\x00.wav', "badquote.wav"],
			["..", "dictation.wav"],
			[".", "dictation.wav"],
			["dir/subdir/", "dictation.wav"],
			['""\r\n\t', "dictation.wav"],
			["a".repeat(200) + ".wav", `${"a".repeat(124)}.wav`],
		];

		for (const [rawName, expectedName] of cases) {
			let forwardedName = "";
			globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
				const body = init?.body as FormData;
				const f = body.get("file") as File;
				forwardedName = f.name;
				return Response.json({ text: "  ok  " });
			}) as typeof fetch;

			const form = new FormData();
			form.append("file", new File([new Uint8Array([1, 2, 3, 4])], rawName, { type: "audio/wav" }));
			const res = await sttTranscribeRoute.POST(
				new Request("http://localhost/api/stt/transcribe", { method: "POST", body: form }),
			);
			assert.equal(res.status, 200, rawName);
			assertSttNoStoreHeaders(res, `transcribe filename=${rawName}`);
			assert.equal(forwardedName, expectedName, `sanitized ${JSON.stringify(rawName)}`);
			assert.deepEqual(await res.json(), { text: "ok" });
		}
	});

	it("POST /api/stt/transcribe returns 504 on timeout/abort and 502 on gateway/network errors without leaking internal URLs", async () => {
		const internalGateway = "http://127.0.0.1:8792";
		process.env.STT_GATEWAY_URL = internalGateway;

		const makeReq = () => {
			const form = new FormData();
			form.append("file", new File([new Uint8Array([1, 2, 3])], "dictation.wav", { type: "audio/wav" }));
			return new Request("http://localhost/api/stt/transcribe", { method: "POST", body: form });
		};

		// Timeout -> 504, no internal URL leak
		globalThis.fetch = (async () => {
			throw new DOMException(`Timed out connecting to ${internalGateway}/v1/audio/transcriptions`, "TimeoutError");
		}) as typeof fetch;
		const timeoutRes = await sttTranscribeRoute.POST(makeReq());
		assert.equal(timeoutRes.status, 504);
		assertSttNoStoreHeaders(timeoutRes, "transcribe timeout");
		const timeoutMsg = ((await timeoutRes.json()) as { message: string }).message;
		assert.equal(timeoutMsg.includes("127.0.0.1"), false);
		assert.equal(timeoutMsg.includes("8792"), false);

		// AbortError -> 504
		globalThis.fetch = (async () => {
			throw new DOMException("Aborted", "AbortError");
		}) as typeof fetch;
		const abortRes = await sttTranscribeRoute.POST(makeReq());
		assert.equal(abortRes.status, 504);
		assertSttNoStoreHeaders(abortRes, "transcribe abort");

		// Network error containing internal URL -> 502 without leaking URL
		globalThis.fetch = (async () => {
			throw new TypeError(`connect ECONNREFUSED ${internalGateway}`);
		}) as typeof fetch;
		const netRes = await sttTranscribeRoute.POST(makeReq());
		assert.equal(netRes.status, 502);
		assertSttNoStoreHeaders(netRes, "transcribe unreachable");
		const netMsg = ((await netRes.json()) as { message: string }).message;
		assert.equal(netMsg.includes("127.0.0.1"), false);
		assert.equal(netMsg.includes("8792"), false);

		// Non-2xx echoing internal URL -> 502 with URL redacted
		globalThis.fetch = (async () =>
			new Response(`upstream error at ${internalGateway}/v1/audio/transcriptions`, { status: 500 })) as typeof fetch;
		const errRes = await sttTranscribeRoute.POST(makeReq());
		assert.equal(errRes.status, 502);
		assertSttNoStoreHeaders(errRes, "transcribe upstream 500");
		const errMsg = ((await errRes.json()) as { message: string }).message;
		assert.equal(errMsg.includes("127.0.0.1"), false);
		assert.equal(errMsg.includes("8792"), false);

		// Non-JSON 200 body -> 502
		globalThis.fetch = (async () => new Response("not json", { status: 200 })) as typeof fetch;
		const nonJson = await sttTranscribeRoute.POST(makeReq());
		assert.equal(nonJson.status, 502);
		assertSttNoStoreHeaders(nonJson, "transcribe non-json");
	});
});

// ─── 2. Graph routes hardening ────────────────────────────────────────────────

describe("Graph routes hardening", () => {
	beforeEach(() => {
		disableHosted();
	});

	it("POST /api/graph/coverage/extract rejects null/primitive/array bodies and bad chatIds with 400 and enforces tenancy", async () => {
		let extractCalls: string[] = [];
		extraction.runExtraction = async (chatId: string) => {
			extractCalls.push(chatId);
			return { nodes: 0, chains: 0 };
		};

		// Malformed / null / primitive / array JSON bodies -> 400 (never 500!)
		for (const raw of [...BAD_JSON_RAW_BODIES, JSON.stringify({}), JSON.stringify({ chatId: 123 })]) {
			const res = await graphExtractRoute.POST(
				new Request("http://localhost/api/graph/coverage/extract", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(res.status, 400, `body=${raw}`);
			assertPrivateSecurityHeaders(res, `extract bad body ${raw}`);
		}

		// Invalid chatId formats -> 400
		for (const badId of INVALID_CHAT_IDS) {
			const res = await graphExtractRoute.POST(
				new Request("http://localhost/api/graph/coverage/extract", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ chatId: badId }),
				}),
			);
			assert.equal(res.status, 400, `chatId=${badId}`);
			assertPrivateSecurityHeaders(res, `extract bad chatId ${badId}`);
		}

		// Unknown valid chatId -> 404
		const unknown = await graphExtractRoute.POST(
			new Request("http://localhost/api/graph/coverage/extract", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chatId: "chat_does_not_exist" }),
			}),
		);
		assert.equal(unknown.status, 404);
		assertPrivateSecurityHeaders(unknown, "extract unknown chat");
		assert.deepEqual(extractCalls, []);

		// Hosted-mode owner scoping: OWNER_B cannot trigger extraction on OWNER_A's chat
		enableHosted();
		const chatA = await runAsOwner(OWNER_A, () => stores.chatStore.createChat("Alice extraction chat"));

		const crossTenant = await graphExtractRoute.POST(
			new Request("http://localhost/api/graph/coverage/extract", {
				method: "POST",
				headers: { "Content-Type": "application/json", [OWNER_HEADER]: OWNER_B },
				body: JSON.stringify({ chatId: chatA.id }),
			}),
		);
		assert.equal(crossTenant.status, 404);
		assertPrivateSecurityHeaders(crossTenant, "extract cross-tenant");
		assert.deepEqual(extractCalls, []);

		// OWNER_A triggers extraction -> 202
		const ok = await graphExtractRoute.POST(
			new Request("http://localhost/api/graph/coverage/extract", {
				method: "POST",
				headers: { "Content-Type": "application/json", [OWNER_HEADER]: OWNER_A },
				body: JSON.stringify({ chatId: chatA.id }),
			}),
		);
		assert.equal(ok.status, 202);
		assertPrivateSecurityHeaders(ok, "extract owner A 202");
		assert.deepEqual(await ok.json(), { started: true });
		assert.deepEqual(extractCalls, [chatA.id]);
	});

	it("GET /api/graph, /costs, /status, /render-settings, /sources and POST /import return private no-store + nosniff headers", async () => {
		const gRes = await graphRoute.GET(new Request("http://localhost/api/graph"));
		assert.equal(gRes.status, 200);
		assertPrivateSecurityHeaders(gRes, "GET /api/graph");

		const costsRes = await graphCostsRoute.GET(new Request("http://localhost/api/graph/costs"));
		assert.equal(costsRes.status, 200);
		assertPrivateSecurityHeaders(costsRes, "GET /api/graph/costs");

		const statusRes = await graphStatusRoute.GET(new Request("http://localhost/api/graph/status"));
		assert.equal(statusRes.status, 200);
		assertPrivateSecurityHeaders(statusRes, "GET /api/graph/status");

		const rsRes = await graphRenderSettingsRoute.GET(new Request("http://localhost/api/graph/render-settings"));
		assert.equal(rsRes.status, 200);
		assertPrivateSecurityHeaders(rsRes, "GET /api/graph/render-settings");

		const srcRes = await graphSourcesRoute.GET(new Request("http://localhost/api/graph/sources"));
		assert.equal(srcRes.status, 200);
		assertPrivateSecurityHeaders(srcRes, "GET /api/graph/sources");

		const impBad = await graphImportRoute.POST(
			new Request("http://localhost/api/graph/import", { method: "POST", body: new FormData() }),
		);
		assert.equal(impBad.status, 400);
		assertPrivateSecurityHeaders(impBad, "POST /api/graph/import 400");

		extraction.importNotes = async () => ({ nodes: 0, chains: 0 });
		const form = new FormData();
		form.append("files", new File(["# Hello"], "hello.md"));
		const impOk = await graphImportRoute.POST(
			new Request("http://localhost/api/graph/import", { method: "POST", body: form }),
		);
		assert.equal(impOk.status, 200);
		assertPrivateSecurityHeaders(impOk, "POST /api/graph/import 200");
	});

	it("DELETE /api/graph/nodes/[id] validates node id (empty/NUL/control/slash/oversized) and isolates tenants", async () => {
		const badNodeIds = [
			"",
			"   ",
			".",
			"..",
			"n_bad\0id",
			"n_bad\nid",
			"n_bad\x1fid",
			"a/b",
			"a\\b",
			"n_" + "x".repeat(255),
		];
		for (const badId of badNodeIds) {
			const res = await graphNodeRoute.DELETE(
				new Request("http://localhost/api/graph/nodes/x", { method: "DELETE" }),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(res.status, 400, `nodeId=${JSON.stringify(badId)}`);
			assertPrivateSecurityHeaders(res, `DELETE node invalid ${JSON.stringify(badId)}`);
		}

		// Owner isolation
		enableHosted();
		await runAsOwner(OWNER_A, () =>
			stores.graphStore.appendNode({
				id: "n_alice_only",
				name: "Alice Node",
				statement: "Owned by Alice",
				aliases: [],
				createdAt: new Date().toISOString(),
				provenance: [],
			}),
		);

		const bobDelete = await graphNodeRoute.DELETE(
			new Request("http://localhost/api/graph/nodes/n_alice_only", {
				method: "DELETE",
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
			{ params: Promise.resolve({ id: "n_alice_only" }) },
		);
		assert.equal(bobDelete.status, 404);
		assertPrivateSecurityHeaders(bobDelete, "DELETE node cross-tenant");
		assert.equal((await runAsOwner(OWNER_A, () => stores.graphStore.readNodes())).length, 1);

		const aliceDelete = await graphNodeRoute.DELETE(
			new Request("http://localhost/api/graph/nodes/n_alice_only", {
				method: "DELETE",
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: "n_alice_only" }) },
		);
		assert.equal(aliceDelete.status, 200);
		assertPrivateSecurityHeaders(aliceDelete, "DELETE node owner A");
		assert.equal((await runAsOwner(OWNER_A, () => stores.graphStore.readNodes())).length, 0);
	});

	it("PUT /api/graph/positions, PUT /api/graph/render-settings, and POST/DELETE /api/graph/sources reject non-object JSON bodies with 400", async () => {
		// Seed custom render settings first to verify rejected non-object PUTs never clobber disk
		const seedSettings = await graphRenderSettingsRoute.PUT(
			new Request("http://localhost/api/graph/render-settings", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sizeUnits: "world", nodeSize: 6 }),
			}),
		);
		assert.equal(seedSettings.status, 200);
		assertPrivateSecurityHeaders(seedSettings, "PUT render-settings seed");

		for (const raw of BAD_JSON_RAW_BODIES) {
			const posRes = await graphPositionsRoute.PUT(
				new Request("http://localhost/api/graph/positions", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(posRes.status, 400, `positions body=${raw}`);
			assertPrivateSecurityHeaders(posRes, `positions body=${raw}`);

			const rsRes = await graphRenderSettingsRoute.PUT(
				new Request("http://localhost/api/graph/render-settings", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(rsRes.status, 400, `render-settings body=${raw}`);
			assertPrivateSecurityHeaders(rsRes, `render-settings body=${raw}`);

			const srcPost = await graphSourcesRoute.POST(
				new Request("http://localhost/api/graph/sources", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(srcPost.status, 400, `sources POST body=${raw}`);
			assertPrivateSecurityHeaders(srcPost, `sources POST body=${raw}`);

			const srcDel = await graphSourcesRoute.DELETE(
				new Request("http://localhost/api/graph/sources", {
					method: "DELETE",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(srcDel.status, 400, `sources DELETE body=${raw}`);
			assertPrivateSecurityHeaders(srcDel, `sources DELETE body=${raw}`);
		}

		// Verify render settings stayed intact after bad PUTs
		const afterSettings = await graphRenderSettingsRoute.GET(
			new Request("http://localhost/api/graph/render-settings"),
		);
		assert.equal(((await afterSettings.json()) as { nodeSize?: number })?.nodeSize, 6);

		// Valid positions PUT returns 200 + headers
		const okPos = await graphPositionsRoute.PUT(
			new Request("http://localhost/api/graph/positions", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
		);
		assert.equal(okPos.status, 200);
		assertPrivateSecurityHeaders(okPos, "PUT positions 200");
	});
});

// ─── 3. Activity & Jobs routes hardening ──────────────────────────────────────

describe("Activity and Jobs routes hardening (/api/activity, /api/activity/abort, /api/jobs)", () => {
	beforeEach(() => {
		disableHosted();
	});

	it("GET /api/activity returns private no-store + nosniff", async () => {
		const res = await activityRoute.GET(new Request("http://localhost/api/activity"));
		assert.equal(res.status, 200);
		assertPrivateSecurityHeaders(res, "GET /api/activity");
	});

	it("POST /api/activity/abort rejects malformed/non-object bodies and ids > 256 chars with 400 and security headers", async () => {
		for (const raw of BAD_JSON_RAW_BODIES) {
			const res = await activityAbortRoute.POST(
				new Request("http://localhost/api/activity/abort", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
			);
			assert.equal(res.status, 400, `abort body=${raw}`);
			assertPrivateSecurityHeaders(res, `abort body=${raw}`);
		}

		const badIds = ["", "../bad", "bad/id", "bad\0id", "has space", "a".repeat(257)];
		for (const id of badIds) {
			const res = await activityAbortRoute.POST(
				new Request("http://localhost/api/activity/abort", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ kind: "job", id }),
				}),
			);
			assert.equal(res.status, 400, `abort id len=${id.length}`);
			assertPrivateSecurityHeaders(res, `abort bad id`);
		}

		// Boundary length 256 passes validation and returns 404 (unknown job) with headers
		const maxLenRes = await activityAbortRoute.POST(
			new Request("http://localhost/api/activity/abort", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ kind: "job", id: "a".repeat(256) }),
			}),
		);
		assert.equal(maxLenRes.status, 404);
		assertPrivateSecurityHeaders(maxLenRes, "abort 256-char id 404");

		// Turn not running -> 409 with headers; extraction idempotent -> 200 with headers
		const turnRes = await activityAbortRoute.POST(
			new Request("http://localhost/api/activity/abort", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ kind: "turn", id: "chat_idle" }),
			}),
		);
		assert.equal(turnRes.status, 409);
		assertPrivateSecurityHeaders(turnRes, "abort idle turn 409");

		const extRes = await activityAbortRoute.POST(
			new Request("http://localhost/api/activity/abort", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ kind: "extraction", id: "chat_idle" }),
			}),
		);
		assert.equal(extRes.status, 200);
		assertPrivateSecurityHeaders(extRes, "abort extraction 200");
	});

	it("GET /api/jobs validates chatId format/length (<= 128), sets security headers, and enforces owner isolation", async () => {
		const missing = await jobsRoute.GET(new Request("http://localhost/api/jobs"));
		assert.equal(missing.status, 400);
		assertPrivateSecurityHeaders(missing, "jobs missing chatId");

		for (const badId of ["../evil", "chat.json", "bad id", "a".repeat(129)]) {
			const res = await jobsRoute.GET(
				new Request(`http://localhost/api/jobs?chatId=${encodeURIComponent(badId)}`),
			);
			assert.equal(res.status, 400, `jobs bad chatId=${badId.slice(0, 30)}`);
			assertPrivateSecurityHeaders(res, "jobs bad chatId");
		}

		// Boundary length 128 succeeds
		const boundary = await jobsRoute.GET(
			new Request(`http://localhost/api/jobs?chatId=${"c".repeat(128)}`),
		);
		assert.equal(boundary.status, 200);
		assertPrivateSecurityHeaders(boundary, "jobs 128-char chatId");

		// Hosted-mode tenant isolation
		enableHosted();
		const chatA = await runAsOwner(OWNER_A, () => stores.chatStore.createChat("Alice jobs chat"));
		await runAsOwner(OWNER_A, () =>
			stores.jobStore.createJob({ kind: "research", chatId: chatA.id, toolCallId: "tc_1" }),
		);

		const aliceJobs = await jobsRoute.GET(
			new Request(`http://localhost/api/jobs?chatId=${chatA.id}`, {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
		);
		assert.equal(aliceJobs.status, 200);
		assertPrivateSecurityHeaders(aliceJobs, "jobs owner A");
		assert.equal(((await aliceJobs.json()) as { jobs: unknown[] }).jobs.length, 1);

		const bobJobs = await jobsRoute.GET(
			new Request(`http://localhost/api/jobs?chatId=${chatA.id}`, {
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
		);
		assert.equal(bobJobs.status, 200);
		assertPrivateSecurityHeaders(bobJobs, "jobs owner B");
		assert.equal(((await bobJobs.json()) as { jobs: unknown[] }).jobs.length, 0);
	});
});

// ─── 4. Chat mutation routes hardening ────────────────────────────────────────

describe("Chat mutation routes hardening (steer, dismiss, settings, artifact-ui)", () => {
	beforeEach(() => {
		disableHosted();
	});

	it("rejects invalid chat [id] formats with 400 and security headers across steer, dismiss, settings, and artifact-ui", async () => {
		for (const badId of INVALID_CHAT_IDS) {
			const steerRes = await chatSteerRoute.POST(
				new Request("http://localhost/api/chats/x/steer", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ input: { type: "steer", id: "s1", text: "hi" } }),
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(steerRes.status, 400, `steer badId=${badId}`);
			assertPrivateSecurityHeaders(steerRes, `steer badId=${badId}`);

			const dismissRes = await chatDismissRoute.POST(
				new Request("http://localhost/api/chats/x/dismiss", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ input: { type: "dismiss-problem", problemCallId: "p1" } }),
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(dismissRes.status, 400, `dismiss badId=${badId}`);
			assertPrivateSecurityHeaders(dismissRes, `dismiss badId=${badId}`);

			const settingsRes = await chatSettingsRoute.PUT(
				new Request("http://localhost/api/chats/x/settings", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({}),
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(settingsRes.status, 400, `settings badId=${badId}`);
			assertPrivateSecurityHeaders(settingsRes, `settings badId=${badId}`);

			const artRes = await chatArtifactUiRoute.POST(
				new Request("http://localhost/api/chats/x/artifact-ui", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ input: { messageId: "m1", inverted: true } }),
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(artRes.status, 400, `artifact-ui badId=${badId}`);
			assertPrivateSecurityHeaders(artRes, `artifact-ui badId=${badId}`);
		}
	});

	it("rejects malformed, null, primitive, and array JSON bodies with 400 (never 500) across all 4 chat mutation routes", async () => {
		const chat = await stores.chatStore.createChat("Mutation guards");
		const steer = buildSubagentSteer(
			{ id: "j_wave4", kind: "demo", toolCallId: "c_wave4" },
			{ title: "Demo", html: "<p>ok</p>", tested: true },
		);
		await stores.chatStore.saveMessages(chat.id, [steer as never]);

		for (const raw of BAD_JSON_RAW_BODIES) {
			const steerRes = await chatSteerRoute.POST(
				new Request(`http://localhost/api/chats/${chat.id}/steer`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			assert.equal(steerRes.status, 400, `steer body=${raw}`);
			assertPrivateSecurityHeaders(steerRes, `steer body=${raw}`);

			const dismissRes = await chatDismissRoute.POST(
				new Request(`http://localhost/api/chats/${chat.id}/dismiss`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			assert.equal(dismissRes.status, 400, `dismiss body=${raw}`);
			assertPrivateSecurityHeaders(dismissRes, `dismiss body=${raw}`);

			const settingsRes = await chatSettingsRoute.PUT(
				new Request(`http://localhost/api/chats/${chat.id}/settings`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			assert.equal(settingsRes.status, 400, `settings body=${raw}`);
			assertPrivateSecurityHeaders(settingsRes, `settings body=${raw}`);

			const artRes = await chatArtifactUiRoute.POST(
				new Request(`http://localhost/api/chats/${chat.id}/artifact-ui`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			assert.equal(artRes.status, 400, `artifact-ui body=${raw}`);
			assertPrivateSecurityHeaders(artRes, `artifact-ui body=${raw}`);
		}

		// artifact-ui specifically rejects Array.isArray(input) and empty/whitespace messageId
		const badArtifactInputs = [
			{ input: [] },
			{ input: null },
			{ input: "str" },
			{ input: { messageId: "", inverted: true } },
			{ input: { messageId: "   ", inverted: false } },
		];
		for (const payload of badArtifactInputs) {
			const res = await chatArtifactUiRoute.POST(
				new Request(`http://localhost/api/chats/${chat.id}/artifact-ui`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload),
				}),
				{ params: Promise.resolve({ id: chat.id }) },
			);
			assert.equal(res.status, 400, JSON.stringify(payload));
			assertPrivateSecurityHeaders(res, `artifact-ui ${JSON.stringify(payload)}`);
		}

		// Happy paths carry private, no-store + nosniff
		const okArt = await chatArtifactUiRoute.POST(
			new Request(`http://localhost/api/chats/${chat.id}/artifact-ui`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ input: { messageId: steer.id, inverted: true } }),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(okArt.status, 200);
		assertPrivateSecurityHeaders(okArt, "artifact-ui 200");

		const okSettings = await chatSettingsRoute.PUT(
			new Request(`http://localhost/api/chats/${chat.id}/settings`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(okSettings.status, 200);
		assertPrivateSecurityHeaders(okSettings, "settings 200");
	});

	it("enforces ownerScoped tenant isolation across steer, dismiss, settings, and artifact-ui in hosted mode", async () => {
		enableHosted();
		const steer = buildSubagentSteer(
			{ id: "j_tenant", kind: "demo", toolCallId: "c_tenant" },
			{ title: "Private Demo", html: "<p>secret</p>", tested: true },
		);
		const chatA = await runAsOwner(OWNER_A, async () => {
			const created = await stores.chatStore.createChat("Alice private chat");
			await stores.chatStore.saveMessages(created.id, [steer as never]);
			return created;
		});

		const bobHeaders = { "Content-Type": "application/json", [OWNER_HEADER]: OWNER_B };

		const bobSteer = await chatSteerRoute.POST(
			new Request(`http://localhost/api/chats/${chatA.id}/steer`, {
				method: "POST",
				headers: bobHeaders,
				body: JSON.stringify({ input: { type: "steer", id: "s1", text: "hijack" } }),
			}),
			{ params: Promise.resolve({ id: chatA.id }) },
		);
		assert.equal(bobSteer.status, 404);
		assertPrivateSecurityHeaders(bobSteer, "steer cross-tenant");

		const bobDismiss = await chatDismissRoute.POST(
			new Request(`http://localhost/api/chats/${chatA.id}/dismiss`, {
				method: "POST",
				headers: bobHeaders,
				body: JSON.stringify({ input: { type: "dismiss-problem", problemCallId: "p1" } }),
			}),
			{ params: Promise.resolve({ id: chatA.id }) },
		);
		assert.equal(bobDismiss.status, 404);
		assertPrivateSecurityHeaders(bobDismiss, "dismiss cross-tenant");

		const bobSettings = await chatSettingsRoute.PUT(
			new Request(`http://localhost/api/chats/${chatA.id}/settings`, {
				method: "PUT",
				headers: bobHeaders,
				body: JSON.stringify({}),
			}),
			{ params: Promise.resolve({ id: chatA.id }) },
		);
		assert.equal(bobSettings.status, 404);
		assertPrivateSecurityHeaders(bobSettings, "settings cross-tenant");

		const bobArtifact = await chatArtifactUiRoute.POST(
			new Request(`http://localhost/api/chats/${chatA.id}/artifact-ui`, {
				method: "POST",
				headers: bobHeaders,
				body: JSON.stringify({ input: { messageId: steer.id, inverted: true } }),
			}),
			{ params: Promise.resolve({ id: chatA.id }) },
		);
		assert.equal(bobArtifact.status, 404);
		assertPrivateSecurityHeaders(bobArtifact, "artifact-ui cross-tenant");

		// Owner A's demo steer remains untouched
		const aliceChat = await runAsOwner(OWNER_A, () => stores.chatStore.getChat(chatA.id));
		const savedDetails = (aliceChat?.messages[0] as { details?: { ui?: { inverted?: boolean } } } | undefined)?.details;
		assert.equal(savedDetails?.ui?.inverted, undefined);
	});
});
