/**
 * POST-less BYOK mint: the renderer never holds the real Deepgram key.
 *
 * The key lives server-side only (auth.json → process.env in the desktop
 * app; .env.local in dev — same seam as OPENROUTER_API_KEY). A dictation
 * run starts here: mint a short-lived access token (TTL 300s — a run can
 * outlast the 30s default), the renderer opens its WebSocket to Deepgram
 * with it, and audio flows renderer → Deepgram directly, never through
 * this server. The token is only checked at the WebSocket handshake, so
 * long dictation sessions survive the TTL fine (Deepgram docs).
 *
 * NOTE: the key needs ≥ Member permission in the Deepgram console to call
 * /auth/grant (their docs, token-based auth FAQ) — plain read/transcribe
 * keys return FORBIDDEN here.
 */
import { keyValue, ownerScoped, sttGatewayUrl } from "@/src/server";

export const dynamic = "force-dynamic";

const DEEPGRAM_GRANT_TIMEOUT_MS = 15_000;
const NO_STORE_HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
};

function redactSecret(text: string, secret: string): string {
	if (!secret) return text;
	let out = text.replaceAll(secret, "[redacted]");
	const encoded = encodeURIComponent(secret);
	if (encoded !== secret) out = out.replaceAll(encoded, "[redacted]");
	return out;
}

function isAbortOrTimeoutError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const name = (err as { name?: unknown }).name;
	return name === "TimeoutError" || name === "AbortError";
}

async function GETHandler(_request?: Request) {
	// Local Parakeet gateway: no token is needed — the renderer uploads a
	// batch WAV to /api/stt/transcribe instead of opening a Deepgram socket.
	if (sttGatewayUrl()) return Response.json({ mode: "local" }, { headers: NO_STORE_HEADERS });

	const key = keyValue("DEEPGRAM_API_KEY");
	if (!key) {
		return Response.json(
			{ message: "No DEEPGRAM_API_KEY — add it to auth.json (desktop) or .env.local (dev)." },
			{ status: 503, headers: NO_STORE_HEADERS },
		);
	}

	try {
		const res = await fetch("https://api.deepgram.com/v1/auth/grant", {
			method: "POST",
			headers: { Authorization: `Token ${key}`, "Content-Type": "application/json" },
			body: JSON.stringify({ ttl_seconds: 300 }),
			signal: AbortSignal.timeout(DEEPGRAM_GRANT_TIMEOUT_MS),
		});
		if (!res.ok) {
			const rawDetail = await res.text().catch(() => "");
			const safeDetail = redactSecret(rawDetail, key).slice(0, 200);
			return Response.json(
				{ message: `Deepgram token grant failed (${res.status}): ${safeDetail}` },
				{ status: 502, headers: NO_STORE_HEADERS },
			);
		}
		let data: unknown;
		try {
			data = await res.json();
		} catch {
			return Response.json(
				{ message: "Deepgram grant returned invalid JSON" },
				{ status: 502, headers: NO_STORE_HEADERS },
			);
		}
		const token =
			typeof data === "object" && data !== null && !Array.isArray(data)
				? (data as { access_token?: unknown }).access_token
				: undefined;
		if (typeof token !== "string" || token.length === 0) {
			return Response.json(
				{ message: "Deepgram grant returned no token" },
				{ status: 502, headers: NO_STORE_HEADERS },
			);
		}
		return Response.json({ token }, { headers: NO_STORE_HEADERS });
	} catch (err) {
		if (isAbortOrTimeoutError(err)) {
			return Response.json(
				{ message: "Deepgram token grant timed out" },
				{ status: 504, headers: NO_STORE_HEADERS },
			);
		}
		return Response.json(
			{ message: "Deepgram unreachable" },
			{ status: 502, headers: NO_STORE_HEADERS },
		);
	}
}

// Tenancy: the body runs inside the caller's owner scope.
export const GET = ownerScoped(GETHandler);
