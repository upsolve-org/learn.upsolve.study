/**
 * Local batch transcription for the Parakeet STT gateway. The renderer
 * captures PCM in the same AudioWorklet as Deepgram dictation, wraps it in a
 * WAV, and posts it here; the real gateway address stays server-side. The
 * gateway exposes an OpenAI-compatible /v1/audio/transcriptions endpoint.
 */
import { ownerScoped, sttGatewayModel, sttGatewayUrl } from "@/src/server";

export const dynamic = "force-dynamic";

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
const MAX_AUDIO_FILENAME_LENGTH = 128;
const MAX_LANGUAGE_LENGTH = 32;
const DEFAULT_AUDIO_FILENAME = "dictation.wav";
const NO_STORE_HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
};

function sanitizeAudioFilename(raw: string): string {
	const base = raw.split(/[/\\]/).pop() ?? "";
	let cleaned = "";
	for (const ch of base) {
		const code = ch.charCodeAt(0);
		if (code <= 0x1f || code === 0x7f || ch === '"' || ch === "'" || ch === "/" || ch === "\\") {
			continue;
		}
		cleaned += ch;
	}
	cleaned = cleaned.trim();
	if (cleaned.length > MAX_AUDIO_FILENAME_LENGTH) {
		const dot = cleaned.lastIndexOf(".");
		const ext = dot > 0 && cleaned.length - dot <= 16 ? cleaned.slice(dot) : "";
		cleaned = cleaned.slice(0, MAX_AUDIO_FILENAME_LENGTH - ext.length) + ext;
	}
	if (!cleaned || cleaned === "." || cleaned === "..") {
		return DEFAULT_AUDIO_FILENAME;
	}
	return cleaned;
}

function redactGatewayUrl(detail: string, gateway: string): string {
	let out = detail.replaceAll(gateway, "[redacted]");
	try {
		const parsed = new URL(gateway);
		if (parsed.origin) out = out.replaceAll(parsed.origin, "[redacted]");
		if (parsed.host) out = out.replaceAll(parsed.host, "[redacted]");
		if (parsed.hostname.length >= 4) out = out.replaceAll(parsed.hostname, "[redacted]");
	} catch {
		/* non-URL gateway already redacted verbatim above */
	}
	return out;
}

function isAbortOrTimeoutError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const name = (err as { name?: unknown }).name;
	return name === "TimeoutError" || name === "AbortError";
}

async function POSTHandler(request: Request): Promise<Response> {
	const gateway = sttGatewayUrl();
	if (!gateway) {
		return Response.json(
			{ message: "Local STT gateway is not configured." },
			{ status: 503, headers: NO_STORE_HEADERS },
		);
	}

	let form: FormData;
	try {
		form = await request.formData();
	} catch {
		return Response.json(
			{ message: "Invalid multipart upload" },
			{ status: 400, headers: NO_STORE_HEADERS },
		);
	}
	const file = form.get("file");
	if (!(file instanceof Blob)) {
		return Response.json(
			{ message: "Missing audio file" },
			{ status: 400, headers: NO_STORE_HEADERS },
		);
	}
	if (file.size === 0) {
		return Response.json(
			{ message: "Audio file is empty" },
			{ status: 400, headers: NO_STORE_HEADERS },
		);
	}
	if (file.size > MAX_AUDIO_BYTES) {
		return Response.json(
			{ message: "Audio file exceeds 25 MiB" },
			{ status: 413, headers: NO_STORE_HEADERS },
		);
	}

	const language = form.get("language");
	const forward = new FormData();
	// Keep the sanitized basename (e.g. dictation.wav); gateways commonly key
	// their decoding/extension handling off it.
	const safeName = sanitizeAudioFilename(file instanceof File ? file.name : DEFAULT_AUDIO_FILENAME);
	forward.append("file", file, safeName);
	forward.append("model", sttGatewayModel());
	if (typeof language === "string") {
		const trimmedLanguage = language.trim();
		if (trimmedLanguage && trimmedLanguage !== "multi" && trimmedLanguage.length <= MAX_LANGUAGE_LENGTH) {
			forward.append("language", trimmedLanguage);
		}
	}

	try {
		const res = await fetch(`${gateway}/v1/audio/transcriptions`, {
			method: "POST",
			body: forward,
			signal: AbortSignal.timeout(60_000),
		});
		if (!res.ok) {
			const rawDetail = await res.text().catch(() => "");
			const safeDetail = redactGatewayUrl(rawDetail, gateway).slice(0, 200);
			return Response.json(
				{ message: `Local STT gateway failed (${res.status}): ${safeDetail}` },
				{ status: 502, headers: NO_STORE_HEADERS },
			);
		}
		let data: unknown;
		try {
			data = await res.json();
		} catch {
			return Response.json(
				{ message: "Local STT gateway returned invalid JSON" },
				{ status: 502, headers: NO_STORE_HEADERS },
			);
		}
		const text =
			typeof data === "object" &&
			data !== null &&
			!Array.isArray(data) &&
			typeof (data as { text?: unknown }).text === "string"
				? (data as { text: string }).text.trim()
				: "";
		return Response.json({ text }, { headers: NO_STORE_HEADERS });
	} catch (err) {
		if (isAbortOrTimeoutError(err)) {
			return Response.json(
				{ message: "Local STT gateway timed out" },
				{ status: 504, headers: NO_STORE_HEADERS },
			);
		}
		return Response.json(
			{ message: "Local STT gateway unreachable" },
			{ status: 502, headers: NO_STORE_HEADERS },
		);
	}
}

// Tenancy: the body runs inside the caller's owner scope.
export const POST = ownerScoped(POSTHandler);
