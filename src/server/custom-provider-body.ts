/** Byte-bounded JSON for the custom endpoint's request/discovery surfaces. */
export class CustomBodyLimitError extends Error {}

function abortError(signal: AbortSignal): unknown {
	return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export async function readBoundedJson(
	message: Request | Response,
	limit: number,
	allowEmptyObject = false,
	signal?: AbortSignal,
): Promise<unknown> {
	if (signal?.aborted) {
		await message.body?.cancel().catch(() => undefined);
		throw abortError(signal);
	}
	if (Number(message.headers.get("content-length")) > limit) {
		await message.body?.cancel().catch(() => undefined);
		throw new CustomBodyLimitError("JSON body exceeds the allowed byte limit");
	}
	const reader = message.body?.getReader();
	if (!reader) {
		if (allowEmptyObject) return {};
		throw new SyntaxError("Missing JSON body");
	}
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	let onAbort: (() => void) | undefined;
	const aborted = signal
		? new Promise<never>((_resolve, reject) => {
			onAbort = () => {
				void reader.cancel().catch(() => undefined);
				reject(abortError(signal));
			};
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		})
		: undefined;
	try {
		for (;;) {
			const { done, value } = aborted
				? await Promise.race([reader.read(), aborted])
				: await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > limit) throw new CustomBodyLimitError("JSON body exceeds the allowed byte limit");
			text += decoder.decode(value, { stream: true });
		}
		if (bytes === 0 && allowEmptyObject) return {};
		return JSON.parse(text + decoder.decode());
	} finally {
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
		await reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
