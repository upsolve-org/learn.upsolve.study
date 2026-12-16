/**
 * Route-level security & edge-case hardening suite:
 *   - Direct HTTP tests for GET /api/attachments/[id]/[filename] (inline PDF &
 *     text headers, XSS-safe Content-Type, Content-Disposition filename
 *     sanitization, owner isolation, path traversal, malformed URI encoding,
 *     and 7-day TTL expiry).
 *   - Exhaustive edge cases for safeReturnPath (open redirects, dot-segment
 *     normalization bypasses, schemes, backslashes, CR/LF & control chars,
 *     valid nested paths with query/hash) + loginErrorMessage + /auth/callback.
 *   - documentEndpointExempt edge cases (malformed percent-encoding, trailing
 *     slashes, traversal, encoded slashes, non-document routes).
 *   - Proxy x-lh-owner / x-lh-operator header stripping and public vs.
 *     protected route gating across hosted and non-hosted modes.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

// config.ts resolves LH_DATA_DIR at module load, so isolate the data root first.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-api-routes-hardening-"));
const prevDataDir = process.env.LH_DATA_DIR;
process.env.LH_DATA_DIR = tmpRoot;

const { NextRequest } = await import("next/server");
const { GET: getAttachment } = await import("../app/api/attachments/[id]/[filename]/route.ts");
const { GET: getAuthCallback } = await import("../app/auth/callback/route.ts");
const { proxy } = await import("../proxy.ts");
const {
	documentEndpointExempt,
	loginErrorMessage,
	safeReturnPath,
} = await import("../src/core/auth-routes.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { ATTACHMENT_TTL_MS, saveUploadedAttachment } = await import("../src/server/attachments.ts");
const { setAuthSessionResolver } = await import("../src/server/auth.ts");
const { OWNER_HEADER } = await import("../src/server/request-owner.ts");

const ORIGIN = "http://localhost";
const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OPERATOR_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SPOOF_OWNER = "0f0e0d0c-0b0a-4908-8706-050403020100";

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"HOSTED_PILOT_EMAIL",
	"ADMIN_EMAIL",
	"LH_DESKTOP_SERVER",
	"LH_DESKTOP_API_SECRET",
	"LH_ALLOWED_HOSTS",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

function enableHosted(admitted: string[], adminEmail?: string): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused";
	process.env.BETTER_AUTH_SECRET = "test-secret-at-least-32-characters-long";
	delete process.env.HOSTED_PILOT_EMAIL;
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
	if (adminEmail) process.env.ADMIN_EMAIL = adminEmail;
	else delete process.env.ADMIN_EMAIL;
	fs.writeFileSync(
		path.join(tmpRoot, "admissions.json"),
		JSON.stringify({ version: 1, emails: admitted }),
	);
}

function disableHosted(): void {
	delete process.env.HOSTED_MODE;
	delete process.env.ADMIN_EMAIL;
	delete process.env.HOSTED_PILOT_EMAIL;
	delete process.env.LH_DESKTOP_SERVER;
	delete process.env.LH_DESKTOP_API_SECRET;
	delete process.env.LH_ALLOWED_HOSTS;
}

function attachmentRequest(id: string, filename: string, owner?: string): Promise<Response> {
	const headers: Record<string, string> = {};
	if (owner !== undefined) headers[OWNER_HEADER] = owner;
	const request = new Request(`${ORIGIN}/api/attachments/${id}/${filename}`, { headers });
	return getAttachment(request, { params: Promise.resolve({ id, filename }) });
}

after(() => {
	setAuthSessionResolver(undefined);
	restoreEnv();
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("GET /api/attachments/[id]/[filename] hardening", () => {
	let sessionUser: { id: string; email: string } | null = null;

	beforeEach(() => {
		sessionUser = null;
		fs.rmSync(path.join(tmpRoot, "admissions.json"), { force: true });
		enableHosted(["alice@example.test", "bob@example.test"]);
		setAuthSessionResolver(async () => sessionUser);
	});

	afterEach(() => {
		setAuthSessionResolver(undefined);
		restoreEnv();
	});

	it("serves PDF and text attachments inline with strict security headers and exact bytes", async () => {
		const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
		const savedPdf = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File([pdfBytes], "lecture 1.pdf", { type: "application/pdf" })),
		);
		const savedMd = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["# Study Notes\nLine 2\n"], "notes.md", { type: "text/markdown" })),
		);
		const savedHtml = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["<script>alert(1)</script>"], "payload.html", { type: "text/html" })),
		);

		// Hosted mode via x-lh-owner header with percent-encoded spaces
		const pdfRes = await attachmentRequest(savedPdf.id, encodeURIComponent(savedPdf.filename), OWNER_A);
		assert.equal(pdfRes.status, 200);
		assert.equal(pdfRes.headers.get("Content-Type"), "application/pdf");
		assert.equal(pdfRes.headers.get("Content-Disposition"), 'inline; filename="lecture 1.pdf"');
		assert.equal(pdfRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal(pdfRes.headers.get("Cache-Control"), "private, no-store");
		assert.deepEqual(new Uint8Array(await pdfRes.arrayBuffer()), pdfBytes);

		// Uppercase x-lh-owner canonicalises to lowercase owner scope
		const upperOwnerRes = await attachmentRequest(savedMd.id, savedMd.filename, OWNER_A.toUpperCase());
		assert.equal(upperOwnerRes.status, 200);
		assert.equal(upperOwnerRes.headers.get("Content-Type"), "text/plain; charset=utf-8");
		assert.equal(upperOwnerRes.headers.get("Content-Disposition"), 'inline; filename="notes.md"');
		assert.equal(upperOwnerRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal(upperOwnerRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(await upperOwnerRes.text(), "# Study Notes\nLine 2\n");

		// HTML files are never served as text/html (prevents inline XSS)
		const htmlRes = await attachmentRequest(savedHtml.id, savedHtml.filename, OWNER_A);
		assert.equal(htmlRes.status, 200);
		assert.equal(htmlRes.headers.get("Content-Type"), "text/plain; charset=utf-8");
		assert.equal(htmlRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.equal(htmlRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(await htmlRes.text(), "<script>alert(1)</script>");

		// Also works inside runAsOwner when hosted mode is off (local/test seam)
		disableHosted();
		const localRes = await runAsOwner(OWNER_A, () => attachmentRequest(savedPdf.id, encodeURIComponent(savedPdf.filename)));
		assert.equal(localRes.status, 200);
		assert.equal(localRes.headers.get("Content-Type"), "application/pdf");
		assert.equal(localRes.headers.get("X-Content-Type-Options"), "nosniff");
	});

	it("sanitizes filenames in Content-Disposition against quote, backslash, and CR/LF injection", async () => {
		const crafted = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["hello"], 'report "final"\r\nX-Injected: 1.txt', { type: "text/plain" })),
		);
		const res = await attachmentRequest(crafted.id, encodeURIComponent(crafted.filename), OWNER_A);
		assert.equal(res.status, 200);
		const disp = res.headers.get("Content-Disposition") ?? "";
		assert.match(disp, /^inline; filename="[^"\\\r\n]+"$/);
		assert.equal((disp.match(/"/g) ?? []).length, 2, "must not break out of quoted filename");

		// Semicolon inside a pre-existing filename stays safely quoted
		const semiId = "12345678-1234-4123-8123-1234567890ab";
		const semiDir = path.join(tmpRoot, "hosted", OWNER_A, "uploads", semiId);
		fs.mkdirSync(semiDir, { recursive: true });
		const semiName = "notes; filename=evil.exe.txt";
		fs.writeFileSync(path.join(semiDir, semiName), "safe text");
		const semiRes = await attachmentRequest(semiId, encodeURIComponent(semiName), OWNER_A);
		assert.equal(semiRes.status, 200);
		assert.equal(semiRes.headers.get("Content-Disposition"), `inline; filename="${semiName}"`);

		// On POSIX, directly exercise safeDispositionFilename with raw quotes on disk
		// and verify backslashes are still rejected by UPLOAD_VIRTUAL_PATH
		if (process.platform !== "win32") {
			const rawId = "22345678-1234-4123-8123-1234567890ab";
			const rawDir = path.join(tmpRoot, "hosted", OWNER_A, "uploads", rawId);
			fs.mkdirSync(rawDir, { recursive: true });
			const quoteName = 'bad"quote.txt';
			fs.writeFileSync(path.join(rawDir, quoteName), "posix payload");
			const quoteRes = await attachmentRequest(rawId, encodeURIComponent(quoteName), OWNER_A);
			assert.equal(quoteRes.status, 200);
			assert.equal(quoteRes.headers.get("Content-Disposition"), 'inline; filename="bad_quote.txt"');

			const slashName = 'bad\\slash.txt';
			fs.writeFileSync(path.join(rawDir, slashName), "posix slash");
			const slashRes = await attachmentRequest(rawId, encodeURIComponent(slashName), OWNER_A);
			assert.equal(slashRes.status, 404);
		}
	});

	it("enforces owner isolation and returns 404 on cross-tenant, missing, traversal, malformed URI, and expired lookups", async () => {
		const saved = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n%secret\n"], "lecture 1.pdf", { type: "application/pdf" })),
		);

		// Decoy files outside the attachment directory that traversal must never reach
		const ownerRoot = path.join(tmpRoot, "hosted", OWNER_A);
		fs.writeFileSync(path.join(ownerRoot, "settings.json"), '{"secret":true}');
		fs.writeFileSync(path.join(ownerRoot, "uploads", "secret.txt"), "top-secret");

		// Cross-tenant & missing/malformed x-lh-owner
		for (const owner of [OWNER_B, OWNER_B.toUpperCase(), undefined, "", "not-a-uuid", "../../etc"]) {
			const res = await attachmentRequest(saved.id, encodeURIComponent(saved.filename), owner);
			assert.equal(res.status, 404, `owner=${String(owner)}`);
			assert.equal(res.headers.get("Cache-Control"), "no-store");
			assert.deepEqual(await res.json(), { error: "Attachment not found." });
		}

		// Malformed percent-encoding, path traversal, null bytes, double-encoding, and bad ids
		const badCases: Array<[string, string, string]> = [
			[saved.id, "%E0%A4%A", "malformed UTF-8 escape"],
			[saved.id, "%E0%A4%A.pdf", "malformed UTF-8 escape with suffix"],
			[saved.id, "%ZZ", "invalid hex escape"],
			[saved.id, "100%", "trailing bare percent"],
			[saved.id, "..", "dot-dot filename"],
			[saved.id, ".", "single dot filename"],
			[saved.id, "../secret.txt", "parent traversal"],
			[saved.id, "../../settings.json", "grandparent traversal"],
			[saved.id, "%2e%2e", "encoded dot-dot"],
			[saved.id, "..%2Fsecret.txt", "encoded forward-slash traversal"],
			[saved.id, "..%5Csecret.txt", "encoded backslash traversal"],
			[saved.id, "%2e%2e%2f%2e%2e%2fsettings.json", "fully encoded traversal"],
			[saved.id, "sub/lecture 1.pdf", "nested path segment"],
			[saved.id, "lecture 1.pdf%00.txt", "null byte injection"],
			[saved.id, "lecture%25201.pdf", "double-encoded space must not double-decode"],
			["..", "secret.txt", "traversal in id"],
			["not-a-uuid", saved.filename, "non-UUID id"],
			["%2e%2e", "settings.json", "encoded traversal in id"],
			["99999999-9999-4999-8999-999999999999", saved.filename, "non-existent UUID"],
			[saved.id, "nonexistent.pdf", "non-existent filename"],
		];
		for (const [id, filename, label] of badCases) {
			const res = await attachmentRequest(id, filename, OWNER_A);
			assert.equal(res.status, 404, label);
			assert.equal(res.headers.get("Cache-Control"), "no-store", label);
		}

		// Attachments older than 7 days remain readable by default (no auto-delete),
		// and expire + purge only when ATTACHMENT_TTL_DAYS is explicitly opted in.
		const filePath = path.join(ownerRoot, "uploads", saved.id, saved.filename);
		const expiredDate = new Date(Date.now() - ATTACHMENT_TTL_MS - 60_000);
		fs.utimesSync(filePath, expiredDate, expiredDate);
		const stillPresentRes = await attachmentRequest(saved.id, encodeURIComponent(saved.filename), OWNER_A);
		assert.equal(stillPresentRes.status, 200, "older attachment stays readable without ATTACHMENT_TTL_DAYS");
		assert.equal(fs.existsSync(filePath), true, "older attachment is not deleted by default");

		const prevTtlDays = process.env.ATTACHMENT_TTL_DAYS;
		process.env.ATTACHMENT_TTL_DAYS = "7";
		try {
			const expiredRes = await attachmentRequest(saved.id, encodeURIComponent(saved.filename), OWNER_A);
			assert.equal(expiredRes.status, 404, "opt-in expired attachment returns 404");
			assert.equal(fs.existsSync(filePath), false, "opt-in expired attachment is removed on access");
		} finally {
			if (prevTtlDays === undefined) delete process.env.ATTACHMENT_TTL_DAYS;
			else process.env.ATTACHMENT_TTL_DAYS = prevTtlDays;
		}
	});

	it("integrates Proxy session verification with GET /api/attachments/[id]/[filename]", async () => {
		const saved = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n"], "diagram.pdf", { type: "application/pdf" })),
		);
		const url = new URL(`/api/attachments/${saved.id}/${saved.filename}`, ORIGIN);

		// Signed-out caller spoofing owner/operator headers is refused 401
		const anon = await proxy(new NextRequest(url, {
			headers: { "x-lh-owner": OWNER_A, "x-lh-operator": "1" },
		}));
		assert.equal(anon.status, 401);

		// Attachment path ending in a public-asset extension (.png) is still API-gated (never public!)
		const anonPng = await proxy(new NextRequest(new URL(`/api/attachments/${saved.id}/diagram.png`, ORIGIN)));
		assert.equal(anonPng.status, 401);

		// Signed-in Bob spoofing Alice's x-lh-owner gets overwritten with Bob's verified id -> 404 from route
		sessionUser = { id: OWNER_B, email: "bob@example.test" };
		const bobProxy = await proxy(new NextRequest(url, {
			headers: { "x-lh-owner": OWNER_A, "x-lh-operator": "1" },
		}));
		assert.equal(bobProxy.status, 200);
		const bobForwardedOwner = bobProxy.headers.get("x-middleware-request-x-lh-owner");
		assert.equal(bobForwardedOwner, OWNER_B);
		assert.equal(bobProxy.headers.get("x-middleware-request-x-lh-operator"), null);
		const bobRouteRes = await attachmentRequest(saved.id, saved.filename, bobForwardedOwner ?? undefined);
		assert.equal(bobRouteRes.status, 404);

		// Signed-in Alice receives her verified owner header -> 200 from route
		sessionUser = { id: OWNER_A, email: "alice@example.test" };
		const aliceProxy = await proxy(new NextRequest(url));
		assert.equal(aliceProxy.status, 200);
		const aliceForwardedOwner = aliceProxy.headers.get("x-middleware-request-x-lh-owner");
		assert.equal(aliceForwardedOwner, OWNER_A);
		const aliceRouteRes = await attachmentRequest(saved.id, saved.filename, aliceForwardedOwner ?? undefined);
		assert.equal(aliceRouteRes.status, 200);
		assert.equal(aliceRouteRes.headers.get("Content-Type"), "application/pdf");
	});
});

describe("safeReturnPath, loginErrorMessage, and /auth/callback hardening", () => {
	afterEach(() => {
		restoreEnv();
	});

	it("rejects open redirects, schemes, backslashes, CR/LF, control chars, and dot-segment bypasses", () => {
		const malicious = [
			null,
			undefined,
			"",
			"   ",
			"//evil.com",
			"//evil.com/login",
			"///evil.com",
			"////evil.com",
			"/\\evil.com",
			"\\/evil.com",
			"\\evil.com",
			"/chat\\..\\evil",
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"  javascript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:msgbox(1)",
			"https://evil.com/chat",
			"http://local.invalid/chat",
			"evil.com/chat",
			"chat/123",
			"/chat\r\nSet-Cookie: session=evil",
			"/chat\nLocation: https://evil.com",
			"/chat\rLocation: https://evil.com",
			"/chat\r\n",
			"\n/chat",
			"/\t/evil.com",
			"/\t/[",
			"/chat\x00/next",
			"/chat\x7f",
			"/.//evil.com",
			"/..//evil.com",
			"/a/..//evil.com",
			"/a/b/../..//evil.com",
			"/%2e//evil.com",
			"/a/%2e%2e//evil.com",
			"/.///evil.com",
		];

		for (const input of malicious) {
			assert.equal(safeReturnPath(input), "/", `must reject ${JSON.stringify(input)}`);
			assert.equal(safeReturnPath(input, "/fallback"), "/fallback", `custom fallback for ${JSON.stringify(input)}`);
		}
	});

	it("preserves valid same-origin nested paths, query parameters, and fragments", () => {
		const valid: Array<[string, string]> = [
			["/", "/"],
			["/chat/abc", "/chat/abc"],
			["/chat/abc/nested/view?tab=notes&q=hello+world&filter=a%20b#section-2", "/chat/abc/nested/view?tab=notes&q=hello+world&filter=a%20b#section-2"],
			["/settings/models?next=%2Fchat%2F1&from=sidebar", "/settings/models?next=%2Fchat%2F1&from=sidebar"],
			["  /graph?node=42#focus  ", "/graph?node=42#focus"],
			["/chat/a/../b?x=1", "/chat/b?x=1"],
			["/chat/abc?redirect=https://example.com", "/chat/abc?redirect=https://example.com"],
		];
		for (const [input, expected] of valid) {
			assert.equal(safeReturnPath(input), expected, input);
		}
	});

	it("GET /auth/callback never redirects off-origin or throws on crafted ?next values", () => {
		enableHosted(["alice@example.test"]);
		for (const nextParam of ["//evil.com", "/.//evil.com", "/a/..//evil.com", "/\t/[", "/\\evil.com", "javascript:alert(1)"]) {
			const res = getAuthCallback(new NextRequest(new URL(`/auth/callback?next=${encodeURIComponent(nextParam)}`, ORIGIN)));
			assert.equal(res.status, 307, nextParam);
			const location = new URL(res.headers.get("location") ?? "", ORIGIN);
			assert.equal(location.origin, ORIGIN, `same-origin redirect for ${nextParam}`);
			assert.equal(location.pathname, "/", `safe fallback pathname for ${nextParam}`);
			assert.match(res.headers.get("Cache-Control") ?? "", /no-store/);
		}

		const okRes = getAuthCallback(new NextRequest(new URL("/auth/callback?next=%2Fchat%2Fabc%3Ftab%3Dnotes", ORIGIN)));
		assert.equal(okRes.status, 307);
		assert.equal(okRes.headers.get("location"), `${ORIGIN}/chat/abc?tab=notes`);

		// Behind a reverse proxy, APP_ORIGIN prevents leaking internal localhost:8300 in Location
		const prevOrigin = process.env.APP_ORIGIN;
		process.env.APP_ORIGIN = "https://learn.upsolve.study";
		try {
			const proxiedRes = getAuthCallback(new NextRequest("https://localhost:8300/auth/callback?next=%2Fchat%2Fabc"));
			assert.equal(proxiedRes.status, 307);
			assert.equal(proxiedRes.headers.get("location"), "https://learn.upsolve.study/chat/abc");
		} finally {
			if (prevOrigin === undefined) delete process.env.APP_ORIGIN;
			else process.env.APP_ORIGIN = prevOrigin;
		}
	});

	it("loginErrorMessage explains every known code and never reflects untrusted input", () => {
		assert.equal(loginErrorMessage(undefined), undefined);
		assert.equal(loginErrorMessage(null), undefined);
		assert.equal(loginErrorMessage(""), undefined);

		const knownCodes = [
			"oauth",
			"hosted_off",
			"invalid_credentials",
			"email_not_confirmed",
			"signup_disabled",
			"rate_limit",
			"not_allowed",
		] as const;
		const seen = new Set<string>();
		for (const code of knownCodes) {
			const msg = loginErrorMessage(code);
			assert.ok(msg && msg.length > 0, `expected message for ${code}`);
			assert.notEqual(msg, "Sign-in failed. Try again.", `${code} has a specific message`);
			seen.add(msg);
		}
		assert.equal(seen.size, knownCodes.length, "each known code maps to a distinct message");

		for (const unknown of ["<script>alert(1)</script>", "sql_error", "OAUTH", "unknown_code"]) {
			assert.equal(loginErrorMessage(unknown), "Sign-in failed. Try again.", unknown);
		}
	});
});

describe("documentEndpointExempt edge cases", () => {
	it("accepts only the exact document markdown route with optional single trailing slash and valid encoding", () => {
		const accepted = [
			"/api/plugins/pdf-reader/documents/markdown",
			"/api/plugins/pdf-reader/documents/markdown/",
			"/api/plugins/pdf-reader/documents/markdown?request=1&foo=bar",
			"/api/plugins/pdf-reader/documents/markdown/?request=1",
			"/api/plugins/doc%2Done/documents/markdown",
			"/api/plugins/%64oc/documents/markdown/",
		];
		for (const p of accepted) {
			assert.equal(documentEndpointExempt(new URL(p, ORIGIN)), true, `should exempt ${p}`);
		}
	});

	it("rejects malformed percent-encoding, double slashes, traversal, encoded slashes, and non-document routes", () => {
		const rejected = [
			// Malformed percent-encoding
			"/api/plugins/%E0%A4%A/documents/markdown",
			"/api/plugins/%E0%A4%A/documents/markdown/",
			"/api/plugins/%ZZ/documents/markdown",
			"/api/plugins/doc%2/documents/markdown",
			"/api/plugins/doc/documents/markdown%E0%A4%A",
			// Trailing slashes & extra suffixes/segments
			"/api/plugins/doc/documents/markdown//",
			"/api/plugins/doc/documents/markdown/extra",
			"/api/plugins/doc/documents/markdown/extra/",
			"/api/plugins/doc/documents/markdown.json",
			"/api/plugins/doc/documents/markdown2",
			// Empty id, encoded slashes, double-encoded percent, traversal
			"/api/plugins//documents/markdown",
			"/api/plugins/a%2Fb/documents/markdown",
			"/api/plugins/..%2Fchats/documents/markdown",
			"/api/plugins/doc%2520/documents/markdown",
			"/api/plugins/%2e%2e/documents/markdown",
			"/api/plugins/%2e/documents/markdown",
			"/api/plugins/../chats/documents/markdown",
			// Non-document plugin & non-plugin routes
			"/api/plugins",
			"/api/plugins/doc",
			"/api/plugins/doc/call",
			"/api/plugins/doc/documents",
			"/api/plugins/doc/documents/pdf",
			"/api/plugins/doc/assets/icon.png",
			`/api/attachments/${OWNER_A}/notes.md`,
			"/api/chats",
			"/api/auth/get-session",
			"/api/admin/status",
			"/",
			"/auth/login",
		];
		for (const p of rejected) {
			assert.equal(documentEndpointExempt(new URL(p, ORIGIN)), false, `must not exempt ${p}`);
		}
	});
});

describe("proxy.ts header stripping and public vs. protected route gating", () => {
	let sessionUser: { id: string; email: string } | null = null;

	beforeEach(() => {
		sessionUser = null;
		fs.rmSync(path.join(tmpRoot, "admissions.json"), { force: true });
		enableHosted(["invited@example.test", "operator@example.test"], "operator@example.test");
		setAuthSessionResolver(async () => sessionUser);
	});

	afterEach(() => {
		setAuthSessionResolver(undefined);
		restoreEnv();
	});

	it("strips spoofed x-lh-owner and x-lh-operator on public auth pages, assets, and /api/auth/*", async () => {
		const publicPaths = [
			"/auth/login",
			"/auth/login/",
			"/auth/signup",
			"/auth/signup/",
			"/auth/denied",
			"/auth/denied/",
			"/auth/callback",
			"/favicon.ico",
			"/logo-mark.png",
			"/manifest.webmanifest",
			"/sw.js",
			"/assets/theme.css",
			"/api/auth",
			"/api/auth/get-session",
			"/api/auth/sign-in/email",
		];

		for (const p of publicPaths) {
			const res = await proxy(new NextRequest(new URL(p, ORIGIN), {
				headers: { "x-lh-owner": SPOOF_OWNER, "x-lh-operator": "1" },
			}));
			assert.equal(res.status, 200, p);
			assert.equal(res.headers.get("x-middleware-next"), "1", p);
			assert.equal(res.headers.get("x-middleware-request-x-lh-owner"), null, `${p} strips x-lh-owner`);
			assert.equal(res.headers.get("x-middleware-request-x-lh-operator"), null, `${p} strips x-lh-operator`);
		}
	});

	it("gates protected pages and API routes (including prefix collisions and asset-like API paths)", async () => {
		// Signed-out page redirect carries safe return path
		const pageRes = await proxy(new NextRequest(new URL("/chat/abc?tab=notes", ORIGIN)));
		assert.equal(pageRes.status, 307);
		const loginUrl = new URL(pageRes.headers.get("location") ?? "", ORIGIN);
		assert.equal(loginUrl.pathname, "/auth/login");
		assert.equal(loginUrl.searchParams.get("next"), "/chat/abc?tab=notes");

		// Signed-out API calls return 401 with no-store (even /api/authx or .json/.png API paths)
		for (const apiPath of ["/api", "/api/chats", "/api/authx", "/api/settings.json", "/api/admin/status"]) {
			const res = await proxy(new NextRequest(new URL(apiPath, ORIGIN), {
				headers: { "x-lh-owner": SPOOF_OWNER, "x-lh-operator": "1" },
			}));
			assert.equal(res.status, 401, apiPath);
			assert.equal(res.headers.get("Cache-Control"), "no-store", apiPath);
		}

		// Signed-in but unadmitted user (even if email matches ADMIN_EMAIL!) is denied on pages and 403 on API
		fs.writeFileSync(
			path.join(tmpRoot, "admissions.json"),
			JSON.stringify({ version: 1, emails: ["invited@example.test"] }),
		);
		sessionUser = { id: OPERATOR_ID, email: "operator@example.test" };
		const deniedPage = await proxy(new NextRequest(new URL("/admin", ORIGIN)));
		assert.equal(deniedPage.status, 307);
		assert.equal(deniedPage.headers.get("location"), `${ORIGIN}/auth/denied`);

		const deniedApi = await proxy(new NextRequest(new URL("/api/admin/status", ORIGIN)));
		assert.equal(deniedApi.status, 403);
		assert.equal(deniedApi.headers.get("Cache-Control"), "no-store");
	});

	it("grants x-lh-operator ONLY to an admitted operator and never to learners", async () => {
		// Admitted learner cannot forge operator header on pages or API routes
		sessionUser = { id: OWNER_A, email: "invited@example.test" };
		for (const p of ["/", "/api/chats"]) {
			const res = await proxy(new NextRequest(new URL(p, ORIGIN), {
				headers: { "x-lh-owner": SPOOF_OWNER, "x-lh-operator": "1" },
			}));
			assert.equal(res.status, 200, p);
			assert.equal(res.headers.get("x-middleware-request-x-lh-owner"), OWNER_A, `${p} forwards verified owner`);
			assert.equal(res.headers.get("x-middleware-request-x-lh-operator"), null, `${p} denies operator to learner`);
		}

		// Admitted operator receives verified owner and operator="1"
		sessionUser = { id: OPERATOR_ID, email: "operator@example.test" };
		for (const p of ["/admin", "/api/admin/status"]) {
			const res = await proxy(new NextRequest(new URL(p, ORIGIN), {
				headers: { "x-lh-owner": SPOOF_OWNER },
			}));
			assert.equal(res.status, 200, p);
			assert.equal(res.headers.get("x-middleware-request-x-lh-owner"), OPERATOR_ID, `${p} forwards operator owner id`);
			assert.equal(res.headers.get("x-middleware-request-x-lh-operator"), "1", `${p} grants operator capability`);
		}
	});

	it("strips spoofed identity headers and enforces host checks when HOSTED_MODE is off", async () => {
		disableHosted();

		const localApi = await proxy(new NextRequest(new URL("/api/chats", ORIGIN), {
			headers: { "x-lh-owner": SPOOF_OWNER, "x-lh-operator": "1" },
		}));
		assert.equal(localApi.status, 200);
		assert.equal(localApi.headers.get("x-middleware-request-x-lh-owner"), null);
		assert.equal(localApi.headers.get("x-middleware-request-x-lh-operator"), null);

		const rebind = await proxy(new NextRequest(new URL("/api/chats", "http://evil.example"), {
			headers: { host: "evil.example" },
		}));
		assert.equal(rebind.status, 403);
		assert.equal(rebind.headers.get("Cache-Control"), "no-store");
	});
});
