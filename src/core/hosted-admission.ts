/**
 * ADMISSION — who may have a workspace (tenancy wave, 2026-11-16).
 *
 * Two files, both operator-owned and outside any owner scope:
 *
 *   data/admissions.json  { version: 1, emails: [...] }   — the allowlist
 *   data/signups.json     { version: 1, requests: [...] } — the pending queue
 *
 * A signup only QUEUES an address. Nothing is admitted until the operator
 * approves it on /admin, so a stranger who reaches the form cannot consume a
 * workspace unreviewed. The operator creates the account (Better Auth) and
 * mails the generated credentials.
 *
 * Admission is by verified EMAIL, not by id: the operator knows addresses, and
 * the id only exists once the account does. The email comes from the verified
 * session user, never from a request body. This file is pure core: request
 * identity verification lives in src/server/auth.ts.
 *
 * `HOSTED_PILOT_EMAIL` stays honoured as an implicit extra entry so an
 * existing deployment keeps working through the upgrade.
 */
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { baseDataRoot } from "../../config.ts";
import { isOwnerId } from "./owner.ts";
import type { SignupOutcome, SignupRequest } from "./admission.ts";

export type { SignupOutcome, SignupRequest } from "./admission.ts";

/** Hard upper bound on queued unreviewed signups to prevent unbounded disk growth. */
export const MAX_PENDING_SIGNUPS = 5_000;

export type RequestSignupOutcome = SignupOutcome | "queue-full";

const MAX_EMAIL_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
const MAX_DOMAIN_LENGTH = 253;
const MAX_DOMAIN_LABEL_LENGTH = 63;
const RENAME_RETRY_MS = 100;

function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

/**
 * Addresses are compared case-insensitively; stored lowercase.
 * Enforces RFC 5321/1035 length bounds (<= 254 total, <= 64 local-part,
 * <= 253 domain, 1..63 per label) and rejects ASCII control chars, CR/LF,
 * and internal whitespace before anything reaches the queue or email layer.
 */
export function normalizeEmail(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	if (hasControlChar(value)) return undefined;
	const email = value.trim().toLowerCase();
	if (email.length < 3 || email.length > MAX_EMAIL_LENGTH) return undefined;
	if (/\s/.test(email)) return undefined;
	const at = email.indexOf("@");
	if (at <= 0 || email.indexOf("@", at + 1) !== -1) return undefined;
	const local = email.slice(0, at);
	const domain = email.slice(at + 1);
	if (local.length === 0 || local.length > MAX_LOCAL_LENGTH) return undefined;
	if (domain.length < 3 || domain.length > MAX_DOMAIN_LENGTH) return undefined;
	const labels = domain.split(".");
	if (labels.length < 2) return undefined;
	for (const label of labels) {
		if (label.length === 0 || label.length > MAX_DOMAIN_LABEL_LENGTH) return undefined;
	}
	return email;
}

/** The operator: the only account that may open /admin. */
export function isOperator(email: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
	const operator = normalizeEmail(env.ADMIN_EMAIL);
	return Boolean(operator) && normalizeEmail(email) === operator;
}

/** Operator-level files: deliberately NOT under an owner root. */
function admissionsFile(): string {
	return path.join(/* turbopackIgnore: true */ baseDataRoot(), "admissions.json");
}

function signupsFile(): string {
	return path.join(/* turbopackIgnore: true */ baseDataRoot(), "signups.json");
}

interface AdmissionsFile {
	version: 1;
	emails: string[];
}

interface SignupsFile {
	version: 1;
	requests: SignupRequest[];
}

function readJson<T>(file: string, fallback: T): T {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
		return parsed as T;
	} catch {
		return fallback;
	}
}

/** The allowlist. Corrupt/absent reads as empty — admission then denies. */
export function admittedEmails(): string[] {
	const raw = readJson<Partial<AdmissionsFile>>(admissionsFile(), {});
	const listed = Array.isArray(raw.emails) ? raw.emails : [];
	const emails = listed.map(normalizeEmail).filter((e): e is string => e !== undefined);
	const pilot = normalizeEmail(process.env.HOSTED_PILOT_EMAIL);
	if (pilot && !emails.includes(pilot)) emails.push(pilot);
	return emails;
}

/** Is this verified user admitted? An id is required too: a token without a
 *  usable subject cannot own a storage root. */
export function admittedUser(user: { id: string; email?: string }): boolean {
	const email = normalizeEmail(user.email);
	return Boolean(email) && isOwnerId(user.id) && admittedEmails().includes(email!);
}

/** Kept as the historical name for the single-account era. */
export function pilotUserAllowed(user: { id: string; email?: string }, _email = process.env.HOSTED_PILOT_EMAIL): boolean {
	return admittedUser(user);
}

function renameRetryingSync(temp: string, file: string): void {
	const deadline = Date.now() + RENAME_RETRY_MS;
	for (let delay = 5; ; delay = Math.min(delay * 2, 40)) {
		try {
			fs.renameSync(temp, file);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const retryable = process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
			if (!retryable || Date.now() >= deadline) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
		}
	}
}

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temp = `${file}.tmp-${randomUUID()}`;
	try {
		// 0644, not 0600: these files hold no secrets, and they are written by
		// whichever account runs the tool that approves a request (often root
		// over SSH) while the SERVER reads them as its own user. A 0600 file
		// would fail closed for the app with no visible error.
		const fd = fs.openSync(temp, "wx", 0o644);
		try {
			fs.fchmodSync(fd, 0o644);
			fs.writeFileSync(fd, `${JSON.stringify(value, null, "\t")}\n`, "utf-8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		renameRetryingSync(temp, file);
	} catch (error) {
		try {
			fs.unlinkSync(temp);
		} catch {
			// Temp already renamed or absent.
		}
		throw error;
	}
}

/** Pending signup requests, oldest first. Invalid/corrupt entries are ignored. */
export function pendingSignups(): SignupRequest[] {
	const raw = readJson<Partial<SignupsFile>>(signupsFile(), {});
	const requests = Array.isArray(raw.requests) ? raw.requests : [];
	const byEmail = new Map<string, SignupRequest>();
	for (const entry of requests) {
		if (!entry || typeof entry !== "object") continue;
		const email = normalizeEmail((entry as Partial<SignupRequest>).email);
		const requestedAt = (entry as Partial<SignupRequest>).requestedAt;
		if (!email || typeof requestedAt !== "string") continue;
		const existing = byEmail.get(email);
		if (!existing || requestedAt.localeCompare(existing.requestedAt) < 0) {
			byEmail.set(email, { email, requestedAt });
		}
	}
	return [...byEmail.values()].sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}

/** Queue an address for review. Idempotent: a repeat request is not duplicated. */
export function requestSignup(rawEmail: unknown): RequestSignupOutcome | undefined {
	const email = normalizeEmail(rawEmail);
	if (!email) return undefined;
	if (admittedEmails().includes(email)) return "already-admitted";
	const requests = pendingSignups();
	if (requests.some((r) => r.email === email)) return "already-pending";
	if (requests.length >= MAX_PENDING_SIGNUPS) return "queue-full";
	requests.push({ email, requestedAt: new Date().toISOString() });
	writeJson(signupsFile(), { version: 1, requests } satisfies SignupsFile);
	return "queued";
}

/** Approve: move an address from the queue into the allowlist. */
export function approveSignup(rawEmail: unknown): boolean {
	const email = normalizeEmail(rawEmail);
	if (!email) return false;
	const emails = admittedEmails();
	if (!emails.includes(email)) {
		emails.push(email);
		writeJson(admissionsFile(), { version: 1, emails } satisfies AdmissionsFile);
	}
	const requests = pendingSignups().filter((r) => r.email !== email);
	writeJson(signupsFile(), { version: 1, requests } satisfies SignupsFile);
	return true;
}

/** Deny: drop an address from the queue without admitting it. */
export function denySignup(rawEmail: unknown): boolean {
	const email = normalizeEmail(rawEmail);
	if (!email) return false;
	const requests = pendingSignups().filter((r) => r.email !== email);
	writeJson(signupsFile(), { version: 1, requests } satisfies SignupsFile);
	return true;
}
