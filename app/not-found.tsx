import type { Metadata } from "next";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { GlyphMark } from "@/components/ui/glyph-mark";

export const metadata: Metadata = {
	title: "Page not found — UPsolve Learn",
	description: "The page you are looking for could not be found.",
};

/**
 * Branded 404 page for unmatched routes and `notFound()` calls.
 * Kept intentionally generic so protected surfaces that call `notFound()`
 * stay indistinguishable from missing paths.
 */
export default function NotFound() {
	return (
		<main className="flex min-h-dvh items-center justify-center bg-background px-6 py-12">
			<div className="panel-enter flex w-full max-w-md flex-col gap-4 border border-border border-t-2 border-t-[var(--lh-accent)] bg-well p-8 shadow-[var(--shadow-lift)]">
				<div className="flex items-center gap-2.5">
					<GlyphMark kind="check" className="size-7 text-[var(--lh-accent)]" />
					<span className="font-ui text-xs font-semibold uppercase tracking-[0.12em] text-[var(--lh-accent)]">
						UPsolve // 404
					</span>
				</div>
				<h1 className="font-title text-3xl uppercase tracking-tight text-foreground">
					Page not found
				</h1>
				<p className="font-prose text-sm text-muted-foreground">
					The page you requested does not exist or may have moved.
				</p>
				<Button asChild size="lg" className="mt-1 w-full">
					<Link href="/">Back to app</Link>
				</Button>
			</div>
		</main>
	);
}
