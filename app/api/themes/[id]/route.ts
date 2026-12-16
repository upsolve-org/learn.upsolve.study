/**
 * DELETE /api/themes/[id] (theme wave, 2026-11-04) — remove an imported
 * theme. Presets cannot be removed (400); an unknown id is a 404. When
 * the removed theme was active, the record falls back to "default" and
 * every color override stays exactly as it was.
 */

import { isBuiltinThemeId } from "@/src/core";
import { effectiveSettings, invalidateCachedSettings, ownerScoped, stores, writeStoredSettings } from "@/src/server";

export const dynamic = "force-dynamic";

const RESPONSE_HEADERS = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

async function DELETEHandler(_request: Request, ctx: { params: Promise<{ id: string }> }) {
	const { id } = await ctx.params;
	if (isBuiltinThemeId(id)) return Response.json({ error: `"${id}" is a built-in theme` }, { status: 400, headers: RESPONSE_HEADERS });
	const theme = await stores.themeStore.readTheme(id);
	if (!theme) return Response.json({ error: `unknown theme "${id}"` }, { status: 404, headers: RESPONSE_HEADERS });
	await stores.themeStore.deleteTheme(id);
	const record = await stores.settingsStore.readSettings();
	if (record?.appearance?.theme === id) {
		await writeStoredSettings({ ...record, appearance: { ...record.appearance, theme: "default" } });
		invalidateCachedSettings();
		await effectiveSettings();
	}
	return Response.json({ theme }, { headers: RESPONSE_HEADERS });
}

// Tenancy: the body runs inside the caller's owner scope.
export const DELETE = ownerScoped(DELETEHandler);
