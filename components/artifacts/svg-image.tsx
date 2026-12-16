import { svgImageSource } from "../../lib/svg-image-source";

// Preserve the component module's existing public export.
export { svgImageSource };

export interface SanitizeSvgOptions {
	/** Mermaid flowcharts may emit `<foreignObject>` HTML labels; keep false for
	 *  untrusted/downloaded SVGs where `<foreignObject>` is unintended. */
	allowForeignObject?: boolean;
}

const RAW_BLOCKED_ELEMENTS = new Set(["script", "noscript"]);
const BLOCKED_ELEMENTS = new Set([
	"script",
	"noscript",
	"iframe",
	"frame",
	"frameset",
	"object",
	"embed",
	"applet",
	"meta",
	"link",
	"base",
	"form",
	"handler",
	"listener",
]);
const ANIMATION_ELEMENTS = new Set(["animate", "set", "animatemotion", "animatetransform", "discard"]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster"]);
const PRESENTATION_URL_ATTRS = new Set([
	"fill",
	"stroke",
	"filter",
	"clip-path",
	"mask",
	"marker-start",
	"marker-mid",
	"marker-end",
	"cursor",
]);
const ALLOWED_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;

function isAsciiControl(code: number): boolean {
	return code <= 0x1f || code === 0x7f;
}

function stripControlAndSpace(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code > 0x20 && code !== 0x7f) out += value[i];
	}
	return out;
}

function stripAsciiControls(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		if (!isAsciiControl(value.charCodeAt(i))) out += value[i];
	}
	return out;
}

function decodeHtmlEntities(value: string): string {
	return value.replace(
		/&(?:#x([0-9a-fA-F]+);?|#([0-9]+);?|(colon|tab|newline|amp|lt|gt|quot|apos);)/gi,
		(match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
			if (hex) {
				const cp = Number.parseInt(hex, 16);
				if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
					try {
						return String.fromCodePoint(cp);
					} catch {
						return "";
					}
				}
				return "";
			}
			if (dec) {
				const cp = Number.parseInt(dec, 10);
				if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
					try {
						return String.fromCodePoint(cp);
					} catch {
						return "";
					}
				}
				return "";
			}
			switch (named?.toLowerCase()) {
				case "colon":
					return ":";
				case "tab":
					return "\t";
				case "newline":
					return "\n";
				case "amp":
					return "&";
				case "lt":
					return "<";
				case "gt":
					return ">";
				case "quot":
					return '"';
				case "apos":
					return "'";
				default:
					return match;
			}
		},
	);
}

function localNameOf(rawName: string): string {
	const colon = rawName.indexOf(":");
	return (colon === -1 ? rawName : rawName.slice(colon + 1)).toLowerCase();
}

function normalizeCssForCheck(css: string): string {
	const noComments = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
	const decoded = noComments.replace(
		/\\([0-9a-fA-F]{1,6})\s?|\\([^\r\n\f0-9a-fA-F])/g,
		(_, hex: string | undefined, ch: string | undefined) => {
			if (hex) {
				const cp = Number.parseInt(hex, 16);
				if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
					try {
						return String.fromCodePoint(cp);
					} catch {
						return "";
					}
				}
				return "";
			}
			return ch ?? "";
		},
	);
	return stripAsciiControls(decoded);
}

function hasUnsafeCss(normalized: string): boolean {
	if (/@import\b/i.test(normalized)) return true;
	if (/expression\s*\(/i.test(normalized)) return true;
	if (/\b(?:behavior|-moz-binding)\s*:/i.test(normalized)) return true;
	if (/(?:javascript|vbscript)\s*:/i.test(normalized)) return true;
	if (/data\s*:\s*(?:text\/html|image\/svg\+xml|application\/)/i.test(normalized)) return true;
	const urlRe = /url\s*\(([^)]*)\)/gi;
	let m: RegExpExecArray | null;
	while ((m = urlRe.exec(normalized)) !== null) {
		const rawTarget = m[1]!.trim().replace(/^["']|["']$/g, "").trim();
		if (!rawTarget.startsWith("#")) return true;
	}
	if (/url\s*\([^)]*$/i.test(normalized)) return true;
	return false;
}

function sanitizeSvgCss(css: string): string {
	const normalized = normalizeCssForCheck(css);
	if (!hasUnsafeCss(normalized)) return css;
	const cleaned = normalized
		.replace(/@import\b[^;\n}]*(?:;|$)/gim, "")
		.replace(/url\s*\(([^)]*)\)/gi, (match, target: string) => {
			const unquoted = target.trim().replace(/^["']|["']$/g, "").trim();
			return unquoted.startsWith("#") ? match : "none";
		})
		.replace(/expression\s*\([^)]*\)/gi, "none")
		.replace(/\b(?:behavior|-moz-binding)\s*:[^;}\n]*/gi, "")
		.replace(/(?:javascript|vbscript)\s*:[^;}"'\n]*/gi, "");
	return hasUnsafeCss(normalizeCssForCheck(cleaned)) ? "" : cleaned;
}

function isSafeSvgHref(rawValue: string, tagLocalName: string): boolean {
	const decoded = decodeHtmlEntities(rawValue);
	const trimmed = decoded.trim();
	if (!trimmed) return false;
	if (trimmed === "learner-image" && tagLocalName === "image") return true;
	if (trimmed.startsWith("#")) return true;

	const compact = stripControlAndSpace(decoded);
	const head = compact.split(/[/?#]/, 1)[0] ?? "";
	const colon = head.indexOf(":");
	if (colon !== -1) {
		const scheme = head.slice(0, colon).toLowerCase();
		if (scheme === "data") {
			return ALLOWED_RASTER_DATA_URI_RE.test(trimmed);
		}
		if (tagLocalName === "a" && (scheme === "http" || scheme === "https" || scheme === "mailto")) {
			for (let i = 0; i < trimmed.length; i++) {
				if (isAsciiControl(trimmed.charCodeAt(i))) return false;
			}
			return true;
		}
		return false;
	}

	if (tagLocalName === "a") {
		if (/^[/\\]{2}/.test(trimmed) || trimmed.startsWith("\\")) return false;
		for (let i = 0; i < trimmed.length; i++) {
			if (isAsciiControl(trimmed.charCodeAt(i))) return false;
		}
		return true;
	}
	return false;
}

function hasUnsafeUrlValue(rawValue: string): boolean {
	const decoded = decodeHtmlEntities(rawValue);
	const normalized = normalizeCssForCheck(decoded);
	if (hasUnsafeCss(normalized)) return true;
	const compact = stripControlAndSpace(decoded).toLowerCase();
	return (
		compact.includes("javascript:") ||
		compact.includes("vbscript:") ||
		compact.includes("data:text/html") ||
		compact.includes("data:image/svg+xml")
	);
}

interface ParsedAttr {
	name: string;
	raw: string;
	value: string | null;
	quote: '"' | "'" | "";
}

function findTagEnd(input: string, start: number): number {
	let quote: string | null = null;
	for (let i = start; i < input.length; i++) {
		const ch = input[i]!;
		if (quote) {
			if (ch === quote) quote = null;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === ">") {
			return i;
		}
	}
	return -1;
}

function parseAttributes(attrSlice: string): ParsedAttr[] {
	const attrs: ParsedAttr[] = [];
	let i = 0;
	const len = attrSlice.length;
	while (i < len) {
		while (i < len && /[\s/]/.test(attrSlice[i]!)) i++;
		if (i >= len) break;
		const attrStart = i;
		while (i < len && !/[\s=/>]/.test(attrSlice[i]!)) i++;
		const name = attrSlice.slice(attrStart, i);
		if (!name) {
			i++;
			continue;
		}
		while (i < len && /\s/.test(attrSlice[i]!)) i++;
		let value: string | null = null;
		let quote: '"' | "'" | "" = "";
		if (i < len && attrSlice[i] === "=") {
			i++;
			while (i < len && /\s/.test(attrSlice[i]!)) i++;
			if (i < len && (attrSlice[i] === '"' || attrSlice[i] === "'")) {
				const q = attrSlice[i] as '"' | "'";
				quote = q;
				i++;
				const valStart = i;
				while (i < len && attrSlice[i] !== q) i++;
				value = attrSlice.slice(valStart, i);
				if (i < len && attrSlice[i] === q) i++;
			} else {
				const valStart = i;
				while (i < len && !/\s/.test(attrSlice[i]!)) {
					if (attrSlice[i] === "/" && i + 1 >= len) break;
					i++;
				}
				value = attrSlice.slice(valStart, i);
			}
		}
		attrs.push({ name, raw: attrSlice.slice(attrStart, i), value, quote });
	}
	return attrs;
}

function isDangerousAnimation(attrs: ParsedAttr[]): boolean {
	for (const attr of attrs) {
		if (attr.value === null) continue;
		const attrLocal = localNameOf(attr.name);
		if (attrLocal === "attributename") {
			const target = stripControlAndSpace(decodeHtmlEntities(attr.value)).toLowerCase();
			const targetLocal = localNameOf(target);
			if (
				targetLocal === "href" ||
				targetLocal === "src" ||
				targetLocal === "action" ||
				targetLocal === "formaction" ||
				targetLocal === "data" ||
				targetLocal === "poster" ||
				targetLocal === "style" ||
				targetLocal === "base" ||
				target === "xml:base" ||
				targetLocal.startsWith("on")
			) {
				return true;
			}
		}
		if (attrLocal === "to" || attrLocal === "from" || attrLocal === "values" || attrLocal === "by") {
			if (hasUnsafeUrlValue(attr.value)) return true;
		}
	}
	return false;
}

function escapeAttrValue(value: string, quote: '"' | "'" | ""): string {
	if (quote === "'") return `'${value.replace(/'/g, "&#39;")}'`;
	return `"${value.replace(/"/g, "&quot;")}"`;
}

/** Defense-in-depth SVG sanitizer for inline DOM injection (Mermaid) and
 *  downloaded `.svg` files. Strips executable elements, `on*` handlers,
 *  unsafe `href`/`xlink:href`, `<animate>`/`<set>` targeting `href`/`on*`,
 *  `<!DOCTYPE>`/`<!ENTITY>`, `<?xml-stylesheet?>`, and `@import`/external CSS URLs
 *  while leaving legitimate diagrams byte-for-byte unchanged. */
export function sanitizeSvg(svg: string, options: SanitizeSvgOptions = {}): string {
	if (typeof svg !== "string" || svg.length === 0) return "";
	const { allowForeignObject = false } = options;
	let out = "";
	let i = 0;
	const len = svg.length;
	const dropStack: string[] = [];
	let rawDropTag: string | null = null;
	let inStyle = false;

	while (i < len) {
		if (rawDropTag !== null) {
			const closeRe = new RegExp(`</\\s*(?:[a-zA-Z_][\\w.-]*:)?${rawDropTag}(?=[\\s/>])[^>]*>`, "gi");
			closeRe.lastIndex = i;
			const closeMatch = closeRe.exec(svg);
			if (!closeMatch) {
				i = len;
				break;
			}
			i = closeMatch.index + closeMatch[0].length;
			rawDropTag = null;
			continue;
		}

		const lt = svg.indexOf("<", i);
		if (lt === -1) {
			if (dropStack.length === 0) {
				const tail = svg.slice(i);
				out += inStyle ? sanitizeSvgCss(tail) : tail;
			}
			break;
		}
		if (lt > i) {
			if (dropStack.length === 0) {
				const text = svg.slice(i, lt);
				out += inStyle ? sanitizeSvgCss(text) : text;
			}
			i = lt;
		}

		if (svg.startsWith("<!--", i)) {
			const end = svg.indexOf("-->", i + 4);
			const next = end === -1 ? len : end + 3;
			if (dropStack.length === 0) out += svg.slice(i, next);
			i = next;
			continue;
		}

		if (svg.startsWith("<![CDATA[", i)) {
			const end = svg.indexOf("]]>", i + 9);
			const next = end === -1 ? len : end + 3;
			if (dropStack.length === 0) {
				if (inStyle) {
					const inner = svg.slice(i + 9, end === -1 ? len : end);
					out += `<![CDATA[${sanitizeSvgCss(inner)}]]>`;
				} else {
					out += svg.slice(i, next);
				}
			}
			i = next;
			continue;
		}

		if (svg.startsWith("<!", i)) {
			let j = i + 2;
			let bracketDepth = 0;
			let quote: string | null = null;
			while (j < len) {
				const ch = svg[j]!;
				if (quote) {
					if (ch === quote) quote = null;
				} else if (ch === '"' || ch === "'") {
					quote = ch;
				} else if (ch === "[") {
					bracketDepth++;
				} else if (ch === "]" && bracketDepth > 0) {
					bracketDepth--;
				} else if (ch === ">" && bracketDepth === 0) {
					j++;
					break;
				}
				j++;
			}
			i = j;
			continue;
		}

		if (svg.startsWith("<?", i)) {
			const end = svg.indexOf("?>", i + 2);
			const next = end === -1 ? len : end + 2;
			const pi = svg.slice(i, next);
			if (dropStack.length === 0 && /^<\?xml\s/i.test(pi) && !/\bhref\s*=/i.test(pi)) {
				out += pi;
			}
			i = next;
			continue;
		}

		if (svg.startsWith("</", i)) {
			const end = svg.indexOf(">", i + 2);
			const next = end === -1 ? len : end + 1;
			const rawName = svg.slice(i + 2, end === -1 ? len : end).trim().split(/\s/, 1)[0] ?? "";
			const local = localNameOf(rawName);
			if (dropStack.length > 0) {
				if (dropStack[dropStack.length - 1] === local) dropStack.pop();
			} else {
				if (local === "style") inStyle = false;
				const isBlocked = BLOCKED_ELEMENTS.has(local) || (!allowForeignObject && local === "foreignobject");
				if (!isBlocked) out += svg.slice(i, next);
			}
			i = next;
			continue;
		}

		if (i + 1 < len && /[a-zA-Z_]/.test(svg[i + 1]!)) {
			const tagEnd = findTagEnd(svg, i + 1);
			if (tagEnd === -1) break;
			const rawTag = svg.slice(i, tagEnd + 1);
			const inner = svg.slice(i + 1, tagEnd);
			const selfClosing = /\/\s*$/.test(inner);
			const body = selfClosing ? inner.replace(/\/\s*$/, "") : inner;
			const nameMatch = /^([a-zA-Z_][\w:.-]*)/.exec(body);
			if (!nameMatch) {
				i = tagEnd + 1;
				continue;
			}
			const rawTagName = nameMatch[1]!;
			const local = localNameOf(rawTagName);
			const attrSlice = body.slice(rawTagName.length);

			if (dropStack.length > 0) {
				if (!selfClosing && dropStack[dropStack.length - 1] === local) {
					dropStack.push(local);
				}
				i = tagEnd + 1;
				continue;
			}

			if (RAW_BLOCKED_ELEMENTS.has(local)) {
				if (!selfClosing) rawDropTag = local;
				i = tagEnd + 1;
				continue;
			}

			if (BLOCKED_ELEMENTS.has(local) || (!allowForeignObject && local === "foreignobject")) {
				if (!selfClosing) dropStack.push(local);
				i = tagEnd + 1;
				continue;
			}

			const attrs = parseAttributes(attrSlice);
			if (ANIMATION_ELEMENTS.has(local) && isDangerousAnimation(attrs)) {
				if (!selfClosing) dropStack.push(local);
				i = tagEnd + 1;
				continue;
			}

			let modified = false;
			const kept: string[] = [];
			for (const attr of attrs) {
				const fullLower = attr.name.toLowerCase();
				const attrLocal = localNameOf(attr.name);
				const decodedAttrLocal = localNameOf(stripControlAndSpace(decodeHtmlEntities(attr.name)));

				if (attrLocal.startsWith("on") || decodedAttrLocal.startsWith("on")) {
					modified = true;
					continue;
				}
				if (fullLower === "xml:base" || attrLocal === "base") {
					modified = true;
					continue;
				}
				if (URL_ATTRS.has(attrLocal) || fullLower === "xlink:href" || (attrLocal === "data" && local === "object")) {
					if (attr.value === null || !isSafeSvgHref(attr.value, local)) {
						modified = true;
						continue;
					}
					kept.push(attr.raw);
					continue;
				}
				if (attrLocal === "style" && attr.value !== null) {
					const decodedStyle = decodeHtmlEntities(attr.value);
					const cleanStyle = sanitizeSvgCss(decodedStyle);
					if (cleanStyle !== decodedStyle) {
						modified = true;
						if (cleanStyle.trim().length > 0) {
							kept.push(`${attr.name}=${escapeAttrValue(cleanStyle, attr.quote)}`);
						}
						continue;
					}
					kept.push(attr.raw);
					continue;
				}
				if (PRESENTATION_URL_ATTRS.has(attrLocal) && attr.value !== null) {
					if (hasUnsafeUrlValue(attr.value)) {
						modified = true;
						continue;
					}
					kept.push(attr.raw);
					continue;
				}
				kept.push(attr.raw);
			}

			if (!modified) {
				out += rawTag;
			} else {
				const attrText = kept.length > 0 ? ` ${kept.join(" ")}` : "";
				out += `<${rawTagName}${attrText}${selfClosing ? "/>" : ">"}`;
			}
			if (local === "style" && !selfClosing) inStyle = true;
			i = tagEnd + 1;
			continue;
		}

		if (dropStack.length === 0) out += "<";
		i++;
	}

	return out;
}

/** Keep generated SVG in an image document, outside the app's CSS and ID scope.
 * This is a display boundary, not a sanitizer for the original SVG download. */
export function SvgImage({
	svg,
	className,
	width,
	alt = "Figure",
}: {
	svg: string;
	className?: string;
	width?: number;
	alt?: string;
}) {
	if (typeof svg !== "string" || svg.trim().length === 0) return null;
	const safeWidth = typeof width === "number" && Number.isFinite(width) && width > 0 ? width : undefined;
	// The source is already an in-memory vector image; no Next image optimization.
	return (
		// eslint-disable-next-line @next/next/no-img-element
		<img
			src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgImageSource(svg))}`}
			alt={alt}
			className={className}
			width={safeWidth}
			draggable={false}
		/>
	);
}
