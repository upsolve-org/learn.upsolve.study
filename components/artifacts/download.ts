/**
 * Artifact download helpers (release polish, 2026-10-07): the tiny
 * save-a-blob seam shared by the demo + figure cards, plus the filename
 * slug and download filename sanitizer. The slug and sanitizer are pure
 * (test-pinned); downloadFile touches the DOM and only runs on click.
 */

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_FILENAME_LENGTH = 128;

/** Strip ASCII control characters (including NUL) and Unicode BiDi override
 *  characters that can spoof file extensions. */
function stripUnsafeFilenameControls(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) continue;
		if (
			code === 0x061c ||
			code === 0x200e ||
			code === 0x200f ||
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069)
		) {
			continue;
		}
		out += value[i];
	}
	return out;
}

/** Slugify a demo title into a filename stem — lowercase, accents folded,
 *  runs of non-alphanumerics collapsed to "-", trimmed, capped at 64
 *  chars. Empty, fully-symbolic, or Windows-reserved titles fall back safely. */
export function slugFilename(title: string): string {
	if (typeof title !== "string") return "demo";
	const slug = stripUnsafeFilenameControls(title)
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64)
		.replace(/-+$/g, "");
	if (!slug) return "demo";
	if (WINDOWS_RESERVED_NAME_RE.test(slug)) return `demo-${slug}`;
	return slug;
}

/** Sanitize any download filename against path traversal (`..`, `/`, `\`),
 *  NUL/control/BiDi characters, Windows reserved characters (`<>:"/\|?*`),
 *  Windows device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`),
 *  leading/trailing dots and spaces, and excessive length. */
export function sanitizeDownloadFilename(name: string, fallback = "download"): string {
	const safeFallback = fallback.trim() || "download";
	if (typeof name !== "string") return safeFallback;

	const withoutControls = stripUnsafeFilenameControls(name);
	// Drop any directory traversal prefix by taking the last non-traversal path segment.
	const segments = withoutControls
		.split(/[/\\]+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0 && part !== "." && part !== "..");
	const leaf = segments.at(-1) ?? "";
	if (!leaf) return safeFallback;

	let cleaned = leaf
		.replace(/[<>:"/\\|?*]+/g, "-")
		.replace(/\.{2,}/g, ".")
		.replace(/\s+/g, " ")
		.replace(/^[.\s-]+/, "")
		.replace(/[.\s]+$/, "");

	if (!cleaned) return safeFallback;

	// Truncate overly long filenames while preserving a short extension.
	if (cleaned.length > MAX_FILENAME_LENGTH) {
		const dot = cleaned.lastIndexOf(".");
		if (dot > 0 && cleaned.length - dot <= 16) {
			const ext = cleaned.slice(dot);
			const stem = cleaned.slice(0, MAX_FILENAME_LENGTH - ext.length).replace(/[.\s]+$/, "");
			cleaned = stem ? `${stem}${ext}` : cleaned.slice(0, MAX_FILENAME_LENGTH);
		} else {
			cleaned = cleaned.slice(0, MAX_FILENAME_LENGTH).replace(/[.\s]+$/, "");
		}
	}

	if (!cleaned) return safeFallback;

	// Guard Windows reserved device names (with or without extensions, e.g. CON.svg).
	const firstDot = cleaned.indexOf(".");
	const baseStem = firstDot === -1 ? cleaned : cleaned.slice(0, firstDot);
	if (WINDOWS_RESERVED_NAME_RE.test(baseStem.trim())) {
		cleaned = `_${cleaned}`;
	}

	return cleaned || safeFallback;
}

/** Save text (or bytes) as a downloaded file. The filename is sanitized and
 *  the blob URL is always revoked in a finally block so repeated or failing
 *  downloads never leak memory. */
export function downloadFile(name: string, content: string | Uint8Array<ArrayBuffer>, mime: string): void {
	const blob = new Blob([content], { type: mime });
	const url = URL.createObjectURL(blob);
	try {
		const a = document.createElement("a");
		a.href = url;
		a.download = sanitizeDownloadFilename(name);
		a.rel = "noopener noreferrer";
		a.click();
	} finally {
		URL.revokeObjectURL(url);
	}
}
