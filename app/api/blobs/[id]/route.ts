import { ownerScoped, readUploadedBlob } from "@/src/server";

export const dynamic = "force-dynamic";

const BLOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_BLOB_TYPES: Record<string, { contentType: string; ext: string }> = {
	"application/pdf": { contentType: "application/pdf", ext: "pdf" },
	"image/png": { contentType: "image/png", ext: "png" },
	"image/jpeg": { contentType: "image/jpeg", ext: "jpg" },
	"image/webp": { contentType: "image/webp", ext: "webp" },
	"image/gif": { contentType: "image/gif", ext: "gif" },
	"image/bmp": { contentType: "image/bmp", ext: "bmp" },
	"text/markdown": { contentType: "text/markdown; charset=utf-8", ext: "md" },
	"text/plain": { contentType: "text/plain; charset=utf-8", ext: "txt" },
};

const ERROR_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

function safeDispositionFilename(name: string): string {
	let out = "";
	for (const ch of name) {
		const code = ch.charCodeAt(0);
		if (ch === '"' || ch === "\\" || code <= 0x1f || code === 0x7f) out += "_";
		else out += ch;
	}
	return out;
}

function resolveSafeBlobType(raw: string): { contentType: string; ext: string } {
	const essence = raw.split(";")[0]?.trim().toLowerCase() ?? "";
	return SAFE_BLOB_TYPES[essence] ?? { contentType: "application/octet-stream", ext: "bin" };
}

/** Owner-scoped uploaded file byte stream. The id is an opaque server-minted UUID. */
async function GETHandler(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!BLOB_ID.test(id)) {
		return Response.json({ error: "Not found" }, { status: 404, headers: ERROR_HEADERS });
	}
	const blob = await readUploadedBlob(id);
	if (!blob) {
		return Response.json({ error: "Not found" }, { status: 404, headers: ERROR_HEADERS });
	}
	const bytes = new Uint8Array(blob.body);
	const { contentType, ext } = resolveSafeBlobType(String(blob.contentType ?? ""));
	const filename = safeDispositionFilename(`${id.toLowerCase()}.${ext}`);
	return new Response(bytes, {
		headers: {
			"Content-Type": contentType,
			"Content-Length": String(bytes.byteLength),
			"Content-Disposition": `attachment; filename="${filename}"`,
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, no-store",
		},
	});
}

export const GET = ownerScoped(GETHandler);
