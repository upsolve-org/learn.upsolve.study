import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import { BlockedAddressError, safeFetch } from "./safe-fetch.ts";
// The search-hit shape lives in the core port since the search wave
// (2026-09-20); this alias keeps callers churn-free.
import type { SearchHit as WebSearchResult, SearchProvider } from "../../core/search.ts";
export type { WebSearchResult };
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

/**
 * Server-side web tools for the researcher sub-agent — a minimal port of the
 * pi extensions (~/.pi/agent/extensions/web-search + web-fetch):
 *
 *   web_search(query, count?) → {title, url, snippet}[]   (injected search port)
 *   web_fetch(url)            → readable markdown text     (Readability + Turndown,
 *                                                          Jina Reader fallback for
 *                                                          JS-rendered pages)
 *
 * SEARCH REWIRING (search port wave, 2026-09-20): the Google CSE backend is
 * retired — web_search now runs on the injected search port (core/search.ts).
 * The live adapter (server/search.ts) arrives as a DEPENDENCY
 * (import law: this tool depends on the core port, never server code). NO
 * silent fallback (owner decision): provider absent → search is honestly
 * unavailable. Research dispatch and keyless web_fetch remain available.
 *
 * Tool contract: NEVER throw into the agent loop — missing provider and
 * every failure path return a clear error STRING as the tool output, so the
 * researcher can adapt (or report) instead of crashing.
 */

// ── web_search ───────────────────────────────────────────────────────────────
// (WebSearchResult is the core SearchHit, re-exported above.)

// ── web_fetch ────────────────────────────────────────────────────────────────

const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 30_000;
/** Test seam for deterministic timeout tests without waiting 30s. */
export const webFetchTimeoutMs = { current: FETCH_TIMEOUT_MS };
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Keep the researcher's context sane — long pages truncate with a marker. */
const MAX_CONTENT_CHARS = 40_000;
const MIN_USEFUL_CONTENT = 200;
const BINARY_SNIFF_BYTES = 8_192;
const PDF_POINTER_MESSAGE =
	"web_fetch: this URL is a PDF document — call web_fetch_pdf on it to download and read it.";
const UNSUPPORTED_CONTENT_TYPE_RE =
	/(?:^(?:image|audio|video|font)\/|octet-stream|zip|gzip|x-tar|x-7z|x-rar|x-bzip|x-xz|wasm|msword|vnd\.|x-executable|x-mach-binary|x-elf|x-msdownload)/i;

/** Domain-level fetch errors whose messages are safe to surface verbatim to the model. */
class WebFetchError extends Error {}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });

function truncate(text: string): string {
	if (text.length <= MAX_CONTENT_CHARS) return text;
	return `${text.slice(0, MAX_CONTENT_CHARS)}\n\n[Truncated at ${MAX_CONTENT_CHARS} characters]`;
}

/** Combine an optional parent AbortSignal with a per-request timeout; caller
 *  MUST invoke `cleanup()` in `finally` to release timers and listeners. */
function withTimeoutSignal(
	parent: AbortSignal | undefined,
	timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
	const controller = new AbortController();
	const onParentAbort = () => {
		controller.abort(parent?.reason ?? new DOMException("Operation aborted", "AbortError"));
	};
	if (parent) {
		if (parent.aborted) {
			onParentAbort();
		} else {
			parent.addEventListener("abort", onParentAbort, { once: true });
		}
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

function startsWithBytes(buf: Uint8Array, sig: readonly number[]): boolean {
	if (buf.byteLength < sig.length) return false;
	for (let i = 0; i < sig.length; i++) {
		if (buf[i] !== sig[i]) return false;
	}
	return true;
}

/** Sniff the first chunk(s) of a response body to reject binary bombs (or
 *  redirect mislabeled PDFs to web_fetch_pdf) before decoding text. */
function sniffBinarySample(sample: Uint8Array): "pdf" | "binary" | null {
	if (sample.byteLength === 0) return null;
	if (startsWithBytes(sample, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf"; // %PDF-
	if (
		startsWithBytes(sample, [0x89, 0x50, 0x4e, 0x47]) || // PNG
		startsWithBytes(sample, [0xff, 0xd8, 0xff]) || // JPEG
		startsWithBytes(sample, [0x47, 0x49, 0x46, 0x38]) || // GIF8
		startsWithBytes(sample, [0x50, 0x4b, 0x03, 0x04]) || // ZIP
		startsWithBytes(sample, [0x1f, 0x8b]) || // GZIP
		startsWithBytes(sample, [0x7f, 0x45, 0x4c, 0x46]) || // ELF
		startsWithBytes(sample, [0x00, 0x61, 0x73, 0x6d]) // WASM
	) {
		return "binary";
	}
	let controlCount = 0;
	for (let i = 0; i < sample.byteLength; i++) {
		const b = sample[i]!;
		if (b === 0x00) return "binary";
		if (b < 0x09 || (b >= 0x0e && b <= 0x1f)) controlCount++;
	}
	if (sample.byteLength >= 64 && controlCount / sample.byteLength > 0.1) return "binary";
	return null;
}

/** Stream a response body up to `maxBytes`, cancelling the reader immediately
 *  on overflow, abort/timeout, or binary bomb detection. */
async function readResponseTextBounded(
	resp: Response,
	maxBytes: number,
	signal: AbortSignal,
	detectBinary: boolean,
): Promise<{ kind: "text"; text: string } | { kind: "pdf" }> {
	const declared = Number(resp.headers.get("content-length") ?? 0);
	if (Number.isFinite(declared) && declared > maxBytes) {
		await resp.body?.cancel().catch(() => {});
		throw new WebFetchError("Response too large");
	}
	if (!resp.body) return { kind: "text", text: "" };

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
	const sniffChunks: Uint8Array[] = [];
	let sniffBytes = 0;
	let sniffed = false;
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
				throw new WebFetchError("Response too large");
			}
			if (detectBinary && !sniffed) {
				const need = Math.min(value.byteLength, BINARY_SNIFF_BYTES - sniffBytes);
				if (need > 0) {
					sniffChunks.push(value.subarray(0, need));
					sniffBytes += need;
				}
				const sample = sniffChunks.length === 1 ? sniffChunks[0]! : Buffer.concat(sniffChunks, sniffBytes);
				const detected = sniffBinarySample(sample);
				if (detected === "pdf") {
					await reader.cancel().catch(() => {});
					return { kind: "pdf" };
				}
				if (detected === "binary") {
					await reader.cancel().catch(() => {});
					throw new WebFetchError("Unsupported binary response");
				}
				if (sniffBytes >= BINARY_SNIFF_BYTES) sniffed = true;
			}
			chunks.push(value);
		}
		if (signal.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new DOMException("Operation aborted", "AbortError");
		}
		const combined = Buffer.concat(chunks, totalBytes);
		return { kind: "text", text: new TextDecoder("utf-8").decode(combined) };
	} finally {
		signal.removeEventListener("abort", onAbort);
		try { reader.releaseLock(); } catch { /* already released or cancelled */ }
	}
}

/** Extract an errno / undici code from an error or its `.cause` chain. */
function findErrorCode(err: unknown, depth = 0): string | null {
	if (!err || typeof err !== "object" || depth > 6) return null;
	if ("code" in err && typeof (err as { code?: unknown }).code === "string") {
		return (err as { code: string }).code;
	}
	if ("cause" in err) return findErrorCode((err as { cause?: unknown }).cause, depth + 1);
	return null;
}

/** Sanitize fetch failures so internal proxy URLs, DNS resolver details, and
 *  private network topology are never echoed back to the model. */
function sanitizeFetchError(err: unknown): string {
	if (err instanceof BlockedAddressError || err instanceof WebFetchError) return err.message;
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

/** Jina Reader fallback for JS-rendered pages (routes through safeFetch with
 *  bounded streaming and timer cleanup). */
async function fetchViaJina(url: string, parentSignal?: AbortSignal): Promise<string | null> {
	const { signal, cleanup } = withTimeoutSignal(parentSignal, webFetchTimeoutMs.current);
	try {
		const res = await safeFetch(`https://r.jina.ai/${url}`, {
			headers: { Accept: "text/markdown", "X-No-Cache": "true" },
			signal,
		});
		if (!res.ok) {
			await res.body?.cancel().catch(() => {});
			return null;
		}
		const body = await readResponseTextBounded(res, MAX_RESPONSE_BYTES, signal, true);
		if (body.kind !== "text") return null;
		const content = body.text;
		const marker = "Markdown Content:";
		const start = content.indexOf(marker);
		if (start < 0) return null;
		const markdown = content.slice(start + marker.length).trim();
		if (markdown.length < MIN_USEFUL_CONTENT || markdown.startsWith("Loading...")) return null;
		return markdown;
	} catch {
		return null;
	} finally {
		cleanup();
	}
}

function htmlToMarkdown(html: string): { title: string; content: string } | null {
	try {
		const { document } = parseHTML(html);
		const article = new Readability(document as unknown as Document).parse();
		if (!article?.content) return null;
		const markdown = turndown.turndown(article.content);
		if (markdown.trim().length < MIN_USEFUL_CONTENT) return null;
		return { title: article.title ?? "", content: markdown };
	} catch {
		return null;
	}
}

async function fetchAndExtract(url: string, parsed: URL, parentSignal?: AbortSignal): Promise<string> {
	let text: string;
	let sourceLine: string;
	let contentType: string;
	const { signal, cleanup } = withTimeoutSignal(parentSignal, webFetchTimeoutMs.current);
	try {
		const resp = await safeFetch(url, {
			headers: {
				"User-Agent": USER_AGENT,
				Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
				"Accept-Language": "en-US,en;q=0.9",
			},
			signal,
		});
		if (!resp.ok) {
			await resp.body?.cancel().catch(() => {});
			throw new WebFetchError(`HTTP ${resp.status} ${resp.statusText}`);
		}

		// Final URL after redirects + status — the researcher's only way to
		// tell a real page from a 200-served error body (owner-reported
		// "ill-formed request" case: the SITE answered, we just relayed it).
		sourceLine = `Source: ${resp.url || url} (HTTP ${resp.status})`;

		contentType = (resp.headers.get("content-type") ?? "").trim();
		const baseContentType = contentType.split(";")[0]?.trim() ?? "";
		if (baseContentType.toLowerCase().includes("application/pdf")) {
			await resp.body?.cancel().catch(() => {});
			// Pointer, not dead-end (researcher PDF wave, 2026-10-07): the
			// researcher's web_fetch_pdf tool downloads + triages PDFs.
			return PDF_POINTER_MESSAGE;
		}
		if (baseContentType && UNSUPPORTED_CONTENT_TYPE_RE.test(baseContentType)) {
			await resp.body?.cancel().catch(() => {});
			throw new WebFetchError(`Unsupported content type: ${baseContentType}`);
		}

		const body = await readResponseTextBounded(resp, MAX_RESPONSE_BYTES, signal, true);
		if (body.kind === "pdf") return PDF_POINTER_MESSAGE;
		text = body.text;
	} finally {
		cleanup();
	}

	if (!contentType.toLowerCase().includes("html")) return `${sourceLine}\n\n${truncate(text)}`; // plain text / markdown / code

	const extracted = htmlToMarkdown(text);
	if (extracted) {
		const header = extracted.title ? `# ${extracted.title}\n\n${sourceLine}\n\n---\n\n` : `${sourceLine}\n\n---\n\n`;
		return header + truncate(extracted.content);
	}
	// Readability failed — likely JS-rendered. Try Jina Reader unless URL carries embedded credentials.
	if (!parsed.username && !parsed.password) {
		const jina = await fetchViaJina(url, parentSignal);
		if (jina) return truncate(jina);
	}
	throw new WebFetchError("Could not extract readable content (the page may be JavaScript-rendered)");
}

// ── tool registry ────────────────────────────────────────────────────────────

const webSearchInput = Type.Object({
	query: Type.String({ description: "The search query (a normal search string, phrases included)" }),
	count: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 10, description: "Number of results (default 5, max 10)" }),
	),
});

const webFetchInput = Type.Object({
	url: Type.String({ description: "The URL to fetch" }),
});

export function createWebTools(search: () => SearchProvider | null): Record<string, AgentTool<any>> {
	return {
		web_search: {
			name: "web_search",
			label: "web_search",
			description: "Search the web. One search per call — use one call per search angle. " +
				"Returns an array of results with title, url, and snippet.",
			parameters: webSearchInput,
			execute: serverExecute("web_search", webSearchInput, async ({ query, count }): Promise<WebSearchResult[] | string> => {
				const provider = search();
				if (!provider) {
					return (
						"web_search is not available: no search engine is configured. " +
						"Set a Tavily, Brave, Exa, Firecrawl, or Ollama search API key in settings. Report in your brief that web search is unavailable."
					);
				}
				try {
					return await provider.search(query, count ?? 5);
				} catch (err) {
					return `web_search failed: ${err instanceof Error ? err.message : String(err)}`;
				}
			}),
		},

		web_fetch: {
			name: "web_fetch",
			label: "web_fetch",
			description:
				"Fetch a web page and extract its readable content as markdown (Readability). " +
				"Handles HTML pages and plain text; JS-rendered pages fall back to a reader service.",
			parameters: webFetchInput,
			execute: serverExecute("web_fetch", webFetchInput, async ({ url }, { signal }): Promise<string> => {
				let parsed: URL;
				try {
					parsed = new URL(url);
					// URL.protocol carries a TRAILING COLON ("https:", WHATWG) — the
					// colon-less comparison born from the py-harness port (urlparse's
					// scheme has NO colon) rejected every valid URL ever fetched
					// (owner-reported via OpenRouter logs, 2026-10-07).
					if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
						throw new Error("Only http(s) URLs are supported");
				} catch {
					return `web_fetch failed: invalid URL "${url}"`;
				}
				try {
					return await fetchAndExtract(url, parsed, signal);
				} catch (err) {
					return `web_fetch failed for ${url}: ${sanitizeFetchError(err)}`;
				}
			}),
		},
	};
}

/** The provider-less backstop (tests pin the shape with it; the runner
 *  always injects the real seam — an absent seam reads as unavailable,
 *  never a crash and never a silent alternative engine). */
export const webTools = createWebTools(() => null);
