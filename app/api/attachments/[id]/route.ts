/**
 * DELETE /api/attachments/[id] — owner-scoped deletion of a single uploaded
 * attachment from the current learner's uploads directory AND from Postgres /
 * RustFS (`uploaded_blobs` + `blobStore`) when Postgres storage is enabled.
 */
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
	stores,
} from "@/src/server";

export const dynamic = "force-dynamic";

const LOCAL_OWNER = "__local__";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SECURITY_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
} as const;

function isStrictlyInside(realRoot: string, realTarget: string): boolean {
	const rel = path.relative(realRoot, realTarget);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

async function deleteFromLocalDisk(id: string): Promise<boolean> {
	const uploadsRoot = path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads);
	let rootStat: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		rootStat = await fs.lstat(/* turbopackIgnore: true */ uploadsRoot);
	} catch {
		return false;
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;

	let realUploadsRoot: string;
	try {
		realUploadsRoot = await fs.realpath(/* turbopackIgnore: true */ uploadsRoot);
	} catch {
		return false;
	}

	const candidates = id === id.toLowerCase() ? [id] : [id, id.toLowerCase()];
	for (const candidate of candidates) {
		const entryDir = path.resolve(/* turbopackIgnore: true */ realUploadsRoot, candidate);
		if (!isStrictlyInside(realUploadsRoot, entryDir)) continue;

		let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
		try {
			dirStat = await fs.lstat(/* turbopackIgnore: true */ entryDir);
		} catch (error) {
			if (errorCode(error) === "ENOENT") continue;
			return false;
		}
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;

		let realEntryDir: string;
		try {
			realEntryDir = await fs.realpath(/* turbopackIgnore: true */ entryDir);
		} catch {
			return false;
		}
		if (!isStrictlyInside(realUploadsRoot, realEntryDir)) return false;

		try {
			await fs.rm(/* turbopackIgnore: true */ realEntryDir, { recursive: true, force: false });
			return true;
		} catch (error) {
			if (errorCode(error) === "ENOENT") continue;
			return false;
		}
	}

	return false;
}

async function deleteFromPostgresAndBlobs(id: string): Promise<boolean> {
	if (!hasDatabaseUrl() || !postgresStorageEnabled()) return false;
	try {
		const owner = currentOwnerId() ?? LOCAL_OWNER;
		const pool = getPgPool();
		const candidates = id === id.toLowerCase() ? [id] : [id, id.toLowerCase()];
		for (const candidate of candidates) {
			const { rows } = await pool.query<{ id: string; blob_key: string }>(
				`DELETE FROM uploaded_blobs
				 WHERE owner_id = $1 AND id = $2
				 RETURNING id, blob_key`,
				[owner, candidate],
			);
			if (rows.length > 0) {
				for (const row of rows) {
					if (typeof row.blob_key === "string" && row.blob_key.trim()) {
						await Promise.resolve(stores.blobStore.delete(row.blob_key)).catch(() => undefined);
					}
				}
				return true;
			}
		}
		return false;
	} catch {
		// Best-effort DB cleanup if Postgres is unreachable.
		return false;
	}
}

async function DELETEHandler(
	_request: Request,
	ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
	if (hostedMode() && !currentOwnerId()) {
		return Response.json(
			{ error: "Sign in with an admitted account." },
			{ status: 401, headers: SECURITY_HEADERS },
		);
	}

	const { id } = await ctx.params;
	if (typeof id !== "string" || !UUID_RE.test(id)) {
		return Response.json(
			{ error: "Invalid attachment id." },
			{ status: 400, headers: SECURITY_HEADERS },
		);
	}

	const [deletedDisk, deletedDb] = await Promise.all([
		deleteFromLocalDisk(id),
		deleteFromPostgresAndBlobs(id),
	]);

	if (!deletedDisk && !deletedDb) {
		return Response.json(
			{ error: "Attachment not found." },
			{ status: 404, headers: SECURITY_HEADERS },
		);
	}

	return Response.json({ deleted: true }, { status: 200, headers: SECURITY_HEADERS });
}

export const DELETE = ownerScoped(DELETEHandler);
