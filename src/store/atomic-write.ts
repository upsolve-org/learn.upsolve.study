/**
 * Crash-safe file replacement for the store adapters (#403).
 *
 * writeFileAtomicSync(file, text) writes a temp beside the target, fsyncs it,
 * and renames it over the target. On this path readers see the old bytes or
 * the complete new bytes. Callers keep building the exact bytes and keep
 * their own mkdirSync. Previously in-place writers explicitly opt into the
 * Windows compatibility fallback; previously atomic writers do not.
 *
 *   writeFileAtomicSync(file, JSON.stringify(record, null, "\t"));
 *   writeFileAtomicSync(AUTH_FILE, text, { mode: 0o600 }); // secrets
 *   removeLeftoverTemps(file); // after deleting `file`
 *
 * Limits:
 *  - The rename path protects against process interruption during writes.
 *    The folder is not fsynced: this is not a power-loss durability guarantee.
 *  - No locking: two writers of one file still race, and the last one wins.
 *  - Windows refuses to rename over files another process holds open
 *    (antivirus, the Search indexer, backup tools). The rename is retried for
 *    about 100 ms, blocking the thread. If still held, only callers with
 *    allowInPlaceFallback save in place (the pre-#403 interruption risk),
 *    and never through a symlink.
 *    The fsynced temp stays until that write lands, and is kept if it fails
 *    midway. Other callers throw, leaving the old file untouched.
 *  - Rename replaces the named path, including a symlink, not its referent.
 *  - Crashes can leave `<file>.tmp-<uuid>` beside the target. Store listings
 *    only read names ending in .json or .md, so they skip it.
 *  - New files get `mode` (default 0o666 minus umask), not the old file's.
 */

import fs from "node:fs"; // default import on purpose: tests patch fs.renameSync on this object, namespace imports would not see it
import path from "node:path";
import { randomUUID } from "node:crypto";

const TEMP_MARKER = ".tmp-";
const RENAME_RETRY_MS = 100;
const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

export interface WriteFileAtomicOptions {
	mode?: number;
	allowInPlaceFallback?: boolean;
}

function assertValidFilePath(file: string, fnName: string): void {
	if (typeof file !== "string" || file.length === 0) {
		throw new TypeError(`${fnName}: file path must be a non-empty string`);
	}
	if (file.includes("\0")) {
		throw new RangeError(`${fnName}: file path must not contain a null byte`);
	}
}

function parseOptions(options?: WriteFileAtomicOptions): { mode?: number; allowInPlaceFallback: boolean } {
	if (options === undefined) return { allowInPlaceFallback: false };
	if (options === null || typeof options !== "object") {
		throw new TypeError("writeFileAtomicSync: options must be an object");
	}
	const { mode, allowInPlaceFallback = false } = options;
	if (mode !== undefined) {
		if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o777) {
			throw new RangeError("writeFileAtomicSync: options.mode must be an integer between 0o000 and 0o777");
		}
	}
	if (typeof allowInPlaceFallback !== "boolean") {
		throw new TypeError("writeFileAtomicSync: options.allowInPlaceFallback must be a boolean");
	}
	return { mode, allowInPlaceFallback };
}

function writeDataToFdSync(fd: number, data: string | Uint8Array): void {
	if (typeof data === "string") {
		fs.writeFileSync(fd, data, "utf-8");
	} else {
		fs.writeFileSync(fd, data);
	}
}

function closeFdSafe(fd: number, primaryError: unknown): void {
	try {
		fs.closeSync(fd);
	} catch (closeError) {
		if (primaryError === undefined) throw closeError;
	}
}

function errorCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

/** Replace `file` with `data` (UTF-8 string or raw bytes). Throws on failure,
 *  with the old file untouched, except when the in-place fallback fails midway:
 *  then the temp file beside it keeps the complete new bytes. */
export function writeFileAtomicSync(
	file: string,
	data: string | Uint8Array,
	options?: WriteFileAtomicOptions,
): void {
	assertValidFilePath(file, "writeFileAtomicSync");
	if (typeof data !== "string" && !(data instanceof Uint8Array)) {
		throw new TypeError("writeFileAtomicSync: data must be a string or Uint8Array");
	}
	const { mode, allowInPlaceFallback } = parseOptions(options);
	const tmp = `${file}${TEMP_MARKER}${randomUUID()}`;
	let tempCreated = false;
	let keepTemp = false;
	try {
		const fd = fs.openSync(tmp, "wx", mode ?? 0o666);
		tempCreated = true;
		let writeErr: unknown;
		try {
			if (mode !== undefined) fs.fchmodSync(fd, mode); // umask may have cleared bits of the create mode
			writeDataToFdSync(fd, data);
			fs.fsyncSync(fd);
		} catch (error) {
			writeErr = error;
			throw error;
		} finally {
			closeFdSafe(fd, writeErr);
		}
		// `file` goes to renameSync exactly as given: test fault hooks match on it.
		if (renameRetryingSync(tmp, file, allowInPlaceFallback)) {
			keepTemp = true; // temp was renamed onto `file`
			return;
		}
		const target = fs.openSync(file, "w", mode ?? 0o666); // held past the retry: save in place, as before #403
		let fallbackErr: unknown;
		try {
			if (mode !== undefined) fs.fchmodSync(target, mode);
			keepTemp = true; // target is now truncated; if writing fails midway, keep the complete temp
			writeDataToFdSync(target, data);
			fs.fsyncSync(target);
			keepTemp = false; // in-place save landed; remove temp in finally
		} catch (error) {
			fallbackErr = error;
			throw error;
		} finally {
			closeFdSafe(target, fallbackErr);
		}
		console.warn(`[store] ${file} is held open by another program; saved it in place`);
	} finally {
		if (tempCreated && !keepTemp) removeTemp(tmp);
	}
}

/** Delete temp files that crashes left beside `file`. Call it after deleting `file`,
 *  or leftovers would keep the deleted record's newest bytes on disk. */
export function removeLeftoverTemps(file: string): void {
	assertValidFilePath(file, "removeLeftoverTemps");
	const base = path.basename(file);
	if (!base) return;
	const dir = path.dirname(file);
	const prefix = `${base}${TEMP_MARKER}`;
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		// No folder means no leftovers. Anything else is reported, not thrown:
		// the record itself is already deleted.
		const code = errorCode(error);
		if (code !== "ENOENT" && code !== "ENOTDIR") console.warn(`[store] could not look for temp files beside ${file}:`, error);
		return;
	}
	for (const name of names) if (name.startsWith(prefix)) removeTemp(path.join(dir, name));
}

function isSafeForInPlaceFallback(file: string): boolean {
	try {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat) return true;
		return stat.isFile() && !stat.isSymbolicLink();
	} catch {
		return false; // can't verify it isn't a symlink or directory: refuse fallback
	}
}

/** True when the rename landed. False only when the caller allows the
 *  Windows compatibility fallback and sharing violations outlast the retry. */
function renameRetryingSync(tmp: string, file: string, allowInPlaceFallback: boolean): boolean {
	const deadline = performance.now() + RENAME_RETRY_MS;
	for (let delay = 5; ; delay = Math.min(delay * 2, 40)) {
		try {
			fs.renameSync(tmp, file);
			return true;
		} catch (error) {
			if (!isSharingViolation(error, file)) throw error;
			const remaining = deadline - performance.now();
			if (remaining <= 0) {
				// Opening a symlink with "w" would truncate its referent instead of
				// replacing the named path. Retrying may succeed; fallback must not.
				if (allowInPlaceFallback && isSafeForInPlaceFallback(file)) return false;
				throw error;
			}
			Atomics.wait(SLEEP_ARRAY, 0, 0, Math.min(delay, Math.ceil(remaining))); // sleep without spinning
		}
	}
}

/** Windows rename errors that held handles explain (on the target, or on
 *  the fresh temp file when scanners open it). Read-only files or folders
 *  at the target fail the same way, but waiting can't fix those. */
function isSharingViolation(error: unknown, file: string): boolean {
	const code = errorCode(error);
	if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) return false;
	let stat: fs.Stats | undefined;
	try {
		stat = fs.statSync(file, { throwIfNoEntry: false });
	} catch {
		return false; // can't tell: report the rename error itself
	}
	if (!stat) return true; // no target yet: the handle is on the temp file
	return stat.isFile() && (stat.mode & 0o200) !== 0;
}

function removeTemp(tmp: string): void {
	try {
		fs.unlinkSync(tmp); // not rmSync: on Node 25 for Windows it silently skips paths with non-ASCII characters
	} catch (error) {
		if (errorCode(error) !== "ENOENT") console.warn(`[store] could not remove temp file ${tmp}:`, error); // harmless: listings skip it
	}
}
