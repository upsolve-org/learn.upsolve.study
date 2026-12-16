/**
 * The custom OpenAI-compatible endpoint: turns the user's non-secret config
 * (base URL + discovered models) into a pi-ai provider registered in
 * `piModels()`, so its models fill the same slots as any built-in. Keyless
 * local servers work via a placeholder key resolved at request time.
 */

import { createProvider, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { configureProviderSource, piModels } from "../agent/models.ts";
import { readSettings } from "../store/settings.ts";
import { currentOwnerId } from "../core/owner-scope.ts";
import type { MaybePromise } from "../core/ports.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";
import { CUSTOM_PROVIDER } from "../core/auth-keys.ts";
import { hostedDefault } from "../core/hosted-default.ts";
import { customBindingMatches } from "../core/custom-provider-auth.ts";
import { customAuthState, customKeyAuthorized } from "./custom-provider-auth.ts";
import {
	CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW,
	CUSTOM_MODEL_DEFAULT_MAX_TOKENS,
	customProviderUsable,
	normalizeBaseUrl,
	type CustomModel,
	type CustomModelOverride,
	type UserSettings,
} from "../core/settings.ts";


/** Placeholder bearer for keyless endpoints (the OpenAI client needs *a* key). */
const KEYLESS_PLACEHOLDER = "not-needed";
const DISCOVERY_TIMEOUT_MS = 15_000;
const DISCOVERY_MAX_TIMEOUT_MS = 60_000;
const DISCOVERY_MAX_BYTES = 8 * 1024 * 1024;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/** Reject cloud metadata hosts (IMDS / link-local 169.254.0.0/16) while
 *  continuing to allow localhost and private LAN LLM servers (Ollama/vLLM). */
export function isBlockedCustomProviderHost(rawUrl: string): boolean {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return true;
	}
	const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	if (
		bare === "metadata.google.internal"
		|| bare === "metadata.goog"
		|| bare === "100.100.100.200"
		|| bare === "fd00:ec2::254"
	) {
		return true;
	}
	if (bare.startsWith("169.254.")) return true;
	// IPv4-mapped IPv6 forms normalized by WHATWG URL (169.254.x.x -> ::ffff:a9fe:*, 100.100.100.200 -> ::ffff:6464:64c8)
	if (bare.startsWith("::ffff:a9fe:") || bare.startsWith("::ffff:169.254.") || bare === "::ffff:6464:64c8" || bare === "::ffff:100.100.100.200") {
		return true;
	}
	return false;
}

/** Narrow an unknown to a plain object (not null, not an array). */
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

interface SettingsStoreGlobal {
	__lhStoreState?: {
		active: { settingsStore: { readSettings(): MaybePromise<UserSettings | null> } };
		settingsByOwner: Map<string, UserSettings | null>;
		settingsAsync: boolean;
	};
}

/** Read the active owner's settings through the configured settingsStore/cache
 *  when `stores.ts` is loaded (PostgreSQL or test doubles), falling back to fs
 *  only before the composition root is loaded (avoids an import cycle and keeps
 *  lightweight cold-start paths free of the full store graph). */
function readCurrentSettings(): UserSettings | null {
	const state = (globalThis as typeof globalThis & SettingsStoreGlobal).__lhStoreState;
	if (!state) return readSettings();
	const key = currentOwnerId() ?? "__default__";
	if (state.settingsAsync) {
		const cached = state.settingsByOwner.get(key);
		if (cached !== undefined) return cached ?? null;
	}
	const value = state.active.settingsStore.readSettings();
	if (value !== null && typeof value === "object" && typeof (value as PromiseLike<UserSettings | null>).then === "function") {
		state.settingsAsync = true;
		void (value as Promise<UserSettings | null>).then(
			(resolved) => { state.settingsByOwner.set(key, resolved); },
			() => { /* a failed background read leaves this owner uncached */ },
		);
		return state.settingsByOwner.get(key) ?? null;
	}
	const sync = value as UserSettings | null;
	state.settingsByOwner.set(key, sync);
	return sync;
}

/** Install the sole custom source: donor settings + explicit authentication.
 * Publication captures a consistent snapshot; an already-started operation
 * cannot acquire a later endpoint's key. No file configuration source exists. */
export function installCustomProviderSource(readAuth = customAuthState): void {
	let fingerprint: string | undefined;
	configureProviderSource({
		isCustom: (id) => id === CUSTOM_PROVIDER.id,
		sync(models) {
			const cp = readCurrentSettings()?.customProvider;
			// HOSTED DEFAULT (2026-11-16): when the learner has no endpoint of
			// their own, publish the operator's instead. The key comes from the
			// environment and never enters the record.
			const fallback = hostedDefault();
			const useFallback = !customProviderUsable(cp) && fallback !== undefined;
			const effective = useFallback
				? {
						baseUrl: fallback.baseUrl,
						// The default's model carries REAL limits. Without them the
						// compiled 8192/4096 custom-endpoint defaults apply, and a 16k
						// compaction reserve leaves almost no output — replies get
						// clamped to a token or two.
						models: [{ id: fallback.model, context: fallback.contextWindow, maxTokens: fallback.maxTokens, reasoning: fallback.reasoning }],
						authMode: "apiKey" as const,
					}
				: cp;
			// Validate the durable nonce/URL/mode before resolving ANY credential.
			// Keyless reads only the nonsecret marker, never a file/env key.
			const auth = useFallback
				? { readable: true, source: "env" as const, key: fallback.apiKey }
				: readAuth(cp?.authMode === "apiKey", cp);
			const key = auth.key;
			const ready = useFallback
				? true
				: customProviderUsable(cp) && auth.readable && customBindingMatches(cp, auth.binding) && (cp.authMode === "keyless" || customKeyAuthorized(cp, auth));
			const next = JSON.stringify([ready, effective, auth]); // Private in-memory fingerprint, never a public revision.
			if (next === fingerprint) return;
			if (ready && effective?.baseUrl) models.setProvider(buildOpenAiCompatibleProvider({ ...effective, baseUrl: effective.baseUrl, models: effective.models ?? [], apiKey: key }));
			else models.deleteProvider(CUSTOM_PROVIDER.id);
			fingerprint = next;
		},
	});
}

export function customProviderAvailable(): boolean {
	return piModels().getProvider(CUSTOM_PROVIDER.id) !== undefined;
}

/** Map a discovered model to a pi-ai entry: image→input, reasoning→thinking
 *  levels, context/maxTokens→limits. Resolution ladder (owner, 2026-10-27):
 *  the user's pin wins, then the endpoint's own metadata, then the compiled
 *  default — a local server that says nothing (or says 8k) can be corrected.
 *  baseUrl is stamped per-model. */
function toPiModel(
	model: CustomModel,
	baseUrl: string,
	overrides: Record<string, CustomModelOverride>,
): Model<Api> {
	const pin = overrides[model.id];
	return {
		id: model.id,
		name: model.id,
		api: "openai-completions",
		provider: CUSTOM_PROVIDER.id,
		baseUrl,
		// Pin wins; else detected from the endpoint's metadata (see
		// detectReasoning). true makes pi-ai offer the standard levels and send
		// reasoning_effort on the wire; no thinkingLevelMap → the default
		// off/minimal/low/medium/high set.
		reasoning: pin?.reasoning ?? Boolean(model.reasoning),
		input: model.image ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: pin?.context ?? model.context ?? CUSTOM_MODEL_DEFAULT_CONTEXT_WINDOW,
		maxTokens: pin?.maxTokens ?? model.maxTokens ?? CUSTOM_MODEL_DEFAULT_MAX_TOKENS,
		type: "chat",
	};
}

/** Build an OpenAI-compatible provider from parts. baseUrl must be normalized. */
export function buildOpenAiCompatibleProvider(input: {
	baseUrl: string;
	models: readonly CustomModel[];
	/** User pins by model id (see CustomModelOverride) — absent = none. */
	overrides?: Record<string, CustomModelOverride>;
	/** Already resolved for this publication; absent means explicit keyless. */
	apiKey?: string;
}): Provider<Api> {
	const overrides = input.overrides ?? {};
	return createProvider<Api>({
		id: CUSTOM_PROVIDER.id,
		name: CUSTOM_PROVIDER.label,
		baseUrl: input.baseUrl,
		auth: { apiKey: {
			name: `${CUSTOM_PROVIDER.label} API key`,
			resolve: async () => ({ auth: { apiKey: input.apiKey ?? KEYLESS_PLACEHOLDER }, source: input.apiKey ? CUSTOM_PROVIDER.envVar : "keyless" }),
		} },
		models: input.models.map((m) => toPiModel(m, input.baseUrl, overrides)),
		api: openAICompletionsApi(),
	});
}

/** Re-sync the provider into piModels() (idempotent): usable → rebuild;
 *  not usable → remove. Never throws. */
export function syncCustomProvider(): void {
	piModels();
}

/** Outcome of a model-discovery probe. `status` is the endpoint's HTTP status
 *  when it answered at all, so callers can tell a rejected key from a missing
 *  model list. */
export type DiscoverResult =
	| { ok: true; models: CustomModel[] }
	| { ok: false; error: string; status?: number; fatal?: boolean };

/** Probe GET {baseUrl}/models for model ids. Scheme validated (http/https
 *  only); keyless endpoints answer without a bearer. Non-2xx or unparseable
 *  body → honest error, never a silent empty list. */
export async function discoverModels(
	baseUrl: string,
	apiKey?: string,
	options?: { timeoutMs?: number },
): Promise<DiscoverResult> {
	if (hasControlChar(baseUrl)) return { ok: false, error: "Base URL must be a valid http(s) URL" };
	const base = normalizeBaseUrl(baseUrl);
	if (!base) return { ok: false, error: "Base URL must be a valid http(s) URL" };
	if (isBlockedCustomProviderHost(base)) return { ok: false, error: "Endpoint host is not allowed", fatal: true };
	if (apiKey !== undefined && hasControlChar(apiKey)) return { ok: false, error: "API key must not contain control characters", fatal: true };
	const key = apiKey?.trim();
	const timeoutMs = typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs)
		? Math.max(1, Math.min(DISCOVERY_MAX_TIMEOUT_MS, Math.floor(options.timeoutMs)))
		: DISCOVERY_TIMEOUT_MS;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	timer.unref?.();
	try {
		const res = await fetch(`${base}/models`, {
			headers: key ? { authorization: `Bearer ${key}` } : {},
			signal: controller.signal,
			redirect: "manual",
		});
		if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
			await res.body?.cancel().catch(() => undefined);
			return { ok: false, error: "Discovery redirects are not allowed", fatal: true };
		}
		if (!res.ok) {
			await res.body?.cancel().catch(() => undefined);
			return { ok: false, error: `Endpoint returned HTTP ${res.status}`, status: res.status };
		}
		const body = await readBoundedJson(res, DISCOVERY_MAX_BYTES, false, controller.signal);
		const list = extractModels(body);
		if (list === null) return { ok: false, error: "Endpoint response was not a model list" };
		return { ok: true, models: list };
	} catch (err) {
		return {
			ok: false,
			error: err instanceof CustomBodyLimitError
				? err.message
				: controller.signal.aborted
					? "Endpoint timed out"
					: "Discovery request failed",
			fatal: err instanceof CustomBodyLimitError,
		};
	} finally {
		clearTimeout(timer);
	}
}

/** The connect's model list: what the endpoint advertises, plus every typed id
 *  it does not advertise (at default limits, so the pins can correct them).
 *  Discovered metadata always wins over a typed id of the same name. */
export function mergeManualModels(discovered: readonly CustomModel[], manualIds: readonly string[]): CustomModel[] {
	const byId = new Map(discovered.map((m) => [m.id, m]));
	for (const id of manualIds) if (!byId.has(id)) byId.set(id, { id });
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Model rows from a list response ({data:[…]} | {models:[…]} | bare array),
 *  or null if unrecognized. */
function modelRows(body: unknown): unknown[] | null {
	if (Array.isArray(body)) return body;
	if (isRecord(body)) {
		if (Array.isArray(body.data)) return body.data;
		if (Array.isArray(body.models)) return body.models;
	}
	return null;
}

/** Does a /models row advertise image input? Scans the common modality/
 *  capability fields; absent or unrecognized → false (text-only). */
function detectImage(row: Record<string, unknown>): boolean {
	const architecture = isRecord(row.architecture) ? row.architecture : undefined;
	const candidates = [
		architecture?.input_modalities,
		row.input_modalities,
		row.modalities,
		row.supported_modalities,
		row.capabilities,
	];
	for (const c of candidates) {
		if (Array.isArray(c) && c.some((v) => typeof v === "string" && /image|vision/i.test(v))) return true;
	}
	return false;
}

/** Does a /models row advertise reasoning? Metadata only — no name guessing,
 *  because a false positive sends reasoning_effort an endpoint will reject.
 *  Trusted signals: an explicit boolean (reasoning / supports_reasoning /
 *  thinking) or a reasoning token in the capability/parameter lists servers
 *  publish (vLLM + OpenRouter's supported_parameters, capabilities, tags).
 *  Absent or unrecognized → false (thinking stays "off"). */
function detectReasoning(row: Record<string, unknown>): boolean {
	for (const key of ["reasoning", "supports_reasoning", "thinking"] as const) {
		if (row[key] === true) return true;
	}
	const architecture = isRecord(row.architecture) ? row.architecture : undefined;
	const candidates = [row.supported_parameters, row.capabilities, row.tags, architecture?.output_modalities];
	return candidates.some(
		(list) =>
			Array.isArray(list) &&
			list.some((v) => typeof v === "string" && (/reasoning/i.test(v) || v.toLowerCase() === "thinking")),
	);
}

/** First positive integer among `keys` on a row (endpoints name limits
 *  inconsistently). */
function firstPositive(row: Record<string, unknown>, keys: readonly string[]): number | undefined {
	for (const key of keys) {
		const value = row[key];
		if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
	}
	return undefined;
}

// Field names seen in the wild for each limit (first present wins).
const CONTEXT_KEYS = ["max_input_tokens", "context_length", "context_window", "max_context", "n_ctx", "max_seq_len", "max_position_embeddings"] as const;
const MAX_TOKEN_KEYS = ["max_output_tokens"] as const;
// llama.cpp's llama-server nests the runtime context (per slot) under `meta`.
// Its sibling `n_ctx_train` is the model's training maximum, not what the
// server accepts, so it is deliberately not read.
const META_CONTEXT_KEYS = ["n_ctx"] as const;

/** Pull models from a list response (objects with `id` or bare strings), each
 *  with detected image + token limits. Null if the shape is unrecognized. */
function extractModels(body: unknown): CustomModel[] | null {
	const rows = modelRows(body);
	if (rows === null) return null;
	if (rows.length > 10_000) throw new CustomBodyLimitError("Model list exceeds 10000 entries");
	const byId = new Map<string, CustomModel>();
	for (const row of rows) {
		if (typeof row === "string") {
			if (row.trim()) byId.set(row, { id: row });
			continue;
		}
		if (isRecord(row) && typeof row.id === "string" && row.id.trim()) {
			const model: CustomModel = { id: row.id };
			if (detectImage(row)) model.image = true;
			if (detectReasoning(row)) model.reasoning = true;
			const context =
				firstPositive(row, CONTEXT_KEYS) ??
				(isRecord(row.meta) ? firstPositive(row.meta, META_CONTEXT_KEYS) : undefined);
			if (context) model.context = context;
			const maxTokens = firstPositive(row, MAX_TOKEN_KEYS);
			if (maxTokens) model.maxTokens = maxTokens;
			byId.set(row.id, model);
		}
	}
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
