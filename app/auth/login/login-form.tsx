"use client";

import { useActionState, useId } from "react";
import Link from "next/link";
import { GlyphMark } from "@/components/ui/glyph-mark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { signInAction, type LoginState } from "./actions";

/**
 * Email + password sign-in. Shown in place of the app shell: no owner, no
 * sidebar, no session-scoped provider.
 *
 * The Google button is server-rendered from GoTrue's own settings (the page
 * passes `google`), so it appears the moment credentials are configured and
 * never as a dead control.
 */
export function LoginForm({ next, error, google }: { next: string; error?: string; google: boolean }) {
	const errorId = useId();
	const [state, action, pending] = useActionState<LoginState, FormData>(signInAction, {});
	const errorMessage = state.error ?? error;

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
						<h1 className="font-title text-2xl uppercase tracking-tight text-foreground sm:text-3xl">Sign in</h1>
						<p className="mt-1 font-prose text-sm text-muted-foreground">UPsolve Learn is invitation-only.</p>
					</div>
				</div>

				<form action={action} aria-busy={pending || undefined} className="flex flex-col gap-4">
					<input type="hidden" name="next" value={next} />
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
					<label className="flex flex-col gap-1.5">
						<span className="font-ui text-xs uppercase tracking-[0.09em] text-muted-foreground">Password</span>
						<Input
							name="password"
							type="password"
							autoComplete="current-password"
							required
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
						{pending ? "Signing in..." : "Sign in"}
					</Button>
				</form>

				{google ? (
					<>
						<div className="flex items-center gap-3 font-ui text-xs uppercase tracking-[0.1em] text-muted-foreground">
							<span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
						</div>
						<form action="/auth/login" method="post" className="contents">
							<input type="hidden" name="next" value={next} />
							<input type="hidden" name="intent" value="google" />
							<Button type="submit" variant="outline" size="lg" disabled={pending} className="w-full">
								Continue with Google
							</Button>
						</form>
					</>
				) : null}

				<p className="border-t border-border pt-4 font-prose text-sm text-muted-foreground">
					No account yet?{" "}
					<Link
						href="/auth/signup"
						className="inline-block py-0.5 font-ui text-xs uppercase tracking-[0.08em] text-[var(--lh-accent)] underline underline-offset-4 hover:text-foreground"
					>
						Request one
					</Link>
				</p>
			</div>
		</div>
	);
}