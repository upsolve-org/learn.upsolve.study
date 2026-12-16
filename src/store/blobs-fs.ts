/**
 * Local filesystem BlobStore (PR 6). Blobs live under `<data>/blobs` by
 * default, one file per key plus a sibling `.meta.json` carrying the content
 * type. All writes are atomic (via writeFileAtomicSync: exclusive temp + fsync
 * + rename) and every key is checked canonically via lstat + realpathSync.native
 * so symlinks/junctions inside the blob root cannot read, overwrite, or delete
 * files outside it.
 */

import * as fs from "node:fs";
import path from "node:path";
import { baseDataRoot } from "../../config.ts";
import type { BlobHead, BlobObject, BlobStore } from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";
import { validateBlobKey } from "./blobs-key.ts";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const META_SUFFIX = ".meta.json";
const TEMP_MARKER = ".tmp-";
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

function isNotFound(error: unknown): boolean {
	return errorCode(error) === "ENOENT";
}

function isStrictlyInside(realRoot: string, realTarget: string): boolean {
	const rel = path.relative(realRoot, realTarget);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function parseBlobSegments(key: string): string[] {
	const segments = validateBlobKey(key).split("/");
	if (segments.some((segment) => segment.endsWith(META_SUFFIX) || segment.includes(TEMP_MARKER))) {
		throw new Error("Blob key must not target internal metadata or temporary files");
	}
	return segments;
}

function inspectContainedFile(
	realRoot: string,
	filePath: string,
	label: string,
): { exists: false } | { exists: true; realPath: string; stat: fs.Stats } {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(/* turbopackIgnore: true */ filePath);
	} catch (error) {
		if (isNotFound(error)) return { exists: false };
		throw error;
	}
	if (stat.isSymbolicLink()) {
		throw new Error(`${label} must not be a symbolic link`);
	}
	const realPath = fs.realpathSync.native(/* turbopackIgnore: true */ filePath);
	if (!isStrictlyInside(realRoot, realPath)) {
		throw new Error("Blob key escapes the store root");
	}
	return { exists: true, realPath, stat };
}

function readRegularFileSync(realPath: string, label: string): Buffer | null {
	let fd: number;
	try {
		fd = fs.openSync(/* turbopackIgnore: true */ realPath, OPEN_READ_FLAGS);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return null;
		if (code === "ELOOP") throw new Error(`${label} must not be a symbolic link`);
		throw error;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) return null;
		return fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Read a metadata sidecar; a missing sidecar is an old/partial write, not a missing blob. */
function readContentType(realRoot: string, metaPath: string): string {
	const info = inspectContainedFile(realRoot, metaPath, "Blob metadata path");
	if (!info.exists || !info.stat.isFile()) return DEFAULT_CONTENT_TYPE;
	const raw = readRegularFileSync(info.realPath, "Blob metadata path");
	if (raw === null) return DEFAULT_CONTENT_TYPE;
	const parsed = JSON.parse(raw.toString("utf8")) as { contentType?: unknown };
	return typeof parsed.contentType === "string" && parsed.contentType.trim()
		? parsed.contentType.trim()
		: DEFAULT_CONTENT_TYPE;
}

/**
 * The fs adapter. `rootDir` defaults to `<data-root>/blobs`; the scope owner
 * is already the first key segment, so one adapter serves every tenant.
 */
export function createFsBlobStore(rootDir?: string): BlobStore {
	if (rootDir !== undefined && (typeof rootDir !== "string" || rootDir.length === 0 || rootDir.includes("\0"))) {
		throw new Error("Blob store root must be a non-empty path without null bytes");
	}
	const root = path.resolve(/* turbopackIgnore: true */ rootDir ?? path.join(/* turbopackIgnore: true */ baseDataRoot(), "blobs"));

	function resolveRealRoot(create: boolean): string | null {
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(/* turbopackIgnore: true */ root);
		} catch (error) {
			if (!isNotFound(error)) throw error;
			if (!create) return null;
			fs.mkdirSync(/* turbopackIgnore: true */ root, { recursive: true });
			stat = fs.lstatSync(/* turbopackIgnore: true */ root);
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error("Blob store root must be a real directory");
		}
		const realRoot = fs.realpathSync.native(/* turbopackIgnore: true */ root);
		if (!fs.statSync(/* turbopackIgnore: true */ realRoot).isDirectory()) {
			throw new Error("Blob store root must be a real directory");
		}
		return realRoot;
	}

	/** Walk and verify each directory segment canonically inside `realRoot`. */
	function resolveParentDir(
		realRoot: string,
		dirSegments: readonly string[],
		create: boolean,
	): string | null {
		let current = realRoot;
		for (const segment of dirSegments) {
			current = path.join(/* turbopackIgnore: true */ current, segment);
			let stat: fs.Stats;
			try {
				stat = fs.lstatSync(/* turbopackIgnore: true */ current);
			} catch (error) {
				if (!isNotFound(error)) throw error;
				if (!create) return null;
				try {
					fs.mkdirSync(/* turbopackIgnore: true */ current);
				} catch (mkdirError) {
					if (errorCode(mkdirError) !== "EEXIST") throw mkdirError;
				}
				stat = fs.lstatSync(/* turbopackIgnore: true */ current);
			}
			if (stat.isSymbolicLink()) {
				throw new Error("Blob path must not traverse a symbolic link");
			}
			if (!stat.isDirectory()) {
				if (!create) return null;
				throw new Error("Blob parent path is not a directory");
			}
			const realCurrent = fs.realpathSync.native(/* turbopackIgnore: true */ current);
			if (!isStrictlyInside(realRoot, realCurrent)) {
				throw new Error("Blob key escapes the store root");
			}
			current = realCurrent;
		}
		return current;
	}

	function locate(
		key: string,
		create: boolean,
	): { realRoot: string; file: string; meta: string } | null {
		const segments = parseBlobSegments(key);
		const realRoot = resolveRealRoot(create);
		if (!realRoot) return null;
		const parentDir = resolveParentDir(realRoot, segments.slice(0, -1), create);
		if (!parentDir) return null;
		const file = path.join(/* turbopackIgnore: true */ parentDir, segments.at(-1)!);
		const meta = `${file}${META_SUFFIX}`;
		if (!isStrictlyInside(realRoot, file) || !isStrictlyInside(realRoot, meta)) {
			throw new Error("Blob key escapes the store root");
		}
		return { realRoot, file, meta };
	}

	return {
		async put(key, body, contentType) {
			if (!(body instanceof Uint8Array)) {
				throw new TypeError("Blob body must be a Uint8Array");
			}
			const resolvedType = typeof contentType === "string" && contentType.trim()
				? contentType.trim()
				: DEFAULT_CONTENT_TYPE;
			const located = locate(key, true)!;
			const fileInfo = inspectContainedFile(located.realRoot, located.file, "Blob path");
			if (fileInfo.exists && !fileInfo.stat.isFile()) {
				throw new Error("Blob path is not a regular file");
			}
			const metaInfo = inspectContainedFile(located.realRoot, located.meta, "Blob metadata path");
			if (metaInfo.exists && !metaInfo.stat.isFile()) {
				throw new Error("Blob metadata path is not a regular file");
			}

			// Write sidecar metadata first so concurrent readers never observe a
			// brand-new blob before its contentType is in place.
			writeFileAtomicSync(located.meta, JSON.stringify({ contentType: resolvedType }));
			try {
				writeFileAtomicSync(located.file, body);
			} catch (error) {
				if (!fileInfo.exists) {
					try { fs.unlinkSync(/* turbopackIgnore: true */ located.meta); } catch { /* ignore */ }
				}
				throw error;
			}
		},

		async get(key): Promise<BlobObject | null> {
			const located = locate(key, false);
			if (!located) return null;
			const fileInfo = inspectContainedFile(located.realRoot, located.file, "Blob path");
			if (!fileInfo.exists || !fileInfo.stat.isFile()) return null;
			const bytes = readRegularFileSync(fileInfo.realPath, "Blob path");
			if (bytes === null) return null;
			return {
				body: new Uint8Array(bytes),
				contentType: readContentType(located.realRoot, located.meta),
				contentLength: bytes.byteLength,
			};
		},

		async head(key): Promise<BlobHead | null> {
			const located = locate(key, false);
			if (!located) return null;
			const fileInfo = inspectContainedFile(located.realRoot, located.file, "Blob path");
			if (!fileInfo.exists || !fileInfo.stat.isFile()) return null;
			return {
				contentType: readContentType(located.realRoot, located.meta),
				contentLength: fileInfo.stat.size,
			};
		},

		async delete(key): Promise<void> {
			const located = locate(key, false);
			if (!located) return;
			const fileInfo = inspectContainedFile(located.realRoot, located.file, "Blob path");
			if (fileInfo.exists && !fileInfo.stat.isFile()) {
				throw new Error("Blob path is not a regular file");
			}
			const metaInfo = inspectContainedFile(located.realRoot, located.meta, "Blob metadata path");
			if (metaInfo.exists && !metaInfo.stat.isFile()) {
				throw new Error("Blob metadata path is not a regular file");
			}
			for (const info of [fileInfo, metaInfo]) {
				if (!info.exists) continue;
				try {
					fs.unlinkSync(/* turbopackIgnore: true */ info.realPath);
				} catch (error) {
					if (!isNotFound(error)) throw error;
				}
			}
			removeLeftoverTemps(located.file);
			removeLeftoverTemps(located.meta);
		},
	};
}

/** The process-wide fs blob store, swapped out via configureStores() in tests/PR 6 wiring. */
export const fsBlobStore = createFsBlobStore();
