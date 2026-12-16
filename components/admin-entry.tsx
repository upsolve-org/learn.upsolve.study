"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ShieldIcon } from "lucide-react";
import { Hint } from "@/components/ui/hint";

interface AdminStatusResponse {
	operator?: boolean;
	pendingCount?: number;
}

/**
 * Operator-only sidebar entry to /admin.
 *
 * The sidebar is a client component with no server props, so the operator check
 * is one fetch. It renders nothing until confirmed, which keeps the row out of
 * every learner's sidebar without a hydration mismatch.
 */
export function AdminEntry() {
	const [status, setStatus] = useState<{ operator: boolean; pendingCount: number }>({
		operator: false,
		pendingCount: 0,
	});
	useEffect(() => {
		let live = true;
		void fetch("/api/admin/status", { cache: "no-store" })
			.then((res) => (res.ok ? res.json() : null))
			.then((body: AdminStatusResponse | null) => {
				if (!live) return;
				const operator = body?.operator === true;
				const pendingCount =
					operator && typeof body?.pendingCount === "number" && Number.isFinite(body.pendingCount) && body.pendingCount > 0
						? Math.floor(body.pendingCount)
						: 0;
				setStatus({ operator, pendingCount });
			})
			.catch(() => {
				if (live) setStatus({ operator: false, pendingCount: 0 });
			});
		return () => {
			live = false;
		};
	}, []);
	if (!status.operator) return null;
	return (
		<Hint label="Admin console" side="right">
			<Link
				href="/admin"
				data-testid="admin-entry"
				className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-xs uppercase tracking-wider text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
			>
				<ShieldIcon className="size-3 shrink-0" aria-hidden="true" />
				<span>Admin</span>
				{status.pendingCount > 0 && (
					<span
						data-testid="admin-pending-badge"
						aria-label={`${status.pendingCount} pending account ${status.pendingCount === 1 ? "request" : "requests"}`}
						className="ml-auto rounded-full bg-foreground/10 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-foreground"
					>
						{status.pendingCount}
					</span>
				)}
			</Link>
		</Hint>
	);
}