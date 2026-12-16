/**
 * Blob key discipline (PR 6). A BlobStore key is a RELATIVE POSIX path, not
 * a filesystem path: every adapter validate()s it before touching its root.
 * The same helper builds owner-scoped keys so tenant isolation is structural
 * (the owner is the first segment) rather than a caller convention.
 */

/** Owner categories that own a blob namespace. */
export type BlobCategory = "images" | "uploads";

/** Maximum UTF-8 byte length for a blob key (matches S3's 1024-byte limit). */
export const MAX_BLOB_KEY_BYTES = 1024;
/** Maximum UTF-8 byte length for any single segment (leaves headroom for fs sidecars/temps). */
export const MAX_BLOB_SEGMENT_BYTES = 200;
/** Maximum path nesting depth for a blob key. */
export const MAX_BLOB_KEY_SEGMENTS = 32;

const VALID_CATEGORIES = new Set<string>(["images", "uploads"]);
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const WINDOWS_RESERVED_SEGMENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function assertValidSegment(segment: string): void {
	if (segment.length === 0 || segment.trim().length === 0) {
		throw new Error("Blob key must not contain empty or whitespace-only segments");
	}
	if (segment === "." || segment === "..") {
		throw new Error("Blob key must not contain empty, '.' or '..' segments");
	}
	if (WINDOWS_DRIVE_PREFIX.test(segment)) {
		throw new Error("Blob key must not contain a Windows drive letter");
	}
	if (segment.includes(":")) {
		throw new Error("Blob key must not contain ':'");
	}
	if (segment.endsWith(".") || segment.endsWith(" ")) {
		throw new Error("Blob key segments must not end with a dot or space");
	}
	if (WINDOWS_RESERVED_SEGMENT.test(segment)) {
		throw new Error("Blob key must not contain a reserved device name");
	}
	if (Buffer.byteLength(segment, "utf8") > MAX_BLOB_SEGMENT_BYTES) {
		throw new Error(`Blob key segment exceeds maximum length of ${MAX_BLOB_SEGMENT_BYTES} bytes`);
	}
}

/**
 * Normalize a blob key and refuse anything that could escape its root.
 * Rejected: empty keys, leading/trailing slashes, backslashes, NUL/control
 * characters, Windows drive letters / colons / reserved device names, trailing
 * dots or spaces, excessive length/depth, and empty / `.` / `..` segments.
 * Repeated `/` are collapsed to one, so the returned key is always a clean
 * relative POSIX path.
 */
export function validateBlobKey(key: string): string {
	if (typeof key !== "string" || key.length === 0) {
		throw new Error("Blob key must not be empty");
	}
	if (key.includes("\0")) throw new Error("Blob key must not contain a null byte");
	if (hasControlChar(key)) throw new Error("Blob key must not contain control characters");
	if (key.includes("\\")) throw new Error("Blob key must not contain a backslash");
	if (key.startsWith("/") || key.endsWith("/")) {
		throw new Error("Blob key must not start or end with a slash");
	}
	if (WINDOWS_DRIVE_PREFIX.test(key)) {
		throw new Error("Blob key must not contain a Windows drive letter");
	}
	if (Buffer.byteLength(key, "utf8") > MAX_BLOB_KEY_BYTES) {
		throw new Error(`Blob key exceeds maximum length of ${MAX_BLOB_KEY_BYTES} bytes`);
	}

	const normalized = key.replace(/\/{2,}/g, "/");
	const segments = normalized.split("/");
	if (segments.length > MAX_BLOB_KEY_SEGMENTS) {
		throw new Error(`Blob key exceeds maximum depth of ${MAX_BLOB_KEY_SEGMENTS} segments`);
	}
	for (const segment of segments) {
		assertValidSegment(segment);
	}
	return normalized;
}

/** Build `<owner>/<category>/<filename>` and validate each segment structurally. */
export function ownerBlobKey(owner: string, category: BlobCategory, filename: string): string {
	if (typeof owner !== "string" || owner.includes("/") || owner.includes("\\")) {
		throw new Error("Blob key owner must be a single path segment");
	}
	if (typeof category !== "string" || !VALID_CATEGORIES.has(category)) {
		throw new Error("Blob key category must be 'images' or 'uploads'");
	}
	if (typeof filename !== "string" || filename.includes("/") || filename.includes("\\")) {
		throw new Error("Blob key filename must be a single path segment");
	}
	return validateBlobKey(`${owner}/${category}/${filename}`);
}

/** File extension for a MIME type — used to give stored blobs a useful name. */
export function extForMime(mimeType: string): string {
	if (typeof mimeType !== "string") return "bin";
	switch (mimeType.split(";", 1)[0]!.trim().toLowerCase()) {
		case "image/png": return "png";
		case "image/jpeg": return "jpg";
		case "image/webp": return "webp";
		case "image/gif": return "gif";
		case "image/bmp": return "bmp";
		case "application/pdf": return "pdf";
		case "text/markdown": return "md";
		case "text/plain": return "txt";
		default: return "bin";
	}
}
