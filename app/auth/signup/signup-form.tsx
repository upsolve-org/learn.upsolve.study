"use client";

import { useActionState, useId } from "react";
import Link from "next/link";
import { GlyphMark } from "@/components/ui/glyph-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requestAccountAction, type SignupState } from "./actions";

/**
 * Request-an-account form. No password field: the account does not exist yet.
 * The operator mails credentials after review, so the copy has to set that
 * expectation plainly rather than imply immediate access.
 */
export function SignupForm({ error }: { error?: string } = {}) {
	const errorId = useId();
	const [state, action, pending] = useActionState<SignupState, FormData>(requestAccountAction, {});
	const errorMessage = state.error ?? error;

	if (state.outcome) {
		return (
			<div className="flex min-h-dvh items-center justify-center bg-background px-4 py-8 sm:px-6 sm:py-12">
				<div className="panel-enter flex w-full max-w-md flex-col gap-4 border border-border border-t-2 border-t-[var(--lh-accent)] bg-well p-6 shadow-[var(--shadow-lift)] sm:p-8">
					<div className="flex items-center gap-2.5">
						<GlyphMark kind="check" className="size-7 text-[var(--lh-accent)]" />
						<span className="font-ui text-xs font-semibold uppercase tracking-[0.12em] text-[var(--lh-accent)]">
							UPsolve // Learn
						</span>
					</div>
					<h1 className="font-title text-2xl uppercase tracking-tight text-foreground sm:text-3xl">Request received</h1>
					<p role="status" className="font-prose text-sm text-muted-foreground">
						{state.outcome === "already-admitted"
							? "That address already has access. Sign in and you are in."
							: state.outcome === "already-pending"
								? "That address is already waiting for review. Nothing more to do."
								: "We will review it and email your sign-in details once it is approved."}
					</p>
					<Button asChild size="lg" className="mt-1 w-full">
						<Link href="/auth/login">Go to sign in</Link>
					</Button>
				</div>
			</div>
		);
	}

	return (
		<div className="flex min-h-dvh items-center justify-center bg-background px-4 py-8 sm:px-6 sm:py-12">
			<div className="panel-enter flex w-full max-w-md flex-col gap-6 border border-border border-t-2 border-t-[var(--lh-accent)] bg-well p-6 shadow-[var(--shadow-lift)] sm:p-8">
				<div className="flex flex-col items-start gap-3">
					<div className="flex items-center gap-2.5">
						<GlyphMark kind="check" className="size-7 text-[var(--lh-accent)]" />
						<span className="font-ui text-xs font-semibold uppercase tracking-[0.12em] text-[var(--lh-accent)]">
							UPsolve // Learn
						</span>
					</div>
					<div>
						<h1 className="font-title text-2xl uppercase tracking-tight text-foreground sm:text-3xl">
							Request an account
						</h1>
						<p className="mt-1 font-prose text-sm text-muted-foreground">
							UPsolve Learn is invitation-only. Leave your email and we will send your sign-in details.
						</p>
					</div>
				</div>

				<form action={action} aria-busy={pending || undefined} className="flex flex-col gap-4">
					<label className="flex flex-col gap-1.5">
						<span className="font-ui text-xs uppercase tracking-[0.09em] text-muted-foreground">Email</span>
						<Input
							name="email"
							type="email"
							inputMode="email"
							autoComplete="email"
							autoCapitalize="none"
							autoCorrect="off"
							spellCheck={false}
							required
							autoFocus
							aria-invalid={errorMessage ? true : undefined}
							aria-describedby={errorMessage ? errorId : undefined}
							className="h-10"
						/>
					</label>
					{errorMessage ? (
						<p
							id={errorId}
							role="alert"
							className="border-l-2 border-destructive bg-destructive/10 px-3 py-2 text-xs text-destructive"
						>
							{errorMessage}
						</p>
					) : null}
					<Button type="submit" size="lg" disabled={pending} aria-busy={pending || undefined} className="mt-1 w-full">
						{pending ? "Sending..." : "Request access"}
					</Button>
				</form>

				<p className="border-t border-border pt-4 font-prose text-sm text-muted-foreground">
					Already have an account?{" "}
					<Link
						href="/auth/login"
						className="inline-block py-0.5 font-ui text-xs uppercase tracking-[0.08em] text-[var(--lh-accent)] underline underline-offset-4 hover:text-foreground"
					>
						Sign in
					</Link>
				</p>
			</div>
		</div>
	);
}