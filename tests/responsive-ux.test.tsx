import React from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup as renderStatic } from "react-dom/server";

// Next.js's server async storage reads globalThis.AsyncLocalStorage on first import.
// Set it BEFORE importing any Next-dependent modules (including TopBar/sidebar).
(globalThis as Record<string, unknown>).AsyncLocalStorage ??= AsyncLocalStorage;

// Isolate operator store reads/writes before importing server modules.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-responsive-ux-"));
const originalDataDir = process.env.LH_DATA_DIR;
const originalAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = dataDir;
process.env.LH_AUTH_FILE = path.join(dataDir, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { workAsyncStorage } = await import(
	"next/dist/server/app-render/work-async-storage.external.js"
);
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { SettingsDialogBody } = await import("../components/settings/settings-dialog.tsx");
const { TopBar } = await import("../components/top-bar.tsx");
const { LoginForm } = await import("../app/auth/login/login-form.tsx");
const { SignupForm } = await import("../app/auth/signup/signup-form.tsx");
const { default: DeniedPage } = await import("../app/auth/denied/page.tsx");
const { default: AdminPage } = await import("../app/admin/page.tsx");
const { setAuthSessionResolver } = await import("../src/server/auth.ts");
const { approveSignup, requestSignup } = await import("../src/core/hosted-admission.ts");
const { recordIssued } = await import("../src/core/hosted-credentials.ts");

function withRequestHeaders<T>(fn: () => Promise<T>): Promise<T> {
	return workAsyncStorage.run(
		{ route: "/test", forceStatic: true } as never,
		fn,
	);
}

/** React 19 SSR emits camelCase for several HTML attributes while browsers fold them. */
function attr(el: Element, name: string): string | null {
	return el.getAttribute(name) ?? el.getAttribute(name.toLowerCase());
}

const ENV_KEYS = ["HOSTED_MODE", "ADMIN_EMAIL", "DATABASE_URL", "BETTER_AUTH_SECRET"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const OPERATOR_EMAIL = "operator@example.test";
const DENIED_EMAIL = "very.long.unapproved.learner.address@subdomain.university.example.test";

function render(node: React.ReactNode): string {
	return renderStatic(<InteractionLayersProvider>{node}</InteractionLayersProvider>);
}

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
	fs.rmSync(path.join(dataDir, "signups.json"), { force: true });
	fs.rmSync(path.join(dataDir, "admissions.json"), { force: true });
	fs.rmSync(path.join(dataDir, "issued-credentials.json"), { force: true });
	setAuthSessionResolver(undefined);
});

afterEach(() => {
	setAuthSessionResolver(undefined);
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

after(() => {
	if (originalDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = originalDataDir;
	if (originalAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = originalAuthFile;
	fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("Auth forms & denied page — ergonomics and mobile layout", () => {
	it("LoginForm exposes email/current-password autocomplete, inputMode, mobile padding, and accessible error alert", () => {
		const cleanDoc = parseHTML(render(<LoginForm next="/" google={true} />)).document;
		const outer = cleanDoc.firstElementChild!;
		assert.ok(outer.classList.contains("px-4"), "mobile horizontal padding");
		assert.ok(outer.classList.contains("sm:px-6"), "desktop horizontal padding");

		const card = outer.firstElementChild!;
		assert.ok(card.classList.contains("p-6"), "mobile card padding");
		assert.ok(card.classList.contains("sm:p-8"), "desktop card padding");

		const emailInput = cleanDoc.querySelector<HTMLInputElement>('input[name="email"]')!;
		const passwordInput = cleanDoc.querySelector<HTMLInputElement>('input[name="password"]')!;
		assert.equal(attr(emailInput, "type"), "email");
		assert.equal(attr(emailInput, "inputMode"), "email");
		assert.equal(attr(emailInput, "autoComplete"), "email");
		assert.equal(attr(emailInput, "autoCapitalize"), "none");
		assert.equal(attr(emailInput, "autoCorrect"), "off");
		assert.equal(attr(emailInput, "spellCheck"), "false");
		assert.equal(emailInput.hasAttribute("required"), true);
		assert.equal(emailInput.getAttribute("aria-invalid"), null);

		assert.equal(attr(passwordInput, "type"), "password");
		assert.equal(attr(passwordInput, "autoComplete"), "current-password");
		assert.equal(passwordInput.hasAttribute("required"), true);
		assert.equal(passwordInput.getAttribute("aria-invalid"), null);

		assert.equal(cleanDoc.querySelector('[role="alert"]'), null);
		const buttons = [...cleanDoc.querySelectorAll("button[type='submit']")];
		assert.equal(buttons.length, 2, "email submit and Google submit buttons");
		assert.equal(buttons[0]?.textContent, "Sign in");
		assert.equal(buttons[1]?.textContent, "Continue with Google");

		const errorDoc = parseHTML(
			render(<LoginForm next="/" error="Invalid email or password." google={false} />),
		).document;
		const alert = errorDoc.querySelector('[role="alert"]')!;
		assert.ok(alert, "error banner has role=alert");
		assert.equal(alert.textContent, "Invalid email or password.");
		const alertId = alert.getAttribute("id");
		assert.ok(alertId, "error banner carries an id for aria-describedby");

		for (const name of ["email", "password"]) {
			const input = errorDoc.querySelector(`input[name="${name}"]`)!;
			assert.equal(input.getAttribute("aria-invalid"), "true");
			assert.equal(input.getAttribute("aria-describedby"), alertId);
		}
	});

	it("SignupForm exposes email autocomplete, inputMode, mobile padding, and accessible error alert", () => {
		const doc = parseHTML(render(<SignupForm error="Enter a valid email address." />)).document;
		const outer = doc.firstElementChild!;
		assert.ok(outer.classList.contains("px-4"));
		assert.ok(outer.classList.contains("sm:px-6"));

		const card = outer.firstElementChild!;
		assert.ok(card.classList.contains("p-6"));
		assert.ok(card.classList.contains("sm:p-8"));

		const emailInput = doc.querySelector<HTMLInputElement>('input[name="email"]')!;
		assert.equal(attr(emailInput, "type"), "email");
		assert.equal(attr(emailInput, "inputMode"), "email");
		assert.equal(attr(emailInput, "autoComplete"), "email");
		assert.equal(attr(emailInput, "autoCapitalize"), "none");
		assert.equal(attr(emailInput, "autoCorrect"), "off");
		assert.equal(attr(emailInput, "spellCheck"), "false");

		const alert = doc.querySelector('[role="alert"]')!;
		assert.ok(alert, "signup error banner has role=alert");
		assert.equal(alert.textContent, "Enter a valid email address.");
		assert.equal(emailInput.getAttribute("aria-invalid"), "true");
		assert.equal(emailInput.getAttribute("aria-describedby"), alert.getAttribute("id"));

		const submit = doc.querySelector('button[type="submit"]')!;
		assert.equal(submit.textContent, "Request access");
	});

	it("DeniedPage renders inside a responsive main landmark with role=alert and break-all email", async () => {
		setAuthSessionResolver(async () => ({ id: "u-denied", email: DENIED_EMAIL }));
		const element = await withRequestHeaders(() => DeniedPage());
		const doc = parseHTML(render(element)).document;

		const main = doc.querySelector("main")!;
		assert.ok(main, "denied page wraps content in a main landmark");
		assert.ok(main.classList.contains("px-4"));
		assert.ok(main.classList.contains("sm:px-6"));

		const card = main.firstElementChild!;
		assert.ok(card.classList.contains("p-6"));
		assert.ok(card.classList.contains("sm:p-8"));

		const alert = doc.querySelector('[role="alert"]')!;
		assert.ok(alert, "access denied status is announced with role=alert");
		assert.ok(alert.textContent?.includes(DENIED_EMAIL));
		const emailSpan = alert.querySelector("span")!;
		assert.ok(emailSpan.classList.contains("break-all"), "long email wraps inside narrow cards");

		assert.ok(doc.querySelector('a[href="/auth/signup"]'));
		assert.equal(doc.querySelector('form button[type="submit"]')?.textContent, "Sign out");
	});
});

describe("SettingsDialogBody — desktop invariants and mobile responsive layout", () => {
	it("preserves desktop w-[920px] and w-48 invariants while adding mobile layout classes", () => {
		const doc = parseHTML(
			render(<SettingsDialogBody onClose={() => {}} logoutAction={async () => {}} />),
		).document;

		const dialog = doc.querySelector('[data-testid="settings-dialog"]')!;
		assert.ok(dialog.classList.contains("w-[920px]"), "desktop dialog width token stays intact");
		assert.ok(dialog.classList.contains("max-w-[95vw]"), "mobile viewport width clamp");
		assert.ok(dialog.classList.contains("sm:max-w-[90vw]"), "desktop viewport width clamp");
		assert.ok(dialog.classList.contains("sm:h-[620px]"), "desktop dialog height preserved");
		assert.ok(dialog.classList.contains("sm:max-h-[85vh]"), "desktop dialog max height preserved");

		const nav = doc.querySelector('[data-testid="settings-nav"]')!;
		const body = nav.parentElement!;
		assert.ok(body.classList.contains("flex-col"), "stacks nav above content on mobile");
		assert.ok(body.classList.contains("sm:flex-row"), "restores left sidebar on desktop");

		assert.ok(nav.classList.contains("w-48"), "desktop 192px nav token stays intact");
		assert.ok(nav.classList.contains("max-sm:w-full"), "full-width nav strip on mobile");
		assert.ok(nav.classList.contains("flex-row"), "horizontal nav strip on mobile");
		assert.ok(nav.classList.contains("sm:flex-col"), "vertical nav column on desktop");
		assert.ok(nav.classList.contains("overflow-x-auto"), "horizontal scroll for mobile nav strip");
		assert.ok(nav.classList.contains("overflow-y-auto"), "vertical scroll retained for desktop nav");
		assert.ok(nav.classList.contains("border-b"), "bottom divider under mobile nav strip");
		assert.ok(nav.classList.contains("sm:border-r"), "right divider next to desktop nav");

		const separators = [...nav.querySelectorAll("hr")];
		assert.equal(separators.length, 2, "keeps plugin group dividers in DOM");
		for (const hr of separators) {
			assert.ok(hr.classList.contains("hidden"));
			assert.ok(hr.classList.contains("sm:block"));
		}

		const keysButton = doc.querySelector('[data-testid="settings-nav-keys"]')!;
		assert.ok(keysButton.classList.contains("whitespace-nowrap"));
		assert.ok(keysButton.classList.contains("sm:whitespace-normal"));

		const content = doc.querySelector('[data-testid="settings-content"]')!;
		assert.ok(content.classList.contains("min-h-0"), "enables vertical scroll inside flex-col on mobile");
		assert.ok(content.classList.contains("min-w-0"));
		assert.ok(content.classList.contains("overflow-y-auto"));

		const logoutBtn = doc.querySelector('[data-testid="settings-logout"]')!;
		assert.ok(logoutBtn, "logout button renders when logoutAction is provided");
		assert.ok(logoutBtn.classList.contains("whitespace-nowrap"));
	});
});

describe("AdminPage — responsive header, nav, time-range pills, and request rows", () => {
	function enableOperatorSession() {
		Object.assign(process.env, {
			HOSTED_MODE: "on",
			ADMIN_EMAIL: OPERATOR_EMAIL,
			BETTER_AUTH_SECRET: "test-secret-of-sufficient-length",
		});
		setAuthSessionResolver(async () => ({ id: "u-op", email: OPERATOR_EMAIL }));
	}

	it("stats tab renders responsive padding, wrapping section tabs, and wrapping time-range pills", async () => {
		enableOperatorSession();
		const element = await withRequestHeaders(() =>
			AdminPage({ searchParams: Promise.resolve({ tab: "stats", range: "7d" }) }),
		);
		const doc = parseHTML(render(element)).document;

		const main = doc.querySelector("main")!;
		assert.ok(main.classList.contains("px-4"));
		assert.ok(main.classList.contains("sm:px-6"));
		assert.ok(main.classList.contains("min-w-0"));
		assert.ok(main.classList.contains("overflow-x-clip"));

		const sectionNav = doc.querySelector('nav[aria-label="Admin sections"]')!;
		assert.ok(sectionNav.classList.contains("flex-wrap"));
		assert.ok(sectionNav.classList.contains("w-full"));
		assert.ok(sectionNav.classList.contains("sm:w-auto"));
		assert.equal(sectionNav.querySelector('a[aria-current="page"]')?.textContent?.trim(), "Stats");

		const rangeNav = doc.querySelector('nav[aria-label="Time range"]')!;
		assert.ok(rangeNav.classList.contains("flex-wrap"));
		assert.ok(rangeNav.classList.contains("max-w-full"));
		const rangeLinks = [...rangeNav.querySelectorAll("a")];
		assert.equal(rangeLinks.length, 4);
		for (const link of rangeLinks) {
			assert.ok(link.classList.contains("whitespace-nowrap"));
		}
		assert.equal(rangeNav.querySelector('a[aria-current="true"]')?.textContent?.trim(), "7d");
	});

	it("requests tab stacks long emails cleanly on mobile and wraps credential/action controls", async () => {
		enableOperatorSession();
		requestSignup("pending.long.address@subdomain.university.example.test");
		approveSignup("admitted.long.address@subdomain.university.example.test");
		approveSignup("issued.long.address@subdomain.university.example.test");
		recordIssued({
			email: "issued.long.address@subdomain.university.example.test",
			password: "TestPassword1234",
			userId: "u-issued",
			issuedAt: "2026-12-16T01:00:00.000Z",
		});

		const element = await withRequestHeaders(() =>
			AdminPage({
				searchParams: Promise.resolve({ tab: "requests", error: "provisioning" }),
			}),
		);
		const doc = parseHTML(render(element)).document;

		const sectionNav = doc.querySelector('nav[aria-label="Admin sections"]')!;
		assert.ok(sectionNav.querySelector('a[aria-current="page"]')?.textContent?.includes("Account requests"));

		const alert = doc.querySelector('[role="alert"]')!;
		assert.ok(alert, "provisioning error renders role=alert");
		assert.ok(alert.textContent?.includes("could not be created"));

		const lists = [...doc.querySelectorAll("ul")];
		assert.equal(lists.length, 3, "pending, credential emails, and admitted lists");

		const pendingRow = lists[0]!.querySelector("li")!;
		assert.ok(pendingRow.classList.contains("flex-col"), "pending row stacks on narrow screens");
		assert.ok(pendingRow.classList.contains("sm:flex-row"), "pending row returns to horizontal on desktop");
		const pendingEmail = pendingRow.querySelector("span")!;
		assert.ok(pendingEmail.classList.contains("break-all"));
		assert.ok(pendingEmail.classList.contains("sm:truncate"));

		const credRow = lists[1]!.querySelector("li")!;
		const passwordCode = credRow.querySelector("code")!;
		assert.ok(passwordCode.classList.contains("w-full"), "password code spans full width before wrapping on mobile");
		assert.ok(passwordCode.classList.contains("break-all"));
		assert.ok(passwordCode.classList.contains("sm:flex-1"));

		const admittedRow = lists[2]!.querySelector("li")!;
		assert.ok(admittedRow.classList.contains("flex-col"), "admitted row stacks on narrow screens");
		assert.ok(admittedRow.classList.contains("sm:flex-row"));
	});
});

describe("TopBar — narrow viewport overflow & truncation resilience", () => {
	it("constrains width and truncates titles without clipping popovers or wrapping direct children", () => {
		const html = render(
			<TopBar>
				<h1 data-plugin-chrome-title>A very long learning session title that must truncate on narrow mobile screens</h1>
				<div className="min-w-4 flex-1" aria-hidden="true" />
				<button type="button" data-testid="plan-chip" className="shrink-0">
					Plan
				</button>
			</TopBar>,
		);
		const doc = parseHTML(html).document;
		const header = doc.querySelector("header")!;

		assert.ok(header.classList.contains("h-15"), "preserves standard 60px top-bar height");
		assert.ok(header.classList.contains("lh-drag"), "preserves Electron drag band");
		assert.ok(header.classList.contains("select-none"), "preserves non-selectable header");
		assert.ok(header.classList.contains("w-full"), "establishes definite width");
		assert.ok(header.classList.contains("min-w-0"), "prevents flex-container min-content blowout");
		assert.ok(header.classList.contains("shrink-0"), "never collapses vertically");
		assert.ok(header.classList.contains("gap-2"), "tighter horizontal spacing on mobile");
		assert.ok(header.classList.contains("sm:gap-3"), "preserves standard desktop spacing");
		assert.ok(header.classList.contains("px-2.5"));
		assert.ok(header.classList.contains("sm:px-3"));
		assert.ok(
			header.className.includes("[&>:is(h1,[data-plugin-chrome-title]):not(input)]:truncate"),
			"enforces truncation on top-bar titles",
		);
		assert.ok(
			!header.classList.contains("overflow-hidden") && !header.classList.contains("overflow-x-auto"),
			"keeps overflow visible so absolute popovers like CoverageRing are never clipped",
		);

		// Direct children layout must remain intact for PluginTopBarActions sibling measurement.
		const directTitle = [...header.children].find((el) => el.hasAttribute("data-plugin-chrome-title"));
		const directChip = [...header.children].find((el) => el.getAttribute("data-testid") === "plan-chip");
		assert.ok(directTitle, "title stays a direct child of header");
		assert.ok(directChip, "action chip stays a direct child of header");
	});
});
