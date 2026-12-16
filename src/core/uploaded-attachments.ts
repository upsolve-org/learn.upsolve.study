/**
 * Pure uploaded-attachment path parsing and collection helpers.
 *
 * Browser-safe: identifies owner-scoped web attachment virtual paths
 * (`/uploads/<uuid>/<filename>`) inside chat transcripts, tool inputs,
 * queued steers, and draft composer chips, and maps them to the
 * authenticated read route `/api/attachments/<id>/<filename>`.
 */
import { parseComposerTokens } from "./composer-tokens.ts";
import type { LhViewMessage } from "./view.ts";

const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UPLOAD_VIRTUAL_PATH_RE = new RegExp(`^/uploads/(${UUID_PATTERN})/([^/\\\\\\0\\r\\n]+)$`, "i");
// Double- or single-quoted upload paths (JSON payloads, prose quotes): keeps spaces, parentheses, underscores.
const QUOTED_UPLOAD_PATH_RE = new RegExp(
	`(["'])(/uploads/${UUID_PATTERN}/[^/\\\\\\0\\r\\n"']+?)\\1`,
	"gi",
);
// Unquoted upload paths in prose: matches multi-word filenames ending in a known extension or
// single-token filenames, requiring a clean delimiter so traversal/subpaths never partially match.
const KNOWN_UPLOAD_EXT =
	"(?:pdf|md|markdown|txt|csv|tsv|json|tex|rst|org|html|xml|ya?ml|js|ts|tsx|jsx|py|rs|go|java|c|cpp|h|hpp|sh|sql)";
const UNQUOTED_UPLOAD_PATH_RE = new RegExp(
	`(?<![\\w/\\\\])/uploads/${UUID_PATTERN}/(?:[^/\\\\\\0\\r\\n"'<>\`,;!?]{1,120}?\\.${KNOWN_UPLOAD_EXT}(?=$|[\\s,;!?\\])}'"\`]|\\.(?=$|\\s))|[^\\s/\\\\\\0"'<>\`]+(?=$|[\\s,;!?\\])}'"\`]))`,
	"gi",
);

export interface UploadedAttachmentRef {
	path: string;
	id: string;
	filename: string;
	kind: "pdf" | "text";
	url: string;
}

export function parseUploadedAttachmentPath(rawPath: string): UploadedAttachmentRef | null {
	const trimmed = rawPath.trim();
	// oxlint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(trimmed)) return null;
	const match = UPLOAD_VIRTUAL_PATH_RE.exec(trimmed);
	if (!match) return null;
	const [, id, filename] = match;
	if (!id || !filename || filename === "." || filename === "..") return null;
	const kind: "pdf" | "text" = /\.pdf$/i.test(filename) ? "pdf" : "text";
	return {
		path: trimmed,
		id,
		filename,
		kind,
		url: `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`,
	};
}

function scanPlainTextForUploads(
	segment: string,
	out: Array<{ ref: UploadedAttachmentRef; exact: boolean }>,
): void {
	if (!segment.includes("/uploads/")) return;
	const quotedMatches: Array<{ start: number; end: number; ref: UploadedAttachmentRef }> = [];
	for (const match of segment.matchAll(QUOTED_UPLOAD_PATH_RE)) {
		const raw = match[2];
		if (!raw || match.index === undefined) continue;
		const ref = parseUploadedAttachmentPath(raw);
		if (ref) {
			quotedMatches.push({ start: match.index, end: match.index + match[0].length, ref });
		}
	}
	const scanGap = (gap: string) => {
		if (!gap.includes("/uploads/")) return;
		for (const match of gap.matchAll(UNQUOTED_UPLOAD_PATH_RE)) {
			let candidate = match[0];
			if (candidate.endsWith(".") && !candidate.endsWith("/.") && !candidate.endsWith("/..")) {
				candidate = candidate.replace(/\.+$/, "");
			}
			const ref = parseUploadedAttachmentPath(candidate);
			if (ref) out.push({ ref, exact: false });
		}
	};
	let cursor = 0;
	for (const { start, end, ref } of quotedMatches) {
		if (start > cursor) scanGap(segment.slice(cursor, start));
		out.push({ ref, exact: true });
		cursor = Math.max(cursor, end);
	}
	if (cursor < segment.length) scanGap(segment.slice(cursor));
}

export function collectUploadedAttachments(texts: readonly string[]): UploadedAttachmentRef[] {
	const candidates: Array<{ ref: UploadedAttachmentRef; exact: boolean }> = [];
	for (const text of texts) {
		if (!text || !text.includes("/uploads/")) continue;
		const direct = parseUploadedAttachmentPath(text);
		if (direct) {
			candidates.push({ ref: direct, exact: true });
			continue;
		}
		for (const token of parseComposerTokens(text)) {
			if (token.kind === "path") {
				const ref = parseUploadedAttachmentPath(token.path);
				if (ref) candidates.push({ ref, exact: true });
			} else if (token.kind === "text") {
				scanPlainTextForUploads(token.text, candidates);
			}
		}
	}

	// Prefer exact delimited paths (backticks, quotes, or standalone tool args) over
	// heuristic unquoted prose matches for the same upload UUID while keeping order.
	const exactById = new Map<string, UploadedAttachmentRef>();
	for (const candidate of candidates) {
		if (!candidate.exact) continue;
		const key = candidate.ref.id.toLowerCase();
		if (!exactById.has(key)) exactById.set(key, candidate.ref);
	}

	const seen = new Set<string>();
	const out: UploadedAttachmentRef[] = [];
	for (const candidate of candidates) {
		const idKey = candidate.ref.id.toLowerCase();
		const chosen = !candidate.exact && exactById.has(idKey) ? exactById.get(idKey)! : candidate.ref;
		if (seen.has(chosen.path)) continue;
		seen.add(chosen.path);
		out.push(chosen);
	}
	return out;
}

function collectStringsWithUploads(
	value: unknown,
	out: string[],
	seen: WeakSet<object>,
	depth = 0,
): void {
	if (depth > 6 || value == null) return;
	if (typeof value === "string") {
		if (value.includes("/uploads/")) out.push(value);
		return;
	}
	if (typeof value !== "object") return;
	if (seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) collectStringsWithUploads(item, out, seen, depth + 1);
		return;
	}
	for (const entry of Object.values(value)) {
		collectStringsWithUploads(entry, out, seen, depth + 1);
	}
}

/** Collect all unique uploaded attachments referenced across projected chat
 *  messages (user/assistant text, tool inputs/outputs, steers, practice
 *  thinking) plus any extra text sources such as queued steers. */
export function collectUploadedAttachmentsFromMessages(
	messages: readonly Pick<LhViewMessage, "parts">[],
	extraTexts: readonly string[] = [],
): UploadedAttachmentRef[] {
	const texts: string[] = [];
	const seenObjects = new WeakSet<object>();
	for (const message of messages) {
		for (const part of message.parts) {
			if (part.type === "text" && typeof part.text === "string" && part.text.includes("/uploads/")) {
				texts.push(part.text);
			} else if (part.type.startsWith("tool-")) {
				collectStringsWithUploads(part.input, texts, seenObjects);
				collectStringsWithUploads(part.rawInput, texts, seenObjects);
				collectStringsWithUploads(part.output, texts, seenObjects);
			} else if (part.type === "data-practice-thinking" || part.type === "data-subagent-artifact") {
				collectStringsWithUploads(part.data, texts, seenObjects);
			}
		}
	}
	for (const text of extraTexts) {
		if (text.includes("/uploads/")) texts.push(text);
	}
	return collectUploadedAttachments(texts);
}

/** Ensure an explicitly opened valid `/uploads/<uuid>/<filename>` path (such as
 *  a draft chip clicked in the composer before sending) appears in the viewer's
 *  file list even before it enters the sent message transcript. */
export function mergeActiveUploadedFile(
	files: readonly UploadedAttachmentRef[],
	activePath: string | null,
): readonly UploadedAttachmentRef[] {
	if (!activePath) return files;
	const activeRef = parseUploadedAttachmentPath(activePath);
	if (!activeRef) return files;
	if (files.some((file) => file.path === activeRef.path)) return files;
	return [...files, activeRef];
}
