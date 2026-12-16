import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hostedMode } from "../../core/hosted.ts";
import { serverExecute } from "../tool-execute.ts";
import {
	capOutput,
	formatSize,
	MAX_OUTPUT_BYTES,
	resolveSourcePath,
	sanitizeHostedError,
	sourceSearchRoots,
	toHostedDisplayPath,
} from "./fs-shared.ts";
import { resolvePolicy } from "./file-access.ts";

/**
 * The ls tool — sources v1 (2026-09-19): a Node port of pi's
 * dist/core/tools/ls.js, home-anchored (fs-shared.ts). Schemas and the
 * output format are pi-verbatim; the only semantic deltas: the default
 * directory is the learner's home, and the path description says so.
 * Read-only by construction — readdir/stat only, no mutation APIs.
 */

const DEFAULT_LIMIT = 500;
const MAX_LS_LIMIT = 10_000;

const lsInput = Type.Object({
	path: Type.Optional(
		Type.String({ description: "Directory to list. Default: home when unrestricted, the allowed folder paths when restricted. Explicit relative paths are home-relative." }),
	),
	limit: Type.Optional(
		Type.Integer({ description: "Maximum number of entries to return (default: 500)" }),
	),
});

export const lsTool: AgentTool<typeof lsInput> = {
	name: "ls",
	label: "ls",
	description: `List directory contents, or list the allowed folder paths when restriction is enabled and no path is supplied. Inspect a listed folder by supplying its path. Returns entries sorted alphabetically, with '/' suffix for directories. Includes dotfiles. Output is truncated to ${DEFAULT_LIMIT} entries or ${formatSize(MAX_OUTPUT_BYTES)} (whichever is hit first).`,
	parameters: lsInput,
	execute: serverExecute("ls", lsInput, async (input, ctx) => {
		if (ctx?.signal?.aborted) return "Operation aborted";
		const hosted = hostedMode();
		const policy = resolvePolicy();
		if (!input.path && policy.restricted) {
			const { roots, notices } = sourceSearchRoots(undefined, policy);
			const limit = Math.max(0, Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LS_LIMIT));
			const displayRoots = hosted ? roots.map((root) => toHostedDisplayPath(root)) : roots;
			const { content, truncated } = capOutput(["Allowed folders:", ...displayRoots.slice(0, limit)]);
			if (roots.length > limit) notices.push(`${limit} entries limit`);
			if (truncated) notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit`);
			return notices.length ? `${content}\n\n[${notices.join(". ")}]` : content;
		}
		const dirPath = resolveSourcePath(input.path, policy);
		const displayDir = hosted ? toHostedDisplayPath(dirPath) : dirPath;

		let stat;
		try {
			stat = await fs.stat(dirPath);
		} catch {
			throw new Error(`Path not found: ${displayDir}`);
		}
		if (!stat.isDirectory()) throw new Error(`Not a directory: ${displayDir}`);

		let entries: string[];
		try {
			entries = await fs.readdir(dirPath);
		} catch (e) {
			throw new Error(`Cannot read directory: ${hosted ? sanitizeHostedError(e, displayDir) : (e as Error).message}`);
		}

		// pi: alphabetical, case-insensitive.
		entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

		const effectiveLimit = Math.max(0, Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LS_LIMIT));
		const lines: string[] = [];
		let entryLimitReached = false;
		for (const entry of entries) {
			if (ctx?.signal?.aborted) {
				if (lines.length === 0) return "Operation aborted";
				break;
			}
			if (lines.length >= effectiveLimit) {
				entryLimitReached = true;
				break;
			}
			try {
				const fullPath = policy.restricted ? resolveSourcePath(path.join(dirPath, entry), policy) : path.join(dirPath, entry);
				const entryStat = await fs.stat(fullPath);
				lines.push(entryStat.isDirectory() ? `${entry}/` : entry);
			} catch {
				// pi: skip entries it cannot stat (and in restricted/hosted mode, entries that escape the jail)
			}
		}

		const { content, truncated } = capOutput(lines);
		if (lines.length === 0) return "Directory is empty";
		const notices: string[] = [];
		if (entryLimitReached) notices.push(`${effectiveLimit} entries limit`);
		if (truncated) notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit`);
		return notices.length > 0 ? `${content}\n\n[Truncated: ${notices.join(", ")}]` : content;
	}),
};
