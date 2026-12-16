"use client";

import { useMemo, useRef, useState } from "react";
import { DownloadIcon, SearchIcon } from "lucide-react";
import { formatAdminStatsCsv, formatCompactNumber, type AdminUserStatsRow } from "@/src/core";

type SortKey = "email" | "sessions" | "total" | "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "lastActiveAt";
type SortDir = "asc" | "desc";

const COLUMNS: readonly { key: SortKey; label: string; align: "left" | "right" }[] = [
	{ key: "email", label: "User", align: "left" },
	{ key: "sessions", label: "Sessions", align: "right" },
	{ key: "total", label: "Total", align: "right" },
	{ key: "input", label: "Input", align: "right" },
	{ key: "output", label: "Output", align: "right" },
	{ key: "cacheRead", label: "Cache read", align: "right" },
	{ key: "cacheWrite", label: "Cache write", align: "right" },
	{ key: "reasoning", label: "Reasoning", align: "right" },
	{ key: "lastActiveAt", label: "Last active", align: "right" },
];

function sortValue(row: AdminUserStatsRow, key: SortKey): number | string {
	switch (key) {
		case "email":
			return row.email;
		case "sessions":
			return row.sessions;
		case "total":
			return row.tokens.total;
		case "input":
			return row.tokens.input;
		case "output":
			return row.tokens.output;
		case "cacheRead":
			return row.tokens.cacheRead;
		case "cacheWrite":
			return row.tokens.cacheWrite;
		case "reasoning":
			return row.tokens.reasoning;
		case "lastActiveAt":
			return row.lastActiveAt ? Date.parse(row.lastActiveAt) : -1;
	}
}

function formatLastActive(iso: string | null): string {
	if (!iso) return "—";
	return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function hasZeroActivity(row: AdminUserStatsRow): boolean {
	return (
		row.sessions === 0 &&
		row.tokens.total === 0 &&
		row.tokens.input === 0 &&
		row.tokens.output === 0 &&
		row.tokens.cacheRead === 0 &&
		row.tokens.cacheWrite === 0 &&
		row.tokens.reasoning === 0
	);
}

const CSV_FILENAME = "upsolve-admin-stats.csv";

export function AdminStatsTable({ users }: { users: AdminUserStatsRow[] }) {
	const [sortKey, setSortKey] = useState<SortKey>("total");
	const [sortDir, setSortDir] = useState<SortDir>("desc");
	const [query, setQuery] = useState("");
	const [activeOnly, setActiveOnly] = useState(false);
	const searchInputRef = useRef<HTMLInputElement | null>(null);

	const normalizedQuery = query.trim().toLowerCase();
	const isFiltered = normalizedQuery.length > 0 || activeOnly;

	const filteredAndSorted = useMemo(() => {
		const filtered = users.filter((row) => {
			if (activeOnly && row.sessions === 0 && row.tokens.total === 0) return false;
			if (normalizedQuery && !row.email.toLowerCase().includes(normalizedQuery)) return false;
			return true;
		});
		filtered.sort((a, b) => {
			const av = sortValue(a, sortKey);
			const bv = sortValue(b, sortKey);
			let cmp: number;
			if (typeof av === "string" && typeof bv === "string") {
				cmp = av.localeCompare(bv);
			} else {
				cmp = (av as number) - (bv as number);
			}
			if (cmp === 0) cmp = a.email.localeCompare(b.email);
			return sortDir === "asc" ? cmp : -cmp;
		});
		return filtered;
	}, [users, normalizedQuery, activeOnly, sortKey, sortDir]);

	const toggleSort = (key: SortKey) => {
		if (key === sortKey) {
			setSortDir((prev) => (prev === "desc" ? "asc" : "desc"));
		} else {
			setSortKey(key);
			setSortDir(key === "email" ? "asc" : "desc");
		}
	};

	const handleExportCsv = () => {
		const csv = formatAdminStatsCsv(filteredAndSorted);
		const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
		const url = URL.createObjectURL(blob);
		const link = document.createElement("a");
		link.href = url;
		link.download = CSV_FILENAME;
		link.setAttribute("download", CSV_FILENAME);
		document.body.append(link);
		try {
			link.click();
		} finally {
			link.remove();
			URL.revokeObjectURL(url);
		}
	};

	if (users.length === 0) {
		return <p className="text-muted-foreground text-sm">No users found yet.</p>;
	}

	return (
		<div className="flex min-w-0 flex-col gap-3">
			<div
				data-testid="admin-stats-toolbar"
				className="flex flex-wrap items-center justify-between gap-2"
			>
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
					<div className="relative flex w-full min-w-0 items-center sm:w-64 sm:flex-none">
						<SearchIcon
							className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"
							aria-hidden="true"
						/>
						<input
							ref={searchInputRef}
							type="text"
							value={query}
							onChange={(event) => setQuery(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Escape" && query.length > 0) {
									event.preventDefault();
									setQuery("");
								}
							}}
							placeholder="Filter by email..."
							aria-label="Filter users by email"
							autoComplete="off"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							data-testid="admin-stats-search"
							className="h-8 w-full min-w-0 rounded-md border border-border bg-card pl-8 pr-7 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring"
						/>
						{query.length > 0 ? (
							<button
								type="button"
								onClick={() => {
									setQuery("");
									searchInputRef.current?.focus?.();
								}}
								aria-label="Clear email filter"
								data-testid="admin-stats-search-clear"
								className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-sm leading-none text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
							>
								×
							</button>
						) : null}
					</div>
					<button
						type="button"
						aria-pressed={activeOnly}
						data-testid="admin-stats-active-only"
						onClick={() => setActiveOnly((prev) => !prev)}
						className={`inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border px-2.5 text-xs font-medium transition-colors ${
							activeOnly
								? "border-foreground bg-foreground text-background"
								: "border-border bg-card text-muted-foreground hover:text-foreground"
						}`}
					>
						Active only
					</button>
					{isFiltered ? (
						<span
							data-testid="admin-stats-match-count"
							aria-live="polite"
							className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
						>
							Showing {filteredAndSorted.length.toLocaleString("en-US")} of {users.length.toLocaleString("en-US")}
						</span>
					) : null}
				</div>
				<button
					type="button"
					onClick={handleExportCsv}
					disabled={filteredAndSorted.length === 0}
					data-testid="admin-stats-export-csv"
					className="inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50"
				>
					<DownloadIcon className="size-3.5" aria-hidden="true" />
					<span>Export CSV</span>
				</button>
			</div>

			<div className="overflow-x-auto rounded-lg border border-border">
				<table className="w-full border-collapse text-sm">
					<thead>
						<tr className="border-b border-border bg-card/50 text-xs uppercase tracking-wide text-muted-foreground">
							{COLUMNS.map((col) => {
								const active = sortKey === col.key;
								return (
									<th
										key={col.key}
										className={`px-2.5 py-2 font-medium whitespace-nowrap ${col.align === "right" ? "text-right" : "text-left"}`}
										aria-sort={active ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
									>
										<button
											type="button"
											onClick={() => toggleSort(col.key)}
											className={`inline-flex items-center gap-1 hover:text-foreground transition-colors ${active ? "text-foreground" : ""}`}
										>
											<span>{col.label}</span>
											{active ? <span aria-hidden="true">{sortDir === "asc" ? "↑" : "↓"}</span> : null}
										</button>
									</th>
								);
							})}
						</tr>
					</thead>
					<tbody className="divide-y divide-border">
						{filteredAndSorted.length === 0 ? (
							<tr>
								<td
									colSpan={COLUMNS.length}
									data-testid="admin-stats-empty-filter"
									className="px-2.5 py-6 text-center text-sm text-muted-foreground"
								>
									No matching users.
								</td>
							</tr>
						) : (
							filteredAndSorted.map((row) => {
								const invited = row.userId === null;
								const showDashes = invited && hasZeroActivity(row);
								return (
									<tr key={row.userId ?? row.email} className="hover:bg-card/40 transition-colors">
										<td className="px-2.5 py-2 max-w-[220px]" title={row.email}>
											<div className="flex items-center gap-1.5 min-w-0">
												<span className="truncate">{row.email}</span>
												{invited ? (
													<span
														data-testid="admin-user-invited-badge"
														className="shrink-0 rounded-full border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
													>
														invited
													</span>
												) : null}
											</div>
										</td>
										<td
											className={`px-2.5 py-2 text-right font-mono tabular-nums ${showDashes ? "text-muted-foreground" : ""}`}
											title={showDashes ? "Not signed in yet" : row.sessions.toLocaleString("en-US")}
										>
											{showDashes ? "—" : row.sessions.toLocaleString("en-US")}
										</td>
										<td
											className={`px-2.5 py-2 text-right font-mono tabular-nums ${showDashes ? "text-muted-foreground" : "font-medium"}`}
											title={showDashes ? "Not signed in yet" : row.tokens.total.toLocaleString("en-US")}
										>
											{showDashes ? "—" : formatCompactNumber(row.tokens.total)}
										</td>
										<td
											className="px-2.5 py-2 text-right font-mono tabular-nums text-muted-foreground"
											title={showDashes ? "Not signed in yet" : row.tokens.input.toLocaleString("en-US")}
										>
											{showDashes ? "—" : formatCompactNumber(row.tokens.input)}
										</td>
										<td
											className="px-2.5 py-2 text-right font-mono tabular-nums text-muted-foreground"
											title={showDashes ? "Not signed in yet" : row.tokens.output.toLocaleString("en-US")}
										>
											{showDashes ? "—" : formatCompactNumber(row.tokens.output)}
										</td>
										<td
											className="px-2.5 py-2 text-right font-mono tabular-nums text-muted-foreground"
											title={showDashes ? "Not signed in yet" : row.tokens.cacheRead.toLocaleString("en-US")}
										>
											{showDashes ? "—" : formatCompactNumber(row.tokens.cacheRead)}
										</td>
										<td
											className="px-2.5 py-2 text-right font-mono tabular-nums text-muted-foreground"
											title={showDashes ? "Not signed in yet" : row.tokens.cacheWrite.toLocaleString("en-US")}
										>
											{showDashes ? "—" : formatCompactNumber(row.tokens.cacheWrite)}
										</td>
										<td
											className="px-2.5 py-2 text-right font-mono tabular-nums text-muted-foreground"
											title={showDashes ? "Not signed in yet" : row.tokens.reasoning.toLocaleString("en-US")}
										>
											{showDashes ? "—" : formatCompactNumber(row.tokens.reasoning)}
										</td>
										<td className="px-2.5 py-2 text-right font-mono text-xs tabular-nums whitespace-nowrap text-muted-foreground">
											{formatLastActive(row.lastActiveAt)}
										</td>
									</tr>
								);
							})
						)}
					</tbody>
				</table>
			</div>
		</div>
	);
}
