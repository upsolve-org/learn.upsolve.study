"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { GlyphMark } from "@/components/ui/glyph-mark";

function readDigest(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("digest" in error)) return undefined;
	const { digest } = error as { digest?: unknown };
	return typeof digest === "string" && digest.length > 0 ? digest : undefined;
}

/**
 * Root App Router error boundary.
 * Renders a concise UPsolve Learn recovery card without exposing raw stack
 * traces or internal error messages to the learner.
 */
export default function AppError({
	error,
	reset,
	retry,
}: {
	error: (Error & { digest?: string }) | unknown;
	reset: () => void;
	retry?: () => void;
}) {
	useEffect(() => {
		console.error(error);
	}, [error]);

	const digest = readDigest(error);

	return (
		<main className="flex min-h-dvh items-center justify-center bg-background px-6 py-12">
			<div
				role="alert"
				className="panel-enter flex w-full max-w-md flex-col gap-4 border border-border border-t-2 border-t-destructive bg-well p-8 shadow-[var(--shadow-lift)]"
			>
				<div className="flex items-center gap-2.5">
					<GlyphMark kind="x" className="size-7 text-destructive" />
					<span className="font-ui text-xs font-semibold uppercase tracking-[0.12em] text-destructive">
						UPsolve // Error
					</span>
				</div>
				<h1 className="font-title text-3xl uppercase tracking-tight text-foreground">
					Something went wrong
				</h1>
				<p className="font-prose text-sm text-muted-foreground">
					An unexpected error interrupted this page. Try again, or return to the app to continue.
				</p>
				{digest ? (
					<p className="border-l-2 border-border bg-card px-3 py-2 font-ui text-xs text-muted-foreground">
						Reference: <span className="select-all text-foreground">{digest}</span>
					</p>
				) : null}
				<div className="mt-1 flex flex-col gap-2.5">
					<Button type="button" size="lg" className="w-full" onClick={() => (retry ?? reset)()}>
						Try again
					</Button>
					<Button asChild variant="outline" size="lg" className="w-full">
						<Link href="/">Back to app</Link>
					</Button>
				</div>
			</div>
		</main>
	);
}
