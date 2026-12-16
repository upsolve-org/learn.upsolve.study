import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { documentToMarkdown, type PdfPage } from "./pdf-markdown.ts";

/**
 * PDF plumbing for the pdf-reader sub-agent — sources v0 (2026-09): Node
 * ports of the four pdf-reader skill scripts (pdf_info / pdf_extract /
 * pdf_search / pdf_render), on the user-chosen hybrid stack:
 *
 * - TEXT (info / extract / search): pdfjs-dist — pure JS, no native deps.
 *   extract and search read pdf-markdown's Markdown, so words and lines
 *   survive (the raw text items glued "lecture" + "Plants").
 * - RENDER: subagents/headless.ts uses the same pdfjs engine with
 *   @napi-rs/canvas (Skia), in-process — no browser needed.
 *
 * Doctrine (the skill's reading strategy, mirrored in the sub-agent's system
 * prompt): triage with pdf_info FIRST, then size-based strategy — short PDFs
 * render all pages, medium render flagged (math/image-heavy) pages, long
 * ones search for targeted lookups before reading anything at length.
 *
 * These are pure library functions — no model in sight. The pdf-reader
 * agent (pdf-reader.ts) drives them through its own tool loop.
 */

export interface PdfPageInfo {
	page: number;
	text_length: number;
	image_count: number;
	/** Fraction of math-flavored chars — the render-this-page signal (port
	 *  of the skill's unicode-range density heuristic). */
	math_density: number;
}

export interface PdfInfo {
	path: string;
	page_count: number;
	/** Mean chars/page — the size class the strategy branches on. */
	mean_text_length: number;
	pages: PdfPageInfo[];
}

/** Load the legacy pdfjs build (runs headless in plain node, no worker). */
async function loadPdfjs() {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	return pdfjs;
}

/** Standard-font data dir (live-smoke finding 2026-09-19: without it pdfjs
 *  warns and falls back on non-embedded standard fonts — Helvetica, Times…).
 *  The node side takes a plain filesystem path, shared by text and rendering.
 *  pdfjs checks endsWith("/") even on Windows: use a literal trailing slash,
 *  NOT path.sep ("\\" on Windows). Node fs accepts this path on every OS. */
export function standardFontsDir(): string {
	return path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", "pdfjs-dist", "standard_fonts") + "/";
}

/** Hard byte ceiling for reading a PDF off disk (guards against OOM bombs). */
export const MAX_PDF_FILE_BYTES = 50 * 1024 * 1024;
/** Hard page-count ceiling for document triage/extract/search (guards against page-count bombs). */
export const MAX_PDF_PAGES = 2_000;

const MAX_PAGE_SPEC_CHARS = 4_096;
const MAX_SEARCH_QUERY_CHARS = 500;
const MAX_SEARCH_HITS = 500;
const PDF_HEADER = Buffer.from("%PDF-", "ascii");
const SINGLE_PAGE_RE = /^\d+$/;
const PAGE_RANGE_RE = /^(\d+)\s*-\s*(\d+)$/;

function hasPdfHeader(bytes: Uint8Array): boolean {
	const limit = Math.min(bytes.byteLength, 1024);
	if (limit < PDF_HEADER.length) return false;
	const head = Buffer.from(bytes.buffer, bytes.byteOffset, limit);
	return head.indexOf(PDF_HEADER) !== -1;
}

async function readBoundedPdfFile(filePath: string): Promise<Uint8Array> {
	const handle = await fs.open(filePath, "r");
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("PDF path is not a regular file");
		if (stat.size === 0) throw new Error("PDF file is empty");
		if (stat.size > MAX_PDF_FILE_BYTES) {
			throw new Error(`PDF file exceeds the ${Math.round(MAX_PDF_FILE_BYTES / (1024 * 1024))} MB size limit`);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		while (true) {
			const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_PDF_FILE_BYTES + 1 - total));
			const { bytesRead } = await handle.read(chunk);
			if (!bytesRead) break;
			total += bytesRead;
			if (total > MAX_PDF_FILE_BYTES) {
				throw new Error(`PDF file exceeds the ${Math.round(MAX_PDF_FILE_BYTES / (1024 * 1024))} MB size limit`);
			}
			chunks.push(chunk.subarray(0, bytesRead));
		}
		if (total === 0) throw new Error("PDF file is empty");
		const buf = Buffer.concat(chunks, total);
		const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
		if (!hasPdfHeader(bytes)) throw new Error("Invalid PDF structure (missing %PDF- header)");
		return bytes;
	} finally {
		await handle.close();
	}
}

async function openDocument(filePath: string) {
	const bytes = await readBoundedPdfFile(filePath);
	const opened = await openBytes(bytes);
	if (!Number.isInteger(opened.doc.numPages) || opened.doc.numPages < 1) {
		await opened.task.destroy().catch(() => {});
		throw new Error("PDF has no readable pages");
	}
	if (opened.doc.numPages > MAX_PDF_PAGES) {
		const count = opened.doc.numPages;
		await opened.task.destroy().catch(() => {});
		throw new Error(`PDF exceeds the ${MAX_PDF_PAGES}-page limit (${count} pages)`);
	}
	return opened;
}

type PdfLoadingTask = Pick<import("pdfjs-dist/legacy/build/pdf.mjs").PDFDocumentLoadingTask, "promise" | "destroy">;
type PdfTaskLoader = (data: Uint8Array, signal?: AbortSignal) => PdfLoadingTask | Promise<PdfLoadingTask>;

async function loadBytes(data: Uint8Array, signal?: AbortSignal): Promise<PdfLoadingTask> {
	signal?.throwIfAborted();
	const pdfjs = await loadPdfjs();
	signal?.throwIfAborted();
	// The legacy build in plain node runs on a main-thread fake worker (no
	// workerSrc needed); teardown is the loading task's destroy().
	// verbosity 0 = errors only — scanned PDFs (JBIG2 XObjects) otherwise
	// flood the log with per-page warnings (live-smoke finding 2026-09-19).
	return pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), verbosity: 0 });
}

async function openBytes(data: Uint8Array, signal?: AbortSignal, loadTask: PdfTaskLoader = loadBytes) {
	signal?.throwIfAborted();
	const loadingTask = await loadTask(data, signal);
	let destruction: Promise<void> | undefined;
	const destroy = () => destruction ??= Promise.resolve().then(() => loadingTask.destroy()).finally(() => {
		signal?.removeEventListener("abort", onAbort);
	});
	const onAbort = () => { void destroy().catch(() => {}); };
	signal?.addEventListener("abort", onAbort, { once: true });
	// Covers cancellation while the loader itself was pending.
	if (signal?.aborted) onAbort();
	try {
		// Do not race this promise against abort: opening and teardown must both
		// settle before the caller can release conversion capacity.
		const doc = await loadingTask.promise;
		signal?.throwIfAborted();
		return { doc, task: { destroy } };
	} catch (error) {
		// Failed opens own a loading task too. Cleanup is best effort, without
		// replacing the parse error (or the caller's cancellation reason).
		await destroy().catch(() => {});
		signal?.throwIfAborted();
		throw error;
	}
}

/** Concatenate a page's text items into a body string. */
function itemsToText(items: unknown[]): string {
	let out = "";
	for (const it of items) {
		if (it && typeof it === "object" && "str" in (it as Record<string, unknown>)) {
			const str = (it as { str?: unknown }).str;
			if (typeof str === "string") out += str;
		}
	}
	return out;
}

/** Math-flavored char fraction — the skill's heuristic, verbatim ranges. */
function mathDensity(text: string): number {
	let mathChars = 0;
	for (const c of text) {
		const code = c.codePointAt(0)!;
		if (
			(code >= 0x2200 && code <= 0x22ff) || // Mathematical Operators
			(code >= 0x2100 && code <= 0x214f) || // Letterlike Symbols
			(code >= 0x2190 && code <= 0x21ff) || // Arrows
			(code >= 0x27c0 && code <= 0x27ef) || // Misc Mathematical Symbols-A
			(code >= 0x2980 && code <= 0x29ff) || // Misc Mathematical Symbols-B
			(code >= 0x2a00 && code <= 0x2aff) || // Supplemental Mathematical Operators
			(code >= 0x0370 && code <= 0x03ff) || // Greek
			(code >= 0x1d400 && code <= 0x1d7ff) || // Mathematical Alphanumeric Symbols
			"∫∑∏√∂∇∞≈≠≤≥±×÷∈∉⊂⊃∪∩∧∨¬∀∃∅".includes(c)
		) {
			mathChars++;
		}
	}
	return mathChars / Math.max(text.length, 1);
}

/** Validity + page-count probe: opens once, enforces size/page ceilings,
 *  destroys the loading task cleanly, and returns the page count. */
export async function probePdf(filePath: string): Promise<{ pageCount: number }> {
	const { doc, task } = await openDocument(filePath);
	try {
		return { pageCount: doc.numPages };
	} finally {
		await task.destroy().catch(() => {});
	}
}

/** Cheap validity probe: getDocument resolves only for parseable PDFs —
 *  no page walk, no text extraction (unlike pdfInfo). The reader's upfront
 *  unreadable-source gate; garbage files throw pdfjs's precise error. */
export async function pdfProbe(filePath: string): Promise<void> {
	await probePdf(filePath);
}

/** pdf_info: page count + per-page triage signals. ALWAYS run first. */
export async function pdfInfo(filePath: string): Promise<PdfInfo> {
	const pdfjs = await loadPdfjs(); // OPS constant for the operator-list scan
	const { doc, task } = await openDocument(filePath);
	try {
		const pages: PdfPageInfo[] = [];
		let totalText = 0;
		for (let i = 1; i <= doc.numPages; i++) {
			const page = await doc.getPage(i);
			const content = await page.getTextContent();
			const text = itemsToText(content.items as unknown[]);
			// count page images: paintImageXObject ops in the operator list
			const ops = await page.getOperatorList();
			let imageCount = 0;
			for (const fn of ops.fnArray) {
				if (fn === pdfjs.OPS.paintImageXObject) imageCount++;
			}
			totalText += text.length;
			pages.push({
				page: i,
				text_length: text.length,
				image_count: imageCount,
				math_density: Math.round(mathDensity(text) * 10000) / 10000,
			});
		}
		return {
			path: filePath,
			page_count: doc.numPages,
			mean_text_length: Math.round(totalText / Math.max(doc.numPages, 1)),
			pages,
		};
	} finally {
		await task.destroy().catch(() => {});
	}
}

/** Parse 'all' | '1-5' | '1,3,7' | '3' into a sorted 1-indexed page list.
 *  Invalid tokens, negative/reversed ranges, and non-finite totals yield []. */
export function parsePageSpec(spec: string, total: number): number[] {
	if (typeof spec !== "string" || !Number.isFinite(total) || total < 1) return [];
	const maxPage = Math.min(Math.floor(total), MAX_PDF_PAGES);
	const trimmed = spec.trim();
	if (!trimmed || trimmed.length > MAX_PAGE_SPEC_CHARS) return [];
	if (trimmed.toLowerCase() === "all") return Array.from({ length: maxPage }, (_, i) => i + 1);
	const pages = new Set<number>();
	for (const part of trimmed.split(",")) {
		const p = part.trim();
		if (!p) continue;
		const rangeMatch = PAGE_RANGE_RE.exec(p);
		if (rangeMatch) {
			const rawStart = Number(rangeMatch[1]);
			const rawEnd = Number(rangeMatch[2]);
			if (!Number.isSafeInteger(rawStart) || !Number.isSafeInteger(rawEnd)) continue;
			if (rawEnd < 1 || rawStart > maxPage || rawStart > rawEnd) continue;
			const start = Math.max(1, rawStart);
			const end = Math.min(maxPage, rawEnd);
			for (let pg = start; pg <= end; pg++) pages.add(pg);
			if (pages.size >= maxPage) break;
		} else if (SINGLE_PAGE_RE.test(p)) {
			const pg = Number(p);
			if (Number.isSafeInteger(pg) && pg >= 1 && pg <= maxPage) {
				pages.add(pg);
				if (pages.size >= maxPage) break;
			}
		}
	}
	return [...pages].sort((a, b) => a - b);
}

export type PdfConversion =
	| { kind: "converted"; pages: PdfPage[] }
	| { kind: "too-long"; pageCount: number }
	/** Broken, encrypted, or not a PDF at all: pdfjs could not read it. */
	| { kind: "unreadable" };

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

/** Server-internal loading-task seam for lifecycle tests, not a plugin capability.
 * Both injected and default loaders use the same conversion and cleanup path. */
export function createPdfConverter(loadTask: PdfTaskLoader = loadBytes) {
	return async (data: Uint8Array, maxPages: number, options?: { signal?: AbortSignal }): Promise<PdfConversion> => {
		const signal = options?.signal;
		let opened: Awaited<ReturnType<typeof openBytes>> | undefined;
		let result: PdfConversion | undefined;
		let failure: unknown;
		let destroyFailure: unknown;
		let hasDestroyFailure = false;
		try {
			opened = await openBytes(data, signal, loadTask);
			signal?.throwIfAborted();
			result = opened.doc.numPages > maxPages
				? { kind: "too-long", pageCount: opened.doc.numPages }
				: { kind: "converted", pages: await documentToMarkdown(opened.doc, undefined, signal) };
		} catch (error) {
			failure = error;
		} finally {
			try {
				await opened?.task.destroy();
			} catch (error) {
				if (!signal?.aborted && !isAbortError(failure)) {
					destroyFailure = error;
					hasDestroyFailure = true;
				}
			}
		}
		if (hasDestroyFailure) throw destroyFailure;
		// Also observe aborts arriving during final teardown. Never disguise
		// cancellation as a corrupt PDF, even when destroy rejects on abort.
		signal?.throwIfAborted();
		if (isAbortError(failure)) throw failure;
		return result ?? { kind: "unreadable" };
	};
}

const defaultPdfConverter = createPdfConverter();

/** An uploaded PDF's pages as Markdown (the notes import's door). The page
 * cap is checked before any page is read. Cancellation is cooperative: pdfjs's
 * Node fake worker cannot interrupt synchronous parsing/formatting. The promise
 * waits for opening/conversion and best-effort destruction, not a hard deadline. */
export async function convertPdf(data: Uint8Array, maxPages: number, options?: { signal?: AbortSignal }): Promise<PdfConversion> {
	return defaultPdfConverter(data, maxPages, options);
}

/** A page's Markdown, or "" for a page with no text (the agent renders those). */
function pageMarkdown(page: PdfPage): string {
	return page.kind === "text" ? page.markdown : "";
}

/** pdf_extract: Markdown of the requested pages, `--- Page N ---` headed. */
export async function pdfExtract(filePath: string, pageSpec: string): Promise<string> {
	const { doc, task } = await openDocument(filePath);
	try {
		const pages = parsePageSpec(pageSpec, doc.numPages);
		if (pages.length === 0) return "No pages selected — page spec matched nothing.";
		const converted = await documentToMarkdown(doc, pages);
		return converted.map((page) => `--- Page ${page.number} ---\n${pageMarkdown(page)}`).join("\n");
	} finally {
		await task.destroy().catch(() => {});
	}
}

export interface PdfSearchHit {
	page: number;
	line: number;
	/** contextLines around the hit, `>>>` marking the hit line. */
	context: string;
}

/** Conservative linear-time check for nested quantifiers (`(a+)+`, `([a-z]+)*`)
 *  and quantified alternations (`(a|aa)+`) that can cause exponential ReDoS
 *  backtracking on model-chosen search queries. */
function hasNestedQuantifier(pattern: string): boolean {
	const groupStack: Array<{ hasRepeat: boolean; hasAlt: boolean }> = [];
	let inCharClass = false;
	const isRepeatToken = (idx: number): { repeat: boolean; end: number } => {
		const ch = pattern[idx];
		if (ch === "+" || ch === "*") return { repeat: true, end: idx };
		if (ch === "{") {
			const close = pattern.indexOf("}", idx + 1);
			if (close !== -1) {
				const body = pattern.slice(idx + 1, close);
				const match = /^(\d+)(?:,(\d*))?$/.exec(body);
				if (match) {
					const min = Number(match[1]);
					const max = match[2] === undefined ? min : match[2] === "" ? Infinity : Number(match[2]);
					return { repeat: max > 1, end: close };
				}
			}
		}
		return { repeat: false, end: idx };
	};

	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "\\") {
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
			groupStack.push({ hasRepeat: false, hasAlt: false });
			continue;
		}
		if (ch === "|") {
			if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasAlt = true;
			continue;
		}
		if (ch === ")") {
			const group = groupStack.pop() ?? { hasRepeat: false, hasAlt: false };
			const next = isRepeatToken(i + 1);
			if ((group.hasRepeat || group.hasAlt) && next.repeat) return true;
			if ((group.hasRepeat || next.repeat) && groupStack.length > 0) {
				groupStack[groupStack.length - 1]!.hasRepeat = true;
			}
			if (next.repeat) i = next.end;
			continue;
		}
		const rep = isRepeatToken(i);
		if (rep.repeat) {
			if (groupStack.length > 0) groupStack[groupStack.length - 1]!.hasRepeat = true;
			i = rep.end;
		}
	}
	return false;
}

/** pdf_search: keyword/regex across all pages with context lines.
 *  pageTexts rides along so the agent can extract a hit's full page without
 *  a second pass (the skill pipelines `search → extract` the same way). */
export async function pdfSearch(
	filePath: string,
	query: string,
	opts?: { contextLines?: number; literal?: boolean },
): Promise<{ hits: PdfSearchHit[]; pageTexts: Map<number, string> }> {
	if (typeof query !== "string" || query.length === 0) {
		throw new Error("Search query must not be empty");
	}
	if (query.length > MAX_SEARCH_QUERY_CHARS) {
		throw new Error(`Invalid regex: query exceeds ${MAX_SEARCH_QUERY_CHARS} characters`);
	}
	const rawContext = opts?.contextLines;
	const contextLines = typeof rawContext === "number" && Number.isFinite(rawContext)
		? Math.max(0, Math.min(20, Math.floor(rawContext)))
		: 3;

	let pattern: RegExp;
	if (opts?.literal) {
		pattern = new RegExp(escapeRegex(query), "i");
	} else {
		if (hasNestedQuantifier(query)) {
			throw new Error("Invalid regex: nested quantifiers are not allowed (use literal=true or simplify the pattern)");
		}
		try {
			pattern = new RegExp(query, "i");
		} catch (err) {
			throw new Error(`Invalid regex: ${(err as Error).message}`);
		}
	}

	const { doc, task } = await openDocument(filePath);
	try {
		const hits: PdfSearchHit[] = [];
		const pageTexts = new Map<number, string>();
		for (const page of await documentToMarkdown(doc)) {
			const i = page.number;
			const text = pageMarkdown(page);
			pageTexts.set(i, text);
			if (hits.length >= MAX_SEARCH_HITS) continue;
			const lines = text.split("\n");
			for (let ln = 0; ln < lines.length; ln++) {
				if (!pattern.test(lines[ln]!)) continue;
				const start = Math.max(0, ln - contextLines);
				const end = Math.min(lines.length, ln + contextLines + 1);
				const context = lines
					.slice(start, end)
					.map((l, j) => `${start + j === ln ? ">>>" : "   "} ${l}`)
					.join("\n");
				hits.push({ page: i, line: ln + 1, context });
				if (hits.length >= MAX_SEARCH_HITS) break;
			}
		}
		return { hits, pageTexts };
	} finally {
		await task.destroy().catch(() => {});
	}
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Where rendered pages land (mirrors the skill's /tmp convention). */
export function renderDir(filePath: string): string {
	// FNV-1a short hash of the absolute path — stable per file, no deps.
	const abs = path.resolve(filePath);
	let h = 0x811c9dc5;
	for (let i = 0; i < abs.length; i++) {
		h ^= abs.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return path.join("/tmp", `lh-pdf-${h.toString(16).padStart(8, "0")}`);
}