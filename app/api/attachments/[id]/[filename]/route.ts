/**
 * GET / HEAD /api/attachments/[id]/[filename] — owner-scoped inline reader for
 * uploaded web attachments (PDFs and text/Markdown files) used by the
 * right-side split file viewer in chat sessions.
 */
import { ownerScoped, readUploadedAttachment } from "@/src/server";

export const dynamic = "force-dynamic";

function safeDispositionFilename(name: string): string {
	let out = "";
	for (const ch of name) {
		const code = ch.charCodeAt(0);
		if (ch === '"' || ch === "\\" || code <= 0x1f || code === 0x7f) out += "_";
		else out += ch;
	}
	return out;
}

function decodeFilename(raw: string): string {
	try {
		return decodeURIComponent(raw);
	} catch {
		return raw;
	}
}

async function handleAttachmentRequest(
	ctx: { params: Promise<{ id: string; filename: string }> },
	headOnly: boolean,
): Promise<Response> {
	const { id, filename } = await ctx.params;
	const decodedName = decodeFilename(filename);
	const file = await readUploadedAttachment(id, decodedName);
	if (!file) {
		const notFoundHeaders = {
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		};
		return headOnly
			? new Response(null, { status: 404, headers: notFoundHeaders })
			: Response.json({ error: "Attachment not found." }, { status: 404, headers: notFoundHeaders });
	}
	const bytes = new Uint8Array(file.bytes);
	return new Response(headOnly ? null : bytes, {
		status: 200,
		headers: {
			"Content-Type": file.contentType,
			"Content-Length": String(bytes.byteLength),
			"Content-Disposition": `inline; filename="${safeDispositionFilename(file.filename)}"`,
			"Cache-Control": "private, no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

async function GETHandler(
	_request: Request,
	ctx: { params: Promise<{ id: string; filename: string }> },
): Promise<Response> {
	return handleAttachmentRequest(ctx, false);
}

async function HEADHandler(
	_request: Request,
	ctx: { params: Promise<{ id: string; filename: string }> },
): Promise<Response> {
	return handleAttachmentRequest(ctx, true);
}

export const GET = ownerScoped(GETHandler);
export const HEAD = ownerScoped(HEADHandler);
