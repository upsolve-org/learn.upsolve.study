import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownerPaths } from "../../../config.ts";
import { hostedMode } from "../../core/hosted.ts";
import { currentOwnerId } from "../../core/owner-scope.ts";

/** Learner-source policy seam, based on lickbot's #157. The server supplies
 * current preferences per operation; agents never import the settings store.
 * Mandatory sensitive/credential denials remain in fs-shared, independently
 * of this OPTIONAL boundary. Empty is closed only when restricted is true.
 *
 * In HOSTED_MODE, the boundary is MANDATORY and non-overridable: every file
 * read is jailed strictly to the active owner's uploads directory (and fails
 * closed with zero accessible folders when no owner scope is active). */
export interface FileAccessPolicy {
	restricted: boolean;
	folders: readonly string[];
	error?: string;
}
export interface ResolvedFileAccessPolicy {
	restricted: boolean;
	folders: readonly string[];
	unavailable: readonly string[];
}

const OPEN_POLICY: FileAccessPolicy = { restricted: false, folders: [] };
const MAX_SYMLINK_DEPTH = 40;
const VIRTUAL_UPLOAD_PATH_RE =
	/^\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/\\\0]+)$/i;

let currentPolicy: () => FileAccessPolicy = () => OPEN_POLICY;

export function setFileAccessPolicy(provider: () => FileAccessPolicy): void { currentPolicy = provider; }

type UploadPathResolver = (rawPath: string) => Promise<string | null> | string | null;
let currentUploadPathResolver: UploadPathResolver | null = null;

/** Server-wired seam for owner-scoped web uploads (`/uploads/<uuid>/<name>`).
 *  Agents never import config/stores; the server composition root installs it. */
export function setUploadPathResolver(resolver: UploadPathResolver | null): void { currentUploadPathResolver = resolver; }

export function hasUploadPathResolver(): boolean { return currentUploadPathResolver !== null; }

/** Mandatory hosted policy: jailed to the active owner's uploads directory, or
 *  closed empty when no owner scope is active. */
export function hostedFileAccessPolicy(): FileAccessPolicy {
	const owner = currentOwnerId();
	if (!owner) return { restricted: true, folders: [] };
	return { restricted: true, folders: [path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads)] };
}

/** Verify a resolved upload candidate canonically lives inside the current
 *  owner's uploads directory and is a regular file (prevents symlink escapes). */
function verifyWithinUploadsJail(candidate: string): string | null {
	if (!candidate || candidate.includes("\0")) return null;
	const uploadsRoot = path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads);
	let realUploadsRoot: string;
	let realTarget: string;
	try {
		realUploadsRoot = fs.realpathSync.native(/* turbopackIgnore: true */ uploadsRoot);
		if (!fs.statSync(/* turbopackIgnore: true */ realUploadsRoot).isDirectory()) return null;
		if (hostedMode()) {
			const realOwnerRoot = fs.realpathSync.native(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ ownerPaths().data));
			if (!isWithin(realUploadsRoot, realOwnerRoot)) return null;
		}
		realTarget = fs.realpathSync.native(/* turbopackIgnore: true */ candidate);
		if (!fs.statSync(/* turbopackIgnore: true */ realTarget).isFile()) return null;
	} catch {
		return null;
	}
	if (!isWithin(realTarget, realUploadsRoot)) return null;
	if (comparisonPath(realTarget) === comparisonPath(realUploadsRoot)) return null;
	return realTarget;
}

export async function resolveUploadPath(rawPath: string): Promise<string | null> {
	if (typeof rawPath !== "string" || rawPath.includes("\0")) return null;
	if (hostedMode() && !currentOwnerId()) return null;
	const resolved = currentUploadPathResolver ? await currentUploadPathResolver(rawPath) : null;
	if (!resolved || typeof resolved !== "string") return null;
	return verifyWithinUploadsJail(resolved);
}

export function fileAccessPolicy(): FileAccessPolicy {
	if (hostedMode()) return hostedFileAccessPolicy();
	let policy: FileAccessPolicy;
	try { policy = currentPolicy(); }
	catch { throw new Error("File-access configuration error: preferences cannot be read. Repair File access in Settings → Agent → Tools."); }
	if (policy?.error) throw new Error(policy.error);
	if (!policy || typeof policy.restricted !== "boolean" || !Array.isArray(policy.folders) || policy.folders.some((folder) => typeof folder !== "string" || !path.isAbsolute(folder) || folder.includes("\0"))) {
		throw new Error("File-access configuration error: invalid policy. Repair File access in Settings → Agent → Tools.");
	}
	return policy;
}

/** Comparison only: preserve the accepted #421 Windows namespace/ADS
 * semantics. The returned spelling is never used for opening a file. */
export function comparisonPath(absolute: string): string {
	let normalized = path.resolve(absolute);
	if (process.platform === "win32") {
		if (/^\\\\[?.]\\UNC\\/i.test(normalized)) normalized = `\\\\${normalized.slice(8)}`;
		else if (/^\\\\[?.]\\/.test(normalized)) normalized = normalized.slice(4);
		const base = path.basename(normalized);
		const stream = base.indexOf(":");
		if (stream !== -1) normalized = path.join(path.dirname(normalized), base.slice(0, stream));
	}
	return normalized;
}

/** Segment-aware containment; ignoreCase is ONLY for the existing home
 * denylist. Do not globally casefold configured allowed folders. */
export function isWithin(absolute: string, root: string, ignoreCase = false): boolean {
	let child = comparisonPath(absolute);
	let parent = comparisonPath(root);
	if (ignoreCase) { child = child.toLowerCase(); parent = parent.toLowerCase(); }
	const rel = path.relative(parent, child);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realSourcePathInternal(absolute: string, depth: number): string {
	if (absolute.includes("\0")) {
		throw new Error("Access denied: file path contains invalid null byte.");
	}
	if (depth > MAX_SYMLINK_DEPTH) {
		const err = new Error(`Too many levels of symbolic links: ${absolute}`) as NodeJS.ErrnoException;
		err.code = "ELOOP";
		throw err;
	}
	try { return fs.realpathSync.native(/* turbopackIgnore: true */ absolute); }
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		// Follow dangling symlinks so a link inside an allowed root pointing to
		// a missing target outside the root cannot masquerade as an allowed path.
		try {
			if (fs.lstatSync(/* turbopackIgnore: true */ absolute).isSymbolicLink()) {
				const target = fs.readlinkSync(/* turbopackIgnore: true */ absolute);
				const resolvedTarget = path.resolve(path.dirname(absolute), target);
				return realSourcePathInternal(resolvedTarget, depth + 1);
			}
		} catch (linkError) {
			const linkCode = (linkError as NodeJS.ErrnoException).code;
			if (linkCode !== "ENOENT" && linkCode !== "ENOTDIR") throw linkError;
		}
		const parent = path.dirname(absolute);
		return parent === absolute ? absolute : path.join(/* turbopackIgnore: true */ realSourcePathInternal(parent, depth), path.basename(absolute));
	}
}

/** The accepted strict canonical resolver, including missing descendants and
 * dangling symlinks. Loops/permissions must not turn a source into an
 * unchecked lexical path. */
export function realSourcePath(absolute: string): string {
	return realSourcePathInternal(absolute, 0);
}

/** One snapshot per tool call, shared by every root in a multi-root search.
 * Unmounted/unreadable roots never become a default-home fallback. */
export function resolvePolicy(policy: FileAccessPolicy = fileAccessPolicy()): ResolvedFileAccessPolicy {
	const hosted = hostedMode();
	const effective = hosted ? hostedFileAccessPolicy() : policy;
	if (effective.error) throw new Error(effective.error);
	if (!effective.restricted) return { restricted: false, folders: [], unavailable: [] };
	let realOwnerRoot: string | null = null;
	if (hosted) {
		try {
			realOwnerRoot = fs.realpathSync.native(/* turbopackIgnore: true */ path.resolve(/* turbopackIgnore: true */ ownerPaths().data));
		} catch {
			return { restricted: true, folders: [], unavailable: effective.folders.map((folder) => `Unavailable allowed folder: ${folder}`) };
		}
	}
	const folders: string[] = [];
	const unavailable: string[] = [];
	for (const folder of effective.folders) {
		try {
			const real = fs.realpathSync.native(/* turbopackIgnore: true */ folder);
			if (!fs.statSync(/* turbopackIgnore: true */ real).isDirectory()) throw new Error("not a directory");
			if (realOwnerRoot && !isWithin(real, realOwnerRoot)) throw new Error("outside owner root");
			fs.accessSync(/* turbopackIgnore: true */ real, fs.constants.R_OK | fs.constants.X_OK);
			if (folders.some((root) => isWithin(real, root))) continue;
			for (let i = folders.length - 1; i >= 0; i--) if (isWithin(folders[i]!, real)) folders.splice(i, 1);
			folders.push(real);
		} catch { unavailable.push(`Unavailable allowed folder: ${folder}`); }
	}
	return { restricted: true, folders, unavailable };
}

/** Recognize a virtual `/uploads/<uuid>/<filename>` path after `path.resolve(home, raw)`
 *  (needed by synchronous admission gates such as `jobs.ts` in hosted mode). */
function parseHostedUploadVirtualAlias(absolute: string): { id: string; filename: string } | null {
	let posix = absolute.replace(/\\/g, "/");
	if (process.platform === "win32") {
		const homeRoot = path.parse(os.homedir()).root.replace(/\\/g, "/");
		if (homeRoot && posix.toLowerCase().startsWith(homeRoot.toLowerCase())) {
			posix = `/${posix.slice(homeRoot.length)}`;
		}
	}
	const match = VIRTUAL_UPLOAD_PATH_RE.exec(posix);
	if (!match) return null;
	const [, id, filename] = match;
	if (!id || !filename || filename === "." || filename === "..") return null;
	if (process.platform === "win32" && filename.includes(":")) return null;
	return { id, filename };
}

/** Accept only canonical source locations contained by the snapshot. Source
 * symlinks resolve before containment; a link cannot escape the chosen roots.
 * fs-shared runs its mandatory named AND canonical denials before this gate. */
export function guardSourcePath(absolute: string, policy?: ResolvedFileAccessPolicy): string {
	if (typeof absolute !== "string" || absolute.includes("\0")) {
		throw new Error("Access denied: invalid file path.");
	}
	if (hostedMode()) {
		if (!currentOwnerId()) {
			throw new Error("Access denied: hosted file access requires an active owner scope.");
		}
		const hostedPolicy = resolvePolicy(hostedFileAccessPolicy());
		const virtualAlias = parseHostedUploadVirtualAlias(absolute);
		const candidate = virtualAlias
			? path.join(/* turbopackIgnore: true */ ownerPaths().uploads, virtualAlias.id, virtualAlias.filename)
			: absolute;
		const real = realSourcePath(candidate);
		if (!hostedPolicy.folders.some((folder) => isWithin(real, folder))) {
			throw new Error("Access denied: hosted access is restricted to your uploads directory.");
		}
		if (virtualAlias) {
			let isFile = false;
			try { isFile = fs.statSync(/* turbopackIgnore: true */ real).isFile(); } catch { isFile = false; }
			if (!isFile) {
				throw new Error("Access denied: uploaded file not found in your uploads directory.");
			}
		}
		return real;
	}
	const resolvedPolicy = policy ?? resolvePolicy();
	const real = realSourcePath(absolute);
	if (resolvedPolicy.restricted && !resolvedPolicy.folders.some((folder) => isWithin(real, folder))) {
		throw new Error(
			`Access denied: ${absolute} is outside the allowed folders, or no allowed folders are available. ` +
			"Use ls without a path to list allowed folders, or ask the learner to adjust File access in Settings → Agent → Tools.",
		);
	}
	return real;
}
