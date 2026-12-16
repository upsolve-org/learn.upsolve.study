import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { hostedMode } from "../../core/hosted.ts";
import { resolveSourcePathAsync, sanitizeHostedError, toHostedDisplayPath } from "./fs-shared.ts";
import { convertImageBytesToPng } from "../image-processing/convert.mjs";
import { resizeImageInProcess } from "../image-processing/resize-core.mjs";
import { detectSupportedImageMimeType, detectSupportedImageMimeTypeFromFile, type ResizedImage } from "../image-processing/index.ts";
import { checkImageDimensions, MAX_LEARNER_IMAGE_BYTES } from "./learner-image-dimensions.ts";
import type { ImageSnapshot } from "../../core/contracts.ts";

/** One bounded, upright, metadata-free snapshot; path is provenance, not identity. */
export interface LearnerImage extends ImageSnapshot {
	path: string;
	snapshotId: string;
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

export async function checkLearnerImage(rawPath: string, signal?: AbortSignal): Promise<string> {
	signal?.throwIfAborted();
	// Reuse the shared file-access policy, including canonical/symlink checks
	// and hosted virtual `/uploads/<uuid>/<filename>` enforcement.
	const absolute = await resolveSourcePathAsync(rawPath);
	signal?.throwIfAborted();
	const hosted = hostedMode();
	const displayPath = hosted ? toHostedDisplayPath(absolute) : absolute;
	try {
		const stat = await fs.stat(absolute);
		signal?.throwIfAborted();
		if (!stat.isFile()) throw new Error("it is not a regular file");
		if (stat.size > MAX_LEARNER_IMAGE_BYTES) throw new Error("image exceeds 25 MiB; provide a smaller image");
		if (!await detectSupportedImageMimeTypeFromFile(absolute)) throw new Error("not a supported image (jpg, png, gif, webp, or bmp)");
		signal?.throwIfAborted();
	} catch (error) {
		if (isAbortError(error)) throw error;
		const reason = (error as NodeJS.ErrnoException).code === "ENOENT"
			? "no such file"
			: hosted
				? sanitizeHostedError(error, displayPath)
				: error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot open image ${displayPath}: ${reason}`);
	}
	return absolute;
}

async function readBounded(absolute: string, signal?: AbortSignal): Promise<Uint8Array> {
	signal?.throwIfAborted();
	const preStat = await fs.stat(absolute);
	if (!preStat.isFile()) throw new Error("Image is not a regular file");
	if (preStat.size > MAX_LEARNER_IMAGE_BYTES) throw new Error("Image exceeds 25 MiB; provide a smaller image");
	signal?.throwIfAborted();
	const handle = await fs.open(absolute, "r");
	try {
		const handleStat = await handle.stat();
		if (!handleStat.isFile()) throw new Error("Image is not a regular file");
		if (handleStat.size > MAX_LEARNER_IMAGE_BYTES) throw new Error("Image exceeds 25 MiB; provide a smaller image");
		const chunks: Buffer[] = [];
		let length = 0;
		while (true) {
			signal?.throwIfAborted();
			const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_LEARNER_IMAGE_BYTES + 1 - length));
			const { bytesRead } = await handle.read(chunk);
			if (!bytesRead) break;
			length += bytesRead;
			if (length > MAX_LEARNER_IMAGE_BYTES) throw new Error("Image exceeds 25 MiB; provide a smaller image");
			chunks.push(chunk.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks, length);
	} finally { await handle.close(); }
}

async function normalize(bytes: Uint8Array, signal?: AbortSignal): Promise<ResizedImage> {
	signal?.throwIfAborted();
	const png = await convertImageBytesToPng(bytes);
	if (!png) throw new Error("Could not decode image");
	signal?.throwIfAborted();
	const result = await resizeImageInProcess(png, "image/png", { maxWidth: 1600, maxHeight: 1600, maxBytes: 1024 * 1024 });
	signal?.throwIfAborted();
	if (!result) throw new Error("Could not shrink image to an embeddable size");
	return result;
}

export async function loadLearnerImage(rawPath: string, signal?: AbortSignal): Promise<LearnerImage> {
	signal?.throwIfAborted();
	const absolute = await checkLearnerImage(rawPath, signal);
	const hosted = hostedMode();
	const displayPath = hosted ? toHostedDisplayPath(absolute) : absolute;
	let bytes: Uint8Array;
	try {
		bytes = await readBounded(absolute, signal);
	} catch (error) {
		if (isAbortError(error)) throw error;
		if (hosted && error && typeof error === "object" && "code" in error) {
			throw new Error(`Cannot open image ${displayPath}: ${sanitizeHostedError(error, displayPath)}`);
		}
		throw error;
	}
	const mime = detectSupportedImageMimeType(bytes);
	if (!mime) throw new Error(`Not a supported image: ${displayPath}`);
	checkImageDimensions(bytes, mime);
	const stored = await normalize(bytes, signal);
	signal?.throwIfAborted();
	if (stored.mimeType !== "image/png" && stored.mimeType !== "image/jpeg") throw new Error("Unexpected stored image format");
	const snapshotId = createHash("sha256").update(Buffer.from(stored.data, "base64")).digest("hex");
	return { path: displayPath, snapshotId, mimeType: stored.mimeType, data: stored.data, width: stored.width, height: stored.height };
}
