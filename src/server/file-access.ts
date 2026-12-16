/** Current optional learner-source preferences, wired by the server
 * composition root into the #157 policy seam. Mandatory #421 protection
 * stays in fs-shared; do NOT add a whole data/userData denial here.
 *
 * In HOSTED_MODE, learner-configured folders are ignored and every access is
 * strictly jailed to the active owner's uploads directory (or closed empty
 * when no owner scope is active). */
import os from "node:os";
import path from "node:path";
import { ownerPaths } from "../../config.ts";
import type { FileAccessPolicy } from "../agent/tools/file-access.ts";
import { hostedMode } from "../core/hosted.ts";
import { currentOwnerId } from "../core/owner-scope.ts";
import { readFileAccessSettings } from "../store/settings.ts";

export function expandFolder(folder: string, home: string = os.homedir()): string {
	if (typeof folder !== "string" || folder.includes("\0")) {
		throw new Error("Invalid file-access folder for this server filesystem");
	}
	if (folder === "~") return path.resolve(home);
	if (folder.startsWith("~/")) return path.resolve(home, folder.slice(2));
	if (!path.isAbsolute(folder)) throw new Error("Invalid file-access folder for this server filesystem");
	return path.resolve(folder);
}

export function fileAccessPolicy(): FileAccessPolicy {
	if (hostedMode()) {
		const owner = currentOwnerId();
		if (!owner) return { restricted: true, folders: [] };
		return { restricted: true, folders: [path.resolve(/* turbopackIgnore: true */ ownerPaths().uploads)] };
	}
	const result = readFileAccessSettings();
	if (!result.ok) return { restricted: true, folders: [], error: result.error };
	return { restricted: result.settings.restricted, folders: result.settings.folders.map((folder) => expandFolder(folder)) };
}

/** Safe UI diagnostic, no raw JSON/file contents. A corrupt record must
 * not make the restriction toggle appear safely OFF while reads are blocked. */
export function fileAccessConfigurationError(): string | null {
	if (hostedMode()) return null;
	const result = readFileAccessSettings();
	return result.ok ? null : result.error;
}
