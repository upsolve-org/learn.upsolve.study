/**
 * Wave 7 persistent uploads & RustFS fallback tests:
 *   1. Permanent retention by default (`attachmentTtlMs`, `resolveUploadedAttachmentPath`,
 *      `readUploadedAttachment`, `purgeExpiredAttachments`, GET/HEAD `/api/attachments/[id]/[filename]`):
 *      learner uploads older than 7 / 30 / 365 days remain readable and are NEVER deleted
 *      on read or daily sweep unless `ATTACHMENT_TTL_DAYS` (or explicit `ttlMs`) is set.
 *   2. Explicit opt-in TTL (`ATTACHMENT_TTL_DAYS` env var and explicit `ttlMs` argument):
 *      honors configured positive retention windows on local disk, Postgres `uploaded_blobs`,
 *      and `stores.blobStore`.
 *   3. 1:1 `uploaded_blobs` archival & automatic RustFS (`stores.blobStore`) fallback /
 *      atomic re-hydration (`archiveUploadedBlob`, `restoreAttachmentFromBlobStore`,
 *      `resolveUploadedAttachmentPath`, `readUploadedAttachment`, GET/HEAD route,
 *      and `resolveUploadPath` agent jail seam), including strict owner isolation,
 *      filename verification, symlink/junction refusal, and fail-closed unscoped hosted mode.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import type { BlobStore } from "../src/core/ports.ts";

const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-persistent-uploads-wave7-")));
const fakeDataDir = path.join(tmpRoot, "data");
const outsideDir = path.join(tmpRoot, "outside");
fs.mkdirSync(fakeDataDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });

const ENV_KEYS = [
	"LH_DATA_DIR",
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_BACKEND",
	"S3_ENDPOINT",
	"S3_BUCKET",
	"S3_ACCESS_KEY_ID",
	"S3_SECRET_ACCESS_KEY",
	"ATTACHMENT_TTL_DAYS",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

process.env.LH_DATA_DIR = fakeDataDir;
delete process.env.HOSTED_MODE;
delete process.env.DATABASE_URL;
delete process.env.BETTER_AUTH_SECRET;
delete process.env.STORAGE_BACKEND;
delete process.env.S3_ENDPOINT;
delete process.env.S3_BUCKET;
delete process.env.S3_ACCESS_KEY_ID;
delete process.env.S3_SECRET_ACCESS_KEY;
delete process.env.ATTACHMENT_TTL_DAYS;

const { ownerPaths } = await import("../config.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const {
	ATTACHMENT_TTL_MS,
	attachmentTtlMs,
	purgeExpiredAttachments,
	readUploadedAttachment,
	resolveUploadedAttachmentPath,
	restoreAttachmentFromBlobStore,
	saveUploadedAttachment,
} = await import("../src/server/attachments.ts");
const { archiveUploadedBlob, deleteUploadedBlob } = await import("../src/server/blobs.ts");
const { configureStores } = await import("../src/server/stores.ts");
const { OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { resolveUploadPath, setUploadPathResolver } = await import("../src/agent/tools/file-access.ts");
const { GET, HEAD } = await import("../app/api/attachments/[id]/[filename]/route.ts");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DAY_MS = 24 * 60 * 60 * 1000;
const MOCK_DB_URL = "postgresql://wave7-persistent-uploads-mock";

interface UploadedBlobRow {
	owner_id: string;
	id: string;
	blob_key: string;
	filename: string;
	mime_type: string;
	size_bytes: number;
	created_at: Date;
}

function createMockBlobBackend() {
	const blobs = new Map<string, { body: Uint8Array; contentType: string }>();
	const rows = new Map<string, UploadedBlobRow>();
	const queries: Array<{ sql: string; params: unknown[] }> = [];
	const deletedKeys: string[] = [];

	const blobStore: BlobStore = {
		async put(key, body, contentType) {
			blobs.set(key, { body: new Uint8Array(body), contentType });
		},
		async get(key) {
			const hit = blobs.get(key);
			return hit ? { body: new Uint8Array(hit.body), contentType: hit.contentType, contentLength: hit.body.byteLength } : null;
		},
		async head(key) {
			const hit = blobs.get(key);
			return hit ? { contentType: hit.contentType, contentLength: hit.body.byteLength } : null;
		},
		async delete(key) {
			deletedKeys.push(key);
			blobs.delete(key);
		},
	};

	const pool = {
		async query(sql: string, params: unknown[] = []) {
			queries.push({ sql, params });
			const normalized = sql.replace(/\s+/g, " ").trim().toUpperCase();
			if (normalized.startsWith("INSERT INTO UPLOADED_BLOBS")) {
				const [owner_id, id, blob_key, filename, mime_type, size_bytes] = params as [
					string,
					string,
					string,
					string,
					string,
					number,
				];
				rows.set(`${owner_id}:${id}`, {
					owner_id,
					id,
					blob_key,
					filename,
					mime_type,
					size_bytes,
					created_at: new Date(),
				});
				return { rows: [], rowCount: 1 };
			}
			if (normalized.startsWith("SELECT") && normalized.includes("FROM UPLOADED_BLOBS")) {
				const [owner_id, id] = params as [string, string];
				const row = rows.get(`${owner_id}:${id}`);
				return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
			}
			if (normalized.startsWith("DELETE FROM UPLOADED_BLOBS") && normalized.includes("CREATED_AT <")) {
				const [owner_id, cutoffIso] = params as [string, string];
				const cutoffMs = Date.parse(cutoffIso);
				const removed: Array<{ id: string; blob_key: string }> = [];
				for (const [k, row] of rows.entries()) {
					if (row.owner_id === owner_id && row.created_at.getTime() < cutoffMs) {
						rows.delete(k);
						removed.push({ id: row.id, blob_key: row.blob_key });
					}
				}
				return { rows: removed, rowCount: removed.length };
			}
			if (normalized.startsWith("DELETE FROM UPLOADED_BLOBS") && normalized.includes("AND ID =")) {
				const [owner_id, id] = params as [string, string];
				const key = `${owner_id}:${id}`;
				const row = rows.get(key);
				if (!row) return { rows: [], rowCount: 0 };
				rows.delete(key);
				return { rows: [{ blob_key: row.blob_key }], rowCount: 1 };
			}
			throw new Error(`Unexpected SQL in wave7 mock pool: ${sql}`);
		},
	} as unknown as Pool;

	return { blobStore, blobs, rows, pool, queries, deletedKeys };
}

function resetTestEnv(): void {
	process.env.LH_DATA_DIR = fakeDataDir;
	delete process.env.HOSTED_MODE;
	delete process.env.DATABASE_URL;
	delete process.env.BETTER_AUTH_SECRET;
	delete process.env.STORAGE_BACKEND;
	delete process.env.S3_ENDPOINT;
	delete process.env.S3_BUCKET;
	delete process.env.S3_ACCESS_KEY_ID;
	delete process.env.S3_SECRET_ACCESS_KEY;
	delete process.env.ATTACHMENT_TTL_DAYS;
}

function enableHostedPostgresS3(): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = MOCK_DB_URL;
	process.env.BETTER_AUTH_SECRET = "wave7-secret-at-least-32-characters-long";
	process.env.STORAGE_BACKEND = "postgres";
	process.env.S3_ENDPOINT = "http://localhost:9000";
	process.env.S3_BUCKET = "learn-wave7";
	process.env.S3_ACCESS_KEY_ID = "wave7-key";
	process.env.S3_SECRET_ACCESS_KEY = "wave7-secret";
}

function attachmentRouteRequest(id: string, filename: string, owner?: string, method: "GET" | "HEAD" = "GET") {
	const headers: Record<string, string> = owner !== undefined ? { [OWNER_HEADER]: owner } : {};
	const req = new Request(`http://localhost/api/attachments/${id}/${encodeURIComponent(filename)}`, {
		method,
		headers,
	});
	const ctx = { params: Promise.resolve({ id, filename: encodeURIComponent(filename) }) };
	return method === "HEAD" ? HEAD(req, ctx) : GET(req, ctx);
}

after(() => {
	setUploadPathResolver(null);
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("attachmentTtlMs env parsing", () => {
	it("returns null by default and on blank/zero/negative/non-numeric values, and parses positive days", () => {
		assert.equal(attachmentTtlMs({}), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: undefined }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "" }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "   " }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "0" }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "-7" }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "NaN" }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "Infinity" }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "7d" }), null);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "abc" }), null);

		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "7" }), 7 * DAY_MS);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "30" }), 30 * DAY_MS);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: " 14 " }), 14 * DAY_MS);
		assert.equal(attachmentTtlMs({ ATTACHMENT_TTL_DAYS: "0.5" }), 0.5 * DAY_MS);
	});
});

describe("permanent retention by default & opt-in TTL expiry", () => {
	afterEach(() => {
		resetTestEnv();
	});

	it("keeps attachments older than 7, 30, and 365 days readable without deleting them on read or sweep", async () => {
		const now = Date.now();
		const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
		const saved = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(
				new File([pdfBytes], "STUDENT MODULE 10 Student Module Reading.pdf", { type: "application/pdf" }),
				now,
			),
		);

		const diskPath = await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath, now));
		assert.ok(diskPath && fs.existsSync(diskPath));

		// Backdate on-disk mtime by 365 days (far past legacy 7-day TTL)
		const yearAgo = new Date(now - 365 * DAY_MS);
		await fsp.utimes(diskPath, yearAgo, yearAgo);
		await fsp.utimes(path.dirname(diskPath), yearAgo, yearAgo);

		// 1. resolveUploadedAttachmentPath keeps the file intact for 30 days and 365 days
		for (const futureNow of [now + 30 * DAY_MS, now + 365 * DAY_MS]) {
			const resolved = await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath, futureNow));
			assert.equal(resolved, diskPath);
			assert.equal(fs.existsSync(diskPath), true, "file must NOT be deleted on read");
		}

		// 2. readUploadedAttachment returns exact PDF bytes without deleting
		const loaded = await runAsOwner(OWNER_A, () => readUploadedAttachment(saved.id, saved.filename, now + 365 * DAY_MS));
		assert.ok(loaded);
		assert.equal(loaded.kind, "pdf");
		assert.equal(loaded.contentType, "application/pdf");
		assert.deepEqual(loaded.bytes, pdfBytes);
		assert.equal(fs.existsSync(diskPath), true);

		// 3. GET and HEAD route handlers serve the aged file and return honest 404 for missing ones
		process.env.HOSTED_MODE = "on";
		process.env.DATABASE_URL = MOCK_DB_URL;
		process.env.BETTER_AUTH_SECRET = "wave7-secret-at-least-32-characters-long";
		process.env.STORAGE_BACKEND = "fs";

		const getRes = await attachmentRouteRequest(saved.id, saved.filename, OWNER_A, "GET");
		assert.equal(getRes.status, 200);
		assert.equal(getRes.headers.get("Content-Type"), "application/pdf");
		assert.equal(getRes.headers.get("Content-Length"), String(pdfBytes.byteLength));
		assert.equal(getRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(getRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), pdfBytes);
		assert.equal(fs.existsSync(diskPath), true);

		const headRes = await attachmentRouteRequest(saved.id, saved.filename, OWNER_A, "HEAD");
		assert.equal(headRes.status, 200);
		assert.equal(headRes.headers.get("Content-Type"), "application/pdf");
		assert.equal(headRes.headers.get("Content-Length"), String(pdfBytes.byteLength));
		assert.equal(headRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(headRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal((await headRes.arrayBuffer()).byteLength, 0);

		const missingGet = await attachmentRouteRequest(randomUUID(), "missing.pdf", OWNER_A, "GET");
		assert.equal(missingGet.status, 404);
		assert.equal(missingGet.headers.get("Cache-Control"), "no-store");
		assert.deepEqual(await missingGet.json(), { error: "Attachment not found." });

		const missingHead = await attachmentRouteRequest(randomUUID(), "missing.pdf", OWNER_A, "HEAD");
		assert.equal(missingHead.status, 404);
		assert.equal(missingHead.headers.get("Cache-Control"), "no-store");
		assert.equal((await missingHead.arrayBuffer()).byteLength, 0);

		// 4. purgeExpiredAttachments is a complete no-op by default
		const removed = await runAsOwner(OWNER_A, () => purgeExpiredAttachments(now + 365 * DAY_MS));
		assert.equal(removed, 0);
		assert.equal(fs.existsSync(diskPath), true);
	});

	it("honors explicit ATTACHMENT_TTL_DAYS env var and explicit ttlMs overrides", async () => {
		const now = Date.now();
		const pdf = new File(["%PDF-1.7\n"], "opt-in-ttl.pdf", { type: "application/pdf" });
		const saved = await runAsOwner(OWNER_A, () => saveUploadedAttachment(pdf, now));
		const diskPath = await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath, now));
		assert.ok(diskPath && fs.existsSync(diskPath));

		// With ATTACHMENT_TTL_DAYS=30: 15 days stays readable; explicit ttlMs=null overrides env and keeps 40 days readable
		process.env.ATTACHMENT_TTL_DAYS = "30";
		assert.equal(
			await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath, now + 15 * DAY_MS)),
			diskPath,
		);
		assert.equal(
			await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath, now + 40 * DAY_MS, null)),
			diskPath,
		);
		assert.equal(await runAsOwner(OWNER_A, () => purgeExpiredAttachments(now + 40 * DAY_MS, null)), 0);
		assert.equal(fs.existsSync(diskPath), true);

		// At 31 days with ATTACHMENT_TTL_DAYS=30: expires and removes local file
		assert.equal(
			await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath, now + 31 * DAY_MS)),
			null,
		);
		assert.equal(fs.existsSync(diskPath), false);

		// With env unset, explicit ttlMs parameter still enforces expiry and purges
		delete process.env.ATTACHMENT_TTL_DAYS;
		const saved2 = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n"], "explicit-ttl.pdf", { type: "application/pdf" }), now),
		);
		const diskPath2 = await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved2.virtualPath, now));
		assert.ok(diskPath2 && fs.existsSync(diskPath2));

		const removed = await runAsOwner(OWNER_A, () =>
			purgeExpiredAttachments(now + ATTACHMENT_TTL_MS + 60_000, ATTACHMENT_TTL_MS),
		);
		assert.ok(removed >= 1);
		assert.equal(fs.existsSync(diskPath2), false);
	});
});

describe("PostgreSQL uploaded_blobs + RustFS fallback & re-hydration", () => {
	let backend: ReturnType<typeof createMockBlobBackend>;
	let restoreStores: (() => void) | undefined;
	let prevPool: Pool | undefined;
	let prevPoolUrl: string | undefined;

	beforeEach(() => {
		resetTestEnv();
		enableHostedPostgresS3();
		backend = createMockBlobBackend();
		prevPool = globalThis.__lhPgPool;
		prevPoolUrl = globalThis.__lhPgPoolUrl;
		globalThis.__lhPgPool = backend.pool;
		globalThis.__lhPgPoolUrl = MOCK_DB_URL;
		restoreStores = configureStores({ blobStore: backend.blobStore });
		setUploadPathResolver(resolveUploadedAttachmentPath);
	});

	afterEach(() => {
		setUploadPathResolver(null);
		restoreStores?.();
		restoreStores = undefined;
		globalThis.__lhPgPool = prevPool;
		globalThis.__lhPgPoolUrl = prevPoolUrl;
		resetTestEnv();
	});

	it("archives attachments with 1:1 UUID and transparently re-hydrates missing local files for the owning tenant", async () => {
		const pdfBytes = new TextEncoder().encode("%PDF-1.7\n%rehydrate-me\n%%EOF\n");
		const saved = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File([pdfBytes], "4_Language Implementation _1_.pdf", { type: "application/pdf" })),
		);

		// Verify 1:1 UUID mapping in uploaded_blobs and blobStore
		const archivedRow = backend.rows.get(`${OWNER_A}:${saved.id}`);
		assert.ok(archivedRow, "uploaded_blobs row recorded with exact attachment UUID");
		assert.equal(archivedRow.id, saved.id);
		assert.equal(archivedRow.filename, saved.filename);
		assert.equal(archivedRow.blob_key, `${OWNER_A}/uploads/${saved.id}.pdf`);
		assert.deepEqual(backend.blobs.get(archivedRow.blob_key)?.body, pdfBytes);

		// Simulate archived file being 180 days old in Postgres (must still re-hydrate under permanent retention)
		archivedRow.created_at = new Date(Date.now() - 180 * DAY_MS);

		// Wipe Owner A's entire local uploads directory (simulating container disk wipe or deleted local file)
		const uploadsRootA = runAsOwner(OWNER_A, () => ownerPaths().uploads);
		await fsp.rm(uploadsRootA, { recursive: true, force: true });
		assert.equal(fs.existsSync(uploadsRootA), false);

		// 1. resolveUploadedAttachmentPath transparently re-hydrates from RustFS
		const restoredPath = await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath));
		assert.ok(restoredPath && fs.existsSync(restoredPath), "missing upload re-hydrated to local disk");
		assert.deepEqual(new Uint8Array(await fsp.readFile(restoredPath)), pdfBytes);
		// Verify no temp files left behind
		const dirEntries = await fsp.readdir(path.dirname(restoredPath));
		assert.deepEqual(dirEntries, [saved.filename]);

		// 2. Wipe again and verify GET /api/attachments/[id]/[filename] re-hydrates and serves 200
		await fsp.rm(uploadsRootA, { recursive: true, force: true });
		const getRes = await attachmentRouteRequest(saved.id, saved.filename, OWNER_A, "GET");
		assert.equal(getRes.status, 200);
		assert.equal(getRes.headers.get("Content-Type"), "application/pdf");
		assert.equal(getRes.headers.get("Content-Length"), String(pdfBytes.byteLength));
		assert.deepEqual(new Uint8Array(await getRes.arrayBuffer()), pdfBytes);
		assert.equal(fs.existsSync(restoredPath), true);

		// 3. Wipe again and verify HEAD /api/attachments/[id]/[filename] re-hydrates and returns 200
		await fsp.rm(uploadsRootA, { recursive: true, force: true });
		const headRes = await attachmentRouteRequest(saved.id, saved.filename, OWNER_A, "HEAD");
		assert.equal(headRes.status, 200);
		assert.equal(headRes.headers.get("Content-Length"), String(pdfBytes.byteLength));
		assert.equal((await headRes.arrayBuffer()).byteLength, 0);

		// 4. Wipe again and verify agent tool seam (resolveUploadPath used by pdf-reader/read/learner-image) re-hydrates
		await fsp.rm(uploadsRootA, { recursive: true, force: true });
		const agentResolved = await runAsOwner(OWNER_A, () => resolveUploadPath(saved.virtualPath));
		assert.ok(agentResolved && fs.existsSync(agentResolved), "agent tools transparently re-hydrate from RustFS");
		assert.deepEqual(new Uint8Array(await fsp.readFile(agentResolved)), pdfBytes);

		// 5. purgeExpiredAttachments with default permanent retention never deletes Postgres rows or S3 blobs
		const queriesBefore = backend.queries.length;
		assert.equal(await runAsOwner(OWNER_A, () => purgeExpiredAttachments(Date.now() + 365 * DAY_MS)), 0);
		assert.equal(backend.queries.length, queriesBefore, "default purge issues zero DB deletes");
		assert.equal(backend.deletedKeys.length, 0, "default purge deletes zero blobs");
	});

	it("enforces strict tenant isolation, filename match, UUID match, symlink refusal, and opt-in TTL during fallback", async () => {
		const pdfBytes = new TextEncoder().encode("%PDF-1.7\n%owner-a-secret\n%%EOF\n");
		const saved = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File([pdfBytes], "private.pdf", { type: "application/pdf" })),
		);

		const uploadsRootA = runAsOwner(OWNER_A, () => ownerPaths().uploads);
		const uploadsRootB = runAsOwner(OWNER_B, () => ownerPaths().uploads);
		await fsp.rm(uploadsRootA, { recursive: true, force: true });
		await fsp.rm(uploadsRootB, { recursive: true, force: true });

		// 1. Cross-tenant fallback is strictly denied (OWNER_B cannot restore OWNER_A's blob)
		assert.equal(await runAsOwner(OWNER_B, () => restoreAttachmentFromBlobStore(saved.id, saved.filename)), null);
		assert.equal(await runAsOwner(OWNER_B, () => resolveUploadedAttachmentPath(saved.virtualPath)), null);
		assert.equal(await runAsOwner(OWNER_B, () => readUploadedAttachment(saved.id, saved.filename)), null);
		const crossRoute = await attachmentRouteRequest(saved.id, saved.filename, OWNER_B, "GET");
		assert.equal(crossRoute.status, 404);
		assert.equal(fs.existsSync(uploadsRootB), false, "cross-tenant denial must not create local files");

		// 2. Unscoped hosted request fails closed without hitting Postgres
		const queriesBeforeUnscoped = backend.queries.length;
		assert.equal(await restoreAttachmentFromBlobStore(saved.id, saved.filename), null);
		assert.equal(await resolveUploadedAttachmentPath(saved.virtualPath), null);
		const unscopedRoute = await attachmentRouteRequest(saved.id, saved.filename, undefined, "GET");
		assert.equal(unscopedRoute.status, 404);
		assert.equal(backend.queries.length, queriesBeforeUnscoped, "unscoped hosted request must fail closed before DB");

		// 3. Mismatched filename or non-existent UUID does not re-hydrate
		assert.equal(await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(`/uploads/${saved.id}/other.pdf`)), null);
		assert.equal(await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(`/uploads/${randomUUID()}/${saved.filename}`)), null);
		assert.equal(fs.existsSync(uploadsRootA), false);

		// 4. Cross-owner blob_key in DB row is rejected by defense-in-depth owner-prefix check
		const forgedId = randomUUID();
		backend.rows.set(`${OWNER_A}:${forgedId}`, {
			owner_id: OWNER_A,
			id: forgedId,
			blob_key: `${OWNER_B}/uploads/${forgedId}.pdf`,
			filename: "forged.pdf",
			mime_type: "application/pdf",
			size_bytes: pdfBytes.byteLength,
			created_at: new Date(),
		});
		await backend.blobStore.put(`${OWNER_B}/uploads/${forgedId}.pdf`, pdfBytes, "application/pdf");
		assert.equal(await runAsOwner(OWNER_A, () => restoreAttachmentFromBlobStore(forgedId, "forged.pdf")), null);

		// 5. Symlink/junction at uploads/<id> pointing outside is refused without writing to outsideDir
		await fsp.mkdir(uploadsRootA, { recursive: true });
		const linkEntry = path.join(uploadsRootA, saved.id);
		await fsp.symlink(outsideDir, linkEntry, process.platform === "win32" ? "junction" : "dir");
		try {
			assert.equal(await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath)), null);
			assert.equal(await runAsOwner(OWNER_A, () => restoreAttachmentFromBlobStore(saved.id, saved.filename)), null);
			assert.equal(fs.existsSync(path.join(outsideDir, saved.filename)), false, "must never write through symlink");
		} finally {
			await fsp.rm(linkEntry, { force: true });
		}

		// 6. Opt-in ATTACHMENT_TTL_DAYS prevents resurrecting expired rows from RustFS and purges Postgres + S3
		const rowA = backend.rows.get(`${OWNER_A}:${saved.id}`)!;
		rowA.created_at = new Date(Date.now() - 10 * DAY_MS);
		process.env.ATTACHMENT_TTL_DAYS = "7";
		assert.equal(await runAsOwner(OWNER_A, () => resolveUploadedAttachmentPath(saved.virtualPath)), null);

		await runAsOwner(OWNER_A, () => purgeExpiredAttachments());
		assert.equal(backend.rows.has(`${OWNER_A}:${saved.id}`), false);
		assert.ok(backend.deletedKeys.includes(rowA.blob_key));
	});

	it("archiveUploadedBlob stays backwards-compatible without id, rejects invalid id, and supports deleteUploadedBlob", async () => {
		const bytes = new TextEncoder().encode("# Notes");
		const generated = await runAsOwner(OWNER_A, () =>
			archiveUploadedBlob({ filename: "notes.md", mimeType: "text/markdown", bytes }),
		);
		assert.ok(generated);
		assert.match(generated.id, /^[0-9a-f-]{36}$/);
		assert.equal(generated.blobKey, `${OWNER_A}/uploads/${generated.id}.md`);
		assert.ok(backend.rows.has(`${OWNER_A}:${generated.id}`));

		await assert.rejects(
			() => runAsOwner(OWNER_A, () => archiveUploadedBlob({ id: "../escape", filename: "x.md", mimeType: "text/markdown", bytes })),
			/valid UUID/,
		);

		assert.equal(await runAsOwner(OWNER_B, () => deleteUploadedBlob(generated.id)), false);
		assert.equal(await runAsOwner(OWNER_A, () => deleteUploadedBlob(generated.id)), true);
		assert.equal(backend.rows.has(`${OWNER_A}:${generated.id}`), false);
		assert.equal(backend.blobs.has(generated.blobKey), false);
	});
});
