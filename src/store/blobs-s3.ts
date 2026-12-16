/**
 * S3 / RustFS BlobStore adapter (PR 6). RustFS speaks the S3 API, so this is
 * plain AWS SDK v3 with `forcePathStyle: true` (RustFS is addressed by its
 * endpoint, not by virtual-hosted bucket DNS). Not-found responses map to
 * `null`/no-op, matching the fs adapter's ENOENT semantics.
 */

import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import type { BlobHead, BlobObject, BlobStore } from "../core/ports.ts";
import { validateBlobKey } from "./blobs-key.ts";

export interface S3BlobConfig {
	endpoint: string;
	bucket: string;
	accessKeyId: string;
	secretAccessKey: string;
	region: string;
	connectionTimeoutMs?: number;
	requestTimeoutMs?: number;
}

export const DEFAULT_S3_CONNECTION_TIMEOUT_MS = 10_000;
export const DEFAULT_S3_REQUEST_TIMEOUT_MS = 30_000;

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

type Env = Record<string, string | undefined>;
const CONFIG_KEYS = ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const;

function validateEndpointUrl(endpoint: string): string {
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		throw new Error("Invalid S3 configuration: S3_ENDPOINT must be a valid http(s) URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Invalid S3 configuration: S3_ENDPOINT must use http or https");
	}
	return endpoint;
}

function parseOptionalTimeoutEnv(raw: string | undefined, envName: string): number | undefined {
	if (raw === undefined || raw.trim() === "") return undefined;
	const parsed = Number(raw.trim());
	if (!Number.isInteger(parsed) || parsed <= 0) {
		throw new Error(`Invalid ${envName}: must be a positive integer`);
	}
	return parsed;
}

function resolveTimeoutMs(value: number | undefined, fallback: number, label: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new RangeError(`Invalid S3 ${label}: must be a positive finite number`);
	}
	return value;
}

function normalizeConfig(config: S3BlobConfig): Required<S3BlobConfig> {
	if (!config || typeof config !== "object") {
		throw new Error("Missing S3 configuration: config must be an object");
	}
	const endpoint = typeof config.endpoint === "string" ? config.endpoint.trim() : "";
	const bucket = typeof config.bucket === "string" ? config.bucket.trim() : "";
	const accessKeyId = typeof config.accessKeyId === "string" ? config.accessKeyId.trim() : "";
	const secretAccessKey = typeof config.secretAccessKey === "string" ? config.secretAccessKey.trim() : "";
	const missing: string[] = [];
	if (!endpoint) missing.push("S3_ENDPOINT");
	if (!bucket) missing.push("S3_BUCKET");
	if (!accessKeyId) missing.push("S3_ACCESS_KEY_ID");
	if (!secretAccessKey) missing.push("S3_SECRET_ACCESS_KEY");
	if (missing.length > 0) throw new Error(`Missing S3 configuration: ${missing.join(", ")}`);
	validateEndpointUrl(endpoint);
	const region = typeof config.region === "string" && config.region.trim() ? config.region.trim() : "us-east-1";
	return {
		endpoint,
		bucket,
		accessKeyId,
		secretAccessKey,
		region,
		connectionTimeoutMs: resolveTimeoutMs(
			config.connectionTimeoutMs,
			DEFAULT_S3_CONNECTION_TIMEOUT_MS,
			"connectionTimeoutMs",
		),
		requestTimeoutMs: resolveTimeoutMs(
			config.requestTimeoutMs,
			DEFAULT_S3_REQUEST_TIMEOUT_MS,
			"requestTimeoutMs",
		),
	};
}

/** All four connection variables must be present and non-blank. */
export function s3BlobConfigured(env: Env = process.env): boolean {
	if (!env || typeof env !== "object") return false;
	return CONFIG_KEYS.every((key) => typeof env[key] === "string" && env[key].trim().length > 0);
}

/** Read a resolved config (S3_REGION defaults to us-east-1). Throws when incomplete or invalid. */
export function readS3BlobConfig(env: Env = process.env): S3BlobConfig {
	const source = env && typeof env === "object" ? env : {};
	const missing = CONFIG_KEYS.filter((key) => typeof source[key] !== "string" || !source[key].trim());
	if (missing.length > 0) throw new Error(`Missing S3 configuration: ${missing.join(", ")}`);
	const connectionTimeoutMs = parseOptionalTimeoutEnv(source.S3_CONNECTION_TIMEOUT_MS, "S3_CONNECTION_TIMEOUT_MS");
	const requestTimeoutMs = parseOptionalTimeoutEnv(source.S3_REQUEST_TIMEOUT_MS, "S3_REQUEST_TIMEOUT_MS");
	return {
		endpoint: validateEndpointUrl(source.S3_ENDPOINT!.trim()),
		bucket: source.S3_BUCKET!.trim(),
		accessKeyId: source.S3_ACCESS_KEY_ID!.trim(),
		secretAccessKey: source.S3_SECRET_ACCESS_KEY!.trim(),
		region: source.S3_REGION?.trim() || "us-east-1",
		...(connectionTimeoutMs !== undefined ? { connectionTimeoutMs } : {}),
		...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
	};
}

function abortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	const err = new Error(typeof signal.reason === "string" && signal.reason ? signal.reason : "S3 request aborted");
	err.name = "AbortError";
	return err;
}

/** Best-effort stream/body teardown so sockets never leak on read errors or aborts. */
function cleanupBody(body: unknown): void {
	if (!body || typeof body !== "object") return;
	const stream = body as {
		destroy?: () => void;
		cancel?: () => Promise<unknown> | void;
		resume?: () => void;
	};
	try {
		if (typeof stream.destroy === "function") {
			stream.destroy();
			return;
		}
		if (typeof stream.cancel === "function") {
			void Promise.resolve(stream.cancel()).catch(() => undefined);
			return;
		}
		if (typeof stream.resume === "function") {
			stream.resume();
		}
	} catch {
		// Cleanup must never mask the primary error.
	}
}

function raceAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	onLateResolve?: (value: T) => void,
): Promise<T> {
	if (signal.aborted) {
		if (onLateResolve) void promise.then(onLateResolve, () => undefined);
		return Promise.reject(abortError(signal));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => {
			if (onLateResolve) void promise.then(onLateResolve, () => undefined);
			reject(abortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

async function withRequestTimeout<T>(
	timeoutMs: number,
	run: (abortSignal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		const err = new Error(`S3 request timed out after ${timeoutMs}ms`);
		err.name = "TimeoutError";
		controller.abort(err);
	}, timeoutMs);
	timer.unref?.();
	try {
		return await run(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

function toUint8ArrayChunk(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) return chunk;
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
	throw new Error("Unsupported S3 response body chunk");
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
	const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** AWS SDK v3 may return a streaming body, a Buffer, a Web ReadableStream, or an async iterable (tests). */
async function bodyToBytes(body: unknown, abortSignal?: AbortSignal): Promise<Uint8Array> {
	if (body == null) return new Uint8Array(0);
	if (abortSignal?.aborted) {
		cleanupBody(body);
		throw abortError(abortSignal);
	}
	const onAbort = () => cleanupBody(body);
	abortSignal?.addEventListener("abort", onAbort, { once: true });
	try {
		const candidate = body as {
			transformToByteArray?: () => Promise<Uint8Array>;
			getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
			[Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
		};
		if (typeof candidate.transformToByteArray === "function") {
			const bytes = abortSignal
				? await raceAbort(candidate.transformToByteArray(), abortSignal)
				: await candidate.transformToByteArray();
			return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
		}
		if (body instanceof Uint8Array) return new Uint8Array(body);
		if (ArrayBuffer.isView(body)) {
			return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
		}
		if (body instanceof ArrayBuffer) return new Uint8Array(body);
		if (typeof candidate.getReader === "function") {
			const reader = candidate.getReader();
			const onReaderAbort = () => {
				void reader.cancel().catch(() => undefined);
			};
			abortSignal?.addEventListener("abort", onReaderAbort, { once: true });
			const chunks: Uint8Array[] = [];
			try {
				for (;;) {
					if (abortSignal?.aborted) throw abortError(abortSignal);
					const { done, value } = abortSignal
						? await raceAbort(reader.read(), abortSignal)
						: await reader.read();
					if (done) break;
					if (value !== undefined) chunks.push(toUint8ArrayChunk(value));
				}
			} catch (error) {
				await reader.cancel().catch(() => undefined);
				throw error;
			} finally {
				abortSignal?.removeEventListener("abort", onReaderAbort);
				reader.releaseLock();
			}
			return concatChunks(chunks);
		}
		const getIterator = candidate[Symbol.asyncIterator];
		if (typeof getIterator === "function") {
			const iterator = getIterator.call(body);
			const chunks: Uint8Array[] = [];
			try {
				for (;;) {
					if (abortSignal?.aborted) throw abortError(abortSignal);
					const next = abortSignal
						? await raceAbort(iterator.next(), abortSignal)
						: await iterator.next();
					if (next.done) break;
					chunks.push(toUint8ArrayChunk(next.value));
				}
			} catch (error) {
				if (typeof iterator.return === "function") {
					void Promise.resolve(iterator.return()).catch(() => undefined);
				}
				throw error;
			}
			return concatChunks(chunks);
		}
		throw new Error("Unsupported S3 response body");
	} catch (error) {
		cleanupBody(body);
		throw error;
	} finally {
		abortSignal?.removeEventListener("abort", onAbort);
	}
}

/** 404 / NoSuchKey / NotFound (excluding NoSuchBucket) means "no object". */
function isNotFound(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const candidate = error as {
		name?: unknown;
		Code?: unknown;
		code?: unknown;
		statusCode?: unknown;
		$metadata?: { httpStatusCode?: unknown };
	};
	const codes = [candidate.name, candidate.Code, candidate.code];
	if (codes.includes("NoSuchBucket")) return false;
	return candidate.$metadata?.httpStatusCode === 404
		|| candidate.statusCode === 404
		|| codes.includes("NoSuchKey")
		|| codes.includes("NotFound");
}

/**
 * Create the adapter. `clientOverride` is the test seam: anything with a
 * compatible `send` can stand in for the real S3Client.
 */
export function createS3BlobStore(
	config?: S3BlobConfig,
	clientOverride?: Pick<S3Client, "send">,
): BlobStore {
	const cfg = normalizeConfig(config ?? readS3BlobConfig());
	const client = clientOverride ?? new S3Client({
		endpoint: cfg.endpoint,
		region: cfg.region,
		forcePathStyle: true,
		credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
		requestHandler: {
			connectionTimeout: cfg.connectionTimeoutMs,
			requestTimeout: cfg.requestTimeoutMs,
			throwOnRequestTimeout: true,
			socketTimeout: cfg.requestTimeoutMs,
		},
	});
	const Bucket = cfg.bucket;
	const keyOf = (key: string): string => validateBlobKey(key);

	return {
		async put(key, body, contentType) {
			const validKey = keyOf(key);
			if (!(body instanceof Uint8Array)) {
				throw new TypeError("Blob body must be a Uint8Array");
			}
			const resolvedType = typeof contentType === "string" && contentType.trim()
				? contentType.trim()
				: DEFAULT_CONTENT_TYPE;
			await withRequestTimeout(cfg.requestTimeoutMs, async (abortSignal) => {
				await raceAbort(
					client.send(
						new PutObjectCommand({
							Bucket,
							Key: validKey,
							Body: body,
							ContentType: resolvedType,
							ContentLength: body.byteLength,
						}),
						{ abortSignal },
					),
					abortSignal,
				);
			});
		},

		async get(key): Promise<BlobObject | null> {
			const validKey = keyOf(key);
			return withRequestTimeout(cfg.requestTimeoutMs, async (abortSignal) => {
				let out: { Body?: unknown; ContentType?: string; ContentLength?: number };
				try {
					out = await raceAbort(
						client.send(new GetObjectCommand({ Bucket, Key: validKey }), { abortSignal }),
						abortSignal,
						(late) => cleanupBody((late as { Body?: unknown } | undefined)?.Body),
					);
				} catch (error) {
					if (isNotFound(error)) return null;
					throw error;
				}
				const body = await bodyToBytes(out.Body, abortSignal);
				const contentType = typeof out.ContentType === "string" && out.ContentType.trim()
					? out.ContentType.trim()
					: DEFAULT_CONTENT_TYPE;
				const contentLength =
					typeof out.ContentLength === "number" && Number.isFinite(out.ContentLength) && out.ContentLength >= 0
						? out.ContentLength
						: body.byteLength;
				return { body, contentType, contentLength };
			});
		},

		async head(key): Promise<BlobHead | null> {
			const validKey = keyOf(key);
			return withRequestTimeout(cfg.requestTimeoutMs, async (abortSignal) => {
				try {
					const out = await raceAbort(
						client.send(new HeadObjectCommand({ Bucket, Key: validKey }), { abortSignal }),
						abortSignal,
					);
					const contentType = typeof out.ContentType === "string" && out.ContentType.trim()
						? out.ContentType.trim()
						: DEFAULT_CONTENT_TYPE;
					const contentLength =
						typeof out.ContentLength === "number" && Number.isFinite(out.ContentLength) && out.ContentLength >= 0
							? out.ContentLength
							: 0;
					return { contentType, contentLength };
				} catch (error) {
					if (isNotFound(error)) return null;
					throw error;
				}
			});
		},

		async delete(key): Promise<void> {
			const validKey = keyOf(key);
			await withRequestTimeout(cfg.requestTimeoutMs, async (abortSignal) => {
				try {
					await raceAbort(
						client.send(new DeleteObjectCommand({ Bucket, Key: validKey }), { abortSignal }),
						abortSignal,
					);
				} catch (error) {
					if (!isNotFound(error)) throw error;
				}
			});
		},
	};
}
