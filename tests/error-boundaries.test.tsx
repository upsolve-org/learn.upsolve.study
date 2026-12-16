import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { after, afterEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import AppError from "../app/error.tsx";
import NotFound, { metadata as notFoundMetadata } from "../app/not-found.tsx";

const dom = parseHTML("<html><body></body></html>");
const domGlobals = {
	window: dom.window,
	self: dom.window,
	document: dom.document,
	Element: dom.window.Element,
	HTMLElement: dom.window.HTMLElement,
	HTMLButtonElement: dom.window.HTMLButtonElement,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
};
const savedDomGlobals = new Map(
	Object.keys(domGlobals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
);
Object.assign(globalThis, domGlobals);

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const originalConsoleError = console.error;

async function mount(node: React.ReactNode) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root!.render(node);
	});
}

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	host?.remove();
	root = undefined;
	host = undefined;
	console.error = originalConsoleError;
});

after(() => {
	for (const [key, descriptor] of savedDomGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

describe("app/error.tsx", () => {
	it("renders the recovery card with Try again and Back to app without leaking internal error text", () => {
		const secretError = Object.assign(new Error("postgres://secret-internal-dsn"), {
			digest: "DIGEST-9912",
		});
		const html = renderToStaticMarkup(<AppError error={secretError} reset={() => {}} />);
		const parsed = parseHTML(html).document;

		const alert = parsed.querySelector('[role="alert"]');
		assert.ok(alert, "error card renders with alert role");
		assert.match(html, /Something went wrong/);
		assert.match(html, /DIGEST-9912/);
		assert.doesNotMatch(html, /secret-internal-dsn/, "raw error message must not leak into UI");

		const tryAgain = [...parsed.querySelectorAll("button")].find(
			(btn) => btn.textContent?.trim() === "Try again",
		);
		assert.ok(tryAgain, "Try again button renders");

		const backLink = parsed.querySelector<HTMLAnchorElement>('a[href="/"]');
		assert.ok(backLink, "Back to app link targets /");
		assert.equal(backLink.textContent?.trim(), "Back to app");
	});

	it("omits the reference block when no digest is present", () => {
		const html = renderToStaticMarkup(
			<AppError error={new Error("plain boom")} reset={() => {}} />,
		);
		assert.doesNotMatch(html, /Reference:/);
		assert.doesNotMatch(html, /plain boom/);
	});

	it("logs the error to console.error and calls reset() when Try again is clicked", async () => {
		const logged: unknown[][] = [];
		console.error = (...args: unknown[]) => {
			logged.push(args);
		};

		const thrown = new Error("render explosion");
		let resets = 0;
		await mount(
			<AppError
				error={thrown}
				reset={() => {
					resets += 1;
				}}
			/>,
		);

		assert.ok(
			logged.some((entry) => entry[0] === thrown),
			"logs the caught error to console.error",
		);

		const tryAgain = [...document.querySelectorAll("button")].find(
			(btn) => btn.textContent?.trim() === "Try again",
		);
		assert.ok(tryAgain, "Try again button is mounted");

		await act(async () => {
			tryAgain.click();
		});
		assert.equal(resets, 1, "Try again triggers reset()");

		const backLink = document.querySelector<HTMLAnchorElement>('a[href="/"]');
		assert.ok(backLink, "Back to app link is mounted");
		assert.equal(backLink.textContent?.trim(), "Back to app");
	});

	it("prefers Next.js retry() over reset() when provided", async () => {
		console.error = () => {};
		let resets = 0;
		let retries = 0;
		await mount(
			<AppError
				error={new Error("server segment error")}
				reset={() => {
					resets += 1;
				}}
				retry={() => {
					retries += 1;
				}}
			/>,
		);

		const tryAgain = [...document.querySelectorAll("button")].find(
			(btn) => btn.textContent?.trim() === "Try again",
		);
		assert.ok(tryAgain);
		await act(async () => {
			tryAgain.click();
		});
		assert.equal(retries, 1, "calls retry() when available");
		assert.equal(resets, 0, "does not double-invoke reset() when retry() is provided");
	});
});

describe("app/not-found.tsx", () => {
	it("renders a clean branded 404 page with a Back to app link and zero admin/operator disclosure", () => {
		const html = renderToStaticMarkup(<NotFound />);
		const parsed = parseHTML(html).document;

		assert.match(html, /404/);
		assert.match(html, /Page not found/);

		const backLink = parsed.querySelector<HTMLAnchorElement>('a[href="/"]');
		assert.ok(backLink, "Back to app link targets /");
		assert.equal(backLink.textContent?.trim(), "Back to app");

		// /admin returns notFound() for non-operators, so this page must never
		// hint at admin, operator, or permission surfaces.
		const combined = `${html} ${String(notFoundMetadata.title ?? "")} ${String(notFoundMetadata.description ?? "")}`;
		assert.doesNotMatch(
			combined,
			/\b(admin|operator|permission|permissions|unauthorized|forbidden|allowlist|privilege|restricted)\b/i,
			"404 page must not disclose admin/operator or access-control wording",
		);
	});
});
