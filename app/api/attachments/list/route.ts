/**
 * GET /api/attachments/list — owner-scoped library listing ALL uploaded files
 * belonging to the current learner across local disk and Postgres/RustFS
 * (`uploaded_blobs`), merged by id and sorted newest-first.
 */
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ownerPaths } from "@/config.ts";
import { hostedMode } from "@/src/core";
import {
	currentOwnerId,
	getPgPool,
	hasDatabaseUrl,
	ownerScoped,
	postgresStorageEnabled,
	sanitizeAttachmentFilename,
} from "@/src/server";

export const dynamic = "force-dynamic";

const LOCAL_OWNER = "__local__";
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
} as const;

interface UploadedFileListItem {
	id: string;
	filename: string;
	virtualPath: string;
	url: string;
	kind: "pdf" | "text";
	sizeBytes: number;
	uploadedAt: string;
}

function isStrictlyInside(realRoot: string, realTarget: string): boolean {
	const rel = path.relative(realRoot, realTarget);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSafeFilename(name: string): boolean {
	if (!name || name === "." || name === "..") return false;
	return !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}

async function hasPdfMagic(filePath: string): Promise<boolean> {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(/* turbopackIgnore: true */ filePath, "r");
		const buf = Buffer.alloc(PDF_MAGIC.length);
		const { bytesRead } = await handle.read(buf, 0, PDF_MAGIC.length, 0);
		return bytesRead >= PDF_MAGIC.length && PDF_MAGIC.every((byte, i) => buf[i] === byte);
	} catch {
		return false;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function scanLocalUploads(byId: Map<string, UploadedFileListItem>): Promise<void> {
	const uploadsRoot = path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads);
	let rootStat: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		rootStat = await fs.lstat(/* turbopackIgnore: true */ uploadsRoot);
	} catch {
		// Directory does not exist yet or cannot be inspected.
		return;
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;

	let realUploadsRoot: string;
	try {
		realUploadsRoot = await fs.realpath(/* turbopackIgnore: true */ uploadsRoot);
	} catch {
		return;
	}

	let idEntries: Dirent[];
	try {
		idEntries = await fs.readdir(/* turbopackIgnore: true */ realUploadsRoot, { withFileTypes: true });
	} catch {
		return;
	}

	for (const idEntry of idEntries) {
		const id = idEntry.name;
		if (!UUID_RE.test(id)) continue;
		if (idEntry.isSymbolicLink()) continue;

		const entryDir = path.join(/* turbopackIgnore: true */ realUploadsRoot, id);
		let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
		try {
			dirStat = await fs.lstat(/* turbopackIgnore: true */ entryDir);
		} catch {
			continue;
		}
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

		let realEntryDir: string;
		try {
			realEntryDir = await fs.realpath(/* turbopackIgnore: true */ entryDir);
		} catch {
			continue;
		}
		if (!isStrictlyInside(realUploadsRoot, realEntryDir)) continue;

		let fileEntries: Dirent[];
		try {
			fileEntries = await fs.readdir(/* turbopackIgnore: true */ realEntryDir, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const fileEntry of fileEntries) {
			const filename = fileEntry.name;
			if (!isSafeFilename(filename) || fileEntry.isSymbolicLink()) continue;

			const filePath = path.join(/* turbopackIgnore: true */ realEntryDir, filename);
			let fileStat: Awaited<ReturnType<typeof fs.lstat>>;
			try {
				fileStat = await fs.lstat(/* turbopackIgnore: true */ filePath);
			} catch {
				continue;
			}
			if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;

			let realFilePath: string;
			try {
				realFilePath = await fs.realpath(/* turbopackIgnore: true */ filePath);
			} catch {
				continue;
			}
			if (!isStrictlyInside(realEntryDir, realFilePath)) continue;

			const isPdf = /\.pdf$/i.test(filename) || (await hasPdfMagic(realFilePath));
			const dedupeKey = id.toLowerCase();
			byId.set(dedupeKey, {
				id,
				filename,
				virtualPath: `/uploads/${id}/${filename}`,
				url: `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`,
				kind: isPdf ? "pdf" : "text",
				sizeBytes: fileStat.size,
				uploadedAt: fileStat.mtime.toISOString(),
			});
			break;
		}
	}
}

async function mergePostgresUploads(byId: Map<string, UploadedFileListItem>): Promise<void> {
	if (!hasDatabaseUrl() || !postgresStorageEnabled()) return;
	try {
		const owner = currentOwnerId() ?? LOCAL_OWNER;
		const { rows } = await getPgPool().query<{
			id: string;
			filename: string;
			mime_type: string;
			size_bytes: string | number;
			created_at: Date | string;
		}>(
			`SELECT id, filename, mime_type, size_bytes, created_at
			 FROM uploaded_blobs
			 WHERE owner_id = $1
			 ORDER BY created_at DESC`,
			[owner],
		);

		for (const row of rows) {
			if (typeof row.id !== "string" || !UUID_RE.test(row.id)) continue;
			const dedupeKey = row.id.toLowerCase();
			if (byId.has(dedupeKey)) continue;

			const filename = sanitizeAttachmentFilename(typeof row.filename === "string" ? row.filename : "attachment");
			const parsedSize = typeof row.size_bytes === "number" ? row.size_bytes : Number(row.size_bytes);
			const sizeBytes = Number.isFinite(parsedSize) && parsedSize >= 0 ? Math.floor(parsedSize) : 0;
			const parsedDate = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
			const uploadedAt = Number.isNaN(parsedDate.getTime()) ? new Date(0).toISOString() : parsedDate.toISOString();
			const mime = typeof row.mime_type === "string" ? row.mime_type.toLowerCase() : "";
			const kind: "pdf" | "text" = mime.includes("pdf") || /\.pdf$/i.test(filename) ? "pdf" : "text";

			byId.set(dedupeKey, {
				id: row.id,
				filename,
				virtualPath: `/uploads/${row.id}/${filename}`,
				url: `/api/attachments/${encodeURIComponent(row.id)}/${encodeURIComponent(filename)}`,
				kind,
				sizeBytes,
				uploadedAt,
			});
		}
	} catch {
		// Best-effort DB merge: local disk results still return if Postgres is unavailable.
	}
}

async function GETHandler(_request: Request): Promise<Response> {
	if (hostedMode() && !currentOwnerId()) {
		return Response.json(
			{ error: "Sign in with an admitted account." },
			{ status: 401, headers: SECURITY_HEADERS },
		);
	}

	const byId = new Map<string, UploadedFileListItem>();
	await scanLocalUploads(byId);
	await mergePostgresUploads(byId);

	const files = Array.from(byId.values()).sort((a, b) => {
		const diff = Date.parse(b.uploadedAt) - Date.parse(a.uploadedAt);
		if (diff !== 0) return diff;
		return a.filename.localeCompare(b.filename);
	});

	return Response.json({ files }, { status: 200, headers: SECURITY_HEADERS });
}

export const GET = ownerScoped(GETHandler);
