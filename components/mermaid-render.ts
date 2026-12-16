/**
 * The app's ONE mermaid renderer (the chrome-melt wave, 2026-09-19): both the
 * in-chat block (components/md-blocks.tsx) and the session-scoped focus
 * overlay (components/session-overlay.tsx) render charts through this module
 * — one config per rendered mode, one plugin instance, unique render ids. This
 * REPLACES streamdown's internal mermaid path entirely: its fullscreen portal
 * was hard-wired `fixed inset-0` (covering the window-drag bar, X landing in
 * drag territory) with no styling hook, which is what drove the custom
 * component in the first place.
 */

import { createMermaidPlugin } from "@streamdown/mermaid";
import type { MermaidConfig } from "mermaid";
import { sanitizeSvg } from "@/components/artifacts/svg-image";
import type { RenderedMode } from "@/src/core";

/** The chart's base font size (px) — mermaid sizes ALL text relative to
 *  this, so it's the number the display-width cap (md-blocks) divides by:
 *  a chart shown at its natural width renders text at exactly this size.
 *  Pinned explicitly so a mermaid default change can't silently shift the
 *  cap (owner rule, chrome-melt tweaks wave, 2026-09-19: chart text must
 *  never render larger than the session's own text). */
export const MERMAID_FONT_SIZE = 16;

/** Upper bound on Mermaid diagram source length to guard against DoS or
 *  runaway model output freezing the browser layout engine. */
export const MAX_MERMAID_SOURCE_CHARS = 50_000;

// Diagrams follow the rendered mode (light-mode wave, 2026-10-29): mermaid's
// dark theme in dark, its default theme in light. Callers pass the
// provider's resolvedMode and re-render when it changes. (Moved from
// ai-elements/message.tsx when the renderer became app-owned; the old
// `mermaid` prop wiring is retired.)
export function mermaidConfig(mode: RenderedMode): MermaidConfig {
	return {
		fontFamily: "ui-sans-serif, system-ui, sans-serif",
		fontSize: MERMAID_FONT_SIZE,
		securityLevel: "strict",
		suppressErrorRendering: true,
		theme: mode === "dark" ? "dark" : "default",
	};
}

const plugin = createMermaidPlugin();

let renderCounter = 0;
let renderTail: Promise<void> = Promise.resolve();

function createAbortError(): Error {
	const err = new Error("Mermaid render aborted");
	err.name = "AbortError";
	return err;
}

/** Remove any temporary/orphaned scratch elements Mermaid leaves attached to
 *  document.body on syntax errors or interrupted renders. */
function cleanupMermaidDom(id: string): void {
	if (typeof document === "undefined") return;
	for (const targetId of [id, `d${id}`]) {
		const el = document.getElementById(targetId);
		if (el) el.remove();
	}
}

/** Render one chart source to a sanitized svg string. Renders are serialized
 *  across the shared Mermaid singleton, honor optional AbortSignal cancellation,
 *  enforce size bounds, clean up orphaned DOM nodes, and sanitize the resulting
 *  SVG before it ever reaches dangerouslySetInnerHTML. */
export async function renderMermaid(
	chart: string,
	mode: RenderedMode,
	signal?: AbortSignal,
): Promise<string> {
	if (signal?.aborted) throw createAbortError();
	if (typeof chart !== "string" || chart.trim().length === 0) {
		throw new Error("Empty diagram source.");
	}
	if (chart.length > MAX_MERMAID_SOURCE_CHARS) {
		throw new Error(`Diagram source exceeds maximum length (${MAX_MERMAID_SOURCE_CHARS} characters).`);
	}

	const prev = renderTail;
	let release!: () => void;
	let released = false;
	const releaseOnce = () => {
		if (released) return;
		released = true;
		release();
	};
	renderTail = new Promise<void>((resolve) => {
		release = resolve;
	});

	if (signal) {
		await new Promise<void>((resolve, reject) => {
			if (signal.aborted) {
				void prev.finally(releaseOnce);
				reject(createAbortError());
				return;
			}
			const onAbort = () => {
				void prev.finally(releaseOnce);
				reject(createAbortError());
			};
			signal.addEventListener("abort", onAbort, { once: true });
			void prev.then(() => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) {
					releaseOnce();
					reject(createAbortError());
				} else {
					resolve();
				}
			});
		});
	} else {
		await prev;
	}

	if (signal?.aborted) {
		releaseOnce();
		throw createAbortError();
	}

	renderCounter += 1;
	const id = `lh-mermaid-${renderCounter.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;

	const runRender = (async () => {
		try {
			const rendered = await plugin.getMermaid(mermaidConfig(mode)).render(id, chart);
			const rawSvg = rendered?.svg;
			if (typeof rawSvg !== "string" || rawSvg.trim().length === 0) {
				throw new Error("Diagram renderer returned empty SVG output.");
			}
			return sanitizeSvg(rawSvg, { allowForeignObject: true });
		} finally {
			cleanupMermaidDom(id);
			releaseOnce();
		}
	})();

	if (!signal) {
		return runRender;
	}

	return new Promise<string>((resolve, reject) => {
		const onAbort = () => {
			releaseOnce();
			reject(createAbortError());
		};
		if (signal.aborted) {
			onAbort();
			void runRender.catch(() => {});
			return;
		}
		signal.addEventListener("abort", onAbort, { once: true });
		void runRender.then(
			(svg) => {
				signal.removeEventListener("abort", onAbort);
				if (signal.aborted) reject(createAbortError());
				else resolve(svg);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(signal.aborted ? createAbortError() : err);
			},
		);
	});
}
