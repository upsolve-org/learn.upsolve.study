"use client";

import { cloneElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Loader2Icon, PaperclipIcon, XIcon } from "lucide-react";
import { directoryReferencePath, parseComposerTokens, quoteFilePath } from "@/src/core";
import { Hint } from "@/components/ui/hint";
import { INSERT_FILE_PATHS_EVENT, INSERT_TEXT_EVENT } from "@/components/path-input";
import { readPathInput } from "@/components/path-input-dom";
import { BROWSER_NOTICE } from "@/components/file-path-drop-zone";
import { InteractionLayerOwner, useInteractionLayer, useInteractionLayers, useOptionalInteractionLayers } from "./interaction-layers";
import { INTERACTION_LAYER_Z_BASE } from "./host-dialog";
import { isInteractionScopeEligible } from "./plugin-input-focus";

export const MAX_WEB_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const MAX_WEB_REQUEST_BYTES = 25 * 1024 * 1024;
const WEB_ACCEPT = ".pdf,.md,.markdown,.txt,.csv,.tsv,.json,.tex,.rst,.org,.html,.xml,.yaml,.yml,.js,.ts,.tsx,.jsx,.py,.rs,.go,.java,.c,.cpp,.h,.hpp,.sh,.sql";

/** Client-side pre-flight check matching POST /api/attachments limits so empty
 *  or oversized selections fail immediately without a wasted multipart upload. */
export function validateWebAttachments(files: readonly File[]): string | null {
	const empty = files.find((file) => file.size === 0);
	if (empty) {
		return empty.name ? `"${empty.name}" is empty and cannot be attached.` : "Cannot attach an empty file.";
	}
	const oversized = files.find((file) => file.size > MAX_WEB_ATTACHMENT_BYTES);
	if (oversized) {
		return `"${oversized.name}" exceeds the 15 MB per-file limit.`;
	}
	if (files.reduce((sum, file) => sum + file.size, 0) > MAX_WEB_REQUEST_BYTES) {
		return "Selected files exceed the 25 MB total upload limit.";
	}
	return null;
}

interface UploadedAttachmentResponse {
	attachments?: Array<{
		kind: "pdf" | "text";
		id: string;
		filename: string;
		sizeBytes: number;
		virtualPath: string;
		inlineText?: string;
	}>;
	error?: string;
}

/** Picked files → the rooted paths an editor chips (issue #285), via the
 *  desktop bridge. Same validity rule as drops: a file without a usable
 *  path is skipped, never guessed. */
export function pathsForFiles(files: Iterable<File>, resolve: (file: File) => string): { paths: string[]; skipped: number } {
	const paths: string[] = [];
	let skipped = 0;
	for (const file of files) {
		try {
			const path = resolve(file);
			quoteFilePath(path);
			paths.push(path);
		} catch { skipped++; }
	}
	return { paths, skipped };
}

/** Center over the paperclip, but clear the whole visible composer, not just
 * its bottom-aligned button. Clamp horizontally and scroll above the dock. */
export function attachmentPopupPlacement(button: { left: number; right: number }, composer: { top: number }, popupWidth: number, viewport: { width: number; height: number }) {
	const edge = 8;
	const gap = 4;
	const maxWidth = Math.max(0, viewport.width - edge * 2);
	const width = Math.min(popupWidth, maxWidth);
	return {
		left: Math.max(edge, Math.min((button.left + button.right - width) / 2, viewport.width - edge - width)),
		bottom: viewport.height - composer.top + gap,
		maxWidth,
		maxHeight: Math.max(0, Math.min(viewport.height * 0.6, composer.top - gap - edge)),
	};
}

const noSubscribe = () => () => {};
/** The bridge is fixed for the window's life; the server render is always
 *  the browser case, so hydration never mismatches. */
function useDesktopPaths(): boolean {
	return useSyncExternalStore(noSubscribe, () => Boolean(window.lh?.getPathForFile), () => false);
}

/** The choice menu owns Escape with the same layer law as MenuShell, while
 * retaining its paperclip/composer-specific geometry. Mount separately so a
 * closed button remains safe in standalone/static renders. Notices are passive. */
function AttachmentPopup({ anchorRef, rootRef, open, close, children }: {
	anchorRef: RefObject<HTMLButtonElement | null>; rootRef: RefObject<HTMLDivElement | null>;
	open: boolean; close(): void; children: ReactElement<{ style?: CSSProperties }>;
}) {
	const controller = useInteractionLayers();
	const owner = controller.ownerOf(anchorRef.current);
	const layer = useInteractionLayer({ kind: "popup", enabled: open, rootRef, anchorRef, ownerId: owner?.id,
		onClose: reason => {
			close();
			if (reason === "escape" && controller.isPopupOrigin(anchorRef.current)) anchorRef.current?.focus();
			return "closed";
		},
	});
	const portal = controller.getPortalContainer(anchorRef.current, owner?.id);
	if (!portal) return null;
	return createPortal(<InteractionLayerOwner.Provider value={open ? layer.id : owner?.id ?? null}>
		{cloneElement(children, { style: { ...children.props.style, zIndex: INTERACTION_LAYER_Z_BASE + (open ? layer.order : owner?.order ?? 0) } })}
	</InteractionLayerOwner.Provider>, portal);
}

/**
 * The attach button (issue #285): the picker's twin of a file drop — files
 * stay where they are and only their quoted paths enter the draft, at the
 * caret of `editorRef` (a PathInput root). Any file type; the agent reads
 * what it can. Desktop only: a browser File has no local path, so there the
 * button explains instead (the drop zone's notice). The separate native
 * folder choice returns the directory itself, including an empty directory.
 * aria-disabled, not disabled, so the tooltip still shows.
 */
export function AttachFilesButton({ editorRef }: { editorRef: React.RefObject<HTMLDivElement | null> }) {
	const controller = useOptionalInteractionLayers();
	const pickerRef = useRef<HTMLInputElement>(null);
	const desktop = useDesktopPaths();
	const buttonRef = useRef<HTMLButtonElement>(null);
	const popupRef = useRef<HTMLDivElement>(null);
	const choosingFolder = useRef(false);
	const uploadingRef = useRef(false);
	const [open, setOpen] = useState(false);
	const [notice, setNotice] = useState("");
	const [uploading, setUploading] = useState(false);
	const [placement, setPlacement] = useState<ReturnType<typeof attachmentPopupPlacement> | null>(null);
	const positioned = placement !== null;
	// Like MenuShell, portal to body with viewport-capped, reanchored placement.
	// The production chat/new-session docks deliberately clip their children.
	// Keep notice focus passive; only the choice menu takes keyboard focus.
	useLayoutEffect(() => {
		if (!open && !notice) { setPlacement(null); return; }
		const button = buttonRef.current;
		const popup = popupRef.current;
		if (!button || !popup) return;
		const composer = button.closest<HTMLElement>("[data-attachment-composer]") ?? button;
		const place = () => {
			setPlacement(attachmentPopupPlacement(button.getBoundingClientRect(), composer.getBoundingClientRect(),
				popup.getBoundingClientRect().width, { width: window.innerWidth, height: window.innerHeight }));
		};
		place();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
		observer?.observe(composer);
		observer?.observe(popup);
		window.addEventListener("scroll", place, true);
		window.addEventListener("resize", place);
		return () => { observer?.disconnect(); window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
	}, [open, notice]);
	useEffect(() => { if (open && positioned && isInteractionScopeEligible(popupRef.current, controller)) popupRef.current?.querySelector<HTMLButtonElement>("button")?.focus(); }, [open, positioned, controller]);
	useEffect(() => {
		if (!open && !notice) return;
		const dismissOutside = (event: PointerEvent) => {
			if (isInteractionScopeEligible(popupRef.current, controller) && event.target instanceof Node && !popupRef.current?.contains(event.target) && !buttonRef.current?.contains(event.target)) {
				setOpen(false); setNotice("");
			}
		};
		document.addEventListener("pointerdown", dismissOutside);
		return () => document.removeEventListener("pointerdown", dismissOutside);
	}, [open, notice, controller]);
	const chooseFolder = async () => {
		if (choosingFolder.current) return;
		const editor = editorRef.current;
		const choose = window.lh?.chooseAttachmentFolder;
		setOpen(false);
		setNotice("");
		if (!choose) { setNotice(BROWSER_NOTICE); return; }
		choosingFolder.current = true;
		try {
			const chosen = await choose();
			if (chosen === null) return; // Native cancellation leaves the draft intact.
			const path = directoryReferencePath(chosen);
			if (editor?.isConnected && editor === editorRef.current) editor.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: [path] }));
		} catch { setNotice("Could not choose a folder. Try again."); }
		finally { choosingFolder.current = false; }
	};
	const uploadWebFiles = async (files: File[]) => {
		if (files.length === 0 || uploadingRef.current) return;
		const validationError = validateWebAttachments(files);
		if (validationError) {
			setNotice(validationError);
			return;
		}
		uploadingRef.current = true;
		setUploading(true);
		setNotice("");
		try {
			const form = new FormData();
			for (const file of files) form.append("files", file, file.name);
			const response = await fetch("/api/attachments", { method: "POST", body: form });
			const payload = (await response.json().catch(() => ({}))) as UploadedAttachmentResponse;
			if (!response.ok || !Array.isArray(payload.attachments) || payload.attachments.length === 0) {
				const fallback =
					response.status === 413
						? "Selected files exceed the 25 MB total upload limit."
						: "Could not upload file. Try again.";
				setNotice(payload.error || fallback);
				return;
			}
			const editor = editorRef.current;
			const existingPaths = new Set<string>();
			if (editor?.isConnected) {
				for (const token of parseComposerTokens(readPathInput(editor))) {
					if (token.kind === "path" && token.path.startsWith("/uploads/")) {
						existingPaths.add(token.path);
					}
				}
			}
			const chipPaths: string[] = [];
			const inlineBlocks: string[] = [];
			let skipped = 0;
			for (const item of payload.attachments) {
				if (item.inlineText !== undefined) {
					inlineBlocks.push(`\n[${item.filename}]\n${item.inlineText}\n`);
				} else if (item.virtualPath) {
					let valid = false;
					try {
						quoteFilePath(item.virtualPath);
						valid = true;
					} catch {
						valid = false;
					}
					if (!valid) {
						skipped++;
					} else if (!existingPaths.has(item.virtualPath)) {
						existingPaths.add(item.virtualPath);
						chipPaths.push(item.virtualPath);
					}
				} else {
					skipped++;
				}
			}
			if (chipPaths.length > 0 || inlineBlocks.length > 0) {
				if (!editor?.isConnected) {
					setNotice("File uploaded, but the message input is not available. Please attach it again.");
					return;
				}
				if (chipPaths.length > 0) {
					editor.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: chipPaths }));
				}
				if (inlineBlocks.length > 0) {
					editor.dispatchEvent(new CustomEvent(INSERT_TEXT_EVENT, { detail: inlineBlocks.join("") }));
				}
			}
			if (skipped > 0) {
				setNotice(
					chipPaths.length > 0 || inlineBlocks.length > 0
						? "Some uploaded files could not be attached to the draft."
						: "Could not attach uploaded file. Try again.",
				);
			}
		} catch {
			setNotice("Could not upload file. Check your connection and try again.");
		} finally {
			uploadingRef.current = false;
			setUploading(false);
		}
	};
	return (
		<div className="relative shrink-0"
			onBlur={(event) => { if (isInteractionScopeEligible(popupRef.current ?? buttonRef.current, controller) && !event.currentTarget.contains(event.relatedTarget) && !popupRef.current?.contains(event.relatedTarget)) setOpen(false); }}>
			<input
				ref={pickerRef}
				type="file"
				multiple
				accept={desktop ? undefined : WEB_ACCEPT}
				hidden
				data-testid="attach-files-input"
				onChange={(e) => {
					const picked = Array.from(e.currentTarget.files ?? []);
					e.currentTarget.value = ""; // allow re-picking the same file
					if (picked.length === 0) return;
					if (desktop) {
						setNotice("");
						const resolve = window.lh?.getPathForFile;
						const { paths } = resolve ? pathsForFiles(picked, resolve) : { paths: [] };
						if (paths.length > 0) editorRef.current?.dispatchEvent(new CustomEvent(INSERT_FILE_PATHS_EVENT, { detail: paths }));
					} else {
						void uploadWebFiles(picked);
					}
				}}
			/>
			<Hint label={desktop ? "Attach files or a folder" : "Attach PDF or text files (max 15 MB, kept 7 days)"}>
				<button
					ref={buttonRef}
					type="button"
					aria-label={uploading ? "Uploading files…" : "Attach files"}
					aria-disabled={uploading}
					aria-busy={uploading || undefined}
					aria-haspopup={desktop ? "menu" : undefined}
					aria-expanded={desktop ? open : undefined}
					data-testid="attach-files"
					onClick={() => {
						if (uploadingRef.current) return;
						setNotice("");
						if (desktop) setOpen(!open);
						else pickerRef.current?.click();
					}}
					className="flex size-10 shrink-0 items-center justify-center rounded-none text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-muted-foreground"
				>
					{uploading ? <Loader2Icon className="size-4 animate-spin" aria-hidden="true" /> : <PaperclipIcon className="size-4" aria-hidden="true" />}
				</button>
			</Hint>
			{(open || notice) && <AttachmentPopup anchorRef={buttonRef} rootRef={popupRef} open={open} close={() => setOpen(false)}><div ref={popupRef} role={open ? "menu" : "status"}
				aria-live={open ? undefined : "polite"}
				aria-label={open ? "Attach files or a folder" : undefined}
				data-testid="attachment-popup"
				style={{ position: "fixed", zIndex: 60, ...(placement ?? { left: 0, top: 0, visibility: "hidden" }), overflowY: "auto" }}
				className={open ? "w-max rounded-lg border bg-card p-1 shadow-lg" : "w-64 rounded-lg border bg-card p-2 text-xs text-muted-foreground shadow-lg"}
				onKeyDown={(event) => {
					if (!open) {
						if (event.key === "Escape") {
							event.preventDefault();
							setNotice("");
							buttonRef.current?.focus();
						}
						return;
					}
					const buttons = Array.from(popupRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);
					const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
					const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : event.key === "ArrowDown" ? (index + 1) % buttons.length : event.key === "ArrowUp" ? (index - 1 + buttons.length) % buttons.length : -1;
					if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); }
				}}>
				{open ? <>
					<button type="button" role="menuitem" className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent"
						onClick={() => { setOpen(false); pickerRef.current?.click(); }}>Files</button>
					<button type="button" role="menuitem" className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-accent"
						onClick={() => { void chooseFolder(); }}>Folder</button>
				</> : (
					<div className="flex items-start gap-2">
						<span className="min-w-0 flex-1 break-words">{notice}</span>
						<button
							type="button"
							aria-label="Dismiss attachment notice"
							data-testid="attachment-notice-dismiss"
							onClick={() => setNotice("")}
							className="-mr-0.5 -mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<XIcon className="size-3" aria-hidden />
						</button>
					</div>
				)}
			</div></AttachmentPopup>}
		</div>
	);
}
