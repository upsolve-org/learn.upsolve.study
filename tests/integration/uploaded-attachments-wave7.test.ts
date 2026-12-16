/**
 * Real PostgreSQL 17 + RustFS wave-7 integration tests for uploaded attachments:
 *   1. `archiveUploadedBlob` + `readUploadedBlob` + `uploaded_blobs` persistence
 *      in live PostgreSQL 17 and RustFS for PDFs (`%PDF-1.4...`) and Markdown
 *      files with spaced/underscored filenames (`STUDENT MODULE 10 Student Module Reading.pdf`,
 *      `6_Names_ Bindings and Lifetime _1_.pdf`), verifying exact `owner_id`,
 *      `filename`, `mime_type`, `size_bytes`, owner-prefixed `blob_key`, and
 *      byte-identical RustFS content via `createS3BlobStore().get(blobKey)`.
 *   2. Multi-tenant isolation across `uploaded_blobs` rows and RustFS keys so
 *      Owner B never observes, reads, or collides with Owner A's blobs.
 *   3. `saveUploadedAttachment` + `readUploadedAttachment` roundtrip with spaced
 *      filenames under an isolated temp `LH_DATA_DIR` + live Postgres/RustFS
 *      stores (`configureStores`), verifying byte-identical recovery,
 *      `contentType`, exact filename, RustFS archival mirror, and `null` on
 *      cross-owner reads and path traversal.
 *   4. Owner-scoped TTL cleanup (`purgeExpiredAttachments`) removing only the
 *      active owner's expired `uploaded_blobs` rows, RustFS objects, and local
 *      files while leaving fresh and cross-tenant data untouched.
 *
 * Skips cleanly when DATABASE_URL is unset so local runs without Postgres exit 0,
 * while CI's live Postgres 17 + RustFS job executes every test. S3/RustFS
 * assertions are gated on `s3BlobConfigured()`.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import type { Pool } from "pg";
import { runAsOwner } from "../../src/core/owner-scope.ts";
import type { BlobStore } from "../../src/core/ports.ts";
import { closePgPool, getPgPool, hasDatabaseUrl, runMigrations } from "../../src/server/db.ts";
import {
	createS3BlobStore,
	readS3BlobConfig,
	s3BlobConfigured,
	type S3BlobConfig,
} from "../../src/store/blobs-s3.ts";
import { createPostgresStores } from "../../src/store/postgres/index.ts";

const HAS_DATABASE = hasDatabaseUrl();
const HAS_S3 = s3BlobConfigured();

const PDF_FILENAME_READING = "STUDENT MODULE 10 Student Module Reading.pdf";
const PDF_FILENAME_NAMES = "6_Names_ Bindings and Lifetime _1_.pdf";
const MD_FILENAME_NOTES = "STUDENT MODULE 10 Reading Notes.md";

type ConfigModule = typeof import("../../config.ts");
type StoresModule = typeof import("../../src/server/stores.ts");
type BlobsModule = typeof import("../../src/server/blobs.ts");
type AttachmentsModule = typeof import("../../src/server/attachments.ts");

interface UploadedBlobRow {
	owner_id: string;
	id: string;
	blob_key: string;
	filename: string;
	mime_type: string;
	size_bytes: string;
	created_at: Date;
}

async function ensureS3Bucket(config: S3BlobConfig): Promise<void> {
	const client = new S3Client({
		endpoint: config.endpoint,
		region: config.region,
		forcePathStyle: true,
		credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
	});
	try {
		await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
	} catch (error: unknown) {
		const name =
			(error as { name?: string; Code?: string })?.name ?? (error as { Code?: string })?.Code ?? "";
		if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
	} finally {
		client.destroy();
	}
}

/**
 * Binary PDF payload starting with `%PDF-1.4\n`, including binary comment bytes
 * and every byte value 0x00..0xff inside the stream to detect any encoding drift.
 */
function makePdfBytes(tag: string, seedOffset = 0): Uint8Array<ArrayBuffer> {
	const header = new TextEncoder().encode("%PDF-1.4\n");
	const binaryComment = new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
	const body = new TextEncoder().encode(
		`1 0 obj\n<< /Type /Catalog /Title (${tag}) >>\nendobj\n2 0 obj\n<< /Length 256 >>\nstream\n`,
	);
	const rawStream = new Uint8Array(256);
	for (let i = 0; i < 256; i += 1) {
		rawStream[i] = (i + seedOffset) & 0xff;
	}
	const trailer = new TextEncoder().encode("\nendstream\nendobj\n%%EOF\n");
	const parts = [header, binaryComment, body, rawStream, trailer];
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

/** UTF-8 Markdown payload with spaces, math symbols, and fenced code blocks. */
function makeMarkdownBytes(tag: string): Uint8Array<ArrayBuffer> {
	const text = [
		`# Module 10 Notes (${tag})`,
		"",
		"Names, bindings, and lifetime: $\\alpha \\to \\beta$ (α → β).",
		"",
		"```ts",
		`export const marker = ${JSON.stringify(tag)};`,
		"```",
		"",
	].join("\n");
	return new TextEncoder().encode(text);
}

/**
 * Clean up all RustFS objects, `uploaded_blobs` rows, and local temp upload
 * directories associated with `ownerIds`. Queries `uploaded_blobs` first so
 * side-effect archives created by `saveUploadedAttachment` are also removed.
 */
async function cleanupOwners(
	db: Pool,
	blobStore: BlobStore | undefined,
	tempDataDir: string,
	ownerIds: readonly string[],
	extraBlobKeys: readonly string[] = [],
): Promise<void> {
	const keysToDelete = new Set<string>(extraBlobKeys);
	if (ownerIds.length > 0) {
		try {
			const { rows } = await db.query<{ blob_key: string }>(
				"SELECT blob_key FROM uploaded_blobs WHERE owner_id = ANY($1::text[])",
				[ownerIds],
			);
			for (const row of rows) {
				keysToDelete.add(row.blob_key);
			}
		} catch {
			// Best-effort discovery before row deletion.
		}
	}

	if (blobStore) {
		for (const key of keysToDelete) {
			await Promise.resolve(blobStore.delete(key)).catch(() => undefined);
		}
	}

	if (ownerIds.length > 0) {
		await db.query("DELETE FROM uploaded_blobs WHERE owner_id = ANY($1::text[])", [ownerIds]);
	}

	for (const ownerId of ownerIds) {
		await fs
			.rm(path.join(tempDataDir, "hosted", ownerId), { recursive: true, force: true })
			.catch(() => undefined);
	}
}

describe(
	"PostgreSQL 17 + RustFS uploaded attachments integration (wave 7)",
	{ skip: !HAS_DATABASE },
	() => {
		const runTag = randomUUID().slice(0, 8);
		let pool: Pool | undefined;
		let s3BlobStore: BlobStore | undefined;
		let tempDataDir: string | undefined;
		let prevDataDir: string | undefined;
		let prevStorageBackend: string | undefined;
		let restoreStores: (() => void) | undefined;

		let configMod: ConfigModule | undefined;
		let blobsMod: BlobsModule | undefined;
		let attachmentsMod: AttachmentsModule | undefined;

		function requireContext(): {
			db: Pool;
			dataDir: string;
			config: ConfigModule;
			blobs: BlobsModule;
			attachments: AttachmentsModule;
		} {
			assert.ok(
				pool && tempDataDir && configMod && blobsMod && attachmentsMod,
				"PostgreSQL pool, isolated LH_DATA_DIR, and server modules must be initialized in before()",
			);
			return {
				db: pool,
				dataDir: tempDataDir,
				config: configMod,
				blobs: blobsMod,
				attachments: attachmentsMod,
			};
		}

		before(async () => {
			prevDataDir = process.env.LH_DATA_DIR;
			prevStorageBackend = process.env.STORAGE_BACKEND;

			// Create isolated LH_DATA_DIR BEFORE dynamically importing config.ts / server modules
			// so DATA_ROOT binds exclusively to this temp directory.
			tempDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-uploaded-attachments-wave7-"));
			process.env.LH_DATA_DIR = tempDataDir;
			process.env.STORAGE_BACKEND = "postgres";

			configMod = await import("../../config.ts");
			const storesMod: StoresModule = await import("../../src/server/stores.ts");
			blobsMod = await import("../../src/server/blobs.ts");
			attachmentsMod = await import("../../src/server/attachments.ts");

			assert.equal(
				configMod.baseDataRoot(),
				path.resolve(tempDataDir),
				"config.ts must bind DATA_ROOT to the isolated temp LH_DATA_DIR",
			);

			pool = getPgPool();
			await runMigrations(pool);

			if (HAS_S3) {
				const s3Config = readS3BlobConfig();
				await ensureS3Bucket(s3Config);
				s3BlobStore = createS3BlobStore(s3Config);
			}

			restoreStores = storesMod.configureStores({
				...createPostgresStores(
					pool,
					s3BlobStore ? { blobStore: s3BlobStore, offloadSnapshots: true } : undefined,
				),
				...(s3BlobStore ? { blobStore: s3BlobStore } : {}),
			});
		});

		after(async () => {
			restoreStores?.();
			restoreStores = undefined;

			if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
			else process.env.LH_DATA_DIR = prevDataDir;

			if (prevStorageBackend === undefined) delete process.env.STORAGE_BACKEND;
			else process.env.STORAGE_BACKEND = prevStorageBackend;

			if (tempDataDir) {
				await fs.rm(tempDataDir, { recursive: true, force: true }).catch(() => undefined);
				tempDataDir = undefined;
			}

			await closePgPool();
		});

		describe(
			"archiveUploadedBlob + uploaded_blobs persistence in live PostgreSQL 17 + RustFS",
			{ skip: !HAS_S3 },
			() => {
				it("persists spaced-filename PDFs and Markdown metadata in uploaded_blobs and byte-identical payloads in RustFS", async () => {
					const { db, dataDir, blobs } = requireContext();
					assert.ok(s3BlobStore, "S3 blobStore must be initialized when S3 env vars are set");

					const ownerA = randomUUID();
					const directS3 = createS3BlobStore();
					const createdKeys: string[] = [];

					const fixtures = [
						{
							filename: PDF_FILENAME_READING,
							mimeType: "application/pdf",
							expectedExt: "pdf",
							mimePattern: /^application\/pdf/,
							bytes: makePdfBytes(`reading-${runTag}`, 13),
						},
						{
							filename: PDF_FILENAME_NAMES,
							mimeType: "application/pdf",
							expectedExt: "pdf",
							mimePattern: /^application\/pdf/,
							bytes: makePdfBytes(`names-bindings-${runTag}`, 97),
						},
						{
							filename: MD_FILENAME_NOTES,
							mimeType: "text/markdown",
							expectedExt: "md",
							mimePattern: /^text\/markdown/,
							bytes: makeMarkdownBytes(`notes-${runTag}`),
						},
					] as const;

					try {
						const archivedEntries: Array<{
							id: string;
							blobKey: string;
							fixture: (typeof fixtures)[number];
						}> = [];

						for (const fixture of fixtures) {
							const archived = await runAsOwner(ownerA, () =>
								blobs.archiveUploadedBlob({
									filename: fixture.filename,
									mimeType: fixture.mimeType,
									bytes: fixture.bytes,
								}),
							);
							assert.ok(archived, `archiveUploadedBlob must return metadata for ${fixture.filename}`);
							createdKeys.push(archived.blobKey);

							assert.equal(
								archived.blobKey,
								`${ownerA}/uploads/${archived.id}.${fixture.expectedExt}`,
								"blobKey must be owner-prefixed UUID + MIME extension, never raw client filename",
							);
							assert.equal(archived.blobKey.includes(" "), false, "blobKey must not contain spaces");
							archivedEntries.push({ id: archived.id, blobKey: archived.blobKey, fixture });
						}

						// Verify live PostgreSQL uploaded_blobs rows match every column exactly.
						const { rows } = await db.query<UploadedBlobRow>(
							`SELECT owner_id, id, blob_key, filename, mime_type, size_bytes, created_at
							 FROM uploaded_blobs
							 WHERE owner_id = $1`,
							[ownerA],
						);
						assert.equal(rows.length, fixtures.length);

						const rowById = new Map(rows.map((row) => [row.id, row]));
						for (const { id, blobKey, fixture } of archivedEntries) {
							const row = rowById.get(id);
							assert.ok(row, `uploaded_blobs row missing for id=${id} (${fixture.filename})`);
							assert.equal(row.owner_id, ownerA);
							assert.equal(row.blob_key, blobKey);
							assert.equal(row.filename, fixture.filename);
							assert.equal(row.mime_type, fixture.mimeType);
							assert.equal(Number(row.size_bytes), fixture.bytes.byteLength);
							assert.ok(
								row.created_at instanceof Date && !Number.isNaN(row.created_at.getTime()),
								"created_at must be a valid Postgres TIMESTAMPTZ",
							);

							// Verify byte-identical content directly in RustFS via a fresh S3 client.
							const s3Head = await directS3.head(blobKey);
							assert.ok(s3Head, `RustFS HEAD must find ${blobKey}`);
							assert.equal(s3Head.contentLength, fixture.bytes.byteLength);
							assert.match(s3Head.contentType, fixture.mimePattern);

							const s3Obj = await directS3.get(blobKey);
							assert.ok(s3Obj, `RustFS GET must return object for ${blobKey}`);
							assert.ok(s3Obj.body instanceof Uint8Array);
							assert.equal(s3Obj.contentLength, fixture.bytes.byteLength);
							assert.match(s3Obj.contentType, fixture.mimePattern);
							assert.deepEqual(new Uint8Array(s3Obj.body), fixture.bytes);

							// Verify owner-scoped readUploadedBlob recovers identical bytes.
							const viaHelper = await runAsOwner(ownerA, () => blobs.readUploadedBlob(id));
							assert.ok(viaHelper, `readUploadedBlob must recover ${fixture.filename} for Owner A`);
							assert.equal(viaHelper.contentLength, fixture.bytes.byteLength);
							assert.match(viaHelper.contentType, fixture.mimePattern);
							assert.deepEqual(new Uint8Array(viaHelper.body), fixture.bytes);
						}
					} finally {
						await cleanupOwners(db, s3BlobStore, dataDir, [ownerA], createdKeys);
					}
				});
			},
		);

		describe("multi-tenant isolation on uploaded_blobs & RustFS keys", () => {
			it(
				"strictly isolates archived blobs, uploaded_blobs rows, and RustFS key prefixes between Owner A and Owner B",
				{ skip: !HAS_S3 },
				async () => {
					const { db, dataDir, blobs } = requireContext();
					assert.ok(s3BlobStore, "S3 blobStore must be initialized when S3 env vars are set");

					const ownerA = randomUUID();
					const ownerB = randomUUID();
					const directS3 = createS3BlobStore();
					const createdKeys: string[] = [];

					const pdfBytesA = makePdfBytes(`tenant-a-reading-${runTag}`, 21);
					const pdfBytesA2 = makePdfBytes(`tenant-a-names-${runTag}`, 55);
					const pdfBytesB = makePdfBytes(`tenant-b-reading-${runTag}`, 189);

					try {
						const archivedA = await runAsOwner(ownerA, () =>
							blobs.archiveUploadedBlob({
								filename: PDF_FILENAME_READING,
								mimeType: "application/pdf",
								bytes: pdfBytesA,
							}),
						);
						const archivedA2 = await runAsOwner(ownerA, () =>
							blobs.archiveUploadedBlob({
								filename: PDF_FILENAME_NAMES,
								mimeType: "application/pdf",
								bytes: pdfBytesA2,
							}),
						);
						assert.ok(archivedA && archivedA2);
						createdKeys.push(archivedA.blobKey, archivedA2.blobKey);

						assert.ok(archivedA.blobKey.startsWith(`${ownerA}/uploads/`));
						assert.ok(archivedA2.blobKey.startsWith(`${ownerA}/uploads/`));
						assert.equal(archivedA.blobKey.startsWith(`${ownerB}/`), false);

						// Owner B querying uploaded_blobs or calling readUploadedBlob with Owner A's IDs sees nothing.
						const ownerBRowsBefore = await db.query<UploadedBlobRow>(
							"SELECT owner_id, id, blob_key, filename, mime_type, size_bytes, created_at FROM uploaded_blobs WHERE owner_id = $1",
							[ownerB],
						);
						assert.equal(ownerBRowsBefore.rows.length, 0);

						const ownerBCrossIdQuery = await db.query<{ id: string }>(
							"SELECT id FROM uploaded_blobs WHERE owner_id = $1 AND id = $2",
							[ownerB, archivedA.id],
						);
						assert.equal(ownerBCrossIdQuery.rows.length, 0);

						assert.equal(
							await runAsOwner(ownerB, () => blobs.readUploadedBlob(archivedA.id)),
							null,
							"Owner B must get null when reading Owner A's archived blob ID",
						);
						assert.equal(
							await runAsOwner(ownerB, () => blobs.readUploadedBlob(archivedA2.id)),
							null,
							"Owner B must get null when reading Owner A's second archived blob ID",
						);

						// Owner B archiving a file with the exact same filename lands under Owner B's own prefix & ID.
						const archivedB = await runAsOwner(ownerB, () =>
							blobs.archiveUploadedBlob({
								filename: PDF_FILENAME_READING,
								mimeType: "application/pdf",
								bytes: pdfBytesB,
							}),
						);
						assert.ok(archivedB);
						createdKeys.push(archivedB.blobKey);

						assert.notEqual(archivedB.id, archivedA.id);
						assert.notEqual(archivedB.blobKey, archivedA.blobKey);
						assert.ok(archivedB.blobKey.startsWith(`${ownerB}/uploads/`));

						// Each owner recovers only their own byte-identical bytes and gets null for the other's ID.
						assert.equal(
							await runAsOwner(ownerA, () => blobs.readUploadedBlob(archivedB.id)),
							null,
							"Owner A must get null for Owner B's archived blob ID",
						);
						assert.equal(
							await runAsOwner(ownerB, () => blobs.readUploadedBlob(archivedA.id)),
							null,
							"Owner B must still get null for Owner A's archived blob ID",
						);

						const readA = await runAsOwner(ownerA, () => blobs.readUploadedBlob(archivedA.id));
						const readB = await runAsOwner(ownerB, () => blobs.readUploadedBlob(archivedB.id));
						assert.ok(readA && readB);
						assert.deepEqual(new Uint8Array(readA.body), pdfBytesA);
						assert.deepEqual(new Uint8Array(readB.body), pdfBytesB);

						// Direct RustFS verification confirms both distinct keys hold distinct byte-identical payloads.
						const s3A = await directS3.get(archivedA.blobKey);
						const s3B = await directS3.get(archivedB.blobKey);
						assert.ok(s3A && s3B);
						assert.deepEqual(new Uint8Array(s3A.body), pdfBytesA);
						assert.deepEqual(new Uint8Array(s3B.body), pdfBytesB);

						// Deleting Owner B's metadata and object leaves Owner A completely untouched.
						await db.query("DELETE FROM uploaded_blobs WHERE owner_id = $1", [ownerB]);
						await directS3.delete(archivedB.blobKey);
						assert.equal(await directS3.get(archivedB.blobKey), null);

						const readAAfterBDelete = await runAsOwner(ownerA, () =>
							blobs.readUploadedBlob(archivedA.id),
						);
						assert.ok(readAAfterBDelete);
						assert.deepEqual(new Uint8Array(readAAfterBDelete.body), pdfBytesA);

						const ownerACount = await db.query<{ count: number }>(
							"SELECT COUNT(*)::int AS count FROM uploaded_blobs WHERE owner_id = $1",
							[ownerA],
						);
						assert.equal(ownerACount.rows[0]?.count, 2);
					} finally {
						await cleanupOwners(db, s3BlobStore, dataDir, [ownerA, ownerB], createdKeys);
					}
				},
			);

			it("enforces uploaded_blobs composite primary key (owner_id, id) and owner-scoped SQL isolation", async () => {
				const { db, dataDir } = requireContext();
				const ownerA = randomUUID();
				const ownerB = randomUUID();
				const sharedId = randomUUID();

				try {
					const keyA = `${ownerA}/uploads/${sharedId}.pdf`;
					const keyB = `${ownerB}/uploads/${sharedId}.pdf`;

					// Composite primary key (owner_id, id) allows distinct owners to hold the same id independently.
					await db.query(
						`INSERT INTO uploaded_blobs (owner_id, id, blob_key, filename, mime_type, size_bytes)
						 VALUES ($1, $2, $3, $4, $5, $6)`,
						[ownerA, sharedId, keyA, PDF_FILENAME_READING, "application/pdf", 1024],
					);
					await db.query(
						`INSERT INTO uploaded_blobs (owner_id, id, blob_key, filename, mime_type, size_bytes)
						 VALUES ($1, $2, $3, $4, $5, $6)`,
						[ownerB, sharedId, keyB, PDF_FILENAME_NAMES, "application/pdf", 2048],
					);

					// Duplicate (owner_id, id) for the same owner must be rejected with unique violation (23505).
					await assert.rejects(
						async () => {
							await db.query(
								`INSERT INTO uploaded_blobs (owner_id, id, blob_key, filename, mime_type, size_bytes)
								 VALUES ($1, $2, $3, $4, $5, $6)`,
								[ownerA, sharedId, keyA, "duplicate.pdf", "application/pdf", 512],
							);
						},
						(error: unknown) => (error as { code?: string })?.code === "23505",
					);

					const rowA = await db.query<UploadedBlobRow>(
						"SELECT owner_id, id, blob_key, filename, mime_type, size_bytes, created_at FROM uploaded_blobs WHERE owner_id = $1 AND id = $2",
						[ownerA, sharedId],
					);
					const rowB = await db.query<UploadedBlobRow>(
						"SELECT owner_id, id, blob_key, filename, mime_type, size_bytes, created_at FROM uploaded_blobs WHERE owner_id = $1 AND id = $2",
						[ownerB, sharedId],
					);

					assert.equal(rowA.rows.length, 1);
					assert.equal(rowB.rows.length, 1);
					assert.equal(rowA.rows[0]?.blob_key, keyA);
					assert.equal(rowA.rows[0]?.filename, PDF_FILENAME_READING);
					assert.equal(Number(rowA.rows[0]?.size_bytes), 1024);
					assert.equal(rowB.rows[0]?.blob_key, keyB);
					assert.equal(rowB.rows[0]?.filename, PDF_FILENAME_NAMES);
					assert.equal(Number(rowB.rows[0]?.size_bytes), 2048);

					// Owner-scoped delete for Owner B never affects Owner A.
					await db.query("DELETE FROM uploaded_blobs WHERE owner_id = $1 AND id = $2", [
						ownerB,
						sharedId,
					]);
					const remainingA = await db.query<{ filename: string }>(
						"SELECT filename FROM uploaded_blobs WHERE owner_id = $1 AND id = $2",
						[ownerA, sharedId],
					);
					assert.equal(remainingA.rows.length, 1);
					assert.equal(remainingA.rows[0]?.filename, PDF_FILENAME_READING);
				} finally {
					await cleanupOwners(db, undefined, dataDir, [ownerA, ownerB]);
				}
			});
		});

		describe("saveUploadedAttachment + readUploadedAttachment roundtrip with spaced filenames", () => {
			it("roundtrips byte-identical spaced/underscored PDFs and Markdown under isolated LH_DATA_DIR, mirrors to Postgres + RustFS, and denies cross-tenant reads", async () => {
				const { db, dataDir, config, blobs, attachments } = requireContext();
				assert.equal(config.baseDataRoot(), path.resolve(dataDir));

				const ownerA = randomUUID();
				const ownerB = randomUUID();

				const pdfReadingBytesA = makePdfBytes(`attach-reading-a-${runTag}`, 31);
				const pdfNamesBytesA = makePdfBytes(`attach-names-a-${runTag}`, 73);
				const mdNotesBytesA = makeMarkdownBytes(`attach-md-a-${runTag}`);
				const pdfReadingBytesB = makePdfBytes(`attach-reading-b-${runTag}`, 211);

				try {
					const savedReadingA = await runAsOwner(ownerA, () =>
						attachments.saveUploadedAttachment(
							new File([pdfReadingBytesA], PDF_FILENAME_READING, { type: "application/pdf" }),
						),
					);
					const savedNamesA = await runAsOwner(ownerA, () =>
						attachments.saveUploadedAttachment(
							new File([pdfNamesBytesA], PDF_FILENAME_NAMES, { type: "application/pdf" }),
						),
					);
					const savedMdA = await runAsOwner(ownerA, () =>
						attachments.saveUploadedAttachment(
							new File([mdNotesBytesA], MD_FILENAME_NOTES, { type: "text/markdown" }),
						),
					);

					// Verify SavedAttachment metadata for spaced/underscored PDFs and Markdown.
					assert.equal(savedReadingA.kind, "pdf");
					assert.equal(savedReadingA.filename, PDF_FILENAME_READING);
					assert.equal(savedReadingA.sizeBytes, pdfReadingBytesA.byteLength);
					assert.equal(savedReadingA.inlineText, undefined);
					assert.equal(
						savedReadingA.virtualPath,
						`/uploads/${savedReadingA.id}/${PDF_FILENAME_READING}`,
					);

					assert.equal(savedNamesA.kind, "pdf");
					assert.equal(savedNamesA.filename, PDF_FILENAME_NAMES);
					assert.equal(savedNamesA.sizeBytes, pdfNamesBytesA.byteLength);
					assert.equal(savedNamesA.virtualPath, `/uploads/${savedNamesA.id}/${PDF_FILENAME_NAMES}`);

					assert.equal(savedMdA.kind, "text");
					assert.equal(savedMdA.filename, MD_FILENAME_NOTES);
					assert.equal(savedMdA.sizeBytes, mdNotesBytesA.byteLength);
					assert.equal(savedMdA.inlineText, new TextDecoder().decode(mdNotesBytesA));

					// Verify physical files landed strictly inside the isolated temp LH_DATA_DIR for Owner A.
					const resolvedReadingA = await runAsOwner(ownerA, () =>
						attachments.resolveUploadedAttachmentPath(savedReadingA.virtualPath),
					);
					const expectedOwnerAUploadsRoot = path.resolve(dataDir, "hosted", ownerA, "uploads");
					assert.ok(resolvedReadingA, "Owner A must resolve its saved spaced-filename PDF");
					assert.ok(
						resolvedReadingA.startsWith(expectedOwnerAUploadsRoot + path.sep),
						"saved attachment must stay inside isolated temp LH_DATA_DIR",
					);

					// Read back via readUploadedAttachment(id, filename) under Owner A -> byte-identical.
					const loadedReadingA = await runAsOwner(ownerA, () =>
						attachments.readUploadedAttachment(savedReadingA.id, savedReadingA.filename),
					);
					assert.ok(loadedReadingA, "Owner A must read back spaced-filename PDF");
					assert.equal(loadedReadingA.kind, "pdf");
					assert.equal(loadedReadingA.contentType, "application/pdf");
					assert.equal(loadedReadingA.filename, PDF_FILENAME_READING);
					assert.deepEqual(new Uint8Array(loadedReadingA.bytes), pdfReadingBytesA);

					const loadedNamesA = await runAsOwner(ownerA, () =>
						attachments.readUploadedAttachment(savedNamesA.id, savedNamesA.filename),
					);
					assert.ok(loadedNamesA, "Owner A must read back underscored/spaced PDF");
					assert.equal(loadedNamesA.kind, "pdf");
					assert.equal(loadedNamesA.contentType, "application/pdf");
					assert.equal(loadedNamesA.filename, PDF_FILENAME_NAMES);
					assert.deepEqual(new Uint8Array(loadedNamesA.bytes), pdfNamesBytesA);

					const loadedMdA = await runAsOwner(ownerA, () =>
						attachments.readUploadedAttachment(savedMdA.id, savedMdA.filename),
					);
					assert.ok(loadedMdA, "Owner A must read back spaced-filename Markdown");
					assert.equal(loadedMdA.kind, "text");
					assert.equal(loadedMdA.contentType, "text/plain; charset=utf-8");
					assert.equal(loadedMdA.filename, MD_FILENAME_NOTES);
					assert.deepEqual(new Uint8Array(loadedMdA.bytes), mdNotesBytesA);

					// Cross-tenant isolation: Owner B must get null for all of Owner A's (id, filename) pairs.
					assert.equal(
						await runAsOwner(ownerB, () =>
							attachments.readUploadedAttachment(savedReadingA.id, savedReadingA.filename),
						),
						null,
						"Owner B must get null for Owner A's spaced PDF (id, filename)",
					);
					assert.equal(
						await runAsOwner(ownerB, () =>
							attachments.readUploadedAttachment(savedNamesA.id, savedNamesA.filename),
						),
						null,
						"Owner B must get null for Owner A's underscored PDF (id, filename)",
					);
					assert.equal(
						await runAsOwner(ownerB, () =>
							attachments.readUploadedAttachment(savedMdA.id, savedMdA.filename),
						),
						null,
						"Owner B must get null for Owner A's Markdown (id, filename)",
					);
					assert.equal(
						await runAsOwner(ownerB, () =>
							attachments.resolveUploadedAttachmentPath(savedReadingA.virtualPath),
						),
						null,
					);

					// Traversal attempts must return null for both owners.
					assert.equal(
						await runAsOwner(ownerA, () =>
							attachments.readUploadedAttachment(savedReadingA.id, `../${PDF_FILENAME_READING}`),
						),
						null,
					);
					assert.equal(
						await runAsOwner(ownerB, () =>
							attachments.readUploadedAttachment(
								savedReadingA.id,
								`../../../${ownerA}/uploads/${savedReadingA.id}/${PDF_FILENAME_READING}`,
							),
						),
						null,
					);

					// Owner B saves a distinct PDF with the exact same spaced filename; both owners stay isolated.
					const savedReadingB = await runAsOwner(ownerB, () =>
						attachments.saveUploadedAttachment(
							new File([pdfReadingBytesB], PDF_FILENAME_READING, { type: "application/pdf" }),
						),
					);
					assert.notEqual(savedReadingB.id, savedReadingA.id);
					assert.equal(
						await runAsOwner(ownerA, () =>
							attachments.readUploadedAttachment(savedReadingB.id, savedReadingB.filename),
						),
						null,
					);

					const loadedReadingB = await runAsOwner(ownerB, () =>
						attachments.readUploadedAttachment(savedReadingB.id, savedReadingB.filename),
					);
					assert.ok(loadedReadingB);
					assert.equal(loadedReadingB.contentType, "application/pdf");
					assert.equal(loadedReadingB.filename, PDF_FILENAME_READING);
					assert.deepEqual(new Uint8Array(loadedReadingB.bytes), pdfReadingBytesB);

					// Re-read Owner A's file to confirm Owner B's upload never affected Owner A.
					const reReadA = await runAsOwner(ownerA, () =>
						attachments.readUploadedAttachment(savedReadingA.id, savedReadingA.filename),
					);
					assert.ok(reReadA);
					assert.deepEqual(new Uint8Array(reReadA.bytes), pdfReadingBytesA);

					// When S3/RustFS is configured, verify saveUploadedAttachment mirrored all files into
					// live PostgreSQL `uploaded_blobs` AND byte-identical RustFS objects per owner.
					if (HAS_S3) {
						const directS3 = createS3BlobStore();

						const rowsA = await db.query<UploadedBlobRow>(
							`SELECT owner_id, id, blob_key, filename, mime_type, size_bytes, created_at
							 FROM uploaded_blobs
							 WHERE owner_id = $1`,
							[ownerA],
						);
						assert.equal(rowsA.rows.length, 3);

						const expectedByFilenameA = new Map<
							string,
							{ bytes: Uint8Array; mimeType: string; ext: string }
						>([
							[
								PDF_FILENAME_READING,
								{ bytes: pdfReadingBytesA, mimeType: "application/pdf", ext: "pdf" },
							],
							[
								PDF_FILENAME_NAMES,
								{ bytes: pdfNamesBytesA, mimeType: "application/pdf", ext: "pdf" },
							],
							[MD_FILENAME_NOTES, { bytes: mdNotesBytesA, mimeType: "text/markdown", ext: "md" }],
						]);

						for (const row of rowsA.rows) {
							const expected = expectedByFilenameA.get(row.filename);
							assert.ok(expected, `unexpected archived filename for Owner A: ${row.filename}`);
							assert.equal(row.owner_id, ownerA);
							assert.equal(row.mime_type, expected.mimeType);
							assert.equal(Number(row.size_bytes), expected.bytes.byteLength);
							assert.equal(row.blob_key, `${ownerA}/uploads/${row.id}.${expected.ext}`);

							const mirrored = await directS3.get(row.blob_key);
							assert.ok(mirrored, `RustFS mirror must exist for ${row.blob_key}`);
							assert.deepEqual(new Uint8Array(mirrored.body), expected.bytes);

							assert.equal(
								await runAsOwner(ownerB, () => blobs.readUploadedBlob(row.id)),
								null,
								"Owner B must get null for Owner A's mirrored uploaded_blobs id",
							);
						}

						const rowsB = await db.query<UploadedBlobRow>(
							`SELECT owner_id, id, blob_key, filename, mime_type, size_bytes, created_at
							 FROM uploaded_blobs
							 WHERE owner_id = $1`,
							[ownerB],
						);
						assert.equal(rowsB.rows.length, 1);
						const rowB = rowsB.rows[0];
						assert.ok(rowB);
						assert.equal(rowB.owner_id, ownerB);
						assert.equal(rowB.filename, PDF_FILENAME_READING);
						assert.equal(rowB.mime_type, "application/pdf");
						assert.equal(Number(rowB.size_bytes), pdfReadingBytesB.byteLength);
						assert.equal(rowB.blob_key, `${ownerB}/uploads/${rowB.id}.pdf`);

						const mirroredB = await directS3.get(rowB.blob_key);
						assert.ok(mirroredB);
						assert.deepEqual(new Uint8Array(mirroredB.body), pdfReadingBytesB);

						assert.equal(
							await runAsOwner(ownerA, () => blobs.readUploadedBlob(rowB.id)),
							null,
							"Owner A must get null for Owner B's mirrored uploaded_blobs id",
						);
					}
				} finally {
					await cleanupOwners(db, s3BlobStore, dataDir, [ownerA, ownerB]);
				}
			});

			it(
				"purgeExpiredAttachments removes only the active owner's expired uploaded_blobs rows, RustFS objects, and local files",
				{ skip: !HAS_S3 },
				async () => {
					const { db, dataDir, blobs, attachments } = requireContext();
					assert.ok(s3BlobStore, "S3 blobStore must be initialized when S3 env vars are set");

					const ownerA = randomUUID();
					const ownerB = randomUUID();
					const directS3 = createS3BlobStore();
					const createdKeys: string[] = [];

					const expiredPdfA = makePdfBytes(`expired-a-${runTag}`, 41);
					const freshPdfA = makePdfBytes(`fresh-a-${runTag}`, 82);
					const expiredPdfB = makePdfBytes(`expired-b-${runTag}`, 123);

					const prevTtlDays = process.env.ATTACHMENT_TTL_DAYS;
					process.env.ATTACHMENT_TTL_DAYS = "7";
					try {
						// Save local attachments first so any opportunistic sweep runs before backdating.
						const localA = await runAsOwner(ownerA, () =>
							attachments.saveUploadedAttachment(
								new File([expiredPdfA], PDF_FILENAME_READING, { type: "application/pdf" }),
							),
						);
						const localB = await runAsOwner(ownerB, () =>
							attachments.saveUploadedAttachment(
								new File([expiredPdfB], PDF_FILENAME_READING, { type: "application/pdf" }),
							),
						);

						// Archive explicit expired & fresh rows for Owner A and an expired row for Owner B.
						const archivedExpiredA = await runAsOwner(ownerA, () =>
							blobs.archiveUploadedBlob({
								filename: PDF_FILENAME_READING,
								mimeType: "application/pdf",
								bytes: expiredPdfA,
							}),
						);
						const archivedFreshA = await runAsOwner(ownerA, () =>
							blobs.archiveUploadedBlob({
								filename: PDF_FILENAME_NAMES,
								mimeType: "application/pdf",
								bytes: freshPdfA,
							}),
						);
						const archivedExpiredB = await runAsOwner(ownerB, () =>
							blobs.archiveUploadedBlob({
								filename: PDF_FILENAME_READING,
								mimeType: "application/pdf",
								bytes: expiredPdfB,
							}),
						);
						assert.ok(archivedExpiredA && archivedFreshA && archivedExpiredB);
						createdKeys.push(
							archivedExpiredA.blobKey,
							archivedFreshA.blobKey,
							archivedExpiredB.blobKey,
						);

						// Backdate one Owner A row and one Owner B row past the 7-day TTL.
						await db.query(
							`UPDATE uploaded_blobs
							 SET created_at = NOW() - INTERVAL '10 days'
							 WHERE (owner_id = $1 AND id = $2) OR (owner_id = $3 AND id = $4)`,
							[ownerA, archivedExpiredA.id, ownerB, archivedExpiredB.id],
						);

						// Running purgeExpiredAttachments as Owner A deletes ONLY Owner A's expired row & RustFS blob.
						await runAsOwner(ownerA, () => attachments.purgeExpiredAttachments(Date.now()));

						assert.equal(
							await runAsOwner(ownerA, () => blobs.readUploadedBlob(archivedExpiredA.id)),
							null,
							"Owner A's expired blob must be deleted from uploaded_blobs",
						);
						assert.equal(
							await directS3.get(archivedExpiredA.blobKey),
							null,
							"Owner A's expired blob must be deleted from RustFS",
						);

						// Owner A's fresh blob must remain intact in both Postgres and RustFS.
						const stillFreshA = await runAsOwner(ownerA, () =>
							blobs.readUploadedBlob(archivedFreshA.id),
						);
						assert.ok(stillFreshA, "Owner A's fresh blob must not be purged");
						assert.deepEqual(new Uint8Array(stillFreshA.body), freshPdfA);

						// Owner B's expired blob must remain completely untouched by Owner A's purge.
						const stillExpiredB = await runAsOwner(ownerB, () =>
							blobs.readUploadedBlob(archivedExpiredB.id),
						);
						assert.ok(stillExpiredB, "Owner A's purge must never delete Owner B's expired blobs");
						assert.deepEqual(new Uint8Array(stillExpiredB.body), expiredPdfB);

						// Advancing clock past 7-day TTL purges Owner A's local directory while preserving Owner B's.
						const eightDaysLater = Date.now() + attachments.ATTACHMENT_TTL_MS + 24 * 60 * 60 * 1000;
						const removedLocalDirs = await runAsOwner(ownerA, () =>
							attachments.purgeExpiredAttachments(eightDaysLater),
						);
						assert.ok(removedLocalDirs >= 1, "expired Owner A local upload dir must be removed");
						assert.equal(
							await runAsOwner(ownerA, () =>
								attachments.readUploadedAttachment(localA.id, localA.filename),
							),
							null,
						);

						const ownerBLocalStillReadable = await runAsOwner(ownerB, () =>
							attachments.readUploadedAttachment(localB.id, localB.filename),
						);
						assert.ok(
							ownerBLocalStillReadable,
							"Owner A's local purge must never delete Owner B's local attachment",
						);
						assert.deepEqual(new Uint8Array(ownerBLocalStillReadable.bytes), expiredPdfB);
					} finally {
						if (prevTtlDays === undefined) delete process.env.ATTACHMENT_TTL_DAYS;
						else process.env.ATTACHMENT_TTL_DAYS = prevTtlDays;
						await cleanupOwners(db, s3BlobStore, dataDir, [ownerA, ownerB], createdKeys);
					}
				},
			);
		});
	},
);
