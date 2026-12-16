"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { getAuth } from "@/src/server";
import { hostedMode, LOGIN_PATH } from "@/src/core";

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/**
 * Normalize an explicitly configured APP_ORIGIN (http/https only, no control
 * chars, no credentials/query/hash, trailing slashes stripped). Returns ""
 * when unset or invalid so redirects stay relative instead of leaking an
 * internal localhost URL.
 */
function normalizeConfiguredOrigin(raw: string | undefined): string {
	if (!raw || hasControlChar(raw)) return "";
	const trimmed = raw.trim();
	if (!trimmed) return "";
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return "";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
	if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
	return parsed.origin.replace(/\/+$/, "");
}

/**
 * Sign out. Better Auth clears the session cookie through the nextCookies
 * plugin; the redirected request is already anonymous as far as the Proxy.
 */
export async function signOutAction(): Promise<void> {
	if (hostedMode()) {
		try {
			await getAuth().api.signOut({ headers: await headers() });
		} catch {
			// An expired session is already signed out; proceed with the redirect.
		}
	}
	// Every rendered page carries an owner-derived theme, sidebar and boot
	// state: drop the whole client router cache, not one path.
	revalidatePath("/", "layout");
	// Redirect with the configured public origin so a proxy-hosted deployment
	// does not bounce to an internal address. When APP_ORIGIN is unset or
	// invalid, fall back cleanly to the relative LOGIN_PATH.
	const origin = hostedMode() ? normalizeConfiguredOrigin(process.env.APP_ORIGIN) : "";
	redirect(`${origin}${LOGIN_PATH}`);
}
