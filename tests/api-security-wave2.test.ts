/**
 * Wave 2 API security & validation hardening tests:
 *   1. proxy.ts: APP_ORIGIN-aware redirects behind reverse proxies (never
 *      leaking internal localhost:8300), safe fallback on unset/malformed
 *      APP_ORIGIN, no-store on auth redirects, and clean /auth/callback vs.
 *      /api/* routing after removing unreachable dead code.
 *   2. Binary & export routes (GET /api/blobs/[id],
 *      GET /api/chats/[id]/images/[snapshotId], GET /api/chats/[id]/markdown):
 *      ownerScoped isolation, X-Content-Type-Options: nosniff,
 *      Cache-Control: private, no-store (preserving immutable private raw
 *      snapshot caching), safe MIME allowlisting against stored XSS, and
 *      safe Content-Disposition filename sanitization.
 *   3. Chat CRUD routes (GET/POST /api/chats, GET/PUT/DELETE /api/chats/[id]):
 *      malformed JSON and non-object body handling, invalid chat IDs,
 *      title/kind/null-byte/length validation returning clean 400s instead of
 *      500s, TOCTOU 404 on concurrent rename/delete, and cross-tenant isolation.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import type { BlobObject, BlobStore } from "../src/core/ports.ts";

// Isolate LH_DATA_DIR before any config-loading import.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-api-security-wave2-"));
const prevDataDir = process.env.LH_DATA_DIR;
process.env.LH_DATA_DIR = tmpRoot;

const { NextRequest } = await import("next/server");
const { proxy } = await import("../proxy.ts");
const { GET: getBlob } = await import("../app/api/blobs/[id]/route.ts");
const { GET: getSnapshot } = await import("../app/api/chats/[id]/images/[snapshotId]/route.ts");
const { GET: getMarkdown } = await import("../app/api/chats/[id]/markdown/route.ts");
const { GET: listChatsRoute, POST: createChatRoute } = await import("../app/api/chats/route.ts");
const {
	GET: getChatRoute,
	PUT: renameChatRoute,
	DELETE: deleteChatRoute,
} = await import("../app/api/chats/[id]/route.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { setAuthSessionResolver } = await import("../src/server/auth.ts");
const { OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { configureStores, stores } = await import("../src/server/stores.ts");
const { chatStore } = await import("../src/store/chats.ts");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SPOOF_OWNER = "0f0e0d0c-0b0a-4908-8706-050403020100";

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"APP_ORIGIN",
	"HOSTED_PILOT_EMAIL",
	"ADMIN_EMAIL",
	"STORAGE_BACKEND",
	"S3_ENDPOINT",
	"S3_BUCKET",
	"S3_ACCESS_KEY_ID",
	"S3_SECRET_ACCESS_KEY",
	"S3_REGION",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function enableHosted(admitted: string[], extra: Record<string, string | undefined> = {}): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused-wave2-test";
	process.env.BETTER_AUTH_SECRET = "wave2-test-secret-at-least-32-chars";
	process.env.STORAGE_BACKEND = "fs";
	delete process.env.APP_ORIGIN;
	delete process.env.HOSTED_PILOT_EMAIL;
	delete process.env.ADMIN_EMAIL;
	for (const [k, v] of Object.entries(extra)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	fs.writeFileSync(
		path.join(tmpRoot, "admissions.json"),
		JSON.stringify({ version: 1, emails: admitted }),
	);
}

function disableHosted(): void {
	delete process.env.HOSTED_MODE;
	delete process.env.APP_ORIGIN;
	delete process.env.DATABASE_URL;
	delete process.env.STORAGE_BACKEND;
}

after(() => {
	setAuthSessionResolver(undefined);
	restoreEnv();
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. proxy.ts redirect origin & dead-code hardening ────────────────────────

describe("proxy.ts APP_ORIGIN redirect hardening and routing", () => {
	let sessionUser: { id: string; email: string } | null = null;

	beforeEach(() => {
		sessionUser = null;
		fs.rmSync(path.join(tmpRoot, "admissions.json"), { force: true });
		enableHosted(["invited@example.test"]);
		setAuthSessionResolver(async () => sessionUser);
	});

	afterEach(() => {
		setAuthSessionResolver(undefined);
		restoreEnv();
	});

	it("uses APP_ORIGIN for /auth/login and /auth/denied redirects behind a reverse proxy", async () => {
		process.env.APP_ORIGIN = "https://learn.upsolve.study";

		// Signed-out visitor hitting internal listener localhost:8300 -> never leaks localhost:8300
		const loginRes = await proxy(new NextRequest("http://localhost:8300/chat/abc?tab=notes"));
		assert.equal(loginRes.status, 307);
		assert.equal(
			loginRes.headers.get("location"),
			"https://learn.upsolve.study/auth/login?next=%2Fchat%2Fabc%3Ftab%3Dnotes",
		);
		assert.equal(loginRes.headers.get("cache-control"), "no-store");

		// Signed-out root path omits redundant ?next=/
		const rootRes = await proxy(new NextRequest("http://localhost:8300/"));
		assert.equal(rootRes.status, 307);
		assert.equal(rootRes.headers.get("location"), "https://learn.upsolve.study/auth/login");
		assert.equal(rootRes.headers.get("cache-control"), "no-store");

		// Signed-in unadmitted user redirects to APP_ORIGIN/auth/denied
		sessionUser = { id: OWNER_A, email: "stranger@example.test" };
		const deniedRes = await proxy(new NextRequest("http://localhost:8300/admin"));
		assert.equal(deniedRes.status, 307);
		assert.equal(deniedRes.headers.get("location"), "https://learn.upsolve.study/auth/denied");
		assert.equal(deniedRes.headers.get("cache-control"), "no-store");
	});

	it("normalizes trailing slashes/paths on APP_ORIGIN and falls back safely when unset or invalid", async () => {
		process.env.APP_ORIGIN = "  https://learn.upsolve.study/subpath/  ";
		const trimmed = await proxy(new NextRequest("http://localhost:8300/graph"));
		assert.equal(trimmed.status, 307);
		assert.equal(trimmed.headers.get("location"), "https://learn.upsolve.study/auth/login?next=%2Fgraph");

		// Malformed or non-http(s) APP_ORIGIN falls back to request.url without throwing
		for (const badOrigin of ["not-a-url", "javascript:alert(1)", "ftp://example.com", "   "]) {
			process.env.APP_ORIGIN = badOrigin;
			const res = await proxy(new NextRequest("http://localhost:8300/settings"));
			assert.equal(res.status, 307, badOrigin);
			assert.equal(res.headers.get("location"), "http://localhost:8300/auth/login?next=%2Fsettings", badOrigin);
		}

		// Unset APP_ORIGIN preserves request.url
		delete process.env.APP_ORIGIN;
		sessionUser = { id: OWNER_A, email: "stranger@example.test" };
		const localDenied = await proxy(new NextRequest("http://localhost/"));
		assert.equal(localDenied.status, 307);
		assert.equal(localDenied.headers.get("location"), "http://localhost/auth/denied");
	});

	it("keeps /auth/callback public with spoofed headers stripped while gating /api/*", async () => {
		const cb = await proxy(new NextRequest("http://localhost:8300/auth/callback?next=%2Fchat%2F1", {
			headers: { "x-lh-owner": SPOOF_OWNER, "x-lh-operator": "1" },
		}));
		assert.equal(cb.status, 200);
		assert.equal(cb.headers.get("x-middleware-next"), "1");
		assert.equal(cb.headers.get("x-middleware-request-x-lh-owner"), null);
		assert.equal(cb.headers.get("x-middleware-request-x-lh-operator"), null);

		const apiDenied = await proxy(new NextRequest("http://localhost:8300/api/chats"));
		assert.equal(apiDenied.status, 401);
		assert.equal(apiDenied.headers.get("cache-control"), "no-store");
	});
});

// ─── 2. Binary & export route security hardening ──────────────────────────────

describe("GET /api/blobs/[id] security hardening", () => {
	const blobs = new Map<string, BlobObject>();
	const dbRows = new Map<string, string>(); // `${owner}:${id}` -> blob_key
	let queryCount = 0;
	let restoreStores: (() => void) | undefined;
	let prevPool: Pool | undefined;
	let prevPoolUrl: string | undefined;

	const memoryBlobStore: BlobStore = {
		async put(key, body, contentType) {
			blobs.set(key, { body: new Uint8Array(body), contentType, contentLength: body.byteLength });
		},
		async get(key) {
			return blobs.get(key) ?? null;
		},
		async head(key) {
			const hit = blobs.get(key);
			return hit ? { contentType: hit.contentType, contentLength: hit.contentLength } : null;
		},
		async delete(key) {
			blobs.delete(key);
		},
	};

	beforeEach(() => {
		blobs.clear();
		dbRows.clear();
		queryCount = 0;
		enableHosted(["alice@example.test", "bob@example.test"], {
			DATABASE_URL: "postgresql://wave2-blob-mock",
			STORAGE_BACKEND: "postgres",
			S3_ENDPOINT: "http://localhost:9000",
			S3_BUCKET: "learn",
			S3_ACCESS_KEY_ID: "key",
			S3_SECRET_ACCESS_KEY: "secret",
		});
		prevPool = globalThis.__lhPgPool;
		prevPoolUrl = globalThis.__lhPgPoolUrl;
		globalThis.__lhPgPoolUrl = "postgresql://wave2-blob-mock";
		globalThis.__lhPgPool = {
			async query(_sql: string, params: unknown[] = []) {
				queryCount++;
				const [owner, id] = params as [string, string];
				const blobKey = dbRows.get(`${owner}:${id}`);
				return { rows: blobKey ? [{ blob_key: blobKey }] : [] };
			},
		} as unknown as Pool;
		restoreStores = configureStores({ blobStore: memoryBlobStore });
	});

	afterEach(() => {
		restoreStores?.();
		restoreStores = undefined;
		globalThis.__lhPgPool = prevPool;
		globalThis.__lhPgPoolUrl = prevPoolUrl;
		restoreEnv();
	});

	it("rejects non-UUID blob IDs with 404 and security headers before querying storage", async () => {
		for (const badId of ["", "not-a-uuid", "../secret", "1234", `${OWNER_A}/extra`, `${OWNER_A}\n`]) {
			const res = await getBlob(
				new Request(`http://localhost/api/blobs/${encodeURIComponent(badId)}`, {
					headers: { [OWNER_HEADER]: OWNER_A },
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(res.status, 404, badId);
			assert.equal(res.headers.get("cache-control"), "private, no-store", badId);
			assert.equal(res.headers.get("x-content-type-options"), "nosniff", badId);
		}
		assert.equal(queryCount, 0, "invalid UUIDs must never reach the database");
	});

	it("enforces ownerScoped isolation and serves safe attachment headers for valid blobs", async () => {
		const blobId = randomUUID();
		const pdfBytes = new TextEncoder().encode("%PDF-1.7\n%%EOF\n");
		const key = `${OWNER_A}/uploads/${blobId}.pdf`;
		dbRows.set(`${OWNER_A}:${blobId}`, key);
		await memoryBlobStore.put(key, pdfBytes, "application/pdf");

		// Owner A receives exact bytes with attachment Content-Disposition, nosniff, and private no-store
		const ok = await getBlob(
			new Request(`http://localhost/api/blobs/${blobId}`, { headers: { [OWNER_HEADER]: OWNER_A } }),
			{ params: Promise.resolve({ id: blobId }) },
		);
		assert.equal(ok.status, 200);
		assert.equal(ok.headers.get("content-type"), "application/pdf");
		assert.equal(ok.headers.get("content-length"), String(pdfBytes.byteLength));
		assert.equal(ok.headers.get("content-disposition"), `attachment; filename="${blobId.toLowerCase()}.pdf"`);
		assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
		assert.equal(ok.headers.get("cache-control"), "private, no-store");
		assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), pdfBytes);

		// Owner B and missing/invalid owner headers cannot read Owner A's blob
		for (const owner of [OWNER_B, undefined, "not-a-uuid"]) {
			const headers: Record<string, string> = owner ? { [OWNER_HEADER]: owner } : {};
			const denied = await getBlob(
				new Request(`http://localhost/api/blobs/${blobId}`, { headers }),
				{ params: Promise.resolve({ id: blobId }) },
			);
			assert.equal(denied.status, 404, String(owner));
			assert.equal(denied.headers.get("cache-control"), "private, no-store");
			assert.equal(denied.headers.get("x-content-type-options"), "nosniff");
		}
	});

	it("downgrades active/XSS or malformed Content-Type values to application/octet-stream", async () => {
		const dangerousTypes = [
			"text/html",
			"text/html; charset=utf-8",
			"image/svg+xml",
			"application/xhtml+xml",
			"text/javascript",
			"application/xml",
			"image/png\r\nX-Injected: 1",
		];
		const payload = new TextEncoder().encode("<script>alert(1)</script>");
		for (const contentType of dangerousTypes) {
			const blobId = randomUUID();
			const key = `${OWNER_A}/uploads/${blobId}.bin`;
			dbRows.set(`${OWNER_A}:${blobId}`, key);
			blobs.set(key, { body: payload, contentType, contentLength: payload.byteLength });

			const res = await getBlob(
				new Request(`http://localhost/api/blobs/${blobId}`, { headers: { [OWNER_HEADER]: OWNER_A } }),
				{ params: Promise.resolve({ id: blobId }) },
			);
			assert.equal(res.status, 200, contentType);
			assert.equal(res.headers.get("content-type"), "application/octet-stream", contentType);
			assert.equal(res.headers.get("content-disposition"), `attachment; filename="${blobId.toLowerCase()}.bin"`, contentType);
			assert.equal(res.headers.get("x-content-type-options"), "nosniff", contentType);
			assert.equal(res.headers.get("cache-control"), "private, no-store", contentType);
			assert.equal(res.headers.get("x-injected"), null, contentType);
		}
	});
});

describe("GET /api/chats/[id]/images/[snapshotId] and GET /api/chats/[id]/markdown hardening", () => {
	beforeEach(() => {
		enableHosted(["alice@example.test", "bob@example.test"]);
	});

	afterEach(() => {
		restoreEnv();
	});

	it("enforces owner isolation, nosniff, private caching, and safe MIME/disposition on image snapshots", async () => {
		const bytes = Buffer.from("snapshot-png-bytes");
		const snapshotId = createHash("sha256").update(bytes).digest("hex");
		const chat = await runAsOwner(OWNER_A, async () => {
			const created = await chatStore.createChat("Owner A snapshot session");
			await chatStore.saveImageSnapshot(created.id, snapshotId, {
				mimeType: "image/png",
				data: bytes.toString("base64"),
				width: 10,
				height: 10,
			});
			return created;
		});

		// Owner A JSON response carries private, no-store and nosniff
		const jsonRes = await getSnapshot(
			new Request(`http://localhost/api/chats/${chat.id}/images/${snapshotId}`, {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: chat.id, snapshotId }) },
		);
		assert.equal(jsonRes.status, 200);
		assert.equal(jsonRes.headers.get("cache-control"), "private, no-store");
		assert.equal(jsonRes.headers.get("x-content-type-options"), "nosniff");

		// Owner A raw response carries inline sanitized filename, exact Content-Length, nosniff, and private immutable caching
		const rawRes = await getSnapshot(
			new Request(`http://localhost/api/chats/${chat.id}/images/${snapshotId}?format=raw`, {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: chat.id, snapshotId }) },
		);
		assert.equal(rawRes.status, 200);
		assert.equal(rawRes.headers.get("content-type"), "image/png");
		assert.equal(rawRes.headers.get("content-length"), String(bytes.byteLength));
		assert.equal(rawRes.headers.get("content-disposition"), `inline; filename="${snapshotId}.png"`);
		assert.equal(rawRes.headers.get("x-content-type-options"), "nosniff");
		assert.equal(rawRes.headers.get("cache-control"), "private, max-age=31536000, immutable");
		assert.deepEqual(new Uint8Array(await rawRes.arrayBuffer()), new Uint8Array(bytes));

		// Owner B cannot read Owner A's snapshot
		const crossTenant = await getSnapshot(
			new Request(`http://localhost/api/chats/${chat.id}/images/${snapshotId}?format=raw`, {
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
			{ params: Promise.resolve({ id: chat.id, snapshotId }) },
		);
		assert.equal(crossTenant.status, 404);
		assert.equal(crossTenant.headers.get("cache-control"), "private, no-store");
		assert.equal(crossTenant.headers.get("x-content-type-options"), "nosniff");

		// Invalid chat id or snapshot id returns 404 with private, no-store + nosniff
		for (const [badChatId, badSnapId] of [
			["../secret", snapshotId],
			["bad.chat", snapshotId],
			[chat.id, "../file"],
			[chat.id, "not-a-sha256"],
		] as const) {
			const res = await getSnapshot(
				new Request("http://localhost/api/chats/x/images/y?format=raw", {
					headers: { [OWNER_HEADER]: OWNER_A },
				}),
				{ params: Promise.resolve({ id: badChatId, snapshotId: badSnapId }) },
			);
			assert.equal(res.status, 404, `${badChatId}/${badSnapId}`);
			assert.equal(res.headers.get("cache-control"), "private, no-store");
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		}

		// Tampered non-raster mimeType on disk is downgraded to octet-stream + attachment (never served as SVG/HTML)
		const chatFilePath = path.join(tmpRoot, "hosted", OWNER_A, "chats", `${chat.id}.json`);
		const stored = JSON.parse(fs.readFileSync(chatFilePath, "utf8")) as {
			imageSnapshots: Record<string, { mimeType: string }>;
		};
		stored.imageSnapshots[snapshotId]!.mimeType = "image/svg+xml";
		fs.writeFileSync(chatFilePath, JSON.stringify(stored, null, "\t"));

		const downgraded = await getSnapshot(
			new Request(`http://localhost/api/chats/${chat.id}/images/${snapshotId}?format=raw`, {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: chat.id, snapshotId }) },
		);
		assert.equal(downgraded.status, 200);
		assert.equal(downgraded.headers.get("content-type"), "application/octet-stream");
		assert.equal(downgraded.headers.get("content-disposition"), `attachment; filename="${snapshotId}.bin"`);
		assert.equal(downgraded.headers.get("x-content-type-options"), "nosniff");
	});

	it("enforces owner isolation, nosniff, private no-store, and safe Content-Disposition on markdown exports", async () => {
		const hostileTitle = 'Notes "final"\r\nX-Injected: evil\\..\\..\\secret';
		const chat = await runAsOwner(OWNER_A, async () => {
			const created = await chatStore.createChat(hostileTitle);
			await chatStore.saveMessages(created.id, [
				{ id: "m1", role: "user", content: "Hello", timestamp: 1 } as never,
			]);
			return created;
		});

		const res = await getMarkdown(
			new Request(`http://localhost/api/chats/${chat.id}/markdown`, {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8");
		assert.equal(res.headers.get("x-content-type-options"), "nosniff");
		assert.equal(res.headers.get("cache-control"), "private, no-store");
		assert.equal(res.headers.get("x-injected"), null);

		const disp = res.headers.get("content-disposition") ?? "";
		assert.match(disp, /^attachment; filename="[a-z0-9-]+\.md"$/);
		assert.equal((disp.match(/"/g) ?? []).length, 2, "filename must stay inside single quoted parameter");

		// Very long titles are capped cleanly in Content-Disposition
		const longChat = await runAsOwner(OWNER_A, () => chatStore.createChat("calculus-".repeat(40)));
		const longRes = await getMarkdown(
			new Request(`http://localhost/api/chats/${longChat.id}/markdown`, {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: longChat.id }) },
		);
		assert.equal(longRes.status, 200);
		const longDisp = longRes.headers.get("content-disposition") ?? "";
		const match = /^attachment; filename="([a-z0-9-]+)\.md"$/.exec(longDisp);
		assert.ok(match, `unexpected disposition: ${longDisp}`);
		assert.ok(match[1]!.length <= 100, `slug length ${match[1]!.length} should be <= 100`);

		// Owner B and invalid chat IDs get 404 with private, no-store and nosniff
		const crossTenant = await getMarkdown(
			new Request(`http://localhost/api/chats/${chat.id}/markdown`, {
				headers: { [OWNER_HEADER]: OWNER_B },
			}),
			{ params: Promise.resolve({ id: chat.id }) },
		);
		assert.equal(crossTenant.status, 404);
		assert.equal(crossTenant.headers.get("cache-control"), "private, no-store");
		assert.equal(crossTenant.headers.get("x-content-type-options"), "nosniff");

		const badIdRes = await getMarkdown(
			new Request("http://localhost/api/chats/..%2Fsecret/markdown", {
				headers: { [OWNER_HEADER]: OWNER_A },
			}),
			{ params: Promise.resolve({ id: "../secret" }) },
		);
		assert.equal(badIdRes.status, 404);
		assert.equal(badIdRes.headers.get("cache-control"), "private, no-store");
		assert.equal(badIdRes.headers.get("x-content-type-options"), "nosniff");
	});
});

// ─── 3. Chat CRUD route validation & error-handling hardening ─────────────────

describe("Chat CRUD routes (/api/chats and /api/chats/[id]) validation hardening", () => {
	beforeEach(() => {
		disableHosted();
	});

	afterEach(() => {
		restoreEnv();
	});

	it("POST /api/chats rejects malformed JSON, non-object bodies, and invalid title/kind with 400 (never 500)", async () => {
		const beforeCount = (await chatStore.listChats()).length;

		const badRawBodies = [
			"{not valid json",
			"{title: 'missing quotes'}",
			"null",
			"[]",
			"123",
			'"just a string"',
			"true",
		];
		for (const raw of badRawBodies) {
			const res = await createChatRoute(new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: raw,
			}));
			assert.equal(res.status, 400, `raw=${raw}`);
			assert.equal(res.headers.get("cache-control"), "private, no-store", `raw=${raw}`);
			const data = (await res.json()) as { error?: string };
			assert.ok(typeof data.error === "string" && data.error.length > 0, `raw=${raw}`);
		}

		const badPayloads: Array<[string, Record<string, unknown>]> = [
			["numeric title", { title: 42 }],
			["null title", { title: null }],
			["array title", { title: ["a"] }],
			["object title", { title: { text: "hi" } }],
			["null-byte title", { title: "hello\0world" }],
			["oversized title", { title: "a".repeat(65_537) }],
			["invalid kind string", { title: "ok", kind: "admin" }],
			["empty kind string", { title: "ok", kind: "" }],
			["null kind", { title: "ok", kind: null }],
			["numeric kind", { title: "ok", kind: 1 }],
		];
		for (const [label, payload] of badPayloads) {
			const res = await createChatRoute(new Request("http://localhost/api/chats", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			}));
			assert.equal(res.status, 400, label);
			assert.equal(res.headers.get("cache-control"), "private, no-store", label);
		}

		assert.equal((await chatStore.listChats()).length, beforeCount, "invalid POSTs must create zero records");
	});

	it("POST /api/chats accepts empty body, valid teach/practice kinds, and strips unsafe graphContext pick fields", async () => {
		const emptyRes = await createChatRoute(new Request("http://localhost/api/chats", { method: "POST" }));
		assert.equal(emptyRes.status, 200);
		assert.equal(emptyRes.headers.get("cache-control"), "private, no-store");
		const emptyChat = (await emptyRes.json()) as { id: string; title: string };
		assert.equal(emptyChat.title, "Untitled session");

		const teachRes = await createChatRoute(new Request("http://localhost/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Explicit teach", kind: "teach" }),
		}));
		assert.equal(teachRes.status, 200);
		const teachBody = (await teachRes.json()) as { id: string; title: string };
		const teachRecord = await chatStore.getChat(teachBody.id);
		assert.equal(teachRecord?.kind, undefined, "teach stays absent on record");

		const practiceRes = await createChatRoute(new Request("http://localhost/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: "Practice session",
				kind: "practice",
				graphContext: {
					propositions: [
						{ id: "n_1", name: "Valid", statement: "Clean", extra: "dropped" },
						{ id: "n_bad", name: "Null\0byte", statement: "Filtered out" },
					],
				},
			}),
		}));
		assert.equal(practiceRes.status, 200);
		const practiceBody = (await practiceRes.json()) as { id: string };
		const practiceRecord = await chatStore.getChat(practiceBody.id);
		assert.equal(practiceRecord?.kind, "practice");
		const marker = practiceRecord?.messages[0] as { details?: { propositions?: unknown[] } } | undefined;
		assert.deepEqual(marker?.details?.propositions, [{ id: "n_1", name: "Valid", statement: "Clean" }]);

		const listRes = await listChatsRoute();
		assert.equal(listRes.status, 200);
		assert.equal(listRes.headers.get("cache-control"), "private, no-store");
	});

	it("GET/PUT/DELETE /api/chats/[id] reject invalid chat IDs with 400 and validate PUT bodies cleanly", async () => {
		const invalidIds = ["", "../secret", "chat.json", "foo/bar", "chat with space", "bad\0id", "a".repeat(129)];
		for (const badId of invalidIds) {
			const g = await getChatRoute(new Request("http://localhost/api/chats/x"), {
				params: Promise.resolve({ id: badId }),
			});
			assert.equal(g.status, 400, `GET ${badId}`);
			assert.equal(g.headers.get("cache-control"), "private, no-store");

			const p = await renameChatRoute(
				new Request("http://localhost/api/chats/x", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: "Valid" }),
				}),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(p.status, 400, `PUT ${badId}`);

			const d = await deleteChatRoute(
				new Request("http://localhost/api/chats/x?mode=preserve-graph", { method: "DELETE" }),
				{ params: Promise.resolve({ id: badId }) },
			);
			assert.equal(d.status, 400, `DELETE ${badId}`);
		}

		// Create a valid chat and exercise PUT malformed bodies + valid rename + DELETE
		const created = await chatStore.createChat("Original title");
		const badPutBodies = [
			"{bad json",
			"",
			"null",
			"[]",
			"123",
			'"string"',
			JSON.stringify({}),
			JSON.stringify({ title: null }),
			JSON.stringify({ title: 123 }),
			JSON.stringify({ title: "" }),
			JSON.stringify({ title: "   " }),
			JSON.stringify({ title: "has\0null" }),
			JSON.stringify({ title: "x".repeat(501) }),
		];
		for (const raw of badPutBodies) {
			const res = await renameChatRoute(
				new Request(`http://localhost/api/chats/${created.id}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: raw,
				}),
				{ params: Promise.resolve({ id: created.id }) },
			);
			assert.equal(res.status, 400, `PUT body=${raw.slice(0, 40)}`);
			assert.equal(res.headers.get("cache-control"), "private, no-store");
		}
		assert.equal((await chatStore.getChat(created.id))?.title, "Original title");

		// Unknown valid ID returns 404 on GET/PUT/DELETE
		const missingId = "chat_nonexistent_valid_id";
		assert.equal(
			(await getChatRoute(new Request(`http://localhost/api/chats/${missingId}`), { params: Promise.resolve({ id: missingId }) })).status,
			404,
		);
		assert.equal(
			(await renameChatRoute(
				new Request(`http://localhost/api/chats/${missingId}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: "New Title" }),
				}),
				{ params: Promise.resolve({ id: missingId }) },
			)).status,
			404,
		);
		assert.equal(
			(await deleteChatRoute(
				new Request(`http://localhost/api/chats/${missingId}?mode=preserve-graph`, { method: "DELETE" }),
				{ params: Promise.resolve({ id: missingId }) },
			)).status,
			404,
		);

		// Valid PUT trims and updates title
		const renamed = await renameChatRoute(
			new Request(`http://localhost/api/chats/${created.id}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ title: "  Renamed Cleanly  " }),
			}),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(renamed.status, 200);
		assert.equal(renamed.headers.get("cache-control"), "private, no-store");
		assert.deepEqual(await renamed.json(), { title: "Renamed Cleanly" });

		// Concurrent deletion during rename returns 404 rather than 500
		const restore = configureStores({
			chatStore: {
				...chatStore,
				renameChat: () => {
					throw new Error(`Chat not found: ${created.id}`);
				},
			},
		});
		try {
			const raced = await renameChatRoute(
				new Request(`http://localhost/api/chats/${created.id}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: "Race Title" }),
				}),
				{ params: Promise.resolve({ id: created.id }) },
			);
			assert.equal(raced.status, 404);
		} finally {
			restore();
		}

		// Bad delete mode -> 400; valid delete mode -> 200
		const badDelete = await deleteChatRoute(
			new Request(`http://localhost/api/chats/${created.id}?mode=drop-all`, { method: "DELETE" }),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(badDelete.status, 400);
		assert.equal(((await badDelete.json()) as { code?: string }).code, "bad_mode");

		const deleted = await deleteChatRoute(
			new Request(`http://localhost/api/chats/${created.id}?mode=preserve-graph`, { method: "DELETE" }),
			{ params: Promise.resolve({ id: created.id }) },
		);
		assert.equal(deleted.status, 200);
		assert.equal(await stores.chatStore.getChat(created.id), null);
	});

	it("enforces ownerScoped tenant isolation across Chat CRUD routes in hosted mode", async () => {
		enableHosted(["alice@example.test", "bob@example.test"]);

		const createdRes = await createChatRoute(new Request("http://localhost/api/chats", {
			method: "POST",
			headers: { "Content-Type": "application/json", [OWNER_HEADER]: OWNER_A },
			body: JSON.stringify({ title: "Alice private session" }),
		}));
		assert.equal(createdRes.status, 200);
		const { id } = (await createdRes.json()) as { id: string };

		// Bob cannot GET, PUT, or DELETE Alice's session
		assert.equal(
			(await getChatRoute(
				new Request(`http://localhost/api/chats/${id}`, { headers: { [OWNER_HEADER]: OWNER_B } }),
				{ params: Promise.resolve({ id }) },
			)).status,
			404,
		);
		assert.equal(
			(await renameChatRoute(
				new Request(`http://localhost/api/chats/${id}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", [OWNER_HEADER]: OWNER_B },
					body: JSON.stringify({ title: "Hijacked" }),
				}),
				{ params: Promise.resolve({ id }) },
			)).status,
			404,
		);
		assert.equal(
			(await deleteChatRoute(
				new Request(`http://localhost/api/chats/${id}?mode=preserve-graph`, {
					method: "DELETE",
					headers: { [OWNER_HEADER]: OWNER_B },
				}),
				{ params: Promise.resolve({ id }) },
			)).status,
			404,
		);

		// Alice's session appears in Alice's list and never in Bob's list
		const aliceListRes = await listChatsRoute(
			new Request("http://localhost/api/chats", { headers: { [OWNER_HEADER]: OWNER_A } }),
		);
		assert.equal(aliceListRes.status, 200);
		const aliceChats = ((await aliceListRes.json()) as { chats: Array<{ id: string }> }).chats;
		assert.equal(aliceChats.some((c) => c.id === id), true);

		const bobListRes = await listChatsRoute(
			new Request("http://localhost/api/chats", { headers: { [OWNER_HEADER]: OWNER_B } }),
		);
		assert.equal(bobListRes.status, 200);
		const bobChats = ((await bobListRes.json()) as { chats: Array<{ id: string }> }).chats;
		assert.equal(bobChats.some((c) => c.id === id), false);

		// Alice's session remains intact
		const aliceGet = await getChatRoute(
			new Request(`http://localhost/api/chats/${id}`, { headers: { [OWNER_HEADER]: OWNER_A } }),
			{ params: Promise.resolve({ id }) },
		);
		assert.equal(aliceGet.status, 200);
		assert.equal(((await aliceGet.json()) as { title?: string }).title, "Alice private session");
	});
});
