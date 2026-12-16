import { createHash } from "node:crypto";
import { approveSignup, normalizeEmail } from "../core/hosted-admission.ts";
import { LOGIN_PATH } from "../core/auth-routes.ts";
import {
	issuedCredentials, provisionAccount as provisionCore, recordCredentialEmail,
	type AccountProvisioner, type CredentialEmailDelivery,
} from "../core/hosted-credentials.ts";
import { provisionDatabaseUser } from "./auth.ts";
import { readBoundedJson } from "./custom-provider-body.ts";

type Env = Record<string, string | undefined>;
const approvals = new Map<string, ReturnType<typeof completeApproval>>();
const APPROVAL_EMAIL_SUBJECT = "Your UPsolve Learn account is ready";
const APPROVAL_EMAIL_TIMEOUT_MS = 15_000;
const APPROVAL_RESPONSE_MAX_BYTES = 64 * 1024;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/** Escape special HTML characters so interpolated values cannot inject markup or attributes. */
export function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/** Build deterministic plain-text and HTML-escaped approval email bodies. */
export function buildApprovalEmailContent(input: {
	email: string;
	password: string;
	loginUrl: string;
}): { text: string; html: string } {
	const safeUrl = escapeHtml(input.loginUrl);
	const safeEmail = escapeHtml(input.email);
	const safePassword = escapeHtml(input.password);
	return {
		text: `Your UPsolve Learn account has been approved.\n\nSign in: ${input.loginUrl}\nEmail: ${input.email}\nPassword: ${input.password}\n\nUPsolve`,
		html: [
			"<p>Your UPsolve Learn account has been approved.</p>",
			`<p>Sign in: <a href="${safeUrl}">${safeUrl}</a><br>Email: ${safeEmail}<br>Password: <code>${safePassword}</code></p>`,
			"<p>UPsolve</p>",
		].join("\n"),
	};
}

/**
 * The server-side account write: Better Auth over PostgreSQL. The optional
 * provisioner is the test seam; production always uses the real database.
 */
export function provisionAccount(rawEmail: unknown, env: Env = process.env, provisioner?: AccountProvisioner) {
	const email = normalizeEmail(rawEmail);
	if (!email) return Promise.resolve({ ok: false as const, error: "Invalid email address." });
	return provisionCore(email, env, provisioner ?? ((addr, password) => provisionDatabaseUser(addr, password)));
}

/** Operator authorization is checked by the Server Actions before calling here. */
export async function approveAccount(rawEmail: unknown, env: Env = process.env, provisioner?: AccountProvisioner) {
	const email = normalizeEmail(rawEmail);
	if (!email) return { ok: false as const, error: "Invalid email address." };
	const existing = approvals.get(email);
	if (existing) return existing;
	const approval = completeApproval(email, env, provisioner).finally(() => approvals.delete(email));
	approvals.set(email, approval);
	return approval;
}

async function completeApproval(email: string, env: Env, provisioner?: AccountProvisioner) {
	approveSignup(email);
	// Repeated approval must not invalidate credentials already sent to the learner.
	if (!issuedCredentials().some(entry => entry.email === email)) {
		const provision = await provisionAccount(email, env, provisioner);
		if (!provision.ok) return provision;
	}
	return { ok: true as const, delivery: await sendApprovalEmail(email, env) };
}

/** Send only a stored credential. Retrying never creates an account or password. */
export async function sendApprovalEmail(rawEmail: unknown, env: Env = process.env): Promise<CredentialEmailDelivery> {
	const email = normalizeEmail(rawEmail);
	if (!email) return { status: "failed", error: "Invalid email address." };
	const credential = issuedCredentials().find(entry => entry.email === email);
	if (!credential) return { status: "failed", error: "No saved password is available to email." };
	if (credential.emailDelivery?.status === "accepted") return credential.emailDelivery;
	const fail = (error: string): CredentialEmailDelivery => {
		const delivery = { status: "failed" as const, error };
		recordCredentialEmail(credential, delivery);
		return delivery;
	};
	if (
		normalizeEmail(credential.email) !== email
		|| hasControlChar(credential.email)
		|| hasControlChar(credential.password)
	) {
		return fail("Stored account credentials are invalid and cannot be emailed.");
	}
	const rawKey = env.RESEND_API_KEY;
	const key = rawKey?.trim();
	if (!key) return fail("Approval email is not configured. Set RESEND_API_KEY on the server.");
	if (rawKey !== undefined && hasControlChar(rawKey)) {
		return fail("Approval email is not configured correctly. Check RESEND_API_KEY on the server.");
	}
	const rawFrom = env.RESEND_FROM;
	if (rawFrom !== undefined && hasControlChar(rawFrom)) {
		return fail("The sender address is not configured correctly. Check RESEND_FROM on the server.");
	}
	const from = rawFrom?.trim() || "UPsolve <noreply@upsolve.study>";
	if (hasControlChar(from) || hasControlChar(APPROVAL_EMAIL_SUBJECT)) {
		return fail("The sender address is not configured correctly. Check RESEND_FROM on the server.");
	}
	let loginUrl: string;
	try {
		if (env.APP_ORIGIN !== undefined && hasControlChar(env.APP_ORIGIN)) throw new Error("Invalid origin");
		const origin = new URL(env.APP_ORIGIN?.trim() || "https://learn.upsolve.study");
		if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash) {
			throw new Error("Invalid origin");
		}
		loginUrl = new URL(LOGIN_PATH, origin.origin).href;
	} catch {
		return fail("The sign-in URL is not configured correctly. Check APP_ORIGIN on the server.");
	}
	const content = buildApprovalEmailContent({
		email: credential.email,
		password: credential.password,
		loginUrl,
	});
	const body = JSON.stringify({
		from,
		to: [credential.email],
		subject: APPROVAL_EMAIL_SUBJECT,
		text: content.text,
		html: content.html,
	});
	// Resend deduplicates identical requests for 24 hours, including timeout retries.
	// Persisted acceptance prevents later retries too. Only a hash enters the header.
	const idempotencyKey = `approval/${createHash("sha256").update(credential.issuedAt).update(body).digest("hex")}`;
	const signal = AbortSignal.timeout(APPROVAL_EMAIL_TIMEOUT_MS);
	const response = await fetch("https://api.resend.com/emails", {
		method: "POST",
		headers: {
			authorization: `Bearer ${key}`,
			"content-type": "application/json",
			"Idempotency-Key": idempotencyKey,
		},
		body,
		redirect: "error",
		signal,
	}).catch(() => undefined);
	if (!response) return fail("The email service did not respond. Retry email to check or send the same message.");
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		// Do not persist provider response bodies: they may echo credentials or secrets.
		if (response.status === 401) return fail("Resend rejected the API key. Check the server email configuration.");
		if (response.status === 403) return fail("Resend refused the sender. Check the verified domain and API key permissions.");
		if (response.status === 429) return fail("Resend is rate limiting requests. Wait a moment, then retry email.");
		return fail(`Resend did not accept the email (HTTP ${response.status}). Retry email.`);
	}
	const result: unknown = await readBoundedJson(response, APPROVAL_RESPONSE_MAX_BYTES, false, signal).catch(() => null);
	if (
		!result
		|| typeof result !== "object"
		|| !("id" in result)
		|| typeof result.id !== "string"
		|| !result.id.trim()
		|| result.id.length > 256
		|| hasControlChar(result.id)
	) {
		return fail("The email service returned an unexpected response. Retry email to check or send the same message.");
	}
	const delivery = { status: "accepted" as const, messageId: result.id, acceptedAt: new Date().toISOString() };
	recordCredentialEmail(credential, delivery);
	return delivery;
}
