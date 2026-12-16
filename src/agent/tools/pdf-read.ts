import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { hostedMode } from "../../core/hosted.ts";
import { serverExecute } from "../tool-execute.ts";
import { pdfExtract, pdfInfo, pdfProbe, pdfSearch } from "../subagents/pdf-ops.ts";
import { comparisonPath, isWithin, realSourcePath } from "./file-access.ts";
import { HOSTED_UPLOAD_FILE_RE, resolveSourcePathAsync, sanitizeHostedError } from "./fs-shared.ts";
import { BlockedAddressError, safeFetch } from "./safe-fetch.ts";

/**
 * PDF reading tools for the RESEARCHER sub-agent (owner design B,
 * 2026-10-07): PDFs from the web, with the pdf-reader agent's TEXT
 * capabilities — triage (pdf_info), page-level extraction (pdf_extract),
 * targeted lookup (pdf_search) — woven into the researcher's own loop so
 * page-cited content lands in the brief directly.
 *
 * web_fetch_pdf acquires the file (download, size-capped, probe-validated)
 * into a per-job temp dir; every path-taking tool is SCOPED to that dir
 * (the researcher can never read outside it). pdf_render is deliberately
 * absent: the researcher's model slot has no vision — visual reading of
 * math-heavy pages stays the pdf job's job.
 *
 * Tool contract (the web.ts law): NEVER throw into the agent loop — every
 * failure path returns a clear error STRING the researcher can adapt to.
 */

const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 60_000;
/** PDFs run bigger than pages — arxiv papers routinely 5-20 MB. */
const MAX_PDF_BYTES = 25 * 1024 * 1024;
/** Cap extracted text returned to the researcher loop to avoid context blowups. */
const MAX_EXTRACT_CHARS = 40_000;

class PdfFetchError extends Error {}

/** The pdf-reader doctrine's size classes, by page count. */
function sizeClass(pageCount: number): "short" | "medium" | "long" {
	if (pageCount <= 10) return "short";
	if (pageCount <= 40) return "medium";
	return "long";
}

/** Pages worth a look before any extraction — math- or image-heavy. */
function flaggedPages(info: Awaited<ReturnType<typeof pdfInfo>>): number[] {
	return info.pages
		.filter((p) => p.math_density >= 0.03 || p.image_count > 0)
		.slice(0, 30)
		.map((p) => p.page);
}

/** Resolve a tool-supplied path canonically and require it to live INSIDE the
 *  job's pdf dir — resolves symlinks/junctions (including dangling ones) so a
 *  link inside the temp dir cannot escape its wall. */
function scopedPath(dir: string, filePath: string): string | null {
	if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) return null;
	if (process.platform === "win32" && path.basename(filePath).includes(":")) return null;
	try {
		const realRoot = realSourcePath(path.resolve(dir));
		const realCandidate = realSourcePath(path.resolve(dir, filePath));
		if (!isWithin(realCandidate, realRoot)) return null;
		if (comparisonPath(realCandidate) === comparisonPath(realRoot)) return null;
		return realCandidate;
	} catch {
		return null;
	}
}

/** Resolve a path for pdf_info / pdf_extract / pdf_search:
 *  - In HOSTED_MODE, virtual `/uploads/<uuid>/<filename>` paths resolve through
 *    the active owner's uploads jail (blocking cross-tenant UUIDs, traversal,
 *    and symlinks); any other `/uploads...` attempt is rejected immediately.
 *  - All other paths must stay canonically inside the job's download dir. */
async function resolvePdfToolPath(
	dir: string,
	filePath: string,
): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
	if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
		return { ok: false, error: "path must stay inside this job's download dir" };
	}
	const trimmed = filePath.trim();
	if (hostedMode() && (trimmed === "/uploads" || trimmed.startsWith("/uploads/") || trimmed.startsWith("\\uploads\\"))) {
		if (!HOSTED_UPLOAD_FILE_RE.test(trimmed)) {
			return { ok: false, error: "Access denied: hosted access is restricted to your uploads directory." };
		}
		try {
			const resolved = await resolveSourcePathAsync(trimmed);
			return { ok: true, path: resolved };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : "Access denied" };
		}
	}
	const scoped = scopedPath(dir, filePath);
	if (!scoped) return { ok: false, error: "path must stay inside this job's download dir" };
	return { ok: true, path: scoped };
}

function withTimeoutSignal(
	parent: AbortSignal | undefined,
	timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const onParentAbort = () => {
		controller.abort(parent?.reason ?? new DOMException("Operation aborted", "AbortError"));
	};
	if (parent) {
		if (parent.aborted) onParentAbort();
		else parent.addEventListener("abort", onParentAbort, { once: true });
	}
	const timer = setTimeout(() => {
		controller.abort(new DOMException(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, "TimeoutError"));
	}, timeoutMs);
	timer.unref?.();
	const cleanup = () => {
		clearTimeout(timer);
		parent?.removeEventListener("abort", onParentAbort);
	};
	return { signal: controller.signal, cleanup };
}

async function readPdfBytesBounded(resp: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
	const declared = Number(resp.headers.get("content-length") ?? 0);
	if (Number.isFinite(declared) && declared > maxBytes) {
		await resp.body?.cancel().catch(() => {});
		throw new PdfFetchError("PDF too large (over 25 MB)");
	}
	if (!resp.body) return new Uint8Array(0);

	const reader = resp.body.getReader();
	const onAbort = () => {
		void reader.cancel(signal.reason).catch(() => {});
	};
	if (signal.aborted) {
		await reader.cancel(signal.reason).catch(() => {});
		throw signal.reason instanceof Error ? signal.reason : new DOMException("Operation aborted", "AbortError");
	}
	signal.addEventListener("abort", onAbort, { once: true });

	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			if (signal.aborted) {
				await reader.cancel(signal.reason).catch(() => {});
				throw signal.reason instanceof Error ? signal.reason : new DOMException("Operation aborted", "AbortError");
			}
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new PdfFetchError("PDF too large (over 25 MB)");
			}
			chunks.push(value);
		}
		if (signal.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new DOMException("Operation aborted", "AbortError");
		}
		const combined = Buffer.concat(chunks, totalBytes);
		return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength);
	} finally {
		signal.removeEventListener("abort", onAbort);
		try { reader.releaseLock(); } catch { /* already released or cancelled */ }
	}
}

function findErrorCode(err: unknown, depth = 0): string | null {
	if (!err || typeof err !== "object" || depth > 6) return null;
	if ("code" in err && typeof (err as { code?: unknown }).code === "string") {
		return (err as { code: string }).code;
	}
	if ("cause" in err) return findErrorCode((err as { cause?: unknown }).cause, depth + 1);
	return null;
}

function sanitizePdfFetchError(err: unknown): string {
	if (err instanceof BlockedAddressError || err instanceof PdfFetchError) return err.message;
	if (err instanceof Error) {
		if (err.name === "TimeoutError") return "Request timed out";
		if (err.name === "AbortError") return "Operation aborted";
	}
	const code = findErrorCode(err);
	if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME") return "DNS lookup failed";
	if (code === "ECONNREFUSED") return "Connection refused";
	if (code === "ECONNRESET" || code === "EPIPE") return "Connection reset";
	if (
		code === "ETIMEDOUT" ||
		code === "UND_ERR_CONNECT_TIMEOUT" ||
		code === "UND_ERR_HEADERS_TIMEOUT" ||
		code === "UND_ERR_BODY_TIMEOUT"
	) {
		return "Connection timed out";
	}
	if (code && (code.startsWith("ERR_TLS_") || code.startsWith("CERT_") || code.includes("SELF_SIGNED") || code.includes("UNABLE_TO_VERIFY"))) {
		return "TLS verification failed";
	}
	return "Network request failed";
}

function sanitizePdfReadError(err: unknown, dir: string): string {
	const raw = err instanceof Error ? err.message : String(err);
	if (!hostedMode()) return raw;
	const prefixes = [dir, path.resolve(dir)];
	try { prefixes.push(realSourcePath(path.resolve(dir))); } catch { /* ignore */ }
	const rawCheck = process.platform === "win32" ? raw.toLowerCase() : raw;
	for (const prefix of prefixes) {
		const checkPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
		if (prefix && rawCheck.includes(checkPrefix)) return "Could not read PDF file";
	}
	return sanitizeHostedError(err);
}

/** Filename for a downloaded PDF — slug from the URL's last segment plus a
 *  unique suffix (two PDFs from different URLs never collide). */
function pdfFileName(url: string): string {
	const suffix = randomUUID().slice(0, 8);
	try {
		const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "document";
		const slug = last.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(-80) || "document";
		const stem = slug.replace(/\.pdf$/i, "");
		return `${stem}-${suffix}.pdf`;
	} catch {
		return `document-${suffix}.pdf`;
	}
}

/** The download + triage summary the researcher sees from web_fetch_pdf. */
export interface PdfFetchSummary {
	path: string;
	url: string;
	page_count: number;
	size_class: "short" | "medium" | "long";
	mean_text_length: number;
	flagged_pages: number[];
}

export function createPdfReadTools(dir: string): Record<string, AgentTool<any>> {
	const pdfFetchInput = Type.Object({
		url: Type.String({ description: "The PDF URL to download" }),
	});
	const pdfPathInput = Type.Object({
		path: Type.String({ description: "The local PDF path returned by web_fetch_pdf" }),
	});
	const pdfExtractInput = Type.Object({
		path: Type.String({ description: "The local PDF path returned by web_fetch_pdf" }),
		pages: Type.String({
			description: "Pages to extract: 'all', '1-5', '1,3,7', or '3'. Use pdf_info first; narrow the spec for big documents.",
		}),
	});
	const pdfSearchInput = Type.Object({
		path: Type.String({ description: "The local PDF path returned by web_fetch_pdf" }),
		query: Type.String({ description: "Text to find (case-insensitive substring)" }),
	});

	return {
		web_fetch_pdf: {
			name: "web_fetch_pdf",
			label: "web_fetch_pdf",
			description:
				"Download a PDF from the web and triage it: returns its local path, page count, size class " +
				"(short ≤10 pages, medium ≤40, long), and flagged (math/image-heavy) pages. " +
				"Then read it with pdf_extract / pdf_search. Use when web_fetch reports a URL is a PDF.",
			parameters: pdfFetchInput,
			execute: serverExecute("web_fetch_pdf", pdfFetchInput, async ({ url }, { signal: parentSignal }): Promise<PdfFetchSummary | string> => {
				try {
					const parsed = new URL(url);
					if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
						throw new Error("Only http(s) URLs are supported");
				} catch {
					return `web_fetch_pdf failed: invalid URL "${url}"`;
				}
				const { signal, cleanup } = withTimeoutSignal(parentSignal, FETCH_TIMEOUT_MS);
				try {
					const resp = await safeFetch(url, {
						headers: {
							"User-Agent": USER_AGENT,
							Accept: "application/pdf,application/octet-stream,*/*",
						},
						signal,
					});
					if (!resp.ok) {
						await resp.body?.cancel().catch(() => {});
						throw new PdfFetchError(`HTTP ${resp.status} ${resp.statusText}`);
					}
					const contentType = resp.headers.get("content-type") ?? "";
					if (!/application\/pdf/i.test(contentType) && !/\.pdf(\?|$)/i.test(parsedPathname(url))) {
						await resp.body?.cancel().catch(() => {});
						throw new PdfFetchError(`Not a PDF (content-type ${contentType.split(";")[0] || "unknown"})`);
					}
					const bytes = await readPdfBytesBounded(resp, MAX_PDF_BYTES, signal);
					if (bytes.length === 0) throw new PdfFetchError("Empty response");
					if (bytes.length > MAX_PDF_BYTES) throw new PdfFetchError("PDF too large (over 25 MB)");
					const fileName = pdfFileName(url);
					const filePath = scopedPath(dir, fileName);
					if (!filePath) throw new PdfFetchError("Could not create local download path");
					await fs.writeFile(filePath, bytes);
					try {
						await pdfProbe(filePath);
					} catch {
						await fs.rm(filePath, { force: true });
						throw new PdfFetchError("The download is not a readable PDF");
					}
					const info = await pdfInfo(filePath);
					const summary: PdfFetchSummary = {
						// In hosted mode, return only the job-relative filename so host temp/data paths are never disclosed.
						path: hostedMode() ? fileName : filePath,
						url,
						page_count: info.page_count,
						size_class: sizeClass(info.page_count),
						mean_text_length: info.mean_text_length,
						flagged_pages: flaggedPages(info),
					};
					return summary;
				} catch (err) {
					return `web_fetch_pdf failed for ${url}: ${sanitizePdfFetchError(err)}`;
				} finally {
					cleanup();
				}
			}),
		},

		pdf_info: {
			name: "pdf_info",
			label: "pdf_info",
			description:
				"Triage a downloaded PDF: page count plus per-page signals (text_length, image_count, math_density).",
			parameters: pdfPathInput,
			execute: serverExecute("pdf_info", pdfPathInput, async ({ path: filePath }) => {
				const resolved = await resolvePdfToolPath(dir, filePath);
				if (!resolved.ok) return `pdf_info failed: ${resolved.error}`;
				try {
					const info = await pdfInfo(resolved.path);
					return {
						page_count: info.page_count,
						mean_text_length: info.mean_text_length,
						size_class: sizeClass(info.page_count),
						pages: info.pages,
					};
				} catch (err) {
					return `pdf_info failed: ${sanitizePdfReadError(err, dir)}`;
				}
			}),
		},

		pdf_extract: {
			name: "pdf_extract",
			label: "pdf_extract",
			description:
				"Extract text from pages of a downloaded PDF (spec: 'all', '1-5', '1,3,7', '3'). " +
				"Use pdf_info first; narrow the spec for big documents.",
			parameters: pdfExtractInput,
			execute: serverExecute("pdf_extract", pdfExtractInput, async ({ path: filePath, pages }) => {
				const resolved = await resolvePdfToolPath(dir, filePath);
				if (!resolved.ok) return `pdf_extract failed: ${resolved.error}`;
				try {
					const text = await pdfExtract(resolved.path, pages);
					if (text.length > MAX_EXTRACT_CHARS) {
						return `${text.slice(0, MAX_EXTRACT_CHARS)}\n\n[Output truncated at ${MAX_EXTRACT_CHARS} chars — narrow the page spec and extract in smaller batches.]`;
					}
					return text;
				} catch (err) {
					return `pdf_extract failed: ${sanitizePdfReadError(err, dir)}`;
				}
			}),
		},

		pdf_search: {
			name: "pdf_search",
			label: "pdf_search",
			description: "Find text in a downloaded PDF — returns the pages and contexts that hit.",
			parameters: pdfSearchInput,
			execute: serverExecute("pdf_search", pdfSearchInput, async ({ path: filePath, query }) => {
				const resolved = await resolvePdfToolPath(dir, filePath);
				if (!resolved.ok) return `pdf_search failed: ${resolved.error}`;
				try {
					const { hits } = await pdfSearch(resolved.path, query, { literal: true });
					return { hits };
				} catch (err) {
					return `pdf_search failed: ${sanitizePdfReadError(err, dir)}`;
				}
			}),
		},
	};
}

function parsedPathname(url: string): string {
	try {
		return new URL(url).pathname;
	} catch {
		return "";
	}
}
