/** PR #62's connect/manual-model/offline-pin workflow, with host request,
 * credential-binding and optimistic-write boundaries. No secret reaches GET. */
import { createHmac, randomBytes } from "node:crypto";
import { normalizeBaseUrl, parseModelIds, sanitizeCustomModelOverrides, customProviderUsable, type CustomProviderSettings, type UserSettings } from "../core/settings.ts";
import type { MaybePromise } from "../core/ports.ts";
import { readCustomAuth } from "../store/auth.ts";
import { customAuthState, customKeyAuthorized, persistCustomAuth } from "./custom-provider-auth.ts";
import { hostedDefault } from "../core/hosted-default.ts";
import type { CustomAuthBinding } from "../core/custom-provider-auth.ts";
import { desktopAPIAuthorized } from "./desktop-access.ts";
import { subscriptionRequestOrigin } from "./web-subscription-http.ts";
import { discoverModels, isBlockedCustomProviderHost, mergeManualModels, syncCustomProvider } from "./custom-provider.ts";
import { parseCustomModelOverridesBody } from "./settings-body.ts";
import { CustomBodyLimitError, readBoundedJson } from "./custom-provider-body.ts";
import { effectiveSettings, invalidateCachedSettings, readStoredSettings, stores, writeStoredSettings } from "./stores.ts";

const revisionKey = Symbol.for("learnharness.custom-provider-revision");
const globals = globalThis as typeof globalThis & { [revisionKey]?: Buffer };
const secret = globals[revisionKey] ??= randomBytes(32);
const SECURITY_HEADERS = {
	"cache-control": "no-store",
	"x-content-type-options": "nosniff",
} as const;
const failure = (error: string, status = 400) => Response.json({ error }, { status, headers: SECURITY_HEADERS });
const stale = () => failure("Custom configuration or credentials changed. Reload configuration and retry.", 409);

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function isPromiseLike<T>(value: MaybePromise<T>): value is Promise<T> {
	return value !== null && typeof value === "object" && typeof (value as PromiseLike<T>).then === "function";
}

function buildSnapshot(rawRecord: UserSettings | null, inspectKey = false) {
	const record = rawRecord ?? { version: 1 };
	const cp = record.customProvider;
	// Keyless never looks up a key for authentication or revision generation.
	// An explicit API-key inspection is used only after the user selects that mode.
	const auth = customAuthState(inspectKey);
	const key = auth.key;
	// Public revisions contain configuration only, never credential material.
	// Effective credentials are compared privately across the awaited probe.
	const etag = `"${createHmac("sha256", secret).update(JSON.stringify([cp ?? null, auth.binding ?? null, auth.readable])).digest("base64url")}"`;
	return { record, cp, auth, key, etag };
}

async function snapshotAsync(inspectKey = false) {
	return buildSnapshot(await readStoredSettings(), inspectKey);
}

function jsonResponse(body: object, etag: string): Response {
	return Response.json(body, { headers: { ...SECURITY_HEADERS, etag } });
}

function buildGetResponse(request: Request, rawRecord: UserSettings | null): Response {
	const inspect = new URL(request.url).searchParams.get("authMode") === "apiKey";
	const s = buildSnapshot(rawRecord, inspect || rawRecord?.customProvider?.authMode === "apiKey");
	// HOSTED DEFAULT: when the learner has none of their own, report the
	// operator's endpoint so the picker can offer it. The key is never sent —
	// only `keyPresent`, which is already true for the default.
	const fallback = hostedDefault();
	if (fallback && !customProviderUsable(s.cp)) {
		return jsonResponse({
			baseUrl: fallback.baseUrl, authMode: "apiKey",
			models: [{ id: fallback.model, context: fallback.contextWindow, maxTokens: fallback.maxTokens, reasoning: fallback.reasoning }],
			overrides: fallback.reasoning ? { [fallback.model]: { reasoning: true } } : {}, manualModels: [fallback.model],
			keyPresent: true, keySource: "env", keyReuseRequired: false,
			hostedDefault: true,
		}, s.etag);
	}
	return jsonResponse({
		baseUrl: s.cp?.baseUrl ?? "", authMode: s.cp?.authMode ?? "keyless",
		models: s.cp?.models ?? [], overrides: s.cp?.overrides ?? {}, manualModels: s.cp?.manualModels ?? [],
		keyPresent: Boolean(s.key), keySource: s.auth.source,
		keyReuseRequired: Boolean(s.key) && !customKeyAuthorized(s.cp, s.auth),
		hostedDefault: false,
	}, s.etag);
}

export function customProviderGet(request: Request): Response {
	let maybeRecord: MaybePromise<UserSettings | null>;
	try {
		maybeRecord = stores.settingsStore.readSettings();
	} catch {
		return failure("Unable to read custom configuration.", 500);
	}
	if (isPromiseLike(maybeRecord)) {
		// Async backend (e.g. PostgreSQL): Next.js awaits the returned Promise,
		// while synchronous fs callers keep their synchronous Response contract.
		return maybeRecord.then(
			(record) => buildGetResponse(request, record),
			() => failure("Unable to read custom configuration.", 500),
		) as unknown as Response;
	}
	return buildGetResponse(request, maybeRecord);
}

function authorized(request: Request): boolean {
	const desktop = process.env.LH_DESKTOP_SERVER === "1" || Boolean(process.env.LH_DESKTOP_API_SECRET);
	if (desktop) return desktopAPIAuthorized(request.headers);
	const origin = request.headers.get("origin");
	if (!origin || origin === "null") return false;
	try {
		// Next's standalone Request URL can use its internal hostname. Match
		// the actual addressed Host through the app's existing origin seam;
		// never trust forwarded-origin headers.
		return origin === subscriptionRequestOrigin(request)
			&& (!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin");
	} catch { return false; }
}

/** Auth pair FIRST, matching config nonce SECOND. Any interrupted/failed
 * cross-file publication is durably unusable, including with a real env key.
 * Best-effort rollback restores the entire old pair, never just its secret. */
async function commit(cp: CustomProviderSettings | undefined, binding?: CustomAuthBinding, fileKey?: string): Promise<void> {
	const latest = (await readStoredSettings()) ?? { version: 1 };
	const oldAuth = binding ? readCustomAuth() : undefined;
	let published = false;
	try {
		if (binding) { persistCustomAuth(binding, fileKey); published = true; }
		const { customProvider: _old, ...rest } = latest;
		await writeStoredSettings(cp ? { ...rest, customProvider: cp } : rest);
	} catch {
		if (published && oldAuth) {
			try { persistCustomAuth(oldAuth.binding, oldAuth.fileKey()); } catch { /* durable nonce mismatch fails closed after restart */ }
		}
		throw new Error("Unable to save custom configuration. Reload configuration and retry.");
	}
	invalidateCachedSettings();
	try {
		await effectiveSettings();
	} catch {
		// Settings are already persisted; cache stays invalidated for the next read.
	}
	syncCustomProvider();
}

export async function customProviderMutation(request: Request): Promise<Response> {
	if (!authorized(request)) return failure("Custom configuration requires a trusted same-origin request.", 403);
	if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return failure("JSON content-type is required.", 415);
	try {
		// Next can represent an empty DELETE as a zero-byte stream rather
		// than null. Bound it either way; only DELETE permits an empty body.
		const body = await readBoundedJson(request, 64 * 1024, request.method === "DELETE");
		if (!body || typeof body !== "object" || Array.isArray(body)) return failure("Invalid JSON body");
		const raw = body as Record<string, unknown>;
		const before = await snapshotAsync(raw.authMode === "apiKey");
		if (!before.auth.readable) return failure("Custom authorization storage is unavailable. No changes were saved.", 500);
		if (request.headers.get("if-match") !== before.etag) return stale();
		if (request.method === "DELETE") {
			await commit(undefined, { version: 1, id: randomBytes(16).toString("hex"), authMode: "disabled" });
			return jsonResponse({ ok: true }, (await snapshotAsync()).etag);
		}
		if (request.method === "PATCH") {
			const parsed = parseCustomModelOverridesBody(raw);
			if (!parsed.ok) return failure(parsed.error);
			if (!before.cp?.baseUrl) return failure("No custom endpoint configured", 409);
			const overrides = sanitizeCustomModelOverrides(parsed.settings, before.cp.models?.map((m) => m.id));
			await commit({ ...before.cp, overrides });
			return jsonResponse({ ok: true, overrides }, (await snapshotAsync()).etag);
		}
		if (request.method !== "POST") return failure("Unsupported method", 405);
		const rawBaseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl : "";
		if (hasControlChar(rawBaseUrl)) return failure("Base URL must be http(s), with no credentials, query or fragment.");
		const base = normalizeBaseUrl(rawBaseUrl);
		if (!base) return failure("Base URL must be http(s), with no credentials, query or fragment.");
		if (isBlockedCustomProviderHost(base)) return failure("Endpoint host is not allowed.");
		if (raw.authMode !== "keyless" && raw.authMode !== "apiKey") return failure("Choose Keyless or API key authentication.");
		const authMode = raw.authMode;
		if (raw.key !== undefined && typeof raw.key !== "string") return failure("API key must be a string.");
		if (typeof raw.key === "string" && hasControlChar(raw.key)) return failure("API key must not contain control characters.");
		const supplied = typeof raw.key === "string" ? raw.key.trim() : undefined;
		if (authMode === "apiKey" && supplied === "") return failure("Choose Keyless to clear authentication.");
		const envOwned = before.auth.source === "env";
		if (envOwned && supplied) return failure("Environment owns the effective key. Change the environment or explicitly reuse that key.");
		// A shadowed file key is not the key that will run. Require consent for
		// the actual environment key when authorizing a different endpoint.
		const hasNewEffectiveKey = Boolean(supplied) && !envOwned;
		const changedTarget = before.cp?.baseUrl !== base;
		if (authMode === "apiKey" && (changedTarget || !customKeyAuthorized(before.cp, before.auth)) && !hasNewEffectiveKey && raw.reuseKey !== true) {
			return failure("Enter a new key or explicitly allow reuse of the effective existing key for this URL.");
		}
		const effectiveKey = authMode === "apiKey" ? (envOwned ? before.key : supplied || before.key) : undefined;
		if (authMode === "apiKey" && !effectiveKey) return failure("API key mode requires an effective key.");
		const manualModels = parseModelIds(raw.manualModels);
		if (manualModels.length > 10_000) return failure("Model list exceeds 10000 entries");
		const found = await discoverModels(base, effectiveKey);
		if (!found.ok && (found.fatal || found.status === 401 || found.status === 403)) return failure(found.error, 502);
		if (!found.ok && !manualModels.length) return failure(`${found.error}. If this endpoint has no /models list, add model IDs manually.`, 502);
		// Discovery yields; both the custom record and the credential must still
		// match. Unrelated settings edits are preserved by commit's fresh merge.
		const now = await snapshotAsync(authMode === "apiKey");
		if (before.etag !== now.etag || JSON.stringify(before.auth) !== JSON.stringify(now.auth)) return stale();
		const discovered = found.ok ? found.models : !changedTarget ? before.cp?.models ?? [] : [];
		const models = mergeManualModels(discovered, manualModels);
		if (models.length > 10_000) return failure("Model list exceeds 10000 entries");
		const overrides = sanitizeCustomModelOverrides(!changedTarget ? before.cp?.overrides : undefined, models.map((m) => m.id));
		const id = randomBytes(16).toString("hex");
		const fileKey = authMode === "keyless" ? undefined : supplied && !envOwned ? supplied : now.auth.fileKey;
		const fileKeyBaseUrl = authMode === "apiKey" ? envOwned ? now.auth.binding?.fileKeyBaseUrl : base : undefined;
		const binding: CustomAuthBinding = { version: 1, id, baseUrl: base, authMode, ...(fileKey && fileKeyBaseUrl ? { fileKeyBaseUrl } : {}) };
		await commit({ baseUrl: base, authMode, credentialBindingId: id, models, overrides, ...(manualModels.length ? { manualModels } : {}) }, binding, fileKey);
		return jsonResponse({ ok: true, models }, (await snapshotAsync()).etag);
	} catch (error) {
		return failure(error instanceof CustomBodyLimitError ? "Configuration body exceeds 64 KiB." : error instanceof SyntaxError ? "Invalid JSON body." : "Unable to save custom configuration. Reload configuration and retry.", error instanceof CustomBodyLimitError ? 413 : error instanceof SyntaxError ? 400 : 500);
	}
}
