/**
 * THE SESSION MARKDOWN EXPORT (owner, release polish 2026-10-06): the
 * user-facing export the session-markdown engine was built for — the
 * same document the extractor reads, minted anchorless (anchors are
 * extraction provenance; a learner's export carries no message ids).
 *
 * GET /api/chats/:id/markdown → the whole session as one markdown file
 * (Content-Disposition attachment; filename from the slugified title).
 * 404 unknown chat. Both session kinds export — practice sessions ride
 * the same engine (problem/conclude results render as tool blocks,
 * markers are invisible by the engine's law).
 */
import { sessionMarkdown } from "@/src/core";
import { getChat, ownerScoped } from "@/src/server";

export const dynamic = "force-dynamic";

const CHAT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_FILENAME_SLUG_LENGTH = 100;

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

/** Filename-safe title (own module scope on purpose: tiny + pure). */
function slugify(title: string): string {
	const slug = title
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_FILENAME_SLUG_LENGTH)
		.replace(/-+$/g, "");
	return slug.length > 0 ? slug : "session";
}

async function GETHandler(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	if (!CHAT_ID.test(id)) {
		return Response.json({ error: "Unknown chat" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS });
	}
	const record = await getChat(id);
	if (!record) {
		return Response.json({ error: "Unknown chat" }, { status: 404, headers: PRIVATE_NO_STORE_HEADERS });
	}
	const markdown = sessionMarkdown(record.messages, { title: record.title, anchors: false });
	const filename = safeDispositionFilename(`${slugify(record.title)}.md`);
	return new Response(markdown, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"Content-Disposition": `attachment; filename="${filename}"`,
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, no-store",
		},
	});
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
