"use client";

/**
 * MARKDOWN BLOCKS, MELTED INTO THE MESSAGE (owner wave, 2026-09-19): the
 * boxed streamdown chrome — the double-framed tables (border + sidebar bg +
 * a second inner border + copy/download/fullscreen button rows), the mermaid
 * container (border box + mono label header + action pill + inner border +
 * in-chart zoom buttons), the code header bars — is REPLACED by this
 * component set, wired into Streamdown via its `components` prop:
 *
 * - Tables: a plain PROSE table (no box, no sidebar bg, no buttons bar) —
 *   hairline row rules + a stronger header underline (globals.css), wide
 *   tables scroll inside the column.
 * - Mermaid: the bare chart, part of the message — no label, no container,
 *   no zoom pill (zoom/pan lives in the session-scoped focus overlay now).
 * - Code: streamdown's CodeBlock skeleton keeps the shiki plumbing, but the
 *   container melts (subtle bg tint, no border, no header — globals.css) and
 *   the buttons go.
 * - Display math: untouched visually, but gains the corner copy.
 *
 * THE ONE AFFORDANCE (user-decided): a small muted COPY icon at each block's
 * top-right corner, revealed on hover — copying the SOURCE (table →
 * Markdown, code → text, mermaid → chart source, math → the raw TeX). It
 * never fakes a table column or shifts layout, and hover-reveal keeps the
 * reading surface clean — the whole point of the melt. Text selection stays
 * free: the icon lives in dead corner space. Mermaid additionally gets an
 * EXPAND icon (opens the session overlay) when a chat page is mounted.
 */

import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useRef, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { CheckIcon, CopyIcon, ExternalLinkIcon, MaximizeIcon, XIcon } from "lucide-react";
import { parseSkillMap, SkillMap } from "./skill-map";
import { cn } from "@/lib/utils";
import {
	CodeBlock,
	StreamdownContext,
	extractTableDataFromElement,
	tableDataToMarkdown,
	useIsCodeFenceIncomplete,
} from "streamdown";
import type { ExtraProps } from "streamdown";
import { MERMAID_FONT_SIZE, renderMermaid } from "@/components/mermaid-render";
import { useAppearance } from "@/components/settings/appearance";
import { MermaidError } from "@/components/mermaid-error";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { chartSize, useSessionMermaid } from "@/components/session-overlay";
import { Hint } from "@/components/ui/hint";
import { BUILTIN_MERMAID_LANGUAGE, PluginCodeBlock } from "@/components/plugin-renderers";

/** Local rendering profile for host-mounted, display-only Markdown. Ordinary
 * transcript rendering (including SSR/static Streamdown) stays interactive. */
export const MarkdownDisplayOnlyContext = createContext(false);

// ─── URL sanitization + safe links ───────────────────────────────────────────

function hasAsciiControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/** Validate a Markdown link URL against dangerous schemes (`javascript:`,
 *  `vbscript:`, `data:`, `file:`, `blob:`, protocol-relative `//`, and
 *  control-char/whitespace-obfuscated schemes) while preserving safe `http:`,
 *  `https:`, `mailto:`, `#fragment`, and safe relative paths. Pure. */
export function sanitizeMarkdownUrl(
	raw: unknown,
	options: { allowMailto?: boolean; allowHash?: boolean } = {},
): string | null {
	if (typeof raw !== "string") return null;
	if (hasAsciiControlChar(raw)) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;

	const { allowMailto = true, allowHash = true } = options;
	if (trimmed.startsWith("#")) {
		return allowHash ? trimmed : null;
	}
	// Block protocol-relative (`//host`, `/\host`, `\\host`) and backslash-led URLs.
	if (/^[/\\]{2}/.test(trimmed) || trimmed.startsWith("\\")) return null;

	const head = trimmed.split(/[/?#]/, 1)[0] ?? "";
	const compactHead = head.replace(/\s+/g, "");
	const colon = compactHead.indexOf(":");
	if (colon !== -1) {
		const scheme = compactHead.slice(0, colon).toLowerCase();
		if (scheme === "http" || scheme === "https") {
			try {
				const parsed = new URL(trimmed);
				if (parsed.protocol === "http:" || parsed.protocol === "https:") {
					return trimmed;
				}
			} catch {
				return null;
			}
			return null;
		}
		if (allowMailto && scheme === "mailto") {
			const recipient = trimmed.slice(trimmed.indexOf(":") + 1).trim();
			return recipient.length > 0 ? trimmed : null;
		}
		return null;
	}

	return trimmed;
}

/** Validate a Markdown image `src` URL: allows `http:`, `https:`, and safe
 *  relative paths only; blocks `javascript:`, `vbscript:`, `data:`, `mailto:`,
 *  `#fragment`, protocol-relative `//`, and control characters. Pure. */
export function sanitizeMarkdownImageUrl(raw: unknown): string | null {
	return sanitizeMarkdownUrl(raw, { allowMailto: false, allowHash: false });
}

function ensureSafeRel(target: string | undefined, rel: string | undefined): string | undefined {
	if (target !== "_blank") return rel;
	const tokens = new Set((rel ?? "").split(/\s+/).filter(Boolean));
	tokens.add("noopener");
	tokens.add("noreferrer");
	return Array.from(tokens).join(" ");
}

function LinkSafetyDialog({
	url,
	onClose,
	onConfirm,
}: {
	url: string;
	onClose: () => void;
	onConfirm: () => void;
}) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("keydown", onKeyDown);
			window.clearTimeout(timerRef.current);
		};
	}, [onClose]);

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-background/50 p-4 backdrop-blur-sm"
			data-streamdown="link-safety-modal"
			onClick={onClose}
		>
			<div
				role="dialog"
				aria-modal="true"
				aria-label="Open external link"
				className="relative flex w-full max-w-md min-w-0 flex-col gap-4 rounded-xl border bg-background p-6 shadow-lg"
				onClick={(e) => e.stopPropagation()}
			>
				<button
					type="button"
					aria-label="Close"
					title="Close"
					onClick={onClose}
					className="absolute top-4 right-4 rounded-md p-1 text-muted-foreground transition-all hover:bg-muted hover:text-foreground"
				>
					<XIcon className="size-4" />
				</button>
				<div className="flex flex-col gap-2 pr-6">
					<div className="flex items-center gap-2 text-lg font-semibold">
						<ExternalLinkIcon className="size-5 shrink-0" />
						<span>Open external link?</span>
					</div>
					<p className="text-sm text-muted-foreground">You&apos;re about to visit an external website.</p>
				</div>
				<div className="max-h-32 overflow-y-auto break-all rounded-md bg-muted p-3 font-mono text-sm">
					{url}
				</div>
				<div className="flex gap-2">
					<button
						type="button"
						onClick={() => {
							void copyText(url).then((ok) => {
								if (!ok) return;
								setCopied(true);
								window.clearTimeout(timerRef.current);
								timerRef.current = window.setTimeout(() => setCopied(false), 2000);
							});
						}}
						className="flex flex-1 items-center justify-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium transition-all hover:bg-muted"
					>
						{copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
						<span>{copied ? "Copied" : "Copy link"}</span>
					</button>
					<button
						type="button"
						onClick={() => {
							onConfirm();
							onClose();
						}}
						className="flex flex-1 items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-all hover:bg-primary/90"
					>
						<ExternalLinkIcon className="size-3.5" />
						<span>Open link</span>
					</button>
				</div>
			</div>
		</div>
	);
}

/** Hardened Markdown `<a>` component: blocks dangerous/obfuscated URL schemes,
 *  guarantees `rel="noopener noreferrer"` on every `target="_blank"` link,
 *  wraps long unbroken URLs cleanly on narrow screens, and preserves Streamdown's
 *  link-safety confirmation flow for interactive transcripts while keeping
 *  host/display-only links native. */
export function MarkdownLink(props: ComponentProps<"a"> & ExtraProps) {
	const displayOnly = useContext(MarkdownDisplayOnlyContext);
	const { linkSafety } = useContext(StreamdownContext);
	const { children, className, href, target, rel, node: _node, onClick, ...rest } = props;
	const [modalOpen, setModalOpen] = useState(false);

	const isIncomplete = href === "streamdown:incomplete-link";
	const safeHref = isIncomplete ? null : sanitizeMarkdownUrl(href);

	const handleConfirm = useCallback(() => {
		if (!safeHref) return;
		window.open(safeHref, "_blank", "noopener,noreferrer");
	}, [safeHref]);

	const handleSafetyClick = useCallback(
		async (event: MouseEvent<HTMLButtonElement>) => {
			if (!safeHref || !linkSafety?.enabled) return;
			event.preventDefault();
			if (linkSafety.onLinkCheck && (await linkSafety.onLinkCheck(safeHref))) {
				window.open(safeHref, "_blank", "noopener,noreferrer");
				return;
			}
			setModalOpen(true);
		},
		[linkSafety, safeHref],
	);

	if (!safeHref) {
		return (
			<span
				className={cn("wrap-anywhere break-words [overflow-wrap:anywhere]", className)}
				data-incomplete={isIncomplete || undefined}
				data-streamdown="link"
			>
				{children}
			</span>
		);
	}

	if (!displayOnly && linkSafety?.enabled) {
		const modalProps = {
			url: safeHref,
			isOpen: modalOpen,
			onClose: () => setModalOpen(false),
			onConfirm: handleConfirm,
		};
		return (
			<>
				<button
					type="button"
					className={cn(
						"wrap-anywhere break-words [overflow-wrap:anywhere] appearance-none text-left font-medium text-primary underline",
						className,
					)}
					data-incomplete={false}
					data-streamdown="link"
					onClick={(e) => void handleSafetyClick(e)}
				>
					{children}
				</button>
				{linkSafety.renderModal
					? linkSafety.renderModal(modalProps)
					: modalOpen && <LinkSafetyDialog url={safeHref} onClose={modalProps.onClose} onConfirm={handleConfirm} />}
			</>
		);
	}

	const isExternal = /^https?:/i.test(safeHref);
	const resolvedTarget = target ?? (isExternal ? "_blank" : undefined);
	const resolvedRel = ensureSafeRel(resolvedTarget, rel);

	return (
		<a
			className={cn("wrap-anywhere break-words [overflow-wrap:anywhere] font-medium text-primary underline", className)}
			data-incomplete={false}
			data-streamdown="link"
			href={safeHref}
			rel={resolvedRel}
			target={resolvedTarget}
			onClick={onClick}
			{...rest}
		>
			{children}
		</a>
	);
}

// ─── The one affordance: the hover-reveal corner copy ────────────────────────

/** Clipboard write with a fallback: navigator.clipboard needs the
 *  `clipboard-sanitized-write` permission, which Electron's deny-by-default
 *  handler (electron/main.cjs) must grant from the loopback origin — and
 *  browsers with a stale/absent API reject too. The hidden-textarea
 *  execCommand path is the belt under that: a failed write would otherwise
 *  be a silent no-op, which is exactly what the owner saw. Returns whether
 *  the copy landed (drives the Copied pill). */
async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		/* fall through to the legacy path */
	}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.setAttribute("readonly", "");
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		ta.remove();
		return ok;
	} catch {
		return false;
	}
}

/** A small muted copy icon for a block's top-right corner. The CONSUMER'S
 *  wrapper carries `group/md relative` (a NAMED group — the message container
 *  is also a `group`, and an unnamed group-hover would light EVERY corner in
 *  the message at once, the all-at-once the owner saw) and positions this
 *  via className; the icon self-hides until hover (opacity-0 →
 *  group-hover/md:opacity-100). Copies getText() on click; the icon flips
 *  to a check for a beat — enough feedback on its own (a "Copied" pill was
 *  tried and removed by owner ask, 2026-09-19). */
export function CopyCorner({
	getText,
	label,
	className,
}: {
	getText: () => string;
	label: string;
	className?: string;
}) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(timerRef.current), []);
	return (
		<span className={cn("relative inline-flex", className)}>
			<button
				type="button"
				aria-label={label}
				data-testid="md-copy"
				className="flex size-6 items-center justify-center rounded-md text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover/md:opacity-100"
				onClick={(e) => {
					blurAfterPointerClick(e);
					void copyText(getText()).then((ok) => {
						if (!ok) return;
						setCopied(true);
						window.clearTimeout(timerRef.current);
						timerRef.current = window.setTimeout(() => setCopied(false), 1500);
					});
				}}
			>
				{copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
			</button>
		</span>
	);
}

// ─── Code + mermaid fences (the Streamdown `code` override) ──────────────────

/** The fence source from a code element's children — a bare string in the
 *  common case; an element wrapping a string when rehype nests it. Pure. */
export function codeSource(children: ReactNode): string {
	if (typeof children === "string") return children;
	if (typeof children === "number") return String(children);
	if (isValidElement(children)) {
		const inner = (children.props as { children?: ReactNode }).children;
		if (typeof inner === "string") return inner;
	}
	return "";
}

/** Mermaid, in the message flow: the bare chart (the rendered mode's theme, via
 *  the app's own plugin — components/mermaid-render.ts), the hover corner
 *  with copy + expand, the house error fallback. No container chrome, no
 *  zoom pill — the zoom/pan home is the session overlay. While the fence is
 *  still streaming (the trailing open fence), a quiet skeleton instead of a
 *  doomed parse. */
function MermaidInline({ chart }: { chart: string }) {
	const displayOnly = useContext(MarkdownDisplayOnlyContext);
	const [svg, setSvg] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const overlay = useSessionMermaid();
	const incomplete = useIsCodeFenceIncomplete();
	const { resolvedMode } = useAppearance();
	// The font-parity cap (owner rule, 2026-09-19): the house CSS
	// (`max-width: 100% !important`) overrides mermaid's own natural-size cap,
	// so a chart would otherwise stretch to the full column and render its
	// text larger than the session's own text. Cap the holder at the width
	// where the chart's 16px base font lands at the SESSION font (measured
	// live from the wrapper — --lh-prose-size today): a chart may shrink to
	// fit the column, but never blow its text up past the chat's.
	const holderRef = useRef<HTMLDivElement>(null);
	const [capW, setCapW] = useState<number | null>(null);
	useEffect(() => {
		if (!svg || !holderRef.current) return;
		const fs = Number.parseFloat(getComputedStyle(holderRef.current).fontSize);
		if (!Number.isFinite(fs) || fs <= 0) return;
		const { w } = chartSize(svg);
		setCapW((w * fs) / MERMAID_FONT_SIZE);
	}, [svg]);

	useEffect(() => {
		if (incomplete) return;
		const controller = new AbortController();
		let cancelled = false;
		setSvg(null);
		setError(null);
		renderMermaid(chart, resolvedMode, controller.signal)
			.then((s) => {
				if (!cancelled && !controller.signal.aborted) setSvg(s);
			})
			.catch((e) => {
				if (cancelled || controller.signal.aborted) return;
				if (e instanceof Error && e.name === "AbortError") return;
				setError(e instanceof Error ? e.message : String(e));
			});
		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [chart, attempt, incomplete, resolvedMode]);

	if (incomplete || (svg === null && error === null)) {
		return (
			<div data-testid="md-mermaid" className="my-4 flex min-w-0 max-w-full justify-center p-4" aria-busy="true">
				<span className="inline-block size-4 animate-spin rounded-full border border-current border-b-2 text-muted-foreground" />
			</div>
		);
	}
	if (error !== null) {
		return <MermaidError chart={chart} error={error} retry={() => setAttempt((a) => a + 1)} displayOnly={displayOnly} />;
	}
	return (
		// data-streamdown="mermaid" keeps the house CSS hook (the svg
		// max-width rule in globals.css) alive for this app-owned block.
		<div data-testid="md-mermaid" data-streamdown="mermaid" className="group/md relative my-4 min-w-0 max-w-full">
			<div
				ref={holderRef}
				className="mx-auto flex w-full min-w-0 max-w-full justify-center overflow-x-auto"
				style={capW === null ? undefined : { maxWidth: `min(100%, ${capW}px)` }}
				dangerouslySetInnerHTML={{ __html: svg ?? "" }}
			/>
			{!displayOnly && <div className="absolute top-0 right-0 flex items-start gap-0.5">
				<CopyCorner getText={() => chart} label="Copy diagram source" />
				{overlay && (
					<Hint
					// Full-screen overlay copy (tooltip wave) — "session view" was
					// internal direction-speak for the same thing.
					label="Open full-screen"
					side="bottom"
				>
<button
						type="button"
						aria-label="Expand diagram"
						data-testid="md-mermaid-expand"
												className="flex size-6 items-center justify-center rounded-md text-muted-foreground/70 opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/md:opacity-100"
						onClick={(e) => {
							blurAfterPointerClick(e);
							overlay.openMermaid(chart);
						}}
					>
						<MaximizeIcon className="size-3.5" />
					</button>
				</Hint>
				)}
			</div>}
		</div>
	);
}

/** The Streamdown `code` override: inline code passes through with the
 *  house inline classes; block fences split — mermaid renders as the bare
 *  chart above, everything else delegates to streamdown's exported
 *  CodeBlock (shiki highlighting + line numbers preserved) inside a
 *  hover-copy wrapper, with NO children so its sticky button row never
 *  mounts. The container/look is CSS-melted in globals.css
 *  (data-streamdown="code-block"…). */
export function MarkdownCode(props: ComponentProps<"code"> & ExtraProps) {
	const displayOnly = useContext(MarkdownDisplayOnlyContext);
	const incomplete = useIsCodeFenceIncomplete();
	const { children, className, node, style, ...rest } = props;

	// Inline code: no data-block (the pre handler stamps block fences only).
	if (!("data-block" in props)) {
		return (
			<code
				className={cn("rounded px-1.5 py-0.5 font-mono text-sm text-(--lh-ink-code)", className)}
				data-streamdown="inline-code"
				style={{ overflowWrap: "anywhere", ...style }}
				{...rest}
			>
				{children}
			</code>
		);
	}

	const language = /language-([^\s]+)/.exec(className ?? "")?.[1] ?? "";
	const meta = (node?.properties?.metastring as string | undefined) ?? "";
	const source = codeSource(children);
	if (language === "skill-map" && incomplete) return <div aria-label="Loading skill map" aria-busy="true" className="my-4 h-2 rounded-full bg-muted" />;
	const skillMap = parseSkillMap(language, source);
	if (skillMap) return <SkillMap map={skillMap} />;

	if (language === BUILTIN_MERMAID_LANGUAGE) return <MermaidInline chart={source} />;

	const startMatch = /startLine=(\d+)/.exec(meta);
	const startLine = startMatch ? Number.parseInt(startMatch[1]!, 10) : undefined;
	const lineNumbers = !/\bnoLineNumbers\b/.test(meta);
	const fallback = (
		<div className="group/md relative min-w-0 max-w-full [&>[data-streamdown='code-block']]:min-w-0" data-testid="md-code">
			{!displayOnly && <CopyCorner className="absolute top-1.5 right-2 z-10" getText={() => source} label="Copy code" />}
			<CodeBlock
				code={source}
				language={language}
				className={className}
				isIncomplete={incomplete}
				startLine={startLine !== undefined && startLine >= 1 ? startLine : undefined}
				lineNumbers={lineNumbers}
			/>
		</div>
	);
	return displayOnly ? fallback : <PluginCodeBlock language={language} source={source} meta={meta} incomplete={incomplete} fallback={fallback} />;
}

// ─── Key-idea callouts (the Streamdown `blockquote` override) ────────────────

/** GitHub-style alert markers — the syntax the models already know from a
 *  million READMEs. The PROMPT teaches only [!IMPORTANT] (one emphasis
 *  device, one meaning: load-bearing); the renderer accepts all five and
 *  boxes them identically — a stray [!NOTE] still meant "this deserves
 *  emphasis", and a literal marker line must never leak as text (owner
 *  design, callout round 2026-10-07). */
const ALERT_MARKER_RE = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i;

export interface ParsedAlert {
	kind: string;
	/** The blockquote children with the marker line stripped — prose intact. */
	children: ReactNode;
}

const significant = (c: ReactNode) => c !== null && c !== undefined && c !== "" && !(typeof c === "string" && c.trim() === "");

/** The element's markdown tag — Streamdown wraps every block in its own
 *  styled component (MarkdownParagraph, …), so the React type is rarely
 *  the raw "p": the hast node carried in props tells the truth. */
function markdownTag(el: React.ReactElement): string | null {
	if (typeof el.type === "string") return el.type;
	const node = (el.props as { node?: { tagName?: string } }).node;
	return node?.tagName ?? null;
}

/** Pure: does this blockquote open with a GitHub alert marker? Returns the
 *  kind and the children with the marker line removed (the marker's own
 *  paragraph dropped entirely when it stands alone — `> [!IMPORTANT]` then
 *  a blank quote line then content; a standalone marker also drops the
 *  <br> hard-break artifact that carried its line break). Non-alert
 *  blockquotes pass through untouched. Exported for hermetic tests. */
export function parseAlertMarker(children: ReactNode): ParsedAlert | null {
	const list = Array.isArray(children) ? children : [children];
	const para = list.find(significant);
	if (!isValidElement(para) || markdownTag(para) !== "p") return null;
	const inner = (para.props as { children?: ReactNode }).children;
	const innerList = Array.isArray(inner) ? inner : [inner];
	const lead = innerList.find(significant);
	if (typeof lead !== "string") return null;
	const match = ALERT_MARKER_RE.exec(lead);
	if (!match) return null;
	const kind = match[1]!.toLowerCase();
	const stripped = lead.slice(match[0].length);
	// Rebuild the paragraph without the marker line; drop it entirely when
	// the marker stood alone (nothing but the marker text in the paragraph).
	const leadIdxInner = innerList.indexOf(lead);
	const hasFollowing = innerList.some((c, i) => i > leadIdxInner && significant(c));
	let rebuiltPara: ReactNode = null;
	if (stripped.trim() !== "" || hasFollowing) {
		let rest = innerList.map((c) => (c === lead ? (stripped === "" ? null : stripped) : c));
		if (stripped === "") {
			// the hard-break <br> that ended the marker line is now leading junk
			while (rest.length && (rest[0] === null || (isValidElement(rest[0]) && markdownTag(rest[0]) === "br"))) rest = rest.slice(1);
		}
		rebuiltPara = cloneElement(para, {}, ...rest);
	}
	const leadIdx = list.indexOf(para);
	const restChildren = [...list.slice(0, leadIdx), ...(rebuiltPara ? [rebuiltPara] : []), ...list.slice(leadIdx + 1)];
	return { kind, children: restChildren };
}

/** The key-idea callout (owner rulings, 2026-10-07): SHARP corners, a white
 *  stroke, NO background, NO label, NO icon — just the outline. The box
 *  hugs its text (width: fit-content, capped at the column) instead of
 *  stretching full-width into empty space. */
export function MarkdownBlockquote(props: ComponentProps<"blockquote"> & ExtraProps) {
	const { children, node: _node, ...rest } = props;
	const alert = parseAlertMarker(children);
	if (!alert) {
		// Plain quote — Streamdown's own styling, restored by hand: overriding
		// `blockquote` displaced its styled component (the classes below are
		// its verbatim defaults), and bare <blockquote> rendered unstyled
		// (owner report, 2026-10-07).
		return (
			<blockquote
				{...rest}
				className="my-4 min-w-0 max-w-full break-words [overflow-wrap:anywhere] border-l-4 border-muted-foreground/30 pl-4 text-muted-foreground italic"
				data-streamdown="blockquote"
			>
				{children}
			</blockquote>
		);
	}
	return (
		<div
			data-testid="md-callout"
			data-alert-kind={alert.kind}
			className="my-4 min-w-0 w-fit max-w-full break-words [overflow-wrap:anywhere] border border-line-strong px-4 py-3 [&> :first-child]:mt-0 [&> :last-child]:mb-0"
		>
			{alert.children}
		</div>
	);
}

// ─── Tables (the Streamdown `table` override) ────────────────────────────────

/** A plain PROSE table: no wrapper box, no button rows — just the table
 *  (streamdown's inner cells keep their padding/typography; the hairline
 *  rules live in globals.css on the data-streamdown attributes) inside a
 *  horizontal-scroller for wide ones, with the corner copy. The copy
 *  serializes the REAL DOM table (the library's own extractor → Markdown). */
export function MarkdownTable(props: ComponentProps<"table"> & ExtraProps) {
	const displayOnly = useContext(MarkdownDisplayOnlyContext);
	const { children, node: _node, ...rest } = props;
	const ref = useRef<HTMLTableElement>(null);
	return (
		<div className="group/md relative my-4 min-w-0 max-w-full" data-testid="md-table">
			{!displayOnly && <CopyCorner
				// Contained in the table's top-right corner (owner note, 2026-09-19:
				// the old -top-3 lifted only half the 24px button above the 12px
				// offset, so it straddled the top outline). 4px inset, z above the
				// cells it hovers over; the scroll container stays under it (the
				// corner is fixed to the wrapper, not the scrolling table).
				className="absolute top-1 right-1 z-10"
				label="Copy table"
				getText={() => (ref.current ? tableDataToMarkdown(extractTableDataFromElement(ref.current)) : "")}
			/>}
			<div className="overflow-x-auto">
				<table
					ref={ref}
					// No text-sm here — the table text runs at the session prose size
				// (owner note, 2026-09-19: streamdown's cells pin their own text-sm
				// 12.5px; globals.css overrides cells to inherit, so tables match the
				// 16px chat text for a consistent look).
					className="w-full border-collapse"
					data-streamdown="table"
					{...rest}
				>
					{children}
				</table>
			</div>
		</div>
	);
}

// ─── Display math (the Streamdown `span` override) ────────────────────────────

/** KaTeX display equations are wrapped in a SPAN.katex-display (rehype-katex
 *  renders them as spans with display:block CSS — NOT divs; verified in the
 *  static render). They gain the corner copy (the raw TeX — KaTeX embeds it
 *  in the MathML <annotation>; read from the DOM on click, no re-parse).
 *  Every other span passes through untouched. */
export function MathDisplay(props: ComponentProps<"span"> & ExtraProps) {
	const displayOnly = useContext(MarkdownDisplayOnlyContext);
	const { children, className, node: _node, ...rest } = props;
	const ref = useRef<HTMLSpanElement>(null);
	if (!className?.includes("katex-display")) {
		return (
			<span className={className} {...rest}>
				{children}
			</span>
		);
	}
	return (
		// BLOCK, not inline: the katex-display child is itself display:block
		// (KaTeX's CSS), and an inline wrapper around a block child gets
		// FRAGMENTED by the anonymous-block rules — the absolutely positioned
		// corner then has no clean containing block and pointer events never
		// land on it (owner report: the math corner neither highlights on hover
		// nor copies; everything else works). display:block gives the corner a
		// real box; z-10 keeps it above the equation spans it overlays.
		<span className="group/md relative block min-w-0 max-w-full z-0" data-testid="md-math">
			{!displayOnly && <CopyCorner
				className="absolute top-0 right-0 z-10"
				label="Copy equation source"
				getText={() => ref.current?.querySelector("annotation")?.textContent ?? ""}
			/>}
			<span ref={ref} className={className} {...rest}>
				{children}
			</span>
		</span>
	);
}

// ─── The stable override set (module identity: Streamdown is memoized) ────────

/** Bold as the REAL element (appearance fix, 2026-09-23): streamdown's
 *  default `strong` renders `<span class="font-semibold" data-streamdown=
 *  "strong">` — and `.lh-prose :where(strong, b)` matches strong/b
 *  ELEMENTS, so neither the factory ink (#ee928c) nor a settings
 *  boldColor ever landed on bold text (italic worked: streamdown leaves
 *  `em` native). Rendering the semantic element restores screen-reader
 *  emphasis AND lets the designed token rule apply unmodified — color
 *  --lh-ink-strong, weight 700 (beating the old 600 utility). */
export function MarkdownStrong(props: ComponentProps<"strong"> & ExtraProps) {
	const { children, className, node: _node, ...rest } = props;
	return (
		<strong data-streamdown="strong" className={className} {...rest}>
			{children}
		</strong>
	);
}

export const mdComponents = {
	a: MarkdownLink,
	code: MarkdownCode,
	table: MarkdownTable,
	span: MathDisplay,
	strong: MarkdownStrong,
	blockquote: MarkdownBlockquote,
};
