"use client";

import { useEffect, useState } from "react";
import { DownloadIcon, ExternalLinkIcon, FileTextIcon, RefreshCwIcon, XIcon } from "lucide-react";
import type { UploadedAttachmentRef } from "@/src/core";

/** Rendered text preview cap (256 KB). Longer files preview their head and
 *  link out to the new tab for the rest — one giant <pre> janks the panel. */
export const MAX_PREVIEW_CHARS = 256 * 1024;

export interface FileViewerPanelProps {
	files: readonly UploadedAttachmentRef[];
	activePath: string;
	onSelect: (path: string) => void;
	onClose: () => void;
}

type PreviewState =
	| { key: string; status: "loading" }
	| { key: string; status: "error"; message: string }
	| { key: string; status: "text"; content: string }
	| { key: string; status: "pdf"; src: string };

async function readPreviewError(res: Response, contentType: string): Promise<string> {
	if (contentType.includes("application/json")) {
		const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
		if (typeof body.error === "string" && body.error.trim().length > 0) return body.error.trim();
		if (typeof body.message === "string" && body.message.trim().length > 0) return body.message.trim();
	} else if (!contentType.includes("text/html")) {
		const raw = (await res.text().catch(() => "")).trim();
		if (raw.startsWith("{")) {
			try {
				const body = JSON.parse(raw) as { error?: unknown; message?: unknown };
				if (typeof body.error === "string" && body.error.trim().length > 0) return body.error.trim();
				if (typeof body.message === "string" && body.message.trim().length > 0) return body.message.trim();
			} catch {
				// Fall through to status message.
			}
		}
	}
	if (res.status === 404) return "Attachment not found or expired.";
	if (res.status === 401 || res.status === 403) return "You don't have access to this file.";
	return `Could not load file (${res.status}).`;
}

export function FileViewerPanel({ files, activePath, onSelect, onClose }: FileViewerPanelProps) {
	const active = files.find((f) => f.path === activePath) ?? files[0] ?? null;
	const activeKind = active?.kind ?? null;
	const activeUrl = active?.url ?? null;
	const [retryNonce, setRetryNonce] = useState(0);
	const activeKey = activeKind && activeUrl ? `${activeKind}:${activeUrl}:${retryNonce}` : "";
	const [preview, setPreview] = useState<PreviewState>({ key: "", status: "loading" });

	useEffect(() => {
		if (!activeKind || !activeUrl) return;
		const controller = new AbortController();
		let objectUrl: string | null = null;
		const key = `${activeKind}:${activeUrl}:${retryNonce}`;
		setPreview({ key, status: "loading" });

		fetch(activeUrl, { signal: controller.signal, cache: "no-store" })
			.then(async (res) => {
				const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
				if (!res.ok) {
					throw new Error(await readPreviewError(res, contentType));
				}
				if (activeKind === "pdf") {
					if (contentType.includes("application/json")) {
						const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
						const msg =
							typeof body.error === "string" && body.error.trim().length > 0
								? body.error.trim()
								: typeof body.message === "string" && body.message.trim().length > 0
									? body.message.trim()
									: "Could not load PDF file.";
						throw new Error(msg);
					}
					if (contentType.includes("text/html")) {
						throw new Error("Could not load PDF preview. Please try again.");
					}
					const blob = await res.blob();
					if (controller.signal.aborted) return;
					if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
						try {
							const pdfBlob =
								blob.type === "application/pdf" ? blob : new Blob([blob], { type: "application/pdf" });
							objectUrl = URL.createObjectURL(pdfBlob);
						} catch {
							objectUrl = null;
						}
					}
					if (controller.signal.aborted) {
						if (objectUrl && typeof URL.revokeObjectURL === "function") {
							URL.revokeObjectURL(objectUrl);
							objectUrl = null;
						}
						return;
					}
					setPreview({ key, status: "pdf", src: objectUrl ?? activeUrl });
				} else {
					const content = await res.text();
					if (!controller.signal.aborted) {
						setPreview({ key, status: "text", content });
					}
				}
			})
			.catch((err) => {
				if (!controller.signal.aborted) {
					setPreview({
						key,
						status: "error",
						message: err instanceof Error && err.message ? err.message : "Could not load file.",
					});
				}
			});

		return () => {
			controller.abort();
			if (objectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
				URL.revokeObjectURL(objectUrl);
				objectUrl = null;
			}
		};
	}, [activeKind, activeUrl, retryNonce]);

	if (!active) return null;

	const loading = preview.key !== activeKey || preview.status === "loading";

	return (
		<aside
			aria-label="Uploaded file viewer"
			data-testid="file-viewer-panel"
			className="absolute inset-y-0 right-0 z-30 flex w-full min-w-0 flex-col overflow-hidden border-l border-border bg-background shadow-lg md:static md:z-auto md:w-[45%] md:min-w-[320px] md:max-w-[760px] md:shrink-0 md:shadow-none"
		>
			<header className="flex shrink-0 items-center gap-2 border-b border-border bg-card/40 px-3 py-2">
				<FileTextIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
				{files.length > 1 ? (
					<select
						aria-label="Select uploaded file"
						data-testid="file-viewer-select"
						value={active.path}
						onChange={(e) => onSelect(e.target.value)}
						className="min-w-0 flex-1 truncate rounded border border-border bg-background px-2 py-1 text-xs font-medium text-foreground outline-none focus:border-primary"
					>
						{files.map((file) => (
							<option key={file.path} value={file.path}>
								{file.filename}
							</option>
						))}
					</select>
				) : (
					<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={active.filename}>
						{active.filename}
					</span>
				)}
				<a
					href={active.url}
					download={active.filename}
					aria-label={`Download ${active.filename}`}
					title="Download file"
					data-testid="file-viewer-download"
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<DownloadIcon aria-hidden="true" className="size-3.5" />
				</a>
				<a
					href={active.url}
					target="_blank"
					rel="noopener noreferrer"
					aria-label="Open file in new tab"
					title="Open in new tab"
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<ExternalLinkIcon aria-hidden="true" className="size-3.5" />
				</a>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close file viewer"
					data-testid="file-viewer-close"
					className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<XIcon aria-hidden="true" className="size-3.5" />
				</button>
			</header>

			<div className="flex min-h-0 flex-1 flex-col">
				{loading ? (
					<p data-testid="file-viewer-loading" className="p-4 text-xs text-muted-foreground">
						Loading {active.filename}…
					</p>
				) : preview.status === "error" ? (
					<div
						role="alert"
						data-testid="file-viewer-error"
						className="flex flex-col items-start gap-3 p-4 text-xs"
					>
						<p className="text-destructive">{preview.message}</p>
						<button
							type="button"
							data-testid="file-viewer-retry"
							onClick={() => setRetryNonce((n) => n + 1)}
							className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent"
						>
							<RefreshCwIcon aria-hidden="true" className="size-3" />
							Retry
						</button>
					</div>
				) : preview.status === "pdf" ? (
					<iframe
						key={preview.src}
						src={preview.src}
						title={active.filename}
						data-testid="file-viewer-pdf"
						className="h-full w-full flex-1 border-0 bg-muted/20"
					/>
				) : (
					<>
						{preview.content.length > MAX_PREVIEW_CHARS && (
							<p
								data-testid="file-viewer-truncated"
								className="shrink-0 border-b border-border bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground"
							>
								Showing first 256 KB — open in new tab or download for the full file.
							</p>
						)}
						<pre
							data-testid="file-viewer-text"
							className="h-full min-w-0 flex-1 overflow-auto p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground [overflow-wrap:anywhere]"
						>
							{preview.content.slice(0, MAX_PREVIEW_CHARS)}
						</pre>
					</>
				)}
			</div>
		</aside>
	);
}
