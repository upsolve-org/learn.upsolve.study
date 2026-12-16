/**
 * POST /api/attachments — owner-scoped web file uploads for the chat composer.
 * Accepts multipart form data (field "files"), caps each file at 15 MiB and
 * the total request at 25 MiB, stores files per-owner permanently by default
 * (with optional ATTACHMENT_TTL_DAYS expiry and RustFS/S3 backup when
 * configured), and returns virtual `/uploads/<uuid>/<name>` paths (+ inline
 * text for small text/Markdown files).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AttachmentUploadError,
	MAX_ATTACHMENT_BYTES,
	MAX_ATTACHMENT_REQUEST_BYTES,
	deleteUploadedBlob,
	ownerScoped,
	resolveUploadedAttachmentPath,
	sanitizeAttachmentFilename,
	saveUploadedAttachment,
	type SavedAttachment,
} from "@/src/server";
import { FormBodyLimitError, readProxyBoundedFormData } from "@/lib/bounded-form-data.ts";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/** Roll back files already written in the current batch if a later file fails,
 *  so failed multi-file uploads never leave orphaned files behind on disk. */
async function cleanupSavedAttachments(saved: readonly SavedAttachment[]): Promise<void> {
	await Promise.all(
		saved.map(async (item) => {
			try {
				const resolved = await resolveUploadedAttachmentPath(item.virtualPath);
				if (resolved) {
					await fs.rm(/* turbopackIgnore: true */ path.dirname(resolved), { recursive: true, force: true });
				}
				await deleteUploadedBlob(item.id).catch(() => undefined);
			} catch {
				// Best-effort cleanup per saved entry.
			}
		}),
	);
}

async function POSTHandler(request: Request): Promise<Response> {
	let form: FormData;
	try {
		form = await readProxyBoundedFormData(request, MAX_ATTACHMENT_REQUEST_BYTES);
	} catch (err) {
		const oversized = err instanceof FormBodyLimitError;
		return Response.json(
			{
				error: oversized
					? "Upload exceeds the 25 MB request limit. Select fewer or smaller files."
					: "Could not read the upload. Please try selecting the files again.",
			},
			{ status: oversized ? 413 : 400, headers: NO_STORE_HEADERS },
		);
	}

	const files = form.getAll("files").filter((f): f is File => f instanceof File);
	if (files.length === 0) {
		return Response.json({ error: "No files provided." }, { status: 400, headers: NO_STORE_HEADERS });
	}

	for (const file of files) {
		const label = sanitizeAttachmentFilename(file.name);
		if (file.size === 0) {
			return Response.json(
				{ error: `"${label}" is empty and cannot be attached.`, failedFile: label },
				{ status: 400, headers: NO_STORE_HEADERS },
			);
		}
		if (file.size > MAX_ATTACHMENT_BYTES) {
			return Response.json(
				{ error: `"${label}" exceeds the 15 MB per-file limit.`, failedFile: label },
				{ status: 413, headers: NO_STORE_HEADERS },
			);
		}
	}

	const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
	if (totalBytes > MAX_ATTACHMENT_REQUEST_BYTES) {
		return Response.json(
			{ error: "Total upload exceeds the 25 MB limit. Select fewer or smaller files." },
			{ status: 413, headers: NO_STORE_HEADERS },
		);
	}

	const attachments: SavedAttachment[] = [];
	let currentFile: File | null = null;
	try {
		for (const file of files) {
			currentFile = file;
			attachments.push(await saveUploadedAttachment(file));
		}
	} catch (err) {
		await cleanupSavedAttachments(attachments);
		const label = currentFile ? sanitizeAttachmentFilename(currentFile.name) : null;
		if (err instanceof AttachmentUploadError) {
			const message =
				label && !err.message.includes(label)
					? `Could not attach "${label}": ${err.message}`
					: err.message;
			return Response.json(
				{ error: message, ...(label ? { failedFile: label } : {}) },
				{ status: err.status, headers: NO_STORE_HEADERS },
			);
		}
		return Response.json(
			{
				error: label ? `Failed to save "${label}".` : "Failed to save attachment.",
				...(label ? { failedFile: label } : {}),
			},
			{ status: 500, headers: NO_STORE_HEADERS },
		);
	}

	return Response.json({ attachments }, { headers: NO_STORE_HEADERS });
}

export const POST = ownerScoped(POSTHandler);
