/**
 * Owner-scoped web composer attachments (PDFs & text/Markdown files).
 *
 * Files are saved under the current owner's `uploads/<uuid>/<safeName>` dir
 * (and best-effort mirrored to PostgreSQL `uploaded_blobs` + RustFS/S3 under
 * the same attachment UUID when configured), capped at 15 MiB per file.
 * Attachments are retained permanently by default — automatic expiration only
 * runs when an operator explicitly sets a positive `ATTACHMENT_TTL_DAYS` env
 * var (or a caller passes an explicit positive `ttlMs`). If a local file is
 * missing on disk, `resolveUploadedAttachmentPath` transparently re-hydrates
 * it from PostgreSQL `uploaded_blobs` + RustFS for the current owner only.
 * The virtual path `/uploads/<uuid>/<safeName>` is inserted into the composer
 * as a chip and resolved strictly inside the current owner's upload directory
 * by the pdf-reader sub-agent and file tools (never crossing tenants or
 * exposing the host FS).
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { baseDataRoot, ownerPaths } from "../../config.ts";
import { hostedMode } from "../core/hosted.ts";
import { currentOwnerId } from "../core/owner-scope.ts";
import { s3BlobConfigured } from "../store/blobs-s3.ts";
import { LOCAL_OWNER } from "../store/postgres/owner.ts";
import { archiveUploadedBlob } from "./blobs.ts";
import { getPgPool, hasDatabaseUrl } from "./db.ts";
import { postgresStorageEnabled, stores } from "./stores.ts";

/** Per-file upload cap: 15 MiB. */
export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
/** Total multipart request cap: 25 MiB (matches next.config.ts proxyClientMaxBodySize). */
export const MAX_ATTACHMENT_REQUEST_BYTES = 25 * 1024 * 1024;
/** Legacy 7-day duration constant retained for opt-in TTL callers/tests (NOT enforced by default). */
export const ATTACHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Small text/Markdown files up to 64 KiB are returned inline for immediate use. */
export const MAX_INLINE_TEXT_BYTES = 64 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"
const ATTACHMENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UPLOAD_VIRTUAL_PATH = /^\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/\\\0]+)$/i;
const SWEEP_THROTTLE_MS = 60 * 60 * 1000; // at most once per hour per process

let lastSweepAt = 0;

/**
 * Effective automatic attachment TTL in milliseconds, or `null` (permanent
 * retention — the default) unless an explicit positive `ATTACHMENT_TTL_DAYS`
 * environment variable is configured.
 */
export function attachmentTtlMs(env: Record<string, string | undefined> = process.env): number | null {
	const raw = env.ATTACHMENT_TTL_DAYS?.trim();
	if (!raw) return null;
	const days = Number(raw);
	if (!Number.isFinite(days) || days <= 0) return null;
	const ms = days * DAY_MS;
	return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function resolveEffectiveTtlMs(ttlMs?: number | null): number | null {
	if (ttlMs === undefined) return attachmentTtlMs();
	if (ttlMs === null) return null;
	return typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : null;
}

function isWithinPath(child: string, parent: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictlyInside(child: string, parent: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSafeFilenameSegment(filename: string): boolean {
	if (!filename || filename === "." || filename === "..") return false;
	if (filename.includes("/") || filename.includes("\\") || filename.includes("\0")) return false;
	if (process.platform === "win32" && filename.includes(":")) return false;
	return true;
}

function matchesAttachmentFilename(storedFilename: string, requestedFilename: string): boolean {
	return storedFilename === requestedFilename || sanitizeAttachmentFilename(storedFilename) === requestedFilename;
}

function parseTimestampMs(raw: Date | string | null | undefined): number | null {
	if (raw == null) return null;
	const ms = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
	return Number.isFinite(ms) ? ms : null;
}

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Verify no existing segment along the upload directory chain is a symlink,
 *  then ensure `uploadsRoot` exists and return its canonical path. */
async function ensureSafeUploadsRoot(uploadsRoot: string): Promise<string | null> {
	const hosted = hostedMode();
	const checkPaths = hosted
		? [path.dirname(path.resolve(/* turbopackIgnore: true */ ownerPaths().data)), path.resolve(/* turbopackIgnore: true */ ownerPaths().data), uploadsRoot]
		: [uploadsRoot];

	for (const dir of checkPaths) {
		try {
			const stat = await fs.lstat(/* turbopackIgnore: true */ dir);
			if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return null;
		}
	}

	await fs.mkdir(/* turbopackIgnore: true */ uploadsRoot, { recursive: true });
	const rootLstat = await fs.lstat(/* turbopackIgnore: true */ uploadsRoot);
	if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return null;

	const realUploadsRoot = await fs.realpath(/* turbopackIgnore: true */ uploadsRoot);
	if (hosted) {
		const realOwnerRoot = await fs.realpath(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ ownerPaths().data));
		const realBaseRoot = await fs.realpath(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ baseDataRoot()));
		if (!isWithinPath(realOwnerRoot, realBaseRoot) || !isWithinPath(realUploadsRoot, realOwnerRoot)) {
			return null;
		}
	}
	return realUploadsRoot;
}

export interface SavedAttachment {
	kind: "pdf" | "text";
	id: string;
	filename: string;
	sizeBytes: number;
	virtualPath: string;
	inlineText?: string;
}

export class AttachmentUploadError extends Error {
	constructor(message: string, public readonly status = 400) {
		super(message);
		this.name = "AttachmentUploadError";
	}
}

/** Collapse a client filename to a single safe basename segment. */
export function sanitizeAttachmentFilename(raw: string): string {
	// oxlint-disable-next-line no-control-regex
	const base = path.basename(raw.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f-\u009f`]/g, "").trim();
	const cleaned = base.replace(/[^A-Za-z0-9._ -]/g, "_").replace(/\s+/g, " ").trim();
	if (!cleaned || cleaned === "." || cleaned === "..") return "attachment";
	return cleaned.slice(0, 120);
}

function isPdfBytes(bytes: Uint8Array): boolean {
	return bytes.byteLength >= PDF_MAGIC.length && PDF_MAGIC.every((b, i) => bytes[i] === b);
}

function isLikelyBinary(bytes: Uint8Array): boolean {
	return bytes.subarray(0, 8192).includes(0);
}

/** Save one uploaded web attachment into the current owner's upload directory. */
export async function saveUploadedAttachment(file: File, now = Date.now()): Promise<SavedAttachment> {
	if (file.size === 0) throw new AttachmentUploadError("Cannot attach an empty file.", 400);
	if (file.size > MAX_ATTACHMENT_BYTES) {
		throw new AttachmentUploadError(`File "${file.name}" exceeds the 15 MB per-file limit.`, 413);
	}

	const bytes = new Uint8Array(await file.arrayBuffer());
	if (bytes.byteLength === 0) throw new AttachmentUploadError("Cannot attach an empty file.", 400);
	if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
		throw new AttachmentUploadError(`File "${file.name}" exceeds the 15 MB per-file limit.`, 413);
	}

	const filename = sanitizeAttachmentFilename(file.name);
	const pdf = isPdfBytes(bytes);
	if (!pdf && isLikelyBinary(bytes)) {
		throw new AttachmentUploadError(
			`Unsupported binary file "${filename}". Upload a PDF or plain-text/Markdown file.`,
			415,
		);
	}

	const id = randomUUID();
	const uploadsRoot = ownerPaths().uploads;
	const entryDir = path.join(/* turbopackIgnore: true */ uploadsRoot, id);
	const targetPath = path.join(/* turbopackIgnore: true */ entryDir, filename);

	await fs.mkdir(/* turbopackIgnore: true */ entryDir, { recursive: true });
	await fs.writeFile(/* turbopackIgnore: true */ targetPath, bytes);

	const mimeType = pdf ? "application/pdf" : (file.type || "text/plain; charset=utf-8");
	// Best-effort archive to PostgreSQL + RustFS/S3 under the exact attachment UUID (never blocks local storage).
	await archiveUploadedBlob({ id, filename, mimeType, bytes }).catch(() => undefined);

	// Opportunistic throttled cleanup ONLY when the operator explicitly opted into ATTACHMENT_TTL_DAYS.
	const ttlMs = attachmentTtlMs();
	if (ttlMs !== null && now - lastSweepAt >= SWEEP_THROTTLE_MS) {
		lastSweepAt = now;
		void purgeExpiredAttachments(now, ttlMs).catch(() => undefined);
	}

	const virtualPath = `/uploads/${id}/${filename}`;
	if (!pdf && bytes.byteLength <= MAX_INLINE_TEXT_BYTES) {
		return {
			kind: "text",
			id,
			filename,
			sizeBytes: bytes.byteLength,
			virtualPath,
			inlineText: new TextDecoder().decode(bytes),
		};
	}
	return {
		kind: pdf ? "pdf" : "text",
		id,
		filename,
		sizeBytes: bytes.byteLength,
		virtualPath,
	};
}

/**
 * Re-hydrate a missing local attachment from PostgreSQL `uploaded_blobs` +
 * RustFS (`stores.blobStore`) for the CURRENT owner only. Verifies owner
 * scoping, filename match, optional opt-in TTL, and strict symlink-free
 * canonical containment before writing atomically back to disk.
 */
export async function restoreAttachmentFromBlobStore(
	id: string,
	filename: string,
	now = Date.now(),
	ttlMs?: number | null,
): Promise<string | null> {
	if (!ATTACHMENT_UUID_RE.test(id) || !isSafeFilenameSegment(filename)) return null;
	if (hostedMode() && !currentOwnerId()) return null;
	if (!hasDatabaseUrl() || !postgresStorageEnabled() || !s3BlobConfigured()) return null;

	const owner = currentOwnerId() ?? LOCAL_OWNER;
	const normalizedId = id.toLowerCase();
	const effectiveTtlMs = resolveEffectiveTtlMs(ttlMs);

	try {
		const { rows } = await getPgPool().query<{
			id: string;
			blob_key: string;
			filename: string;
			mime_type?: string;
			created_at?: Date | string | null;
		}>(
			`SELECT id, blob_key, filename, mime_type, created_at
			 FROM uploaded_blobs
			 WHERE owner_id = $1 AND id = $2
			 LIMIT 1`,
			[owner, normalizedId],
		);
		const row = rows[0];
		if (!row || typeof row.blob_key !== "string" || !row.blob_key) return null;
		// Defense in depth: blob key must live under this owner's namespace.
		if (!row.blob_key.startsWith(`${owner}/`)) return null;
		if (typeof row.filename !== "string" || !matchesAttachmentFilename(row.filename, filename)) return null;

		const createdAtMs = parseTimestampMs(row.created_at);
		if (effectiveTtlMs !== null && createdAtMs !== null && now - createdAtMs > effectiveTtlMs) {
			return null;
		}

		const blob = await stores.blobStore.get(row.blob_key);
		if (!blob || !(blob.body instanceof Uint8Array) || blob.body.byteLength === 0) return null;
		if (blob.body.byteLength > MAX_ATTACHMENT_BYTES) return null;

		const uploadsRoot = path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads);
		const realUploadsRoot = await ensureSafeUploadsRoot(uploadsRoot);
		if (!realUploadsRoot) return null;

		const entryDir = path.resolve(/* turbopackIgnore: true */ realUploadsRoot, id);
		if (!isStrictlyInside(entryDir, realUploadsRoot)) return null;

		try {
			const existingDir = await fs.lstat(/* turbopackIgnore: true */ entryDir);
			if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) return null;
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return null;
			try {
				await fs.mkdir(/* turbopackIgnore: true */ entryDir);
			} catch (mkdirError) {
				if (errorCode(mkdirError) !== "EEXIST") return null;
			}
			const createdDir = await fs.lstat(/* turbopackIgnore: true */ entryDir);
			if (createdDir.isSymbolicLink() || !createdDir.isDirectory()) return null;
		}

		const realEntryDir = await fs.realpath(/* turbopackIgnore: true */ entryDir);
		if (!isStrictlyInside(realEntryDir, realUploadsRoot)) return null;

		const targetPath = path.resolve(/* turbopackIgnore: true */ realEntryDir, filename);
		if (!isStrictlyInside(targetPath, realEntryDir)) return null;

		try {
			const existingTarget = await fs.lstat(/* turbopackIgnore: true */ targetPath);
			if (existingTarget.isSymbolicLink() || !existingTarget.isFile()) return null;
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return null;
		}

		const tempPath = path.join(/* turbopackIgnore: true */ realEntryDir, `.tmp-${randomUUID()}`);
		let tempCreated = false;
		try {
			const handle = await fs.open(/* turbopackIgnore: true */ tempPath, "wx");
			tempCreated = true;
			try {
				await handle.writeFile(blob.body);
			} finally {
				await handle.close();
			}

			// Re-verify target is not a symlink right before atomic rename.
			try {
				const preRename = await fs.lstat(/* turbopackIgnore: true */ targetPath);
				if (preRename.isSymbolicLink() || !preRename.isFile()) return null;
			} catch (error) {
				if (errorCode(error) !== "ENOENT") return null;
			}

			try {
				await fs.rename(/* turbopackIgnore: true */ tempPath, /* turbopackIgnore: true */ targetPath);
				tempCreated = false;
			} catch (renameError) {
				const code = errorCode(renameError);
				if (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES") {
					throw renameError;
				}
				// Concurrent restore may have already landed the target file on Windows.
				const raced = await fs.lstat(/* turbopackIgnore: true */ targetPath).catch(() => null);
				if (!raced || raced.isSymbolicLink() || !raced.isFile()) return null;
			}
		} finally {
			if (tempCreated) {
				await fs.rm(/* turbopackIgnore: true */ tempPath, { force: true }).catch(() => undefined);
			}
		}

		if (createdAtMs !== null && createdAtMs > 0 && createdAtMs <= now) {
			const stamp = new Date(createdAtMs);
			await fs.utimes(/* turbopackIgnore: true */ targetPath, stamp, stamp).catch(() => undefined);
		}

		const realTarget = await fs.realpath(/* turbopackIgnore: true */ targetPath);
		if (!isStrictlyInside(realTarget, realUploadsRoot)) return null;
		return path.resolve(/* turbopackIgnore: true */ uploadsRoot, id, filename);
	} catch {
		return null;
	}
}

/**
 * Resolve `/uploads/<uuid>/<filename>` strictly inside the CURRENT owner's
 * upload directory. Files persist indefinitely by default; expiration and
 * deletion occur ONLY when an explicit positive `ttlMs` is passed or
 * `ATTACHMENT_TTL_DAYS` is configured. When missing on local disk (ENOENT),
 * transparently re-hydrates from PostgreSQL `uploaded_blobs` + RustFS when
 * configured.
 */
export async function resolveUploadedAttachmentPath(
	rawPath: string,
	now = Date.now(),
	ttlMs?: number | null,
): Promise<string | null> {
	const match = UPLOAD_VIRTUAL_PATH.exec(rawPath.trim());
	if (!match) return null;
	const [, id, filename] = match;
	if (!id || !filename || !isSafeFilenameSegment(filename)) return null;
	if (hostedMode() && !currentOwnerId()) return null;

	const uploadsRoot = path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads);
	const entryDir = path.resolve(/* turbopackIgnore: true */ uploadsRoot, id);
	const candidate = path.resolve(/* turbopackIgnore: true */ entryDir, filename);

	// Strict containment check inside the current owner's uploads root.
	if (!isStrictlyInside(candidate, uploadsRoot)) return null;

	const effectiveTtlMs = resolveEffectiveTtlMs(ttlMs);

	let localMissing = false;
	try {
		const rootLstat = await fs.lstat(/* turbopackIgnore: true */ uploadsRoot);
		if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) return null;

		const entryLstat = await fs.lstat(/* turbopackIgnore: true */ entryDir);
		if (entryLstat.isSymbolicLink() || !entryLstat.isDirectory()) return null;

		const fileLstat = await fs.lstat(/* turbopackIgnore: true */ candidate);
		if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) return null;

		const [realRoot, realCandidate] = await Promise.all([
			fs.realpath(/* turbopackIgnore: true */ uploadsRoot),
			fs.realpath(/* turbopackIgnore: true */ candidate),
		]);
		if (!isStrictlyInside(realCandidate, realRoot)) return null;
		if (hostedMode()) {
			const realOwnerRoot = await fs.realpath(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ ownerPaths().data));
			if (!isWithinPath(realRoot, realOwnerRoot)) return null;
		}
		if (effectiveTtlMs !== null && now - fileLstat.mtimeMs > effectiveTtlMs) {
			await fs.rm(/* turbopackIgnore: true */ entryDir, { recursive: true, force: true }).catch(() => undefined);
			return null;
		}
		return candidate;
	} catch (error) {
		if (errorCode(error) !== "ENOENT") return null;
		localMissing = true;
	}

	if (!localMissing) return null;
	return restoreAttachmentFromBlobStore(id, filename, now, effectiveTtlMs);
}

export interface LoadedAttachment {
	bytes: Uint8Array;
	filename: string;
	contentType: string;
	kind: "pdf" | "text";
}

/**
 * Read one uploaded attachment belonging to the current owner. Reuses
 * `resolveUploadedAttachmentPath` so tenant isolation, path containment,
 * opt-in TTL, and RustFS re-hydration are enforced identically to pdf-reader.
 */
export async function readUploadedAttachment(
	id: string,
	filename: string,
	now = Date.now(),
	ttlMs?: number | null,
): Promise<LoadedAttachment | null> {
	const resolved = await resolveUploadedAttachmentPath(`/uploads/${id}/${filename}`, now, ttlMs);
	if (!resolved) return null;
	try {
		const buf = await fs.readFile(/* turbopackIgnore: true */ resolved);
		const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
		const pdf = isPdfBytes(bytes);
		return {
			bytes,
			filename: path.basename(resolved),
			contentType: pdf ? "application/pdf" : "text/plain; charset=utf-8",
			kind: pdf ? "pdf" : "text",
		};
	} catch {
		return null;
	}
}

/**
 * Delete uploaded attachments older than the effective TTL from the current
 * owner's upload directory (and from Postgres/RustFS `uploaded_blobs` when
 * active). Returns `0` immediately without deleting anything when no positive
 * TTL is configured (`ATTACHMENT_TTL_DAYS` unset and `ttlMs` omitted/null).
 */
export async function purgeExpiredAttachments(
	now = Date.now(),
	ttlMs?: number | null,
): Promise<number> {
	const effectiveTtlMs = resolveEffectiveTtlMs(ttlMs);
	if (effectiveTtlMs === null) return 0;

	let removed = 0;
	const uploadsRoot = ownerPaths().uploads;
	try {
		const entries = await fs.readdir(/* turbopackIgnore: true */ uploadsRoot, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const dirPath = path.join(/* turbopackIgnore: true */ uploadsRoot, entry.name);
			try {
				const stat = await fs.stat(/* turbopackIgnore: true */ dirPath);
				if (now - stat.mtimeMs > effectiveTtlMs) {
					await fs.rm(/* turbopackIgnore: true */ dirPath, { recursive: true, force: true });
					removed++;
				}
			} catch {
				// Best-effort per entry.
			}
		}
	} catch {
		// Directory may not exist yet.
	}

	// Also purge expired rows/objects from Postgres + RustFS if active.
	if (hasDatabaseUrl() && postgresStorageEnabled()) {
		try {
			const cutoff = new Date(now - effectiveTtlMs).toISOString();
			const owner = currentOwnerId() ?? LOCAL_OWNER;
			const { rows } = await getPgPool().query<{ id: string; blob_key: string }>(
				`DELETE FROM uploaded_blobs
				 WHERE owner_id = $1 AND created_at < $2
				 RETURNING id, blob_key`,
				[owner, cutoff],
			);
			if (s3BlobConfigured()) {
				for (const row of rows) {
					await Promise.resolve(stores.blobStore.delete(row.blob_key)).catch(() => undefined);
				}
			}
		} catch {
			// Best-effort cleanup.
		}
	}

	return removed;
}
