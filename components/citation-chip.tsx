"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Pencil, Quote } from "lucide-react";
import { MenuShell } from "./menu-shell";
import { citationLabel, type TutorCitation } from "@/src/core";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";

/** Where a composer chip's link sits in the draft (for comment edits). */
export type ComposerCitationSource = { start: number; end: number; link: string; host: HTMLElement };

/** The chat provides these; chips in the composer and the transcript read
 *  them through context (composer chips render in portals, which keep it). */
export interface CitationActions {
	openSource?: (citation: TutorCitation, anchor: HTMLElement) => void;
	editComment?: (citation: TutorCitation, source: ComposerCitationSource) => void;
}
export const CitationActionsContext = createContext<CitationActions | null>(null);

export interface CitationChipProps {
	citation: TutorCitation;
	variant: "composer" | "transcript";
	/** Editors make the chip atomic; transcript renderers omit this. */
	contentEditable?: false;
	/** Composer chips only: the link's place in the draft. */
	source?: ComposerCitationSource;
}

const QUOTE_CARD_WIDTH = 320; // matches w-80
const QUOTE_CARD_EDGE = 8;

/** Clamp a left-aligned quote-card anchor into the viewport, falling back to a
 *  centered on-screen anchor if the chip is detached or scrolled out of view. */
export function resolveQuoteCardAnchorRect({
	anchorRect,
	viewport,
	popoverWidth = QUOTE_CARD_WIDTH,
}: {
	anchorRect?: { top: number; bottom: number; left: number; right: number } | null;
	viewport: { width: number; height: number };
	popoverWidth?: number;
}): { top: number; bottom: number; left: number; right: number } {
	const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1024;
	const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 768;
	const effectiveWidth = Math.min(popoverWidth, Math.max(0, vw - QUOTE_CARD_EDGE * 2));
	const maxLeft = Math.max(QUOTE_CARD_EDGE, vw - QUOTE_CARD_EDGE - effectiveWidth);
	const maxY = Math.max(QUOTE_CARD_EDGE, vh - QUOTE_CARD_EDGE);
	const usable =
		anchorRect != null &&
		Number.isFinite(anchorRect.top) &&
		Number.isFinite(anchorRect.bottom) &&
		Number.isFinite(anchorRect.left) &&
		Number.isFinite(anchorRect.right) &&
		(anchorRect.right - anchorRect.left > 0 || anchorRect.bottom - anchorRect.top > 0) &&
		anchorRect.bottom > 0 &&
		anchorRect.top < vh &&
		anchorRect.right > 0 &&
		anchorRect.left < vw;
	if (usable) {
		const left = Math.min(maxLeft, Math.max(QUOTE_CARD_EDGE, anchorRect.left));
		const right = Math.min(vw - QUOTE_CARD_EDGE, Math.max(left, anchorRect.right));
		const top = Math.min(maxY, Math.max(QUOTE_CARD_EDGE, anchorRect.top));
		const bottom = Math.min(maxY, Math.max(top, anchorRect.bottom));
		return { top, bottom, left, right };
	}
	const left = Math.min(maxLeft, Math.max(QUOTE_CARD_EDGE, Math.round((vw - effectiveWidth) / 2)));
	const y = Math.min(maxY, Math.max(QUOTE_CARD_EDGE, Math.round(vh * 0.5)));
	return { top: y, bottom: y, left, right: left + effectiveWidth };
}

/** A sent quote, opened from its transcript chip. */
export function CitationQuoteCard({ citation, onOpenSource }: { citation: TutorCitation; onOpenSource: () => void }) {
	return (
		<div className="flex flex-col gap-2">
			<blockquote className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l-2 border-muted-foreground/30 pl-2 text-sm">{citation.text}</blockquote>
			{citation.comment ? <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">{citation.comment}</p> : null}
			<button type="button" className="inline-flex items-center gap-1 self-start rounded text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={onOpenSource}>
				<ArrowUpRight aria-hidden="true" className="size-3.5" />Go to source
			</button>
		</div>
	);
}

export function CitationChip({ citation, variant, contentEditable, source }: CitationChipProps) {
	const actions = useContext(CitationActionsContext);
	const controller = useOptionalInteractionLayers();
	const label = citationLabel(citation);
	const [cardOpen, setCardOpen] = useState(false);
	const labelRef = useRef<HTMLButtonElement>(null);
	const cardRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!cardOpen) return;
		const inside = (node: EventTarget | null) => node instanceof Node && (!!labelRef.current?.contains(node) || !!cardRef.current?.contains(node));
		const onPointerDown = (event: PointerEvent) => {
			if (isInteractionScopeEligible(cardRef.current, controller) && !inside(event.target)) setCardOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
		};
	}, [cardOpen, controller]);
	const openSource = (anchor: HTMLElement) => actions?.openSource?.(citation, anchor);
	const getQuoteCardAnchorRect = () => {
		const el = labelRef.current;
		const anchorRect = el && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
		return resolveQuoteCardAnchorRect({
			anchorRect,
			viewport: {
				width: typeof window !== "undefined" ? window.innerWidth : 1024,
				height: typeof window !== "undefined" ? window.innerHeight : 768,
			},
		});
	};
	return (
		<span
			data-testid="citation-chip"
			contentEditable={contentEditable}
			className="inline-flex max-w-[16em] items-center gap-1 rounded border bg-muted/50 px-1.5 py-0.5 align-middle text-sm"
		>
			<button
				ref={labelRef}
				type="button"
				aria-label={variant === "composer" ? `View cited tutor text: ${label}` : `Quoted tutor text: ${label}`}
				aria-haspopup={variant === "transcript" ? "dialog" : undefined}
				aria-expanded={variant === "transcript" ? cardOpen : undefined}
				title={citation.text}
				className="inline-flex min-w-0 items-center gap-1 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				onPointerDown={(event) => event.preventDefault()}
				onClick={(event) => { if (variant === "composer") openSource(event.currentTarget); else setCardOpen((open) => !open); }}
			>
				<Quote aria-hidden="true" className="size-3.5 shrink-0" />
				<span className="min-w-0 truncate">{label}</span>
			</button>
			{variant === "composer" ? (
				<button
					type="button"
					aria-label={citation.comment ? "Edit citation comment" : "Add comment to citation"}
					className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					onPointerDown={(event) => event.preventDefault()}
					onClick={() => { if (source) actions?.editComment?.(citation, source); }}
				>
					<Pencil aria-hidden="true" className="size-3" />
				</button>
			) : null}
			{cardOpen ? (
				<MenuShell anchorRef={labelRef} getAnchorRect={getQuoteCardAnchorRect} onClose={() => { setCardOpen(false); return "closed"; }} testid="citation-quote-card" preferredSide="up" align="left" menuClass="w-80 max-w-[calc(100vw-1rem)] rounded-xl border bg-popover p-3 text-sm shadow-xl">
					<div ref={cardRef} role="dialog" aria-label={`Quoted tutor text: ${label}`}>
						<CitationQuoteCard citation={citation} onOpenSource={() => { setCardOpen(false); if (labelRef.current) openSource(labelRef.current); }} />
					</div>
				</MenuShell>
			) : null}
		</span>
	);
}
