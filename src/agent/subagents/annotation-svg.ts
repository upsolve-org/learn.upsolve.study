import { DOMParser } from "linkedom";
import { embedLearnerImage, LEARNER_IMAGE_HREF } from "../../core/learner-image-svg.ts";

/** Hard ceiling for annotation SVGs (they carry only static marks + the tiny
 *  learner-image placeholder href, never embedded base64 bytes). */
export const MAX_ANNOTATION_SVG_BYTES = 512 * 1024;
export const MAX_ANNOTATION_SVG_ELEMENTS = 2_000;
export const MAX_ANNOTATION_DIMENSION = 16_384;
export const MAX_ANNOTATION_COORD = 100_000;

const BLOCKED_ELEMENTS = new Set([
	"script",
	"noscript",
	"foreignobject",
	"style",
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
	"animate",
	"animatemotion",
	"animatetransform",
	"animatecolor",
	"set",
	"discard",
	"audio",
	"video",
	"canvas",
	"feimage",
]);

const URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction", "poster", "data", "ping"]);
const LOCAL_FRAGMENT_RE = /^#[A-Za-z_][\w:.-]*$/;
const XML_ENTITY_RE = /^&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;

function isIllegalXmlChar(code: number): boolean {
	return (
		(code >= 0x00 && code <= 0x08) ||
		code === 0x0b ||
		code === 0x0c ||
		(code >= 0x0e && code <= 0x1f) ||
		code === 0xfffe ||
		code === 0xffff
	);
}

function hasIllegalXmlChars(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		if (isIllegalXmlChar(value.charCodeAt(i))) return true;
	}
	return false;
}

/** Escape text or attribute content for strict XML 1.0 SVG output, stripping
 *  illegal XML control characters. */
export function escapeXml(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (isIllegalXmlChar(code)) continue;
		const ch = value[i]!;
		switch (ch) {
			case "&":
				out += "&amp;";
				break;
			case "<":
				out += "&lt;";
				break;
			case ">":
				out += "&gt;";
				break;
			case '"':
				out += "&quot;";
				break;
			case "'":
				out += "&apos;";
				break;
			default:
				out += ch;
		}
	}
	return out;
}

function stripControlsAndSpace(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code > 0x20 && code !== 0x7f) out += value[i]!;
	}
	return out;
}

function parseStrictNumber(raw: string | null): number | null {
	if (raw === null) return null;
	const trimmed = raw.trim();
	if (!trimmed || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
	const num = Number(trimmed);
	return Number.isFinite(num) ? num : null;
}

function parseOptionalPxNumber(raw: string | null): number | null {
	if (raw === null) return null;
	const trimmed = raw.trim();
	const stripped = trimmed.endsWith("px") ? trimmed.slice(0, -2).trim() : trimmed;
	return parseStrictNumber(stripped);
}

function validateViewBox(raw: string): string | null {
	const parts = raw.trim().split(/[\s,]+/).filter(Boolean);
	if (parts.length !== 4) return "annotation SVG viewBox must contain four finite numbers";
	const nums = parts.map((p) => parseStrictNumber(p));
	if (nums.some((n) => n === null)) return "annotation SVG viewBox must contain four finite numbers";
	const [minX, minY, vbW, vbH] = nums as [number, number, number, number];
	if (Math.abs(minX) > MAX_ANNOTATION_COORD || Math.abs(minY) > MAX_ANNOTATION_COORD) {
		return "annotation SVG viewBox origin is out of bounds";
	}
	if (vbW <= 0 || vbH <= 0 || vbW > MAX_ANNOTATION_DIMENSION || vbH > MAX_ANNOTATION_DIMENSION) {
		return "annotation SVG viewBox dimensions must be positive and within bounds";
	}
	return null;
}

function validateCoordBound(value: string | null, attrName: string, nonNegative = false): string | null {
	if (value === null) return null;
	const num = parseOptionalPxNumber(value);
	if (num === null || Math.abs(num) > MAX_ANNOTATION_COORD || (nonNegative && num < 0)) {
		return `annotation SVG attribute "${attrName}" must be a valid finite coordinate within bounds`;
	}
	return null;
}

function validatePointsAttr(raw: string): string | null {
	const tokens = raw.trim().split(/[\s,]+/).filter(Boolean);
	if (tokens.length < 2 || tokens.length % 2 !== 0) {
		return "annotation SVG points attribute must contain coordinate pairs";
	}
	for (const token of tokens) {
		const num = parseStrictNumber(token);
		if (num === null || Math.abs(num) > MAX_ANNOTATION_COORD) {
			return "annotation SVG points attribute contains invalid or out-of-bounds coordinates";
		}
	}
	return null;
}

function validateTextCoordList(raw: string, attrName: string): string | null {
	const tokens = raw.trim().split(/[\s,]+/).filter(Boolean);
	if (tokens.length === 0) return `annotation SVG attribute "${attrName}" must not be empty`;
	for (const token of tokens) {
		const stripped = token.replace(/(?:px|em|rem|%)$/i, "");
		const num = parseStrictNumber(stripped);
		if (num === null || Math.abs(num) > MAX_ANNOTATION_COORD) {
			return `annotation SVG attribute "${attrName}" must contain valid finite coordinates within bounds`;
		}
	}
	return null;
}

function validateElementGeometry(element: Element): string | null {
	const tag = element.localName.toLowerCase();
	if (tag === "svg") {
		const w = element.getAttribute("width");
		if (w !== null) {
			const num = parseOptionalPxNumber(w);
			if (num === null || num <= 0 || num > MAX_ANNOTATION_DIMENSION) {
				return "annotation SVG root width must be a positive finite pixel value within bounds";
			}
		}
		const h = element.getAttribute("height");
		if (h !== null) {
			const num = parseOptionalPxNumber(h);
			if (num === null || num <= 0 || num > MAX_ANNOTATION_DIMENSION) {
				return "annotation SVG root height must be a positive finite pixel value within bounds";
			}
		}
		const vb = element.getAttribute("viewBox");
		if (vb !== null) {
			const err = validateViewBox(vb);
			if (err) return err;
		}
		return null;
	}

	if (tag === "image") {
		return validateCoordBound(element.getAttribute("x"), "x") ?? validateCoordBound(element.getAttribute("y"), "y");
	}
	if (tag === "circle") {
		return (
			validateCoordBound(element.getAttribute("cx"), "cx") ??
			validateCoordBound(element.getAttribute("cy"), "cy") ??
			validateCoordBound(element.getAttribute("r"), "r", true)
		);
	}
	if (tag === "ellipse") {
		return (
			validateCoordBound(element.getAttribute("cx"), "cx") ??
			validateCoordBound(element.getAttribute("cy"), "cy") ??
			validateCoordBound(element.getAttribute("rx"), "rx", true) ??
			validateCoordBound(element.getAttribute("ry"), "ry", true)
		);
	}
	if (tag === "line") {
		return (
			validateCoordBound(element.getAttribute("x1"), "x1") ??
			validateCoordBound(element.getAttribute("y1"), "y1") ??
			validateCoordBound(element.getAttribute("x2"), "x2") ??
			validateCoordBound(element.getAttribute("y2"), "y2")
		);
	}
	if (tag === "rect") {
		return (
			validateCoordBound(element.getAttribute("x"), "x") ??
			validateCoordBound(element.getAttribute("y"), "y") ??
			validateCoordBound(element.getAttribute("width"), "width", true) ??
			validateCoordBound(element.getAttribute("height"), "height", true) ??
			validateCoordBound(element.getAttribute("rx"), "rx", true) ??
			validateCoordBound(element.getAttribute("ry"), "ry", true)
		);
	}
	if (tag === "polygon" || tag === "polyline") {
		const pts = element.getAttribute("points");
		if (pts !== null) return validatePointsAttr(pts);
		return null;
	}
	if (tag === "text" || tag === "tspan") {
		for (const name of ["x", "y", "dx", "dy"] as const) {
			const val = element.getAttribute(name);
			if (val !== null) {
				const err = validateTextCoordList(val, name);
				if (err) return err;
			}
		}
	}
	return null;
}

/** Strict XML 1.0 raw-source scan: rejects unescaped `<` or `&` in text labels
 *  and attribute values as well as unclosed tags/comments/CDATA, which lenient
 *  HTML/DOM parsers tolerate but strict XML renderers (resvg/browsers) reject. */
function rawXmlEscapingProblem(svg: string): string | null {
	let i = 0;
	const len = svg.length;
	while (i < len) {
		const ch = svg[i]!;
		if (ch === "<") {
			if (svg.startsWith("<!--", i)) {
				const end = svg.indexOf("-->", i + 4);
				if (end === -1) return "annotation SVG contains an unclosed XML comment";
				i = end + 3;
				continue;
			}
			if (svg.startsWith("<![CDATA[", i)) {
				const end = svg.indexOf("]]>", i + 9);
				if (end === -1) return "annotation SVG contains an unclosed CDATA section";
				i = end + 3;
				continue;
			}
			if (svg.startsWith("</", i)) {
				const closeEnd = svg.indexOf(">", i + 2);
				if (closeEnd === -1) return "annotation SVG contains an unclosed closing tag";
				const name = svg.slice(i + 2, closeEnd);
				if (!/^[A-Za-z_][\w:.-]*\s*$/.test(name)) return "annotation SVG contains a malformed closing tag";
				i = closeEnd + 1;
				continue;
			}
			if (i + 1 < len && /[A-Za-z_]/.test(svg[i + 1]!)) {
				let j = i + 1;
				let quote: string | null = null;
				let closed = false;
				while (j < len) {
					const c = svg[j]!;
					if (quote) {
						if (c === quote) {
							quote = null;
						} else if (c === "<") {
							return "annotation SVG attribute values must XML-escape '<' as '&lt;'";
						} else if (c === "&" && !XML_ENTITY_RE.test(svg.slice(j))) {
							return "annotation SVG attribute values must XML-escape '&' as '&amp;' (only standard XML entities are allowed)";
						}
					} else if (c === '"' || c === "'") {
						quote = c;
					} else if (c === "<") {
						return "annotation SVG contains an unclosed tag or unescaped '<'";
					} else if (c === ">") {
						closed = true;
						j++;
						break;
					}
					j++;
				}
				if (!closed || quote !== null) return "annotation SVG contains an unclosed tag";
				i = j;
				continue;
			}
			return "annotation SVG text labels must XML-escape '<' as '&lt;'";
		}
		if (ch === "&" && !XML_ENTITY_RE.test(svg.slice(i))) {
			return "annotation SVG text labels must XML-escape '&' as '&amp;' (only standard XML entities are allowed)";
		}
		i++;
	}
	return null;
}

function hasUnsafeUrlReference(decommented: string): boolean {
	if (!/url\s*\(/i.test(decommented)) return false;
	if (/url\s*\([^)]*$/i.test(decommented)) return true;
	const urlRe = /url\s*\(([^)]*)\)/gi;
	let match: RegExpExecArray | null;
	while ((match = urlRe.exec(decommented)) !== null) {
		const rawTarget = match[1]!.trim();
		const unquoted =
			(rawTarget.startsWith('"') && rawTarget.endsWith('"')) || (rawTarget.startsWith("'") && rawTarget.endsWith("'"))
				? rawTarget.slice(1, -1).trim()
				: rawTarget;
		if (!LOCAL_FRAGMENT_RE.test(unquoted)) return true;
	}
	return false;
}

/** Structural annotation protocol, not a claim to prove visibility or mark accuracy.
 * Annotation rendering keeps strict native input, without ordinary figure repairs.
 */
export function annotationPlacementProblem(svg: string, width: number, height: number): string | null {
	if (typeof svg !== "string" || !svg.trim()) return "expected a complete SVG document";
	if (Buffer.byteLength(svg, "utf8") > MAX_ANNOTATION_SVG_BYTES) {
		return "annotation SVG exceeds the 512 KB size limit";
	}
	if (
		!Number.isFinite(width) ||
		!Number.isFinite(height) ||
		width <= 0 ||
		height <= 0 ||
		width > MAX_ANNOTATION_DIMENSION ||
		height > MAX_ANNOTATION_DIMENSION
	) {
		return "annotation image dimensions must be finite positive numbers within bounds";
	}
	if (hasIllegalXmlChars(svg)) return "annotation SVGs cannot contain illegal XML control characters";
	if (/<!DOCTYPE|<!ENTITY/i.test(svg)) return "annotation SVGs cannot declare entities or a document type";
	if (/<\?/.test(svg)) return "annotation SVGs cannot contain processing instructions";

	let doc: Document;
	try {
		doc = new DOMParser().parseFromString(svg, "image/svg+xml") as unknown as Document;
	} catch {
		return "expected a complete SVG document";
	}
	if (doc.documentElement?.localName !== "svg") return "expected a complete SVG document";
	const rootElements = Array.from(doc.childNodes ?? []).filter((node) => node.nodeType === 1);
	if (rootElements.length !== 1) return "expected a single root SVG document";

	const elements = Array.from(doc.querySelectorAll("*"));
	if (elements.length > MAX_ANNOTATION_SVG_ELEMENTS) {
		return "annotation SVG exceeds the maximum element limit";
	}
	const images = elements.filter((element) => element.localName.toLowerCase() === "image");
	if (images.length !== 1) return `the SVG must place the learner's image exactly once with <image href="${LEARNER_IMAGE_HREF}" …/> (found ${images.length})`;
	const image = images[0]!;
	if (image.localName !== "image") return "annotation SVG elements must use lowercase standard SVG tag names";
	const hrefs = Array.from(image.attributes).filter((attr) => {
		const lower = attr.name.toLowerCase();
		return lower === "href" || lower === "xlink:href";
	});
	if (hrefs.length !== 1 || (hrefs[0]!.name !== "href" && hrefs[0]!.name !== "xlink:href") || hrefs[0]!.value !== LEARNER_IMAGE_HREF) {
		return `the image must use exactly one href="${LEARNER_IMAGE_HREF}"`;
	}
	if (embedLearnerImage(svg, { mimeType: "image/png", data: "", width, height }) === svg) return "use the literal learner-image placeholder in the image href";
	if (parseStrictNumber(image.getAttribute("width")) !== width || parseStrictNumber(image.getAttribute("height")) !== height) {
		return `place the image at its natural ${width}×${height} pixel size`;
	}

	const rawProblem = rawXmlEscapingProblem(svg);
	if (rawProblem) return rawProblem;

	for (const element of elements) {
		// LinkeDOM preserves qualified names in localName. Keep the protocol's
		// ordinary SVG spelling instead of trusting namespace identity resolution.
		if (element.localName.includes(":")) return "annotation SVG elements cannot use namespace prefixes";
		if (BLOCKED_ELEMENTS.has(element.localName.toLowerCase())) {
			return "annotation SVGs must use static SVG marks and inline styling";
		}
		const geomProblem = validateElementGeometry(element);
		if (geomProblem) return geomProblem;

		for (const attr of Array.from(element.attributes)) {
			const attrLower = attr.name.toLowerCase();
			if (attrLower === "xmlns" && (attr.name !== "xmlns" || attr.value !== "http://www.w3.org/2000/svg")) {
				return "annotation SVGs must use the SVG namespace";
			}
			if (attrLower.startsWith("xmlns:") && (attr.name !== "xmlns:xlink" || attr.value !== "http://www.w3.org/1999/xlink")) {
				return "annotation SVGs cannot declare namespace aliases";
			}
			if (attr.name.includes(":") && !["xmlns:xlink", "xlink:href", "xml:lang", "xml:space"].includes(attr.name)) {
				return "annotation SVGs cannot use qualified attribute aliases";
			}
			if (attr.name === "xlink:href") {
				let owner: Element | null = element;
				while (owner && !owner.hasAttribute("xmlns:xlink")) owner = owner.parentElement;
				if (owner?.getAttribute("xmlns:xlink") !== "http://www.w3.org/1999/xlink") {
					return "xlink:href requires the standard XLink namespace declaration";
				}
			}
			if (/^on/i.test(attr.name)) return "annotation SVGs cannot contain event handlers";
			if (attrLower === "xml:base" || attrLower === "base" || /\\|@import/i.test(attr.value)) {
				return "annotation SVGs cannot change resource bases or use escaped resource syntax";
			}
			const decommented = attr.value.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, "");
			const compact = stripControlsAndSpace(decommented).toLowerCase();
			if (
				compact.includes("javascript:") ||
				compact.includes("vbscript:") ||
				compact.includes("data:") ||
				compact.includes("expression(") ||
				compact.includes("@import") ||
				compact.includes("behavior:") ||
				compact.includes("-moz-binding:")
			) {
				return "annotation SVGs cannot contain active scripts, external schemes, or dynamic CSS";
			}
			if (URL_ATTRS.has(attrLower)) {
				const isImagePlaceholder = element === image && (attr.name === "href" || attr.name === "xlink:href");
				if (!isImagePlaceholder && ((attr.name !== "href" && attr.name !== "xlink:href") || !LOCAL_FRAGMENT_RE.test(attr.value))) {
					return "annotation SVGs cannot reference other files or URLs";
				}
			}
			if (hasUnsafeUrlReference(decommented)) {
				return "annotation SVG resources must be local fragment references";
			}
		}
	}
	return null;
}
