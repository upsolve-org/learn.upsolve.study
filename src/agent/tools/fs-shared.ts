import * as fsSync from "node:fs";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AUTH_FILE, baseDataRoot, ownerPaths } from "../../../config.ts";
import { hostedMode } from "../../core/hosted.ts";
import { currentOwnerId } from "../../core/owner-scope.ts";
import {
	comparisonPath,
	guardSourcePath,
	hasUploadPathResolver,
	isWithin,
	realSourcePath as realOrMissing,
	resolvePolicy,
	resolveUploadPath,
	type ResolvedFileAccessPolicy,
} from "./file-access.ts";

/**
 * Shared plumbing for the learner-filesystem tools (ls / find / grep) —
 * sources v1 (2026-09-19): the agent locates and reads the learner's files
 * itself, so paths need no UI affordance (user decision: no attachments —
 * the learner references files in messages; the agent finds them).
 *
 * Safety posture (user-locked): READ-ONLY by construction — no shell-out,
 * no user-controlled process args, no mutation APIs anywhere here. The one
 * deliberate scope widening vs pi: relative paths and default roots resolve
 * against the LEARNER'S HOME, not a project cwd — the harness has no
 * meaningful working directory, and "find my notes" should just work.
 * The carve-out: sensitive home locations, dotenv files, and the app's
 * configured credential stores are refused by the resolver and skipped by
 * walks — whatever a tool reads is sent to the model provider. This is
 * path-based defense in depth, not a sandbox or content-redaction system.
 *
 * Ported behaviors (mirroring pi's dist/core/tools/{ls,find,grep}.js): the
 * schemas, descriptions, output formats, and truncation notices are copied
 * verbatim except where semantics differ (home default, no .gitignore —
 * replaced by hard noise exclusions).
 */

/** 50KB — pi's DEFAULT_MAX_BYTES, the output ceiling for every fs tool. */
export const MAX_OUTPUT_BYTES = 50 * 1024;
/** pi's grep line-truncation length (GREP_MAX_LINE_LENGTH). */
export const GREP_MAX_LINE_LENGTH = 500;
/** Wall-clock budget for tree walks (find/grep over a whole home dir). */
export const WALK_TIMEOUT_MS = 10_000;
/** Maximum directory nesting depth for tree walks (guards pathological trees). */
export const MAX_WALK_DEPTH = 64;
/** Maximum directory entries examined per tree walk (bounds CPU/memory). */
export const MAX_WALK_ENTRIES = 100_000;
/** Maximum brace expansion alternatives (prevents exponential brace bombs). */
const MAX_BRACE_EXPANSIONS = 64;
/** Maximum glob pattern length (prevents pathological regex construction). */
const MAX_GLOB_LENGTH = 512;

/** Virtual hosted upload file path: `/uploads/<uuid>/<filename>`. */
export const HOSTED_UPLOAD_FILE_RE =
	/^\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/\\\0]+)$/i;

/**
 * Directory names never entered during walks. node_modules/.git mirror pi's
 * fd/rg defaults; Library/.Trash are the home-root noise the user approved
 * (2026-09-19) — caches, app support, and the trash live under them.
 * Explicit paths (ls/read of ~/Library/…) are NOT filtered — only walks.
 */
const EXCLUDED_DIR_NAMES = new Set(["node_modules", ".git", "Library", ".Trash"]);

/**
 * Home-relative locations the tools never read or walk into: credential
 * stores, keys, other agents' session transcripts and settings, browser
 * profiles. Unlike EXCLUDED_DIR_NAMES these are refused for explicit paths
 * too (resolveSourcePath), not only skipped by walks. Matched
 * case-insensitively, including on case-sensitive filesystems.
 */
const SENSITIVE_HOME_PATHS = [
	".claude",
	".codex",
	".cursor",
	".gemini",
	".ssh",
	".gnupg",
	".aws",
	".azure",
	".config/gcloud",
	".kube",
	".docker",
	".netrc",
	".npmrc",
	".pypirc",
	".git-credentials",
	"Library/Keychains",
	"Library/Cookies",
	"Library/Safari",
	"Library/Application Support/Google/Chrome",
	"Library/Application Support/BraveSoftware",
	"Library/Application Support/Microsoft Edge",
	"Library/Application Support/Firefox",
	".mozilla",
	".config/google-chrome",
	".config/chromium",
	".config/BraveSoftware",
	".config/microsoft-edge",
	"AppData/Local/Google/Chrome",
	"AppData/Local/BraveSoftware",
	"AppData/Local/Microsoft/Edge",
	"AppData/Roaming/Mozilla",
];

/** Templates are deliberately included: their names do not guarantee safe contents. */
const ENV_FILE = /^\.env(\..*)?$/i;
const SUBSCRIPTION_FILES = ["chatgpt-credentials.json", "github-copilot-credentials.json", "xai-credentials.json"];
// Match the actual writers in store/auth.ts and electron/{chatgpt,subscription-store}.cjs.
const CREDENTIAL_TEMP = /^(?:\.auth\.json\.tmp-\d+|(?:chatgpt|github-copilot|xai)-credentials\.json\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp)$/i;
const ATOMIC_TEMP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function credentialFiles(authFile: string): string[] {
	return [authFile, ...SUBSCRIPTION_FILES.map((name) => path.join(/* turbopackIgnore: true */ path.dirname(authFile), name))];
}

function isCredentialTemp(absolute: string, directory: string, authBasename: string): boolean {
	const file = comparisonPath(absolute);
	if (path.relative(comparisonPath(directory), path.dirname(file)) !== "") return false;
	const name = path.basename(file);
	const prefix = `${authBasename}.tmp-`;
	return CREDENTIAL_TEMP.test(name) ||
		(name.toLowerCase().startsWith(prefix.toLowerCase()) && ATOMIC_TEMP_UUID.test(name.slice(prefix.length)));
}

/** String-only check, also usable with synthetic home/credential locations.
 *  The runtime guard below additionally resolves both sources and protected roots.
 *  Only credentials are app-private denials: learning data remains readable. */
export function isSensitivePath(absolute: string, home: string = os.homedir(), authFile: string = AUTH_FILE): boolean {
	const file = comparisonPath(absolute);
	return ENV_FILE.test(path.basename(file)) ||
		SENSITIVE_HOME_PATHS.some((p) => isWithin(file, path.join(home, p), true)) ||
		credentialFiles(authFile).some((p) => isWithin(file, p)) ||
		isCredentialTemp(file, path.dirname(authFile), path.basename(comparisonPath(authFile)));
}

/** An unrelated inaccessible/broken protected root must not break ordinary
 *  notes. Its named location remains denied; a source's OWN realpath errors
 *  still fail closed in checkedSourcePath, never opening its unchecked alias. */
function protectedRealPath(absolute: string): string {
	try { return realOrMissing(absolute); } catch { return absolute; }
}

/** Expand actual spellings of each protected home location, segment by
 *  segment. On a case-sensitive filesystem .ssh and .SSH can BOTH exist
 *  and lead to different targets; named and canonical denials must agree.
 *  Only list the fixed locations' parent directories, never file contents.
 *  The directory-reader argument lets tests model case-sensitive listings
 *  on any host, without mounting a volume or touching real private paths. */
export function sensitiveHomeLocations(
	home: string,
	readDirectory: (directory: string) => readonly string[] = (directory) => fsSync.readdirSync(/* turbopackIgnore: true */ directory),
): string[] {
	const listings = new Map<string, readonly string[]>();
	const entries = (directory: string): readonly string[] => {
		if (!listings.has(directory)) {
			try { listings.set(directory, readDirectory(directory)); }
			catch { listings.set(directory, []); }
		}
		return listings.get(directory)!;
	};
	return SENSITIVE_HOME_PATHS.flatMap((location) => {
		let candidates = [home];
		for (const segment of location.split("/")) {
			candidates = candidates.flatMap((parent) => {
				const variants = entries(parent).filter((entry) => entry.toLowerCase() === segment.toLowerCase());
				return (variants.length ? variants : [segment]).map((name) => path.join(/* turbopackIgnore: true */ parent, name));
			});
		}
		return candidates;
	});
}

/** One snapshot per resolution/walk, not per visited entry. Resolve protected
 *  roots too: a sensitive directory or AUTH_FILE can itself be a symlink to
 *  a location outside home. Never read credential contents or app records. */
function sourcePathCheck(home = os.homedir()): (absolute: string) => boolean {
	const homeRoots = sensitiveHomeLocations(home).map(protectedRealPath);
	const files = credentialFiles(AUTH_FILE).map(protectedRealPath);
	const credentialDir = protectedRealPath(path.dirname(AUTH_FILE));
	return (absolute) => isSensitivePath(absolute, home) ||
		homeRoots.some((p) => isWithin(absolute, p, true)) ||
		files.some((p) => isWithin(absolute, p)) || isCredentialTemp(absolute, credentialDir, path.basename(comparisonPath(AUTH_FILE)));
}

function checkedSourcePath(absolute: string, denied: (absolute: string) => boolean): string {
	const refuse = () => {
		const target = hostedMode() ? "that path" : absolute;
		throw new Error(
			`Access denied: ${target} is a protected location. Learner file tools cannot open it. ` +
			"Do not paste credentials or private transcripts into chat. Use another source or a manually reviewed, non-sensitive excerpt.",
		);
	};
	if (denied(absolute)) refuse();
	const real = realOrMissing(absolute);
	if (denied(real)) refuse();
	return real;
}

/** Map a canonical disk path inside the active owner's uploads directory to its
 *  virtual `/uploads/...` spelling in HOSTED_MODE so LH_DATA_DIR and host paths
 *  are never disclosed in tool outputs or error messages. */
export function toHostedDisplayPath(absolute: string, fallback = "/uploads"): string {
	if (!hostedMode()) return absolute;
	if (!currentOwnerId()) return fallback;
	const uploadsRoot = path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads);
	let realUploadsRoot = uploadsRoot;
	try {
		realUploadsRoot = fsSync.realpathSync.native(/* turbopackIgnore: true */ uploadsRoot);
	} catch {
		// Uploads directory may not exist yet; compare against the resolved root.
	}
	for (const root of [realUploadsRoot, uploadsRoot]) {
		if (isWithin(absolute, root)) {
			const rel = path.relative(comparisonPath(root), comparisonPath(absolute)).split(path.sep).join("/");
			return rel && rel !== "." ? `/uploads/${rel}` : "/uploads";
		}
	}
	return fallback;
}

/** Sanitize Node filesystem errors in HOSTED_MODE so raw syscall messages never
 *  leak LH_DATA_DIR, owner UUIDs, or host directory structure. */
export function sanitizeHostedError(error: unknown, displayPath?: string): string {
	const raw = error instanceof Error ? error.message : String(error);
	if (!hostedMode()) return raw;
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	const suffix = displayPath ? ` (${displayPath})` : "";
	if (code === "ENOENT") return `ENOENT: no such file or directory${suffix}`;
	if (code === "EACCES" || code === "EPERM") return `Permission denied${suffix}`;
	if (code === "EISDIR") return `EISDIR: path is a directory${suffix}`;
	if (code === "ENOTDIR") return `ENOTDIR: not a directory${suffix}`;
	if (code === "ELOOP") return `ELOOP: too many levels of symbolic links${suffix}`;
	if (error && typeof error === "object" && "path" in error) {
		return code ? `${code}: file operation failed${suffix}` : `File operation failed${suffix}`;
	}
	const dataRoot = baseDataRoot();
	const sensitivePrefixes = [
		ownerPaths().uploads,
		ownerPaths().data,
		path.dirname(ownerPaths().data),
		dataRoot,
		os.homedir(),
	].filter(Boolean);
	const rawCheck = process.platform === "win32" ? raw.toLowerCase() : raw;
	for (const prefix of sensitivePrefixes) {
		const checkPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
		if (rawCheck.includes(checkPrefix)) return `File operation failed${suffix}`;
	}
	return raw;
}

function parseHostedVirtualPath(raw: string):
	| { kind: "root" }
	| { kind: "upload-file"; virtualPath: string }
	| { kind: "subpath"; segments: string[] }
	| { kind: "invalid" }
	| null {
	if (raw === "/uploads" || raw === "/uploads/") return { kind: "root" };
	if (!raw.startsWith("/uploads/")) return null;
	if (raw.includes("\\") || raw.includes("\0")) return { kind: "invalid" };
	const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
	const rest = trimmed.slice("/uploads/".length);
	if (!rest) return { kind: "root" };
	const segments = rest.split("/");
	if (segments.some((seg) => !seg || seg === "." || seg === ".." || (process.platform === "win32" && seg.includes(":")))) {
		return { kind: "invalid" };
	}
	if (HOSTED_UPLOAD_FILE_RE.test(trimmed)) {
		return { kind: "upload-file", virtualPath: trimmed };
	}
	return { kind: "subpath", segments };
}

function resolveHostedSourcePath(p?: string): string {
	if (!currentOwnerId()) {
		throw new Error("Access denied: hosted file access requires an active owner scope.");
	}
	if (p !== undefined && typeof p !== "string") {
		throw new Error("Access denied: invalid file path.");
	}
	if (!p || !p.trim()) {
		throw new Error("Access denied: hosted access is restricted to your uploads directory.");
	}
	if (p.includes("\0")) {
		throw new Error("Access denied: file path contains invalid null byte.");
	}
	// Never expand `~` or relative paths against host HOME/cwd in hosted mode.
	if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
		throw new Error("Access denied: hosted access is restricted to your uploads directory.");
	}
	const virtual = parseHostedVirtualPath(p);
	let real: string;
	if (virtual) {
		if (virtual.kind === "invalid") {
			throw new Error("Access denied: hosted access is restricted to your uploads directory.");
		}
		if (virtual.kind === "root") {
			real = guardSourcePath(path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads));
		} else if (virtual.kind === "upload-file") {
			// Pass the virtual alias to guardSourcePath so file-existence checks
			// for cross-tenant UUIDs remain strictly enforced.
			real = guardSourcePath(virtual.virtualPath);
		} else {
			const candidate = path.join(/* turbopackIgnore: true */ ownerPaths().uploads, ...virtual.segments);
			real = guardSourcePath(candidate);
		}
	} else {
		if (!path.isAbsolute(p)) {
			throw new Error("Access denied: hosted access is restricted to your uploads directory.");
		}
		// Run guardSourcePath BEFORE sensitive-path checks so out-of-jail host
		// paths always fail with the generic hosted denial (never leaking host paths).
		real = guardSourcePath(p);
	}
	const denied = sourcePathCheck();
	if (denied(real)) {
		throw new Error(
			"Access denied: that path is a protected location. Learner file tools cannot open it. " +
			"Do not paste credentials or private transcripts into chat. Use another source or a manually reviewed, non-sensitive excerpt.",
		);
	}
	return real;
}

/** Relative/absent → home; leading ~ expands, ~user stays literal. Return
 *  the CHECKED canonical location for IO, not an unchecked symlink alias.
 *  In HOSTED_MODE, strictly jails to the active owner's uploads directory
 *  (supporting virtual `/uploads/...` paths and never expanding `~`/relative).
 *  These path checks are not protection against a hostile concurrent OS user. */
export function resolveSourcePath(p?: string, policy?: ResolvedFileAccessPolicy): string {
	if (hostedMode()) return resolveHostedSourcePath(p);
	const home = os.homedir();
	const resolved = !p ? home : p === "~" || p.startsWith("~/") || p.startsWith(`~${path.sep}`)
		? path.join(home, p.slice(1))
		: path.resolve(home, p);
	return guardSourcePath(checkedSourcePath(resolved, sourcePathCheck(home)), policy);
}

/** Async companion to `resolveSourcePath` that also honors the server-wired
 *  upload resolver (7-day TTL + symlink containment) for virtual
 *  `/uploads/<uuid>/<filename>` paths when installed. */
export async function resolveSourcePathAsync(p?: string, policy?: ResolvedFileAccessPolicy): Promise<string> {
	if (hostedMode()) {
		if (!currentOwnerId()) {
			throw new Error("Access denied: hosted file access requires an active owner scope.");
		}
		if (typeof p === "string" && p.includes("\0")) {
			throw new Error("Access denied: file path contains invalid null byte.");
		}
		const trimmed = typeof p === "string" ? p.trim() : "";
		if (trimmed && HOSTED_UPLOAD_FILE_RE.test(trimmed) && hasUploadPathResolver()) {
			const uploaded = await resolveUploadPath(trimmed);
			if (!uploaded) {
				throw new Error("Access denied: uploaded file is unavailable, expired, or outside your uploads directory.");
			}
			return resolveHostedSourcePath(uploaded);
		}
		return resolveHostedSourcePath(p);
	}
	if (typeof p === "string" && HOSTED_UPLOAD_FILE_RE.test(p.trim()) && hasUploadPathResolver()) {
		const uploaded = await resolveUploadPath(p.trim());
		if (uploaded) {
			return checkedSourcePath(uploaded, sourcePathCheck());
		}
	}
	return resolveSourcePath(p, policy);
}

/** Explicit paths retain their HOME meaning. Only an omitted directory in
 * restricted mode selects the union of available roots, never home.
 * In HOSTED_MODE, caller-supplied policies cannot widen access beyond the
 * active owner's uploads directory. */
export function sourceSearchRoots(p?: string, policy: ResolvedFileAccessPolicy = resolvePolicy()): { roots: string[]; notices: string[]; multiRoot: boolean } {
	if (hostedMode()) {
		if (!currentOwnerId()) {
			throw new Error("Access denied: hosted file access requires an active owner scope.");
		}
		if (p) return { roots: [resolveHostedSourcePath(p)], notices: [], multiRoot: false };
		const hostedPolicy = resolvePolicy();
		const roots: string[] = [];
		for (const folder of hostedPolicy.folders) {
			try { roots.push(resolveHostedSourcePath(folder)); }
			catch { /* skip protected/unavailable */ }
		}
		if (!roots.length) throw new Error("Access denied: no accessible uploads directory.");
		return { roots, notices: [], multiRoot: true };
	}
	if (p || !policy.restricted) return { roots: [resolveSourcePath(p, policy)], notices: [], multiRoot: false };
	const notices = policy.unavailable.length ? [`Skipped ${policy.unavailable.length} unavailable allowed folder(s). Check File access settings`] : [];
	const roots: string[] = [];
	let protectedRoots = 0;
	for (const folder of policy.folders) {
		try { roots.push(resolveSourcePath(folder, policy)); }
		catch { protectedRoots++; }
	}
	if (protectedRoots) notices.push(`Skipped ${protectedRoots} protected allowed folder(s); sensitive-location denials cannot be overridden`);
	if (!roots.length) throw new Error("Access denied: no accessible allowed folders. Add or repair folders in Settings → Agent → Tools → File access.");
	return { roots, notices, multiRoot: true };
}

/** pi's formatSize idiom (50KB prints as "50.0KB"). */
export function formatSize(bytes: number): string {
	return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)}KB` : `${bytes}B`;
}

/** Cap output to MAX_OUTPUT_BYTES on whole lines, pi's truncateHead idiom. */
export function capOutput(lines: string[]): { content: string; truncated: boolean } {
	const out: string[] = [];
	let totalBytes = 0;
	for (const line of lines) {
		const added = (out.length > 0 ? 1 : 0) + Buffer.byteLength(line, "utf-8");
		if (totalBytes + added > MAX_OUTPUT_BYTES) {
			return { content: out.join("\n"), truncated: true };
		}
		out.push(line);
		totalBytes += added;
	}
	return { content: out.join("\n"), truncated: false };
}

/** Expand top-level brace alternatives: '*.{ts,tsx}' → ['*.ts', '*.tsx'].
 *  Capped to MAX_BRACE_EXPANSIONS so adversarial brace chains cannot OOM. */
export function expandBraces(pattern: string): string[] {
	const queue = [pattern];
	const results: string[] = [];
	while (queue.length > 0) {
		const current = queue.shift()!;
		const open = current.indexOf("{");
		const close = open === -1 ? -1 : current.indexOf("}", open);
		if (open === -1 || close === -1) {
			results.push(current);
			if (results.length >= MAX_BRACE_EXPANSIONS) return results;
			continue;
		}
		const before = current.slice(0, open);
		const after = current.slice(close + 1);
		const parts = current.slice(open + 1, close).split(",");
		for (const alt of parts) {
			if (results.length + queue.length >= MAX_BRACE_EXPANSIONS) {
				return results.length > 0 ? results : [pattern];
			}
			queue.push(before + alt + after);
		}
	}
	return results.length > 0 ? results : [pattern];
}

/** Collapse consecutive glob wildcards so repeated double-star chains cannot
 *  produce catastrophic backtracking in the generated RegExp. */
function normalizeGlobWildcards(glob: string): string {
	let s = glob.replace(/\*{3,}/g, "**");
	while (s.includes("**/**")) s = s.replace(/\*\*\/\*\*/g, "**");
	return s;
}

/** Glob → anchored RegExp. '*' stays within a segment, '**' crosses '/',
 *  '?' is one char, everything else literal. */
export function globToRegex(glob: string): RegExp {
	const normalized = normalizeGlobWildcards(glob.slice(0, MAX_GLOB_LENGTH));
	let re = "";
	for (let i = 0; i < normalized.length; i++) {
		const c = normalized[i]!;
		if (c === "*") {
			if (normalized[i + 1] === "*") {
				re += "[\\s\\S]*";
				i++;
				if (normalized[i + 1] === "/") i++; // '**/' also eats the slash
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${re}$`);
}

/** Pre-compile a glob pattern once for repeated matching during tree walks. */
export function compileGlob(pattern: string): (relativePath: string) => boolean {
	if (!pattern || pattern.length > MAX_GLOB_LENGTH) return () => false;
	const matchers = expandBraces(pattern).map((alt) => {
		if (!alt.includes("/")) {
			return { mode: "basename" as const, re: globToRegex(alt) };
		}
		let effective = alt;
		if (!effective.startsWith("/") && !effective.startsWith("**/") && effective !== "**") {
			effective = `**/${effective}`;
		}
		if (effective.startsWith("/")) effective = effective.slice(1);
		return { mode: "path" as const, re: globToRegex(effective) };
	});
	return (relativePath: string) => {
		const posix = relativePath.split(path.sep).join("/");
		const basename = posix.split("/").pop() ?? posix;
		for (const matcher of matchers) {
			if (matcher.re.test(matcher.mode === "basename" ? basename : posix)) return true;
		}
		return false;
	};
}

/**
 * pi/fd's matching rule: a pattern with no slash matches against the
 * BASENAME at any depth; one with a slash matches the relative path, with
 * an implied leading "**-slash" prefix unless it is itself anchored (see
 * the code below — the literal sequence cannot appear in this comment
 * because it terminates block comments).
 */
export function matchGlob(relativePath: string, pattern: string): boolean {
	return compileGlob(pattern)(relativePath);
}

/**
 * Depth-first walk under `root`, never entering EXCLUDED_DIR_NAMES or
 * sensitive locations (isSensitivePath).
 * Tracks visited canonical directories (`realpath` + `dev:ino`) and enforces
 * symlink non-following, containment inside `realRoot`, max depth, max entry
 * count, and `WALK_TIMEOUT_MS` so symlink/mount cycles or massive trees can
 * never cause infinite recursion or hang.
 * `visit` receives absolute file paths; returning true STOPS the walk
 * (find's result limit). The deadline bounds a home-dir walk to
 * WALK_TIMEOUT_MS — partial results are the graceful degradation.
 */
export async function walkFiles(
	root: string,
	visit: (filePath: string) => boolean | Promise<boolean>,
	signal?: AbortSignal,
	options: { policy?: ResolvedFileAccessPolicy; deadline?: number; maxDepth?: number; maxEntries?: number } = {},
): Promise<{ timedOut: boolean; aborted: boolean }> {
	const deadline = options.deadline ?? Date.now() + WALK_TIMEOUT_MS;
	const maxDepth = options.maxDepth ?? MAX_WALK_DEPTH;
	const maxEntries = options.maxEntries ?? MAX_WALK_ENTRIES;
	let timedOut = false;
	let aborted = false;
	if (signal?.aborted) return { timedOut: false, aborted: true };
	const hosted = hostedMode();
	const denied = sourcePathCheck();
	// A caller may supply an alias of home as its root. Start from the real
	// root and compare descendants against the same canonical protected roots.
	const realRoot = hosted
		? resolveHostedSourcePath(root)
		: guardSourcePath(checkedSourcePath(path.resolve(root), denied), options.policy);

	const visitedDirs = new Set<string>();
	const recordVisitedDir = async (dir: string): Promise<boolean> => {
		const pathKey = `p:${comparisonPath(dir)}`;
		if (visitedDirs.has(pathKey)) return false;
		let stat: import("node:fs").BigIntStats;
		try {
			stat = await fs.stat(dir, { bigint: true });
		} catch {
			return false;
		}
		if (!stat.isDirectory()) return false;
		const inoKey = stat.ino !== 0n ? `i:${stat.dev}:${stat.ino}` : null;
		if (inoKey && visitedDirs.has(inoKey)) return false;
		visitedDirs.add(pathKey);
		if (inoKey) visitedDirs.add(inoKey);
		return true;
	};

	if (!(await recordVisitedDir(realRoot))) {
		return { timedOut: false, aborted: false };
	}

	let examinedEntries = 0;

	const walkDir = async (dir: string, depth: number): Promise<boolean> => {
		if (Date.now() > deadline) {
			timedOut = true;
			return true; // stop
		}
		if (signal?.aborted) {
			aborted = true;
			return true; // stop — abort yields partial results, not a throw
		}
		let entries: import("node:fs").Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return false; // unreadable dir (permissions): skip, keep walking
		}
		for (const entry of entries) {
			if (Date.now() > deadline) {
				timedOut = true;
				return true;
			}
			if (signal?.aborted) {
				aborted = true;
				return true;
			}
			examinedEntries++;
			if (examinedEntries > maxEntries) {
				return true;
			}
			// Never follow symlinks during tree walks (prevents cycles and jail escapes).
			if (entry.isSymbolicLink()) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (depth >= maxDepth) continue;
				if (EXCLUDED_DIR_NAMES.has(entry.name) || denied(full)) continue;
				// Verify via lstat + realpath that junctions/mount points cannot escape
				// realRoot or form cycles even when Dirent reports isDirectory().
				let realSub: string;
				try {
					const lst = await fs.lstat(full);
					if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
					realSub = await fs.realpath(full);
				} catch {
					continue;
				}
				if (!isWithin(realSub, realRoot) || denied(realSub)) continue;
				if (!(await recordVisitedDir(realSub))) continue;
				if (await walkDir(realSub, depth + 1)) return true;
			} else if (entry.isFile()) {
				if (denied(full)) continue;
				if (hosted) {
					// Belt-and-suspenders in HOSTED_MODE: verify regular file & canonical containment.
					try {
						const lst = await fs.lstat(full);
						if (lst.isSymbolicLink() || !lst.isFile()) continue;
						const realFile = await fs.realpath(full);
						if (!isWithin(realFile, realRoot) || denied(realFile)) continue;
						if (await visit(realFile)) return true;
					} catch {
						continue;
					}
				} else {
					if (await visit(full)) return true;
				}
			}
		}
		return false;
	};

	await walkDir(realRoot, 0);
	return { timedOut, aborted };
}

/** True if the first 8KB chunk contains a NUL byte — pi/rg's binary skip.
 *  Checks stat.isFile() before opening so FIFOs/devices never hang. */
export async function isBinaryFile(filePath: string): Promise<boolean> {
	const pre = await fs.stat(filePath);
	if (!pre.isFile()) return true;
	const handle = await fs.open(filePath, "r");
	try {
		if (!(await handle.stat()).isFile()) return true;
		const buf = Buffer.alloc(8192);
		const { bytesRead } = await handle.read(buf, 0, 8192, 0);
		return buf.subarray(0, bytesRead).includes(0);
	} finally {
		await handle.close();
	}
}

/** pi's GREP_MAX_LINE_LENGTH line truncation (no mid-word care, hard cap). */
export function truncateGrepLine(line: string): { text: string; wasTruncated: boolean } {
	if (line.length <= GREP_MAX_LINE_LENGTH) return { text: line, wasTruncated: false };
	return { text: `${line.slice(0, GREP_MAX_LINE_LENGTH)}… [truncated]`, wasTruncated: true };
}
