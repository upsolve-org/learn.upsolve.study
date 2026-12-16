"use client";

import {
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type ReactElement,
	type ReactNode,
} from "react";
import {
	DownloadIcon,
	ExternalLinkIcon,
	FileIcon,
	FileTextIcon,
	Loader2Icon,
	SearchIcon,
	Trash2Icon,
	XIcon,
} from "lucide-react";
import { HostDialog } from "@/components/host-dialog";
import { Input } from "@/components/ui/input";

export interface UploadedFileItem {
	id: string;
	filename: string;
	virtualPath: string;
	url: string;
	kind: "pdf" | "text";
	sizeBytes: number;
	uploadedAt: string;
}

const EMPTY_STATE_COPY =
	"No uploaded files yet. Attach a PDF, Markdown, or text file in any session.";

/** Format a byte count into compact human-readable B / KB / MB text. */
export function formatFileSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const kb = bytes / 1024;
	if (kb < 1024) {
		const rounded = kb < 10 ? kb.toFixed(1).replace(/\.0$/, "") : String(Math.round(kb));
		return `${rounded} KB`;
	}
	const mb = kb / 1024;
	const rounded = mb < 100 ? mb.toFixed(1).replace(/\.0$/, "") : String(Math.round(mb));
	return `${rounded} MB`;
}

/** Format an ISO upload timestamp as unambiguous YYYY-MM-DD (matching sidebar). */
export function formatUploadDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	const yyyy = date.getFullYear();
	const mm = String(date.getMonth() + 1).padStart(2, "0");
	const dd = String(date.getDate()).padStart(2, "0");
	return `${yyyy}-${mm}-${dd}`;
}

function safeAttachmentUrl(url: string): string {
	return url.startsWith("/api/attachments/") ? url : "#";
}

function isUploadedFileItem(value: unknown): value is UploadedFileItem {
	if (!value || typeof value !== "object") return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.id === "string"
		&& typeof item.filename === "string"
		&& typeof item.virtualPath === "string"
		&& typeof item.url === "string"
		&& (item.kind === "pdf" || item.kind === "text")
		&& typeof item.sizeBytes === "number"
		&& typeof item.uploadedAt === "string"
	);
}

/**
 * Owner-scoped "Files" library dialog — lets learners browse, search, open,
 * download, and delete all uploaded PDFs and notes across every session.
 */
export function UploadedFilesDialog({
	open,
	onClose,
}: {
	open: boolean;
	onClose: () => void;
}) {
	const [files, setFiles] = useState<UploadedFileItem[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [confirmingId, setConfirmingId] = useState<string | null>(null);
	const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
	const [deleteError, setDeleteError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const openRef = useRef(open);
	openRef.current = open;
	const fetchSeqRef = useRef(0);
	const deletingIdsRef = useRef(new Set<string>());

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const loadFiles = useCallback(async () => {
		const seq = ++fetchSeqRef.current;
		setLoading(true);
		setLoadError(null);
		try {
			const res = await fetch("/api/attachments/list", { cache: "no-store" });
			const body = (await res.json().catch(() => ({}))) as {
				files?: unknown;
				error?: unknown;
			};
			if (!mountedRef.current || !openRef.current || fetchSeqRef.current !== seq) return;
			if (!res.ok) {
				const message =
					typeof body.error === "string" && body.error.trim()
						? body.error
						: `Couldn’t load uploaded files (${res.status}).`;
				setLoadError(message);
				setLoading(false);
				return;
			}
			if (!Array.isArray(body.files)) {
				setLoadError("Received an invalid file list from the server.");
				setLoading(false);
				return;
			}
			setFiles(body.files.filter(isUploadedFileItem));
			setLoading(false);
		} catch {
			if (!mountedRef.current || !openRef.current || fetchSeqRef.current !== seq) return;
			setLoadError("Couldn’t load uploaded files — check your connection and try again.");
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		if (!open) {
			fetchSeqRef.current++;
			deletingIdsRef.current.clear();
			return;
		}
		setFiles(null);
		setQuery("");
		setConfirmingId(null);
		setDeletingIds(new Set());
		setDeleteError(null);
		void loadFiles();
	}, [open, loadFiles]);

	const handleDelete = useCallback(async (file: UploadedFileItem) => {
		if (deletingIdsRef.current.has(file.id)) return;
		deletingIdsRef.current.add(file.id);
		setDeletingIds(new Set(deletingIdsRef.current));
		setDeleteError(null);

		try {
			const res = await fetch(`/api/attachments/${encodeURIComponent(file.id)}`, {
				method: "DELETE",
			});
			const body = (await res.json().catch(() => ({}))) as {
				deleted?: unknown;
				error?: unknown;
			};
			if (!mountedRef.current || !openRef.current) return;
			if (!res.ok) {
				const message =
					typeof body.error === "string" && body.error.trim()
						? body.error
						: `Couldn’t delete "${file.filename}" (${res.status}).`;
				setDeleteError(message);
				setConfirmingId((prev) => (prev === file.id ? null : prev));
				return;
			}
			setFiles((prev) => (prev ? prev.filter((item) => item.id !== file.id) : prev));
			setConfirmingId((prev) => (prev === file.id ? null : prev));
		} catch {
			if (!mountedRef.current || !openRef.current) return;
			setDeleteError(`Couldn’t delete "${file.filename}" — network error. Try again.`);
			setConfirmingId((prev) => (prev === file.id ? null : prev));
		} finally {
			deletingIdsRef.current.delete(file.id);
			if (mountedRef.current && openRef.current) {
				setDeletingIds(new Set(deletingIdsRef.current));
			}
		}
	}, []);

	if (!open) return null;

	return (
		<UploadedFilesDialogBody
			files={files}
			loading={loading}
			loadError={loadError}
			query={query}
			confirmingId={confirmingId}
			deletingIds={deletingIds}
			deleteError={deleteError}
			onQueryChange={setQuery}
			onRetry={() => void loadFiles()}
			onRequestDelete={(id) => {
				setDeleteError(null);
				setConfirmingId(id);
			}}
			onCancelDelete={() => setConfirmingId(null)}
			onConfirmDelete={(file) => void handleDelete(file)}
			onDismissDeleteError={() => setDeleteError(null)}
			onClose={onClose}
			renderFrame={(frame) => (
				<HostDialog
					open
					frame={frame}
					onClose={() => {
						onClose();
						return "closed";
					}}
					backdropProps={{
						className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80 p-2 sm:p-4",
						"data-testid": "uploaded-files-backdrop",
					}}
				>
					{frame.props.children}
				</HostDialog>
			)}
		/>
	);
}

/** Pure presentation body — exported so SSR & unit tests can inspect layout directly. */
export function UploadedFilesDialogBody({
	files,
	loading,
	loadError,
	query,
	confirmingId,
	deletingIds,
	deleteError,
	onQueryChange,
	onRetry,
	onRequestDelete,
	onCancelDelete,
	onConfirmDelete,
	onDismissDeleteError,
	onClose,
	renderFrame,
}: {
	files: readonly UploadedFileItem[] | null;
	loading: boolean;
	loadError: string | null;
	query: string;
	confirmingId: string | null;
	deletingIds: ReadonlySet<string>;
	deleteError: string | null;
	onQueryChange: (next: string) => void;
	onRetry: () => void;
	onRequestDelete: (id: string) => void;
	onCancelDelete: () => void;
	onConfirmDelete: (file: UploadedFileItem) => void;
	onDismissDeleteError: () => void;
	onClose: () => void;
	renderFrame?: (frame: ReactElement<{ children: ReactNode }>) => ReactNode;
}) {
	const titleId = useId();
	const trimmedQuery = query.trim().toLowerCase();
	const filtered = useMemo(() => {
		if (!files) return [];
		if (!trimmedQuery) return files;
		return files.filter((file) => file.filename.toLowerCase().includes(trimmedQuery));
	}, [files, trimmedQuery]);

	const totalCount = files?.length ?? 0;

	const frame = (
		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby={titleId}
			data-testid="uploaded-files-dialog"
			onClick={(e) => e.stopPropagation()}
			className="flex w-full max-w-[95vw] sm:max-w-2xl max-h-[85dvh] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl"
		>
			<div className="flex items-start justify-between gap-3 border-b border-border/70 px-4 py-3.5 sm:px-5">
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						<h2 id={titleId} className="text-sm font-semibold text-foreground">
							Uploaded files
						</h2>
						{files !== null && (
							<span
								data-testid="uploaded-files-count"
								className="rounded-full bg-accent px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground"
							>
								{totalCount}
							</span>
						)}
					</div>
					<p className="mt-0.5 text-xs text-muted-foreground">
						PDFs, Markdown, and notes uploaded across your sessions.
					</p>
				</div>
				<button
					type="button"
					aria-label="Close uploaded files"
					data-testid="uploaded-files-close"
					onClick={onClose}
					className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
				>
					<XIcon className="size-4" aria-hidden="true" />
				</button>
			</div>

			{totalCount > 0 && (
				<div className="border-b border-border/60 px-4 py-2.5 sm:px-5">
					<div className="relative">
						<SearchIcon
							className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground/70"
							aria-hidden="true"
						/>
						<Input
							type="search"
							value={query}
							onChange={(e) => onQueryChange(e.target.value)}
							placeholder="Filter files..."
							aria-label="Filter files"
							data-testid="uploaded-files-filter"
							className="h-8 rounded-md border-border bg-background pl-8 pr-8 text-xs placeholder:text-muted-foreground/60 focus-visible:ring-1 focus-visible:ring-ring"
						/>
						{query !== "" && (
							<button
								type="button"
								aria-label="Clear file filter"
								data-testid="uploaded-files-filter-clear"
								onClick={() => onQueryChange("")}
								className="absolute right-2 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded-xs text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
							>
								<XIcon className="size-3" aria-hidden="true" />
							</button>
						)}
					</div>
				</div>
			)}

			{deleteError && (
				<div
					role="alert"
					data-testid="uploaded-files-delete-error"
					className="mx-4 mt-3 flex items-start justify-between gap-2 rounded-sm border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-foreground sm:mx-5"
				>
					<span className="min-w-0 flex-1 break-words">{deleteError}</span>
					<button
						type="button"
						aria-label="Dismiss delete error"
						onClick={onDismissDeleteError}
						className="shrink-0 text-muted-foreground hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
					>
						<XIcon className="size-3.5" aria-hidden="true" />
					</button>
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 sm:px-5">
				{loading && files === null ? (
					<div
						data-testid="uploaded-files-loading"
						className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground"
					>
						<Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
						<span>Loading uploaded files…</span>
					</div>
				) : loadError ? (
					<div
						role="alert"
						data-testid="uploaded-files-error"
						className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-3 text-xs text-foreground"
					>
						<span className="min-w-0 flex-1 break-words">{loadError}</span>
						<button
							type="button"
							data-testid="uploaded-files-retry"
							onClick={onRetry}
							className="shrink-0 rounded-sm border border-border bg-background px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring"
						>
							Retry
						</button>
					</div>
				) : totalCount === 0 ? (
					<div
						data-testid="uploaded-files-empty"
						className="py-10 text-center text-xs text-muted-foreground"
					>
						{EMPTY_STATE_COPY}
					</div>
				) : filtered.length === 0 ? (
					<div
						data-testid="uploaded-files-no-matches"
						className="py-10 text-center text-xs text-muted-foreground"
					>
						No files match “{query.trim()}”.
					</div>
				) : (
					<ul data-testid="uploaded-files-list" className="divide-y divide-border/60">
						{filtered.map((file) => {
							const isConfirming = confirmingId === file.id;
							const isDeleting = deletingIds.has(file.id);
							const href = safeAttachmentUrl(file.url);
							const uploadDate = formatUploadDate(file.uploadedAt);

							return (
								<li
									key={file.id}
									data-testid="uploaded-file-row"
									data-file-id={file.id}
									className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
								>
									<div className="flex min-w-0 flex-1 items-center gap-2.5">
										{file.kind === "pdf" ? (
											<FileTextIcon
												className="size-4 shrink-0 text-error"
												aria-hidden="true"
											/>
										) : (
											<FileIcon
												className="size-4 shrink-0 text-muted-foreground"
												aria-hidden="true"
											/>
										)}
										<div className="min-w-0 flex-1">
											<span
												title={file.filename}
												data-testid="uploaded-file-name"
												className="block truncate text-sm text-foreground"
											>
												{file.filename}
											</span>
											<div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
												<span data-testid="uploaded-file-size" className="font-mono tabular-nums">
													{formatFileSize(file.sizeBytes)}
												</span>
												{uploadDate && (
													<>
														<span aria-hidden="true">·</span>
														<time
															dateTime={file.uploadedAt}
															title={file.uploadedAt}
															data-testid="uploaded-file-date"
															className="font-mono tabular-nums"
														>
															{uploadDate}
														</time>
													</>
												)}
											</div>
										</div>
									</div>

									<div className="flex shrink-0 flex-wrap items-center gap-1.5">
										<a
											href={href}
											target="_blank"
											rel="noopener noreferrer"
											data-testid="uploaded-file-open"
											aria-label={`Open ${file.filename}`}
											className="inline-flex items-center gap-1 rounded-sm border border-border/70 px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
										>
											<ExternalLinkIcon className="size-3" aria-hidden="true" />
											<span>Open</span>
										</a>
										<a
											href={href}
											download={file.filename}
											data-testid="uploaded-file-download"
											aria-label={`Download ${file.filename}`}
											className="inline-flex items-center gap-1 rounded-sm border border-border/70 px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
										>
											<DownloadIcon className="size-3" aria-hidden="true" />
											<span>Download</span>
										</a>

										{isConfirming ? (
											<div className="flex items-center gap-1">
												<button
													type="button"
													data-testid="uploaded-file-delete-cancel"
													disabled={isDeleting}
													onClick={onCancelDelete}
													className="rounded-sm px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
												>
													Cancel
												</button>
												<button
													type="button"
													data-testid="uploaded-file-delete-confirm"
													disabled={isDeleting}
													onClick={() => onConfirmDelete(file)}
													className="rounded-sm border border-destructive/50 bg-destructive/10 px-2 py-1 text-xs text-destructive transition-colors hover:bg-destructive/20 focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
												>
													{isDeleting ? "Deleting…" : "Confirm"}
												</button>
											</div>
										) : (
											<button
												type="button"
												data-testid="uploaded-file-delete"
												aria-label={`Delete ${file.filename}`}
												disabled={isDeleting}
												onClick={() => onRequestDelete(file.id)}
												className="inline-flex items-center gap-1 rounded-sm border border-transparent px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
											>
												<Trash2Icon className="size-3" aria-hidden="true" />
												<span>Delete</span>
											</button>
										)}
									</div>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);

	return renderFrame ? renderFrame(frame) : frame;
}
