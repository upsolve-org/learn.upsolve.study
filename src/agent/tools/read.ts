import * as fs from "node:fs/promises";
import { Type } from "typebox";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hostedMode } from "../../core/hosted.ts";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import {
	formatSize,
	resolveSourcePathAsync,
	sanitizeHostedError,
	toHostedDisplayPath,
} from "./fs-shared.ts";
import { MAX_LEARNER_IMAGE_BYTES } from "./learner-image-dimensions.ts";
import { detectSupportedImageMimeType, processImage } from "../image-processing/index.ts";

/**
 * The read tool — sources v0 (2026-09): a Node port of pi's read semantics
 * for the learner's local files. The flow is learner-owned: he pastes file
 * paths into the chat, the agent reads on its own terms (nothing is
 * auto-injected). Broad local reads remain the scope, except the shared
 * sensitive-location/credential denials and optional folder boundary in fs-shared.ts; this is not a sandbox.
 *
 * Ported behaviors (mirroring pi's dist/core/tools/read.js):
 * - text files: utf-8, offset (1-indexed) / limit slicing, and the
 *   2000-line / 50KB truncation ceiling with actionable "use offset=N"
 *   continuation notices — a huge file never silently floods the context.
 * - image files (jpg/png/gif/webp/bmp): returned as native image content
 *   parts so the vision-capable model actually SEES them (teacher's
 *   glm-5.3-flash accepts image input per pi's zai catalog; tool-execute's
 *   toToolResult maps ImageFileResult to pi's ImageContent).
 * - unreadable/missing files throw — pi turns that into an error tool
 *   result the model sees and recovers from.
 *
 * Usage guidance ships in the description (the self-contained-tools
 * principle, user-decided 2026-09: system prompts reference only
 * always-on tools — read IS always-on, but its doctrine still lives here).
 */

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
/** Files up to 4 MiB are read in full (bounded) for exact total-line counts;
 *  larger files stream in 64 KiB chunks so a 500 MB file never OOMs Node. */
const MAX_FULL_READ_BYTES = 4 * 1024 * 1024;
/** Maximum bytes scanned while streaming through a giant file to reach `offset`. */
const MAX_TEXT_SCAN_BYTES = 10 * 1024 * 1024;
const IMAGE_SNIFF_BYTES = 4_100;
const STREAM_CHUNK_BYTES = 64 * 1024;

const readInput = Type.Object({
	path: Type.String({ minLength: 1, description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Integer({ minimum: 1, description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of lines to read" })),
});

/** Decode at most `maxBytes` of UTF-8 from `buf` without splitting a multi-byte sequence. */
function sliceUtf8Bytes(buf: Buffer, maxBytes: number): string {
	if (buf.byteLength <= maxBytes) return buf.toString("utf-8");
	let end = maxBytes;
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf-8");
}

/** Slice + truncate the text body, pi's continuation-notice style. */
function readTextSlice(text: string, offset: number | undefined, limit: number | undefined): string {
	const allLines = text.split("\n");
	const totalLines = allLines.length;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	if (startLine >= totalLines) {
		throw new Error(`Offset ${offset} is beyond end of file (${totalLines} lines total)`);
	}
	// honor an explicit limit first (never beyond EOF)
	let selected = allLines.slice(startLine, limit !== undefined ? startLine + limit : totalLines);
	// then the 2000-line ceiling
	let truncatedBy: "lines" | "bytes" | null = null;
	if (selected.length > MAX_LINES) {
		selected = selected.slice(0, MAX_LINES);
		truncatedBy = "lines";
	}
	// then the 50KB ceiling
	if (Buffer.byteLength(selected.join("\n"), "utf-8") > MAX_BYTES) {
		while (selected.length > 0 && Buffer.byteLength(selected.join("\n"), "utf-8") > MAX_BYTES) {
			selected.pop();
		}
		truncatedBy = "bytes";
	}
	if (truncatedBy === "bytes" && selected.length === 0) {
		// Single line alone exceeded 50KB — return a bounded UTF-8 prefix rather than an empty 1-0 loop.
		const prefix = sliceUtf8Bytes(Buffer.from(allLines[startLine]!, "utf-8"), MAX_BYTES);
		return `${prefix}\n\n[Showing lines ${startLine + 1}-${startLine + 1} of ${totalLines} (${formatSize(MAX_BYTES)} limit; line truncated). Use offset=${startLine + 2} to continue.]`;
	}
	if (truncatedBy === null) {
		const remaining = totalLines - (startLine + selected.length);
		if (remaining > 0) {
			return `${selected.join("\n")}\n\n[${remaining} more lines in file. Use offset=${startLine + selected.length + 1} to continue.]`;
		}
		return selected.join("\n");
	}
	const endLineDisplay = startLine + selected.length;
	const reason =
		truncatedBy === "lines" ? `${MAX_LINES} line limit` : `${formatSize(MAX_BYTES)} limit`;
	return `${selected.join("\n")}\n\n[Showing lines ${startLine + 1}-${endLineDisplay} of ${totalLines} (${reason}). Use offset=${endLineDisplay + 1} to continue.]`;
}

/** Read remaining bytes from an open handle up to `maxBytes` (including `initial`).
 *  Returns null if the stream exceeds `maxBytes`. */
async function readRemainingBounded(
	handle: import("node:fs/promises").FileHandle,
	initial: Buffer,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<Buffer | null> {
	if (initial.byteLength > maxBytes) return null;
	const chunks: Buffer[] = initial.byteLength > 0 ? [initial] : [];
	let total = initial.byteLength;
	while (true) {
		signal?.throwIfAborted();
		const toRead = Math.min(STREAM_CHUNK_BYTES, maxBytes + 1 - total);
		const buf = Buffer.alloc(toRead);
		const { bytesRead } = await handle.read(buf, 0, toRead, total);
		if (bytesRead === 0) break;
		total += bytesRead;
		if (total > maxBytes) return null;
		chunks.push(buf.subarray(0, bytesRead));
	}
	return Buffer.concat(chunks, total);
}

/** Stream a large text file (> 4 MiB) in 64 KiB chunks in O(1) memory,
 *  stopping as soon as offset+limit / MAX_LINES / MAX_BYTES / MAX_TEXT_SCAN_BYTES
 *  is reached. Never buffers the full file or an unbounded single line. */
async function streamTextSlice(
	handle: import("node:fs/promises").FileHandle,
	initial: Buffer,
	fileSize: number,
	offset: number | undefined,
	limit: number | undefined,
	signal: AbortSignal | undefined,
	startPosition: number,
): Promise<string> {
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	const effectiveLimit = limit !== undefined ? Math.min(limit, MAX_LINES) : MAX_LINES;
	let currentLineIdx = 0;
	let bytesScanned = 0;
	let nextFilePos = startPosition;
	const selected: string[] = [];
	let selectedBytes = 0;
	let lineChunks: Buffer[] = [];
	let lineBytes = 0;
	let singleLineTruncated = false;
	const truncation: { by: "lines" | "bytes" | null } = { by: null };
	let hasMoreAfterSlice = false;
	let reachedEof = false;
	let stopReading = false;
	const readBuf = Buffer.alloc(STREAM_CHUNK_BYTES);

	const processChunk = (chunk: Buffer): void => {
		bytesScanned += chunk.byteLength;
		let pos = 0;
		while (pos < chunk.byteLength && !stopReading) {
			if (currentLineIdx < startLine) {
				const nl = chunk.indexOf(0x0a, pos);
				if (nl === -1) {
					pos = chunk.byteLength;
				} else {
					currentLineIdx++;
					pos = nl + 1;
				}
				continue;
			}
			const nl = chunk.indexOf(0x0a, pos);
			const segEnd = nl === -1 ? chunk.byteLength : nl;
			const segLen = segEnd - pos;
			const lineBudget = selected.length === 0 ? MAX_BYTES : MAX_BYTES - selectedBytes - 1;
			if (lineBytes + segLen > lineBudget) {
				if (selected.length === 0) {
					const take = Math.max(0, MAX_BYTES - lineBytes);
					if (take > 0) {
						lineChunks.push(Buffer.from(chunk.subarray(pos, pos + take)));
						lineBytes += take;
					}
					singleLineTruncated = true;
					truncation.by = "bytes";
					hasMoreAfterSlice = true;
					stopReading = true;
					break;
				}
				truncation.by = "bytes";
				hasMoreAfterSlice = true;
				stopReading = true;
				break;
			}
			if (segLen > 0) {
				lineChunks.push(Buffer.from(chunk.subarray(pos, segEnd)));
				lineBytes += segLen;
			}
			if (nl !== -1) {
				const lineStr = Buffer.concat(lineChunks, lineBytes).toString("utf-8");
				lineChunks = [];
				lineBytes = 0;
				const addedBytes = (selected.length > 0 ? 1 : 0) + Buffer.byteLength(lineStr, "utf-8");
				if (selectedBytes + addedBytes > MAX_BYTES) {
					if (selected.length === 0) {
						selected.push(sliceUtf8Bytes(Buffer.from(lineStr, "utf-8"), MAX_BYTES));
						singleLineTruncated = true;
					}
					truncation.by = "bytes";
					hasMoreAfterSlice = true;
					stopReading = true;
					break;
				}
				selected.push(lineStr);
				selectedBytes += addedBytes;
				currentLineIdx++;
				pos = nl + 1;
				if (selected.length >= effectiveLimit) {
					if (limit === undefined || limit > MAX_LINES) truncation.by = "lines";
					if (pos < chunk.byteLength || nextFilePos < fileSize) {
						hasMoreAfterSlice = true;
					}
					stopReading = true;
					break;
				}
			} else {
				pos = chunk.byteLength;
			}
		}
	};

	if (initial.byteLength > 0) processChunk(initial);

	while (!stopReading) {
		if (bytesScanned >= MAX_TEXT_SCAN_BYTES) {
			if (selected.length === 0 && currentLineIdx < startLine) {
				throw new Error(
					`File is too large to seek to line ${offset} (scanned ${formatSize(MAX_TEXT_SCAN_BYTES)} of ${formatSize(fileSize)})`,
				);
			}
			hasMoreAfterSlice = true;
			truncation.by ??= "bytes";
			break;
		}
		signal?.throwIfAborted();
		const toRead = Math.min(STREAM_CHUNK_BYTES, MAX_TEXT_SCAN_BYTES - bytesScanned);
		const { bytesRead } = await handle.read(readBuf, 0, toRead, nextFilePos);
		if (bytesRead === 0) {
			reachedEof = true;
			break;
		}
		nextFilePos += bytesRead;
		processChunk(readBuf.subarray(0, bytesRead));
	}

	if (singleLineTruncated) {
		const prefix = selected.length > 0
			? selected[0]!
			: sliceUtf8Bytes(Buffer.concat(lineChunks, lineBytes), MAX_BYTES);
		return `${prefix}\n\n[Showing line ${startLine + 1} (${formatSize(MAX_BYTES)} limit; line truncated, file is ${formatSize(fileSize)}). Use offset=${startLine + 2} to continue.]`;
	}

	if (reachedEof && !stopReading) {
		if (currentLineIdx < startLine) {
			throw new Error(`Offset ${offset} is beyond end of file (${currentLineIdx + 1} lines total)`);
		}
		if (lineBytes > 0 || selected.length === 0) {
			const tailStr = Buffer.concat(lineChunks, lineBytes).toString("utf-8");
			const addedBytes = (selected.length > 0 ? 1 : 0) + Buffer.byteLength(tailStr, "utf-8");
			if (selectedBytes + addedBytes <= MAX_BYTES) {
				selected.push(tailStr);
			} else {
				truncation.by = "bytes";
				hasMoreAfterSlice = true;
			}
		}
	}

	const endLineDisplay = startLine + selected.length;
	if (truncation.by !== null) {
		const reason = truncation.by === "lines" ? `${MAX_LINES} line limit` : `${formatSize(MAX_BYTES)} limit`;
		return `${selected.join("\n")}\n\n[Showing lines ${startLine + 1}-${endLineDisplay} (${reason}, file is ${formatSize(fileSize)}). Use offset=${endLineDisplay + 1} to continue.]`;
	}
	if (hasMoreAfterSlice) {
		return `${selected.join("\n")}\n\n[More lines remain in file (${formatSize(fileSize)} total). Use offset=${endLineDisplay + 1} to continue.]`;
	}
	return selected.join("\n");
}

/**
 * The read tool, shared verbatim by the prober and the teacher. Sources v1
 * (2026-09-19): the description is pi-verbatim (user: copy tool usage
 * guidance exactly) — the teaching doctrine moved to the shared prompt
 * fragment (prompts/shared/). Relative paths resolve against the
 * learner's home (fs-shared.ts), the harness's anchor.
 */
export type ReadModel = Pick<Model<Api>, "input" | "inputLimits">;

/** One implementation for every learner-file reader. Bind the active model
 * per agent, rather than sharing mutable model state between conversations.
 * Home-relative paths, text slicing and the app's abort guard stay unchanged;
 * image detection/processing and its notes follow native Pi read behavior. */
export function createReadTool(model?: ReadModel): AgentTool<typeof readInput> {
	return {
		name: "read",
		label: "read",
		description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to 2000 lines or 50.0KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete. File access settings and protected-location denials apply; use ls without a path to discover allowed folders when restricted.`,
		parameters: readInput,
		execute: serverExecute("read", readInput, async ({ path: rawPath, offset, limit }, { signal }): Promise<string | ImageFileResult> => {
			signal?.throwIfAborted();
			const hosted = hostedMode();
			const absolute = await resolveSourcePathAsync(rawPath);
			const displayPath = hosted ? toHostedDisplayPath(absolute) : absolute;

			// Stat BEFORE opening so FIFOs/devices never hang fs.open().
			let preStat;
			try {
				preStat = await fs.stat(absolute);
			} catch (err) {
				if (hosted) throw new Error(sanitizeHostedError(err, displayPath));
				throw err;
			}
			if (preStat.isDirectory()) throw new Error(`EISDIR: path is a directory (${displayPath})`);
			if (!preStat.isFile()) throw new Error(`Not a regular file: ${displayPath}`);

			let handle: import("node:fs/promises").FileHandle;
			try {
				handle = await fs.open(absolute, "r");
			} catch (err) {
				if (hosted) throw new Error(sanitizeHostedError(err, displayPath));
				throw err;
			}
			try {
				const stat = await handle.stat();
				if (!stat.isFile()) throw new Error(`Not a regular file: ${displayPath}`);

				// Read initial header once to sniff image magic bytes without double-open TOCTOU.
				const sniffBuf = Buffer.alloc(IMAGE_SNIFF_BYTES);
				const { bytesRead: headRead } = await handle.read(sniffBuf, 0, IMAGE_SNIFF_BYTES, 0);
				const head = sniffBuf.subarray(0, headRead);
				const mime = detectSupportedImageMimeType(head);

				if (mime) {
					if (stat.size > MAX_LEARNER_IMAGE_BYTES) {
						throw new Error("Image file exceeds 25 MiB size limit");
					}
					const buffer = await readRemainingBounded(handle, head, MAX_LEARNER_IMAGE_BYTES, signal);
					if (!buffer) {
						throw new Error("Image file exceeds 25 MiB size limit");
					}
					const processed = await processImage(buffer, mime, { resizeOptions: model?.inputLimits?.images?.resize });
					signal?.throwIfAborted();
					const note = processed.ok
						? [`Read image file [${processed.mimeType}]`, ...processed.hints]
						: [`Read image file [${mime}]`, processed.message];
					if (model && !model.input.includes("image")) {
						note.push("[Current model does not support images. The image will be omitted from this request.]");
					}
					return {
						text: note.join("\n"),
						...(processed.ok ? { images: [{ data: processed.data, mimeType: processed.mimeType }] } : {}),
					};
				}

				if (stat.size <= MAX_FULL_READ_BYTES) {
					const full = await readRemainingBounded(handle, head, MAX_FULL_READ_BYTES, signal);
					if (full !== null) {
						return readTextSlice(full.toString("utf-8"), offset, limit);
					}
					// File grew past MAX_FULL_READ_BYTES concurrently — fall back to bounded streaming from byte 0.
					const grownStat = await handle.stat();
					return await streamTextSlice(handle, Buffer.alloc(0), grownStat.size, offset, limit, signal, 0);
				}

				return await streamTextSlice(handle, head, stat.size, offset, limit, signal, headRead);
			} catch (err) {
				if (hosted && err && typeof err === "object" && "code" in err) {
					throw new Error(sanitizeHostedError(err, displayPath));
				}
				throw err;
			} finally {
				await handle.close();
			}
		}),
	};
}

export const readTool = createReadTool();
