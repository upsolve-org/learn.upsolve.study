"use client";

import { useEffect, useRef } from "react";
import { serializeCitation, withCitationComment } from "@/src/core";
import { MenuShell } from "./menu-shell";
import { useInteractionLayers, type CloseOutcome } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { CitationCommentEditor, commentDismissalOutcome, type CommentDismissal } from "./citation-comment-editor";
import type { CitationEditTarget } from "./citation-actions";
import { highlightRange } from "./citation-source";
import { PATH_SOURCE_ATTRIBUTE } from "./path-input-dom";
import { UPDATE_CITATION_EVENT, type UpdateCitationDetail } from "./path-input";
import { resolveCitationRange } from "./selection-text";

export interface ViewportRect {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

const POPOVER_EDGE = 8;
const COMMENT_POPOVER_WIDTH = 320; // matches w-80

function isUsableRect(rect: ViewportRect | null | undefined): rect is ViewportRect {
	if (!rect) return false;
	return (
		Number.isFinite(rect.top) &&
		Number.isFinite(rect.bottom) &&
		Number.isFinite(rect.left) &&
		Number.isFinite(rect.right) &&
		(rect.right - rect.left > 0 || rect.bottom - rect.top > 0)
	);
}

function intersectsBounds(rect: ViewportRect, bounds: ViewportRect): boolean {
	return (
		rect.bottom > bounds.top &&
		rect.top < bounds.bottom &&
		rect.right > bounds.left &&
		rect.left < bounds.right
	);
}

function clampRectForRightAlignedPopover(
	rect: ViewportRect,
	viewport: { width: number; height: number },
	popoverWidth: number,
): ViewportRect {
	const vw = Math.max(1, viewport.width);
	const vh = Math.max(1, viewport.height);
	const effectiveWidth = Math.min(popoverWidth, Math.max(0, vw - POPOVER_EDGE * 2));
	const maxRight = Math.max(POPOVER_EDGE, vw - POPOVER_EDGE);
	const minRight = Math.min(maxRight, POPOVER_EDGE + effectiveWidth);
	const right = Math.min(maxRight, Math.max(minRight, rect.right));
	const left = Math.max(POPOVER_EDGE, Math.min(rect.left, right));
	const maxY = Math.max(POPOVER_EDGE, vh - POPOVER_EDGE);
	const top = Math.min(maxY, Math.max(POPOVER_EDGE, rect.top));
	const bottom = Math.min(maxY, Math.max(top, rect.bottom));
	return { top, bottom, left, right };
}

function fallbackAnchorRect(viewport: { width: number; height: number }, popoverWidth: number): ViewportRect {
	const vw = Math.max(1, viewport.width);
	const vh = Math.max(1, viewport.height);
	const effectiveWidth = Math.min(popoverWidth, Math.max(0, vw - POPOVER_EDGE * 2));
	const maxRight = Math.max(POPOVER_EDGE, vw - POPOVER_EDGE);
	const minRight = Math.min(maxRight, POPOVER_EDGE + effectiveWidth);
	const right = Math.min(maxRight, Math.max(minRight, Math.round((vw + effectiveWidth) / 2)));
	const left = Math.max(POPOVER_EDGE, right - effectiveWidth);
	const maxY = Math.max(POPOVER_EDGE, vh - POPOVER_EDGE);
	const y = Math.min(maxY, Math.max(POPOVER_EDGE, Math.round(vh * 0.3)));
	return { top: y, bottom: y, left, right };
}

/**
 * Pure placement anchor resolver for CitationCommentPopover:
 *  1. Visible cited source text (last client rect inside both viewport and
 *     transcript bounds),
 *  2. Visible citation chip in the composer,
 *  3. Visible composer input,
 *  4. Safe centered in-viewport fallback (when the source was compacted or
 *     scrolled off-screen and no visible chip/composer rect exists).
 * Every candidate is clamped so the right-aligned popover stays on-screen.
 */
export function resolveCitationPopoverRect({
	sourceRects,
	transcriptRect,
	chipRect,
	composerRect,
	viewport,
	popoverWidth = COMMENT_POPOVER_WIDTH,
}: {
	sourceRects?: ReadonlyArray<ViewportRect> | null;
	transcriptRect?: ViewportRect | null;
	chipRect?: ViewportRect | null;
	composerRect?: ViewportRect | null;
	viewport: { width: number; height: number };
	popoverWidth?: number;
}): ViewportRect {
	const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1024;
	const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 768;
	const vpBounds: ViewportRect = { top: 0, bottom: vh, left: 0, right: vw };

	if (sourceRects && sourceRects.length > 0) {
		const usable = sourceRects.filter(isUsableRect);
		const last = usable.length > 0 ? usable[usable.length - 1]! : null;
		if (
			last &&
			intersectsBounds(last, vpBounds) &&
			(!isUsableRect(transcriptRect) || intersectsBounds(last, transcriptRect))
		) {
			return clampRectForRightAlignedPopover(last, { width: vw, height: vh }, popoverWidth);
		}
	}

	if (isUsableRect(chipRect) && intersectsBounds(chipRect, vpBounds)) {
		return clampRectForRightAlignedPopover(chipRect, { width: vw, height: vh }, popoverWidth);
	}

	if (isUsableRect(composerRect) && intersectsBounds(composerRect, vpBounds)) {
		return clampRectForRightAlignedPopover(composerRect, { width: vw, height: vh }, popoverWidth);
	}

	return fallbackAnchorRect({ width: vw, height: vh }, popoverWidth);
}

/** The comment popover for one composer citation: anchored to the cited
 *  tutor text (highlighted while open), else to the chip, composer, or a
 *  safe in-viewport fallback. */
export function CitationCommentPopover({ target, transcript, composer, onClose, onSend }: {
	target: CitationEditTarget;
	transcript: HTMLElement | null;
	composer: () => HTMLElement | null;
	onClose: () => void;
	/** Save-and-send: the composer's own send, run after the link updates. */
	onSend: () => void;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const anchorRef = useRef<HTMLElement | null>(null);
	const controller = useInteractionLayers();
	const draftRef = useRef<string | null>(null);
	const { citation } = target;

	const safeSourceRange = () => {
		if (!transcript) return null;
		try {
			return resolveCitationRange(transcript, citation.messageId, citation);
		} catch {
			return null;
		}
	};
	const chipHost = () => target.host?.isConnected ? target.host
		: Array.from(composer()?.querySelectorAll<HTMLElement>(`[${PATH_SOURCE_ATTRIBUTE}]`) ?? []).find((host) => host.getAttribute(PATH_SOURCE_ATTRIBUTE) === target.link) ?? null;
	anchorRef.current = chipHost() ?? composer();

	const update = (source: string | null) => {
		const root = composer();
		if (!root) return;
		const detail: UpdateCitationDetail = {
			start: target.start,
			end: target.start + target.link.length,
			previous: target.link,
			source,
			...(source === null && target.fresh ? { spaceBefore: target.fresh.spaceBefore, spaceAfter: target.fresh.spaceAfter } : {}),
		};
		const View = root.ownerDocument.defaultView;
		root.dispatchEvent(new (View?.CustomEvent ?? CustomEvent)(UPDATE_CITATION_EVENT, { detail }));
	};
	const save = (comment: string, andSend: boolean) => {
		const next = serializeCitation(withCitationComment(citation, comment));
		if (next !== target.link) update(next);
		onClose();
		if (andSend) onSend();
	};
	const cancel = () => {
		if (target.fresh) update(null); // a just-cited chip leaves with its spaces
		onClose();
	};
	const dismiss = (reason: CommentDismissal): CloseOutcome => {
		const outcome = commentDismissalOutcome({ reason, draft: draftRef.current, saved: citation.comment });
		if (outcome === "keep-open") return "handled-without-close";
		if (outcome === "commit") save(draftRef.current!, false);
		else if (reason === "escape") cancel();
		else onClose();
		return "closed";
	};
	const dismissRef = useRef(dismiss);
	dismissRef.current = dismiss;

	// The cited words stay highlighted while the comment is being written.
	useEffect(() => {
		if (!transcript) return;
		let range: Range | null = null;
		try {
			range = resolveCitationRange(transcript, citation.messageId, citation);
		} catch {
			range = null;
		}
		return range ? highlightRange("lh-citation-comment", range) : undefined;
	}, [transcript, citation]);

	useEffect(() => {
		const inside = (node: EventTarget | null) => node instanceof Node && !!rootRef.current?.contains(node);
		const eligible = () => isInteractionScopeEligible(rootRef.current, controller);
		const onPointerDown = (event: PointerEvent) => { if (eligible() && !inside(event.target)) dismissRef.current("outside"); };
		const onFocusOut = (event: FocusEvent) => { if (eligible() && event.relatedTarget && !inside(event.relatedTarget)) dismissRef.current("focus-out"); };
		const root = rootRef.current;
		document.addEventListener("pointerdown", onPointerDown);
		root?.addEventListener("focusout", onFocusOut);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			root?.removeEventListener("focusout", onFocusOut);
		};
	}, [controller]);

	const getAnchorRect = () => {
		const range = safeSourceRange();
		let sourceRects: ViewportRect[] | null = null;
		if (range && typeof range.getClientRects === "function") {
			try {
				sourceRects = Array.from(range.getClientRects());
			} catch {
				sourceRects = null;
			}
		}
		const host = chipHost();
		const comp = composer();
		anchorRef.current = host ?? comp;
		const transcriptRect = transcript && typeof transcript.getBoundingClientRect === "function" ? transcript.getBoundingClientRect() : null;
		const chipRect = host && typeof host.getBoundingClientRect === "function" ? host.getBoundingClientRect() : null;
		const composerRect = comp && typeof comp.getBoundingClientRect === "function" ? comp.getBoundingClientRect() : null;
		return resolveCitationPopoverRect({
			sourceRects,
			transcriptRect,
			chipRect,
			composerRect,
			viewport: {
				width: typeof window !== "undefined" ? window.innerWidth : 1024,
				height: typeof window !== "undefined" ? window.innerHeight : 768,
			},
		});
	};

	return (
		<MenuShell testid="citation-comment-popover" anchorRef={anchorRef} getAnchorRect={getAnchorRect} preferredSide="down" align="right" menuClass="w-80 max-w-[calc(100vw-1rem)] rounded-xl border bg-popover p-2 text-sm shadow-xl"
			onClose={(reason) => dismissRef.current(reason === "escape" ? "escape" : "outside")}>
			<div ref={rootRef} role="dialog" aria-label={citation.comment ? "Edit citation comment" : "Add citation comment"}>
				<CitationCommentEditor
					initial={citation.comment}
					onDraftChange={(draft) => { draftRef.current = draft; }}
					onSave={save}
					onCancel={cancel}
				/>
			</div>
		</MenuShell>
	);
}
