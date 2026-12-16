import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hostedMode } from "../../core/hosted.ts";
import { serverExecute } from "../tool-execute.ts";
import {
	capOutput,
	compileGlob,
	formatSize,
	GREP_MAX_LINE_LENGTH,
	MAX_OUTPUT_BYTES,
	sourceSearchRoots,
	toHostedDisplayPath,
	truncateGrepLine,
	walkFiles,
	WALK_TIMEOUT_MS,
} from "./fs-shared.ts";
import { resolvePolicy } from "./file-access.ts";

/**
 * The grep tool — sources v1 (2026-09-19): pi's dist/core/tools/grep.js
 * ported to a pure-Node scan (pi shells out to rg). Schemas and output
 * formats are pi-verbatim — `relative/path:LINE: text` matches,
 * `relative/path-LINE- text` context lines, the 500-char line cap, the
 * "use read to see full lines" notice. Deltas: home-anchored default,
 * .gitignore replaced by hard noise exclusions, binary detection via NUL
 * sniff, a 2MB file cap, ReDoS guard, and a wall-clock timeout with partial
 * results. Read-only by construction.
 */

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 10_000;
const MAX_CONTEXT_LINES = 20;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_FILES = 25_000;
const MAX_REGEX_PATTERN_CHARS = 500;
const MAX_LITERAL_PATTERN_CHARS = 2_000;
const MAX_QUANTIFIER_BOUND = 1_000;
const MAX_UNBOUNDED_QUANTIFIERS = 8;
const MAX_REGEX_LINE_SCAN_CHARS = 65_536;
const BINARY_SNIFF_BYTES = 8_192;
const CHUNK_BYTES = 64 * 1024;

/** Conservative linear-time ReDoS screen for model-chosen grep regexes:
 *  rejects oversized patterns, nested quantifiers (`(a+)+`, `([a-z]+)*`,
 *  `(a?)+`, `((a+)){2,}`), quantified alternations (`(a|aa)+`), backreferences,
 *  excessive explicit `{m,n}` bounds, and chained unbounded quantifiers. */
function validateGrepRegex(pattern: string): void {
	if (pattern.length > MAX_REGEX_PATTERN_CHARS) {
		throw new Error(`Invalid regex: pattern exceeds ${MAX_REGEX_PATTERN_CHARS} characters`);
	}
	const groupStack: Array<{ hasQuantifier: boolean; hasAlt: boolean }> = [];
	let inCharClass = false;
	let unboundedCount = 0;

	const parseQuantifier = (
		idx: number,
	): { kind: "none" } | { kind: "quant"; repeats: boolean; unbounded: boolean; end: number } => {
		const ch = pattern[idx];
		if (ch === "+" || ch === "*") {
			const end = pattern[idx + 1] === "?" ? idx + 1 : idx;
			return { kind: "quant", repeats: true, unbounded: true, end };
		}
		if (ch === "?") {
			const end = pattern[idx + 1] === "?" ? idx + 1 : idx;
			return { kind: "quant", repeats: false, unbounded: false, end };
		}
		if (ch === "{") {
			const close = pattern.indexOf("}", idx + 1);
			if (close !== -1) {
				const body = pattern.slice(idx + 1, close);
				const match = /^(\d+)(?:,(\d*))?$/.exec(body);
				if (match) {
					const min = Number(match[1]);
					const hasComma = match[2] !== undefined;
					const max = !hasComma ? min : match[2] === "" ? Infinity : Number(match[2]);
					if (min > MAX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_QUANTIFIER_BOUND)) {
						throw new Error(`Invalid regex: quantifier bound exceeds ${MAX_QUANTIFIER_BOUND}`);
					}
					const end = pattern[close + 1] === "?" ? close + 1 : close;
					return { kind: "quant", repeats: max > 1, unbounded: !Number.isFinite(max), end };
				}
			}
		}
		return { kind: "none" };
	};

	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "\\") {
			const next = pattern[i + 1];
			if (!inCharClass && next !== undefined) {
				if ((next >= "1" && next <= "9") || next === "k") {
					throw new Error("Invalid regex: backreferences are not allowed (use literal=true or simplify the pattern)");
				}
			}
			i++;
			continue;
		}
		if (inCharClass) {
			if (ch === "]") inCharClass = false;
			continue;
		}
		if (ch === "[") {
			inCharClass = true;
			continue;
		}
		if (ch === "(") {
			groupStack.push({ hasQuantifier: false, hasAlt: false });
			// Skip group introducer tokens like `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`
			if (pattern[i + 1] === "?") {
				const p2 = pattern[i + 2];
				if (p2 === ":" || p2 === "=" || p2 === "!") {
					i += 2;
				} else if (p2 === "<") {
					const p3 = pattern[i + 3];
					if (p3 === "=" || p3 === "!") {
						i += 3;
					} else {
						const endName = pattern.indexOf(">", i + 3);
						if (endName !== -1) i = endName;
					}
				}
			}
			continue;
		}
		if (ch === "|") {
			if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasAlt = true;
			continue;
		}
		if (ch === ")") {
			const group = groupStack.pop() ?? { hasQuantifier: false, hasAlt: false };
			const next = parseQuantifier(i + 1);
			if (next.kind === "quant") {
				if (next.unbounded) {
					unboundedCount++;
					if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
						throw new Error("Invalid regex: too many unbounded quantifiers (use literal=true or simplify the pattern)");
					}
				}
				if ((group.hasQuantifier || group.hasAlt) && next.repeats) {
					throw new Error("Invalid regex: nested quantifiers are not allowed (use literal=true or simplify the pattern)");
				}
				if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasQuantifier = true;
				i = next.end;
			} else if (groupStack.length > 0) {
				if (group.hasQuantifier) groupStack[groupStack.length - 1]!.hasQuantifier = true;
				if (group.hasAlt) groupStack[groupStack.length - 1]!.hasAlt = true;
			}
			continue;
		}
		const quant = parseQuantifier(i);
		if (quant.kind === "quant") {
			if (quant.unbounded) {
				unboundedCount++;
				if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
					throw new Error("Invalid regex: too many unbounded quantifiers (use literal=true or simplify the pattern)");
				}
			}
			if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasQuantifier = true;
			i = quant.end;
		}
	}
}

function buildLineMatcher(pattern: string, literal: boolean, ignoreCase: boolean): (line: string) => boolean {
	if (literal) {
		if (pattern.length > MAX_LITERAL_PATTERN_CHARS) {
			throw new Error(`Search pattern exceeds ${MAX_LITERAL_PATTERN_CHARS} characters`);
		}
		if (ignoreCase) {
			const needle = pattern.toLowerCase();
			return (line) => line.toLowerCase().includes(needle);
		}
		return (line) => line.includes(pattern);
	}
	validateGrepRegex(pattern);
	let regex: RegExp;
	try {
		regex = new RegExp(pattern, ignoreCase ? "i" : undefined);
	} catch (err) {
		throw new Error(`Invalid regex: ${(err as Error).message}`);
	}
	return (line) => regex.test(line.length > MAX_REGEX_LINE_SCAN_CHARS ? line.slice(0, MAX_REGEX_LINE_SCAN_CHARS) : line);
}

/** Read a regular non-binary text file up to MAX_FILE_BYTES without OOMing.
 *  Returns null if the file is non-regular, binary (NUL in first 8KB), larger
 *  than MAX_FILE_BYTES, unreadable, or aborted. */
async function readBoundedTextFile(filePath: string, signal?: AbortSignal): Promise<string | null> {
	let preStat;
	try {
		preStat = await fs.stat(filePath);
	} catch {
		return null;
	}
	if (!preStat.isFile() || preStat.size > MAX_FILE_BYTES) return null;

	let handle: import("node:fs/promises").FileHandle;
	try {
		handle = await fs.open(filePath, "r");
	} catch {
		return null;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
		const chunks: Buffer[] = [];
		let total = 0;
		let sniffedBytes = 0;
		while (true) {
			if (signal?.aborted) return null;
			const toRead = Math.min(CHUNK_BYTES, MAX_FILE_BYTES + 1 - total);
			const buf = Buffer.alloc(toRead);
			const { bytesRead } = await handle.read(buf, 0, toRead, null);
			if (bytesRead === 0) break;
			const slice = buf.subarray(0, bytesRead);
			if (sniffedBytes < BINARY_SNIFF_BYTES) {
				const checkLen = Math.min(bytesRead, BINARY_SNIFF_BYTES - sniffedBytes);
				if (slice.subarray(0, checkLen).includes(0)) return null;
				sniffedBytes += checkLen;
			}
			total += bytesRead;
			if (total > MAX_FILE_BYTES) return null;
			chunks.push(slice);
		}
		return Buffer.concat(chunks, total).toString("utf-8");
	} catch {
		return null;
	} finally {
		await handle.close();
	}
}

const grepInput = Type.Object({
	pattern: Type.String({ minLength: 1, description: "Search pattern (regex or literal string)" }),
	path: Type.Optional(
		Type.String({ description: "Directory or file to search. Default: home when unrestricted, all allowed folders when restricted. Explicit relative paths are home-relative." }),
	),
	glob: Type.Optional(Type.String({ description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" })),
	ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default: false)" })),
	literal: Type.Optional(
		Type.Boolean({ description: "Treat pattern as literal string instead of regex (default: false)" }),
	),
	context: Type.Optional(
		Type.Integer({ minimum: 0, description: "Number of lines to show before and after each match (default: 0)" }),
	),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of matches to return (default: 100)" })),
});

export const grepTool: AgentTool<typeof grepInput> = {
	name: "grep",
	label: "grep",
	description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers; default searches of allowed folders use absolute paths. Use ls without a path to discover allowed roots. Ignores node_modules, .git, and Library directories, and skips known sensitive locations (e.g. ~/.ssh, ~/.aws, ~/.claude, browser profiles and UPsolve Learn credential stores), plus .env/.env.* files. Output is truncated to ${DEFAULT_LIMIT} matches or ${formatSize(MAX_OUTPUT_BYTES)} (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
	parameters: grepInput,
	execute: serverExecute("grep", grepInput, async (input, ctx) => {
		if (ctx?.signal?.aborted) return "Operation aborted";
		const hosted = hostedMode();
		const policy = resolvePolicy();
		const { roots, notices, multiRoot } = sourceSearchRoots(input.path, policy);

		const matchLine = buildLineMatcher(input.pattern, Boolean(input.literal), Boolean(input.ignoreCase));
		const globMatch = input.glob ? compileGlob(input.glob) : null;
		const contextValue = input.context && input.context > 0 ? Math.min(input.context, MAX_CONTEXT_LINES) : 0;
		const effectiveLimit = Math.max(1, Math.min(input.limit ?? DEFAULT_LIMIT, MAX_LIMIT));

		// One collection budget for the entire union, not 10s per root.
		const files: { filePath: string; searchPath: string; isDirectory: boolean }[] = [];
		const deadline = Date.now() + WALK_TIMEOUT_MS;
		let timedOut = false;
		let aborted = false;
		for (const searchPath of roots) {
			const displaySearchPath = hosted ? toHostedDisplayPath(searchPath) : searchPath;
			let stat;
			try { stat = await fs.stat(searchPath); }
			catch { throw new Error(`Path not found: ${displaySearchPath}`); }
			const isDirectory = stat.isDirectory();
			if (!isDirectory) {
				if (!stat.isFile()) throw new Error(`Not a regular file: ${displaySearchPath}`);
				files.push({ filePath: searchPath, searchPath, isDirectory });
			} else {
				const result = await walkFiles(searchPath, (filePath) => {
					if (globMatch && !globMatch(path.relative(searchPath, filePath).split(path.sep).join("/"))) return false;
					if (files.length >= MAX_GREP_FILES) return true;
					files.push({ filePath, searchPath, isDirectory });
					return false;
				}, ctx?.signal, { policy, deadline });
				timedOut ||= result.timedOut;
				aborted ||= result.aborted;
			}
			if (timedOut || aborted || files.length >= MAX_GREP_FILES) break;
		}

		const outLines: string[] = [];
		let outBytes = 0;
		let matchCount = 0;
		let limitReached = false;
		let outputBudgetExceeded = false;
		let linesTruncated = false;
		// The scan phase is bounded too (2026-09-19): the walk's 10s deadline
		// bounds COLLECTION, but reading every collected file was unbounded —
		// the grep that outlived its turn by minutes. Same budget, checked per
		// file and periodically per line; abort lands mid-scan with partial results.
		const scanDeadline = Date.now() + WALK_TIMEOUT_MS;
		let scanTimedOut = false;

		for (const { filePath, searchPath, isDirectory } of files) {
			if (ctx?.signal?.aborted) {
				aborted = true;
				break;
			}
			if (Date.now() > scanDeadline) {
				scanTimedOut = true;
				break;
			}
			if (matchCount >= effectiveLimit) {
				limitReached = true;
				break;
			}
			if (outputBudgetExceeded) break;

			const content = await readBoundedTextFile(filePath, ctx?.signal);
			if (ctx?.signal?.aborted) {
				aborted = true;
				break;
			}
			if (content === null) continue;

			const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
			const rel = multiRoot
				? (hosted ? toHostedDisplayPath(filePath) : filePath)
				: isDirectory
					? path.relative(searchPath, filePath).split(path.sep).join("/")
					: path.basename(filePath);

			for (let i = 0; i < lines.length; i++) {
				if ((i & 0xff) === 0) {
					if (ctx?.signal?.aborted) {
						aborted = true;
						break;
					}
					if (Date.now() > scanDeadline) {
						scanTimedOut = true;
						break;
					}
				}
				if (matchLine(lines[i]!)) {
					if (matchCount >= effectiveLimit) {
						limitReached = true;
						break;
					}
					matchCount++;
					const start = contextValue > 0 ? Math.max(1, i + 1 - contextValue) : i + 1;
					const end = contextValue > 0 ? Math.min(lines.length, i + 1 + contextValue) : i + 1;
					for (let current = start; current <= end; current++) {
						const { text, wasTruncated } = truncateGrepLine(lines[current - 1] ?? "");
						if (wasTruncated) linesTruncated = true;
						// pi's format: ':' for match lines, '-' for context lines.
						const formatted = current === i + 1 ? `${rel}:${current}: ${text}` : `${rel}-${current}- ${text}`;
						outLines.push(formatted);
						outBytes += (outLines.length > 1 ? 1 : 0) + Buffer.byteLength(formatted, "utf-8");
						if (outBytes > MAX_OUTPUT_BYTES + 1024) {
							outputBudgetExceeded = true;
							break;
						}
					}
					if (outputBudgetExceeded) break;
				}
			}
			if (aborted || scanTimedOut || limitReached || outputBudgetExceeded) break;
		}

		const finish = (body: string): string => notices.length ? `${body}\n\n[${notices.join(". ")}]` : body;
		if (aborted) {
			return finish(outLines.length > 0
				? `${capOutput(outLines).content}\n\n[search aborted — partial results]`
				: "Search aborted before any results.");
		}
		if (outLines.length === 0) {
			return finish(timedOut || scanTimedOut
				? `Search timed out after 10s with no matches yet. Narrow the search to a subdirectory.`
				: "No matches found");
		}
		const { content, truncated } = capOutput(outLines);
		if (limitReached || matchCount >= effectiveLimit) notices.push(`${effectiveLimit} matches limit reached`);
		if (linesTruncated) notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
		if (truncated) notices.push(`${formatSize(MAX_OUTPUT_BYTES)} limit reached`);
		if (timedOut || scanTimedOut) notices.push("search timed out after 10s — partial results, narrow the directory");
		return finish(content);
	}),
};
