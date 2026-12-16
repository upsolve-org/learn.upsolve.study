import { getChat, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SNAPSHOT_ID = /^[a-f0-9]{64}$/;

const SAFE_IMAGE_TYPES: Record<string, { contentType: string; ext: string }> = {
	"image/png": { contentType: "image/png", ext: "png" },
	"image/jpeg": { contentType: "image/jpeg", ext: "jpg" },
	"image/webp": { contentType: "image/webp", ext: "webp" },
	"image/gif": { contentType: "image/gif", ext: "gif" },
	"image/bmp": { contentType: "image/bmp", ext: "bmp" },
};

const PRIVATE_NO_STORE_HEADERS = {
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

function resolveSafeImageType(raw: string): { contentType: string; ext: string; inlineSafe: boolean } {
	const essence = raw.split(";")[0]?.trim().toLowerCase() ?? "";
	const safe = SAFE_IMAGE_TYPES[essence];
	if (safe) return { ...safe, inlineSafe: true };
	return { contentType: "application/octet-stream", ext: "bin", inlineSafe: false };
}

/** Session-owned snapshots only: never opens a source path or accepts uploaded bytes. */
async function GETHandler(req: Request, { params }: { params: Promise<{ id: string; snapshotId: string }> }) {
	const { id, snapshotId } = await params;
	if (!CHAT_ID.test(id) || !SNAPSHOT_ID.test(snapshotId)) {
		return Response.json({ error: "Not found" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS });
	}
	const image = (await getChat(id))?.imageSnapshots?.[snapshotId];
	if (!image) {
		return Response.json({ error: "Not found" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS });
	}

	// `?format=raw` serves the processed bytes for <img>/CSS consumers; the
	// default JSON shape is unchanged for the existing session/export clients.
	if (new URL(req.url).searchParams.get("format") === "raw") {
		const bytes = new Uint8Array(Buffer.from(image.data, "base64"));
		const { contentType, ext, inlineSafe } = resolveSafeImageType(String(image.mimeType ?? ""));
		const filename = safeDispositionFilename(`${snapshotId}.${ext}`);
		return new Response(bytes, {
			headers: {
				"Content-Type": contentType,
				"Content-Length": String(bytes.byteLength),
				"Content-Disposition": `${inlineSafe ? "inline" : "attachment"}; filename="${filename}"`,
				"X-Content-Type-Options": "nosniff",
				"Cache-Control": "private, max-age=31536000, immutable",
			},
		});
	}
	return Response.json(image, { headers: PRIVATE_NO_STORE_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
