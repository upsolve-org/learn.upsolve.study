import { tex, dvi2svg, BrowserResourceLoader } from "isomorphic-tikzjax";
import { checkSource, checkSvgSize } from "./contract.ts";

const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; source: string; resourcesUrl: string }>) => void) | null;
  postMessage(value: unknown): void;
};
let loader: BrowserResourceLoader | undefined;
let resourceUrl: string | undefined;
worker.onmessage = async ({ data }) => {
  const id = data && typeof data === "object" && typeof data.id === "number" ? data.id : undefined;
  try {
    if (!data || typeof data !== "object" || typeof data.source !== "string" || typeof data.resourcesUrl !== "string") {
      throw new Error("Invalid TeX worker request.");
    }
    checkSource("tikz", data.source);
    // Always use the plugin's explicit local resource root, never the package CDN default.
    const url = new URL(data.resourcesUrl);
    const selfUrl = new URL(import.meta.url);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || selfUrl.origin === "null" || url.origin !== selfUrl.origin) {
      throw new Error("TeX resources must be local plugin assets.");
    }
    if (!loader || resourceUrl !== url.href) { resourceUrl = url.href; loader = new BrowserResourceLoader(url.href); }
    const dvi = await tex(data.source, { showConsole: false }, loader);
    // The library's DOM parse is NOT a sanitizer. Our main-thread static SVG
    // rebuilder is the only admission path to the page. No DOM/SVGO runs here.
    const raw = await dvi2svg(dvi, { disableSanitize: true, embedFontCss: false });
    // This pinned DVI writer omits the single outer closing SVG tag (its usual
    // HTML parser repairs it). Close only that known fragment shape, then use
    // strict inert XML parsing in our sanitizer; never parse generated HTML.
    const svg = /^<svg\b/.test(raw) && (raw.match(/<svg\b/g) ?? []).length === 1 && !/<\/svg\s*>/.test(raw) ? raw + "</svg>" : raw;
    checkSvgSize(svg);
    worker.postMessage({ id, svg });
  } catch (error) {
    worker.postMessage({ id, error: error instanceof Error ? error.message : "TeX rendering failed." });
  }
};
