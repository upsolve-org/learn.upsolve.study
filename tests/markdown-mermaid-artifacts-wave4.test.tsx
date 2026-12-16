import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import mermaid from "mermaid";
import { StreamdownContext } from "streamdown";
import { HostMarkdown, StaticMarkdownImage } from "../components/host-markdown.tsx";
import {
	MarkdownLink,
	sanitizeMarkdownImageUrl,
	sanitizeMarkdownUrl,
} from "../components/md-blocks.tsx";
import { MessageResponse } from "../components/ai-elements/message.tsx";
import {
	MAX_MERMAID_SOURCE_CHARS,
	mermaidConfig,
	renderMermaid,
} from "../components/mermaid-render.ts";
import { MermaidError } from "../components/mermaid-error.tsx";
import {
	sanitizeSvg as sanitizeCoreSvg,
	embedLearnerImage,
} from "../src/core/learner-image-svg.ts";
import {
	sanitizeSvg as sanitizeComponentSvg,
	SvgImage,
} from "../components/artifacts/svg-image.tsx";
import {
	buildDemoSrcDoc,
	DemoErrorChip,
	DemoOutputCard,
	INITIAL_DEMO_BRIDGE_STATE,
	reduceDemoBridgeState,
} from "../components/artifacts/demo-card.tsx";
import {
	svgNaturalWidth,
	VisualOutputCard,
} from "../components/artifacts/visual-card.tsx";
import {
	downloadFile,
	sanitizeDownloadFilename,
	slugFilename,
} from "../components/artifacts/download.ts";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";

function withDom<T>(run: (dom: ReturnType<typeof parseHTML>) => Promise<T>): Promise<T> {
	const dom = parseHTML("<!doctype html><html><head></head><body><div id='root'></div></body></html>");
	const globals = {
		window: dom.window,
		self: dom.window,
		document: dom.document,
		HTMLElement: dom.window.HTMLElement,
		Element: dom.window.Element,
		Node: dom.window.Node,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(
		Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
	);
	Object.assign(globalThis, globals);
	return run(dom).finally(() => {
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

// ─── 1. Markdown & Code Blocks URL Sanitization, Safe External Links, Overflow ───

describe("Wave 4 — Markdown URL sanitization & safe external links", () => {
	it("blocks dangerous and obfuscated schemes in sanitizeMarkdownUrl while keeping safe URLs intact", () => {
		const dangerous = [
			"javascript:alert(1)",
			"JAVASCRIPT:alert(1)",
			"vbscript:msgbox(1)",
			"data:text/html,<script>alert(1)</script>",
			"data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
			"data:image/svg+xml,<svg onload=alert(1)>",
			"j\ta\nv\ra\nscript:alert(1)",
			"\u0000javascript:alert(1)",
			"\u0001javascript:alert(1)",
			"  j a v a s c r i p t : alert(1)",
			"vb\tscript:msgbox(1)",
			"data\n:text/html,hi",
			"file:///etc/passwd",
			"blob:https://example.com/1234",
			"//evil.example/phish",
			"/\\evil.example/phish",
			"\\\\evil.example\\share",
			"mailto:",
			"mailto:   ",
			"",
			"   ",
		];
		for (const url of dangerous) {
			assert.equal(sanitizeMarkdownUrl(url), null, `must block dangerous link URL: ${JSON.stringify(url)}`);
		}

		const safe = [
			"https://example.com/path?q=1&b=2#top",
			"http://example.com/lesson",
			"mailto:student@upsolve.study",
			"#section-2",
			"/docs/getting-started",
			"./notes.md",
			"../index.html",
			"chapter1/page.html",
		];
		for (const url of safe) {
			assert.equal(sanitizeMarkdownUrl(url), url, `must preserve safe link URL: ${url}`);
		}
	});

	it("blocks dangerous schemes, mailto, and fragments in sanitizeMarkdownImageUrl & StaticMarkdownImage", () => {
		for (const bad of [
			"javascript:alert(1)",
			"j\ta\nv\ra\nscript:alert(1)",
			"vbscript:msgbox(1)",
			"data:text/html,<script>alert(1)</script>",
			"data:image/svg+xml,<svg onload=alert(1)>",
			"mailto:a@b.com",
			"#anchor",
			"//evil.example/pixel.png",
		]) {
			assert.equal(sanitizeMarkdownImageUrl(bad), null, `image URL blocked: ${JSON.stringify(bad)}`);
			const html = renderToStaticMarkup(<StaticMarkdownImage src={bad} alt="bad" />);
			assert.equal(html, "", `StaticMarkdownImage must render nothing for unsafe src: ${bad}`);
		}

		for (const ok of ["https://example.com/img.png", "http://example.com/a.jpg", "/assets/fig.png", "./fig.png"]) {
			assert.equal(sanitizeMarkdownImageUrl(ok), ok);
		}
		const safeHtml = renderToStaticMarkup(<StaticMarkdownImage src="https://example.com/fig.png" alt="Diagram" />);
		const { document } = parseHTML(safeHtml);
		const img = document.querySelector("img")!;
		assert.equal(img.getAttribute("src"), "https://example.com/fig.png");
		assert.ok(document.querySelector('[data-streamdown="image-wrapper"]')!.classList.contains("max-w-full"));
	});

	it("MarkdownLink enforces rel='noopener noreferrer' on every target='_blank' link and neutralizes unsafe hrefs", () => {
		// External link with no rel or custom rel gets noopener + noreferrer
		const htmlDefault = renderToStaticMarkup(
			<StreamdownContext.Provider value={{ controls: false, isAnimating: false, lineNumbers: true, mode: "static", shikiTheme: ["github-light", "github-dark"], linkSafety: { enabled: false } }}>
				<MarkdownLink href="https://example.com/very-long-unbroken-segment-without-spaces">Read</MarkdownLink>
			</StreamdownContext.Provider>,
		);
		const docDefault = parseHTML(htmlDefault).document;
		const aDefault = docDefault.querySelector("a")!;
		assert.equal(aDefault.getAttribute("href"), "https://example.com/very-long-unbroken-segment-without-spaces");
		assert.equal(aDefault.getAttribute("target"), "_blank");
		assert.equal(aDefault.getAttribute("rel"), "noopener noreferrer");
		assert.ok(aDefault.classList.contains("wrap-anywhere"));

		// Custom rel="nofollow" with target="_blank" still enforces noopener + noreferrer
		const htmlCustomRel = renderToStaticMarkup(
			<StreamdownContext.Provider value={{ controls: false, isAnimating: false, lineNumbers: true, mode: "static", shikiTheme: ["github-light", "github-dark"], linkSafety: { enabled: false } }}>
				<MarkdownLink href="/local" target="_blank" rel="nofollow">Local</MarkdownLink>
			</StreamdownContext.Provider>,
		);
		const relTokens = new Set(parseHTML(htmlCustomRel).document.querySelector("a")!.getAttribute("rel")!.split(/\s+/));
		assert.ok(relTokens.has("nofollow"));
		assert.ok(relTokens.has("noopener"));
		assert.ok(relTokens.has("noreferrer"));

		// Unsafe href never renders an <a> or href attribute
		for (const unsafe of ["javascript:alert(1)", "j\ta\nv\ra\nscript:alert(1)", "vbscript:msgbox(1)", "data:text/html,<b>hi</b>"]) {
			const htmlUnsafe = renderToStaticMarkup(
				<StreamdownContext.Provider value={{ controls: false, isAnimating: false, lineNumbers: true, mode: "static", shikiTheme: ["github-light", "github-dark"], linkSafety: { enabled: false } }}>
					<MarkdownLink href={unsafe}>Click me</MarkdownLink>
				</StreamdownContext.Provider>,
			);
			const docUnsafe = parseHTML(`<html><body>${htmlUnsafe}</body></html>`).document;
			assert.equal(docUnsafe.querySelector("a"), null, `no <a> for ${unsafe}`);
			assert.equal(docUnsafe.querySelector("[href]"), null, `no href attr for ${unsafe}`);
			assert.equal(docUnsafe.body.textContent, "Click me");
		}

		// Incomplete streaming link renders inert span
		const htmlIncomplete = renderToStaticMarkup(
			<StreamdownContext.Provider value={{ controls: false, isAnimating: true, lineNumbers: true, mode: "streaming", shikiTheme: ["github-light", "github-dark"], linkSafety: { enabled: false } }}>
				<MarkdownLink href="streamdown:incomplete-link">Loading</MarkdownLink>
			</StreamdownContext.Provider>,
		);
		const docIncomplete = parseHTML(htmlIncomplete).document;
		assert.equal(docIncomplete.querySelector("a"), null);
		assert.equal(docIncomplete.querySelector('[data-incomplete="true"]')?.textContent, "Loading");
	});

	it("MarkdownLink interactive link-safety modal opens confirmed safe URLs with noopener,noreferrer", async () => {
		await withDom(async (dom) => {
			const container = dom.document.querySelector("#root")!;
			const root = createRoot(container);
			const opened: Array<[string | URL | undefined, string | undefined, string | undefined]> = [];
			dom.window.open = ((url?: string | URL, target?: string, features?: string) => {
				opened.push([url, target, features]);
				return null;
			}) as typeof dom.window.open;

			try {
				await act(async () => {
					root.render(
						<StreamdownContext.Provider
							value={{
								controls: false,
								isAnimating: false,
								lineNumbers: true,
								mode: "static",
								shikiTheme: ["github-light", "github-dark"],
								linkSafety: { enabled: true },
							}}
						>
							<MarkdownLink href="https://example.invalid/paper">Open Paper</MarkdownLink>
						</StreamdownContext.Provider>,
					);
				});
				const trigger = container.querySelector('button[data-streamdown="link"]')!;
				assert.ok(trigger);
				await act(async () => {
					trigger.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
				});
				const modal = container.querySelector('[data-streamdown="link-safety-modal"]')!;
				assert.ok(modal);
				assert.ok(modal.querySelector('[role="dialog"]'));
				const openBtn = [...modal.querySelectorAll("button")].find((b) => b.textContent?.includes("Open link"))!;
				await act(async () => {
					openBtn.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
				});
				assert.deepEqual(opened, [["https://example.invalid/paper", "_blank", "noopener,noreferrer"]]);
				assert.equal(container.querySelector('[data-streamdown="link-safety-modal"]'), null);
			} finally {
				await act(async () => root.unmount());
			}
		});
	});

	it("HostMarkdown and MessageResponse block dangerous link schemes and keep safe links working", () => {
		const md = [
			"[JS](javascript:alert(1))",
			"[VBS](vbscript:msgbox(1))",
			"[Data](data:text/html,<script>alert(1)</script>)",
			'<a href="j&#x09;avascript:alert(1)">Obfuscated</a>',
			"[HTTPS](https://example.invalid/docs)",
			"[Mail](mailto:hi@example.invalid)",
			"[Hash](#section-1)",
			"[Rel](/guide/intro)",
		].join("\n\n");
		const hostDoc = parseHTML(renderToStaticMarkup(<HostMarkdown text={md} />)).document;
		const chatDoc = parseHTML(
			renderToStaticMarkup(<MessageResponse mode="static" linkSafety={{ enabled: false }}>{md}</MessageResponse>),
		).document;

		for (const doc of [hostDoc, chatDoc]) {
			const hrefs = [...doc.querySelectorAll("a")].map((a) => a.getAttribute("href"));
			assert.ok(hrefs.includes("https://example.invalid/docs"));
			assert.ok(hrefs.includes("mailto:hi@example.invalid"));
			assert.ok(hrefs.includes("#section-1"));
			assert.ok(hrefs.includes("/guide/intro"));
			for (const a of doc.querySelectorAll("a")) {
				const href = a.getAttribute("href") ?? "";
				assert.doesNotMatch(href, /^\s*(?:javascript|vbscript|data):/i);
				if (a.getAttribute("target") === "_blank") {
					const tokens = new Set((a.getAttribute("rel") ?? "").split(/\s+/));
					assert.ok(tokens.has("noopener"), `missing noopener on ${href}`);
					assert.ok(tokens.has("noreferrer"), `missing noreferrer on ${href}`);
				}
			}
		}
	});

	it("guards tables, fenced code blocks, inline code, math, blockquotes, and HostMarkdown against narrow-viewport overflow", () => {
		const md = [
			"Inline `super_long_unbroken_identifier_that_would_overflow_a_320px_viewport_without_wrapping`.",
			"",
			"https://example.invalid/very/long/unbroken/url/segment/that/must/wrap/cleanly/on/mobile",
			"",
			"| Column A | Column B | Column C |\n| --- | --- | --- |\n| one | two | three |",
			"",
			"```ts\nconst longLine = 'x'.repeat(200);\n```",
			"",
			"$$\n\\sum_{i=1}^{n} x_i = y\n$$",
			"",
			"> [!IMPORTANT]\n> SuperLongUnbrokenTokenInsideCallout",
		].join("\n");

		const hostHtml = renderToStaticMarkup(<HostMarkdown text={md} />);
		const doc = parseHTML(hostHtml).document;

		const prose = doc.querySelector(".lh-prose")!;
		assert.ok(prose.classList.contains("min-w-0"));
		assert.ok(prose.classList.contains("max-w-full"));

		const inlineCode = doc.querySelector('[data-streamdown="inline-code"]')!;
		assert.match(inlineCode.getAttribute("style") ?? "", /overflow-wrap:\s*anywhere/i);

		const tableWrapper = doc.querySelector('[data-testid="md-table"]')!;
		assert.ok(tableWrapper.classList.contains("min-w-0"));
		assert.ok(tableWrapper.classList.contains("max-w-full"));
		const table = tableWrapper.querySelector('table[data-streamdown="table"]')!;
		assert.equal(table.parentElement?.className, "overflow-x-auto");

		const codeWrapper = doc.querySelector('[data-testid="md-code"]')!;
		assert.ok(codeWrapper.classList.contains("min-w-0"));
		assert.ok(codeWrapper.classList.contains("max-w-full"));

		const mathWrapper = doc.querySelector('[data-testid="md-math"]')!;
		assert.ok(mathWrapper.classList.contains("min-w-0"));
		assert.ok(mathWrapper.classList.contains("max-w-full"));

		const callout = doc.querySelector('[data-testid="md-callout"]')!;
		assert.ok(callout.classList.contains("min-w-0"));
		assert.ok(callout.classList.contains("max-w-full"));
	});
});

// ─── 2. Mermaid Hardening & Accessible Error Fallback ───

describe("Wave 4 — Mermaid rendering security, concurrency, cleanup, and error fallback", () => {
	it("enforces securityLevel: 'strict' and suppressErrorRendering in both light and dark modes", () => {
		for (const mode of ["light", "dark"] as const) {
			const cfg = mermaidConfig(mode);
			assert.equal(cfg.securityLevel, "strict");
			assert.equal(cfg.suppressErrorRendering, true);
			assert.equal(cfg.theme, mode === "dark" ? "dark" : "default");
		}
	});

	it("sanitizes Mermaid SVG output before returning while preserving flowchart foreignObject labels", async (t) => {
		t.mock.method(mermaid, "initialize", () => {});
		t.mock.method(mermaid, "render", async () => ({
			svg:
				'<svg viewBox="0 0 200 100" onload="alert(1)">' +
				"<style>@import url('https://evil.invalid/s.css'); .node rect{fill:#333}</style>" +
				"<script>alert('xss')</script>" +
				'<g><foreignObject width="80" height="24"><div xmlns="http://www.w3.org/1999/xhtml" onclick="evil()">Safe Label<script>evil()</script></div></foreignObject></g>' +
				'<a href="javascript:alert(1)" xlink:href="j&#x09;avascript:alert(2)"><text>Click</text></a>' +
				'<a href="https://example.invalid/safe"><text>Safe Link</text></a>' +
				'<set attributeName="href" to="javascript:alert(3)"/>' +
				"</svg>",
			diagramType: "flowchart-v2",
		}));

		const svg = await renderMermaid("graph TD\nA --> B", "dark");
		assert.doesNotMatch(svg, /<script/i);
		assert.doesNotMatch(svg, /\bonload\b/i);
		assert.doesNotMatch(svg, /\bonclick\b/i);
		assert.doesNotMatch(svg, /javascript:/i);
		assert.doesNotMatch(svg, /@import/i);
		assert.doesNotMatch(svg, /<set\b/i);
		assert.match(svg, /Safe Label/, "legitimate flowchart foreignObject label survives");
		assert.match(svg, /\.node rect\{fill:#333\}/, "safe CSS rules survive");
		assert.match(svg, /https:\/\/example\.invalid\/safe/, "safe link survives");
	});

	it("rejects empty and oversized diagram sources before invoking Mermaid", async (t) => {
		const renderMock = t.mock.method(mermaid, "render", async () => {
			assert.fail("mermaid.render must not be called for invalid/oversized input");
		});
		await assert.rejects(renderMermaid("   \n\t ", "dark"), /Empty diagram source/);
		await assert.rejects(
			renderMermaid(`graph TD\n${"A --> B\n".repeat(Math.ceil(MAX_MERMAID_SOURCE_CHARS / 6))}`, "light"),
			/exceeds maximum length/,
		);
		assert.equal(renderMock.mock.callCount(), 0);
	});

	it("cleans up orphaned DOM nodes left in document.body on both success and syntax error", async (t) => {
		await withDom(async (dom) => {
			t.mock.method(mermaid, "initialize", () => {});
			t.mock.method(mermaid, "render", async (id: string, chart: string) => {
				const wrapper = dom.document.createElement("div");
				wrapper.id = `d${id}`;
				const svgEl = dom.document.createElement("svg");
				svgEl.id = id;
				wrapper.appendChild(svgEl);
				dom.document.body.appendChild(wrapper);
				if (chart.includes("broken")) {
					throw new Error("Syntax error in diagram");
				}
				return { svg: '<svg viewBox="0 0 100 50"><text>OK</text></svg>', diagramType: "flowchart-v2" };
			});

			const ok = await renderMermaid("graph TD\nA --> B", "dark");
			assert.match(ok, /OK/);
			assert.equal(dom.document.body.querySelectorAll("[id^='lh-mermaid-'], [id^='dlh-mermaid-']").length, 0);

			await assert.rejects(renderMermaid("broken syntax", "dark"), /Syntax error in diagram/);
			assert.equal(dom.document.body.querySelectorAll("[id^='lh-mermaid-'], [id^='dlh-mermaid-']").length, 0);
		});
	});

	it("serializes concurrent renders and immediately unblocks newer renders when an in-flight render is aborted", async (t) => {
		t.mock.method(mermaid, "initialize", () => {});
		const first = deferred<Awaited<ReturnType<typeof mermaid.render>>>();
		const order: string[] = [];
		t.mock.method(mermaid, "render", async (_id: string, chart: string) => {
			order.push(`start:${chart}`);
			if (chart === "slow-1") {
				const res = await first.promise;
				order.push(`end:${chart}`);
				return res;
			}
			order.push(`end:${chart}`);
			return { svg: `<svg><text>${chart}</text></svg>`, diagramType: "flowchart-v2" };
		});

		const ac1 = new AbortController();
		const p1 = renderMermaid("slow-1", "dark", ac1.signal);
		const p2 = renderMermaid("fast-2", "light");

		// Wait a tick: slow-1 started, fast-2 is queued behind it.
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(order, ["start:slow-1"]);

		// Aborting slow-1 immediately rejects p1 and lets fast-2 run without waiting for first.promise.
		ac1.abort();
		await assert.rejects(p1, { name: "AbortError" });
		const svg2 = await p2;
		assert.match(svg2, /fast-2/);
		assert.deepEqual(order, ["start:slow-1", "start:fast-2", "end:fast-2"]);

		// Settling the retired promise later causes no error or unhandled rejection.
		first.resolve({ svg: "<svg><text>retired</text></svg>", diagramType: "flowchart-v2" });
		await Promise.resolve();
	});

	it("MermaidError renders role='alert' and narrow-viewport wrapping/scrolling containers", () => {
		for (const displayOnly of [false, true]) {
			const html = renderToStaticMarkup(
				<MermaidError
					chart={"graph TD\nA --> SuperLongUnbrokenIdentifierForMobileOverflowTest"}
					error="ParseError: unexpected token near SuperLongErrorTokenWithoutSpaces"
					retry={() => {}}
					displayOnly={displayOnly}
				/>,
			);
			const { document } = parseHTML(html);
			const card = document.querySelector('[data-streamdown="mermaid-error"]')!;
			assert.equal(card.getAttribute("role"), "alert");
			assert.ok(card.classList.contains("min-w-0"));
			assert.ok(card.classList.contains("max-w-full"));
			const pre = card.querySelector("pre")!;
			assert.ok(pre.classList.contains("max-w-full"));
			assert.ok(pre.classList.contains("overflow-auto"));
			assert.ok(pre.classList.contains("whitespace-pre-wrap"));
		}
	});
});

// ─── 3. Deep SVG Sanitization & Learner Image Embedding ───

describe("Wave 4 — SVG sanitization (core + component) & embedLearnerImage", () => {
	const LEGIT_FIGURE =
		'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160" viewBox="0 0 320 160">' +
		"<style>text{font-family:Arial,Helvetica,sans-serif;fill:#202830}</style>" +
		'<defs><marker id="arrow"><path d="M0 0L5 5"/></marker></defs>' +
		'<path marker-end="url(#arrow)" style="fill:url(#grad1)" d="M0 0L20 20"/>' +
		"<!-- benign comment -->" +
		"<text>θ &amp; φ: 50% #1</text>" +
		"</svg>";

	for (const [label, sanitize] of [
		["core sanitizeSvg", sanitizeCoreSvg],
		["component sanitizeSvg", sanitizeComponentSvg],
	] as const) {
		it(`${label}: preserves legitimate diagram SVG byte-for-byte`, () => {
			assert.equal(sanitize(LEGIT_FIGURE), LEGIT_FIGURE);
			assert.equal(sanitize(sanitize(LEGIT_FIGURE)), LEGIT_FIGURE, "idempotent");
		});

		it(`${label}: strips scripts, foreignObject, event handlers, dangerous hrefs, animations, and external CSS`, () => {
			const attacks: Array<[string, string, RegExp]> = [
				["paired script", "<svg><script>alert(1)</script><rect/></svg>", /<script|alert\(1\)/i],
				["mixed-case & prefixed script", "<svg><svg:ScRiPt>evil()</svg:ScRiPt><rect/></svg>", /script|evil\(\)/i],
				["unclosed script", "<svg><script>alert(1)", /<script|alert/i],
				["foreignObject by default", '<svg><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">X</div></foreignObject></svg>', /foreignObject|div/i],
				["mixed-case & spaced event attr", '<svg OnLoAd = "alert(1)" onClick=\'x()\'><rect/></svg>', /onload|onclick/i],
				["unquoted event attr", "<svg onload=alert(1)><rect onerror=evil()/></svg>", /onload|onerror|alert|evil/i],
				["slash-separated event attr", "<svg/onload=alert(1)><rect/onclick=evil()/></svg>", /onload|onclick|alert|evil/i],
				["namespaced event attr", '<svg ev:onclick="alert(1)"/>', /onclick|alert/i],
				["javascript href", '<svg><a href="javascript:alert(1)"><text>x</text></a></svg>', /javascript:/i],
				["vbscript xlink:href", '<svg><a xlink:href="vbscript:msgbox(1)"><text>x</text></a></svg>', /vbscript:/i],
				["data:text/html href", '<svg><a href="data:text/html,<script>alert(1)</script>"><text>x</text></a></svg>', /data:text\/html/i],
				["data:image/svg+xml image", '<svg><image href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>', /data:image\/svg/i],
				["entity-encoded javascript href", '<svg><a href="&#106;&#x61;vascript&colon;alert(1)"><text>x</text></a></svg>', /href=/i],
				["control-char obfuscated href", '<svg><a href="j&#x09;a&#x0a;vascript:alert(1)"><text>x</text></a></svg>', /href=/i],
				["custom namespace href alias", '<svg xmlns:l="http://www.w3.org/1999/xlink"><use l:href="javascript:alert(1)"/></svg>', /l:href|javascript/i],
				["animate targeting href", '<svg><a><animate attributeName="href" to="javascript:alert(1)"/></a></svg>', /<animate|javascript/i],
				["set targeting xlink:href", '<svg><a><set attributeName="xlink:href" to="https://evil.invalid"/></a></svg>', /<set|evil\.invalid/i],
				["set targeting entity-encoded href", '<svg><a><set attributeName="&#104;ref" to="https://evil.invalid"/></a></svg>', /<set|evil\.invalid/i],
				["set targeting onload", '<svg><rect><set attributeName="onload" to="alert(1)"/></rect></svg>', /<set|onload/i],
				["xml-stylesheet PI", '<?xml-stylesheet type="text/xsl" href="https://evil.invalid/x.xsl"?><svg/>', /xml-stylesheet|evil\.invalid/i],
				["DOCTYPE entity", '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg/>', /DOCTYPE|ENTITY/i],
				["style @import", '<svg><style>@import url("https://evil.invalid/a.css"); text{fill:red}</style></svg>', /@import|evil\.invalid/i],
				["style CSS-escaped @import", '<svg><style>@\\69mport "https://evil.invalid/a.css";</style></svg>', /evil\.invalid|import/i],
				["CDATA @import inside style", '<svg><style><![CDATA[@import url("https://evil.invalid/a.css");]]></style></svg>', /@import|evil\.invalid/i],
				["inline style escaped external url", '<svg><rect style="fill:u\\72l(https://evil.invalid/a.svg#x)"/></svg>', /evil\.invalid/i],
				["presentation attr external url", '<svg><path fill="url(https://evil.invalid/a.svg#x)" d="M0 0"/></svg>', /evil\.invalid/i],
				["xml:base hijacking", '<svg xml:base="https://evil.invalid/"><use href="#a"/></svg>', /xml:base|evil\.invalid/i],
				["external image fetch", '<svg><image href="https://evil.invalid/track.png"/></svg>', /evil\.invalid/i],
			];

			for (const [name, input, forbidden] of attacks) {
				const cleaned = sanitize(input);
				assert.doesNotMatch(cleaned, forbidden, `${label} failed to neutralize: ${name} -> ${cleaned}`);
			}

			// Benign animation & inline raster PNG survive cleanly
			const safeAnim = '<svg><circle cx="10" r="5"><animate attributeName="r" from="5" to="10" dur="1s"/></circle></svg>';
			assert.equal(sanitize(safeAnim), safeAnim);
			const safeRaster = '<svg><image href="data:image/png;base64,AAAA" width="10" height="10"/></svg>';
			assert.equal(sanitize(safeRaster), safeRaster);
		});
	}

	it("embedLearnerImage sanitizes SVG payloads and rejects malformed snapshot MIME/base64 injection", () => {
		const maliciousSvg =
			'<svg xmlns="http://www.w3.org/2000/svg" onload="evil()"><script>evil()</script><image href="learner-image" width="10" height="10"/></svg>';
		const embedded = embedLearnerImage(maliciousSvg, { mimeType: "image/png", data: "AAAA", width: 10, height: 10 });
		assert.doesNotMatch(embedded, /<script|onload/i);
		assert.match(embedded, /href="data:image\/png;base64,AAAA"/);

		const cleanSvg = '<svg xmlns="http://www.w3.org/2000/svg"><image href="learner-image" width="10" height="10"/></svg>';
		// Attribute breakout attempt in snapshot data must be refused
		const breakout = embedLearnerImage(cleanSvg, {
			mimeType: "image/png",
			data: 'AAAA" onload="alert(1)',
			width: 10,
			height: 10,
		});
		assert.doesNotMatch(breakout, /onload|alert/i);
		assert.match(breakout, /href="learner-image"/);

		// Invalid MIME type must be refused
		const badMime = embedLearnerImage(cleanSvg, {
			mimeType: "image/svg+xml" as "image/png",
			data: "AAAA",
			width: 10,
			height: 10,
		});
		assert.doesNotMatch(badMime, /image\/svg\+xml/);
	});

	it("SvgImage returns null for empty input and ignores non-finite width values", () => {
		assert.equal(renderToStaticMarkup(<SvgImage svg="" />), "");
		assert.equal(renderToStaticMarkup(<SvgImage svg="   " />), "");
		const html = renderToStaticMarkup(<SvgImage svg='<svg xmlns="http://www.w3.org/2000/svg"/>' width={Number.NaN} />);
		const img = parseHTML(html).document.querySelector("img")!;
		assert.equal(img.getAttribute("width"), null);
	});
});

// ─── 4. Demo & Visual Cards Hardening ───

describe("Wave 4 — DemoOutputCard & VisualOutputCard security, framing, and accessibility", () => {
	it("buildDemoSrcDoc injects bridge before the final </body>, ignoring earlier literal strings", () => {
		const html = '<!doctype html><html><body><script>const s = "</body>";</script><p>hi</p></body></html>';
		const srcDoc = buildDemoSrcDoc(html);
		const firstClose = srcDoc.indexOf("</body>");
		const lastClose = srcDoc.lastIndexOf("</body>");
		const bridgeAt = srcDoc.indexOf("demo-resize");
		assert.ok(firstClose < bridgeAt, "bridge must not split the JS string literal");
		assert.ok(bridgeAt < lastClose, "bridge must sit before the real closing body tag");
	});

	it("reduceDemoBridgeState caps excessively long error strings", () => {
		const huge = "E".repeat(5000);
		const next = reduceDemoBridgeState(INITIAL_DEMO_BRIDGE_STATE, { type: "demo-error", message: huge });
		assert.equal(next.error?.length, 500);
	});

	it("DemoOutputCard enforces sandbox='allow-scripts' without allow-same-origin, referrerPolicy, accessible fallback title, and error roles", () => {
		const okDoc = parseHTML(
			renderToStaticMarkup(<DemoOutputCard output={{ title: "   ", html: "<p>demo</p>", tested: true }} />),
		).document;
		const card = okDoc.querySelector('[data-testid="demo-card"]')!;
		assert.ok(card.classList.contains("min-w-0"));
		assert.ok(card.classList.contains("max-w-full"));
		const iframe = okDoc.querySelector("iframe")!;
		assert.equal(iframe.getAttribute("sandbox"), "allow-scripts");
		assert.ok(!iframe.getAttribute("sandbox")!.includes("allow-same-origin"));
		assert.equal(iframe.getAttribute("referrerpolicy") ?? iframe.getAttribute("referrerPolicy"), "no-referrer");
		assert.equal(iframe.getAttribute("title"), "Interactive demo");

		const failedDoc = parseHTML(
			renderToStaticMarkup(<DemoOutputCard output={{ title: "T", html: "", tested: true, notes: "Failed build" }} />),
		).document;
		assert.equal(failedDoc.querySelector('[data-testid="demo-card-failed"]')?.getAttribute("role"), "alert");

		const chipDoc = parseHTML(
			renderToStaticMarkup(<DemoErrorChip title="Demo" message="ReferenceError: x is not defined" />),
		).document;
		assert.equal(chipDoc.querySelector('[data-testid="demo-error-chip"]')?.getAttribute("role"), "alert");
	});

	it("DemoFrame ignores spoofed postMessages with null source or non-opaque origin", async () => {
		await withDom(async (dom) => {
			const container = dom.document.querySelector("#root")!;
			const root = createRoot(container);
			try {
				await act(async () => {
					root.render(
						<InteractionLayersProvider>
							<DemoOutputCard output={{ title: "Pendulum", html: "<p>ok</p>", tested: true }} />
						</InteractionLayersProvider>,
					);
				});
				const iframe = container.querySelector("iframe")!;
				// Spoofed null-source message (when iframe.contentWindow is null in linkedom) must be ignored
				await act(async () => {
					const evt = new dom.window.Event("message") as MessageEvent;
					Object.defineProperty(evt, "source", { value: null });
					Object.defineProperty(evt, "origin", { value: "null" });
					Object.defineProperty(evt, "data", { value: { type: "demo-error", message: "spoofed" } });
					dom.window.dispatchEvent(evt);
				});
				assert.equal(container.querySelector('[data-testid="demo-error-chip"]'), null);

				// Attach fake contentWindow and verify non-opaque origin is rejected while opaque origin is accepted
				const fakeWin = {};
				Object.defineProperty(iframe, "contentWindow", { value: fakeWin, configurable: true });
				await act(async () => {
					const badOrigin = new dom.window.Event("message") as MessageEvent;
					Object.defineProperty(badOrigin, "source", { value: fakeWin });
					Object.defineProperty(badOrigin, "origin", { value: "https://evil.invalid" });
					Object.defineProperty(badOrigin, "data", { value: { type: "demo-error", message: "evil-origin" } });
					dom.window.dispatchEvent(badOrigin);
				});
				assert.equal(container.querySelector('[data-testid="demo-error-chip"]'), null);

				await act(async () => {
					const validMsg = new dom.window.Event("message") as MessageEvent;
					Object.defineProperty(validMsg, "source", { value: fakeWin });
					Object.defineProperty(validMsg, "origin", { value: "null" });
					Object.defineProperty(validMsg, "data", { value: { type: "demo-error", message: "real error" } });
					dom.window.dispatchEvent(validMsg);
				});
				assert.match(container.querySelector('[data-testid="demo-error-chip"]')?.textContent ?? "", /real error/);
			} finally {
				await act(async () => root.unmount());
			}
		});
	});

	it("svgNaturalWidth ignores comments and data-width lookalike attributes", () => {
		assert.equal(svgNaturalWidth('<!-- <svg width="999"> --><svg data-width="888" width="240"></svg>'), 240);
		assert.equal(svgNaturalWidth('<svg data-width="888" viewBox="0 0 100 100"></svg>'), null);
	});

	it("VisualOutputCard sanitizes active SVG markup on download and marks failure states with role='alert'", async () => {
		const failedDoc = parseHTML(
			renderToStaticMarkup(<VisualOutputCard output={{ svg: "", notes: "Could not draw" }} />),
		).document;
		assert.equal(failedDoc.querySelector('[data-testid="visual-card-failed"]')?.getAttribute("role"), "alert");

		await withDom(async (dom) => {
			const container = dom.document.querySelector("#root")!;
			const root = createRoot(container);
			const origCreateUrl = URL.createObjectURL;
			const origRevokeUrl = URL.revokeObjectURL;
			const origCreateElement = dom.document.createElement;
			let downloadedBlob: Blob | undefined;
			let revokedUrl: string | undefined;
			URL.createObjectURL = (blob) => {
				downloadedBlob = blob as Blob;
				return "blob:sanitized-svg";
			};
			URL.revokeObjectURL = (url) => {
				revokedUrl = url;
			};
			dom.document.createElement = ((...args: Parameters<typeof origCreateElement>) => {
				const el = origCreateElement.apply(dom.document, args);
				if (args[0] === "a") el.click = () => {};
				return el;
			}) as typeof origCreateElement;

			const activeSvg =
				'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" onload="alert(1)">' +
				"<script>alert(1)</script>" +
				'<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">X</div></foreignObject>' +
				'<a href="javascript:alert(2)"><circle cx="40" cy="40" r="20"/></a>' +
				"</svg>";
			try {
				await act(async () => {
					root.render(
						<InteractionLayersProvider>
							<VisualOutputCard output={{ svg: activeSvg }} />
						</InteractionLayersProvider>,
					);
				});
				await act(async () => {
					container
						.querySelector('[data-testid="visual-download"]')!
						.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
				});
				assert.ok(downloadedBlob);
				const text = await downloadedBlob.text();
				assert.doesNotMatch(text, /<script|onload|foreignObject|javascript:/i);
				assert.match(text, /<circle cx="40" cy="40" r="20"\/>/);
				assert.equal(revokedUrl, "blob:sanitized-svg");
			} finally {
				try {
					await act(async () => root.unmount());
				} finally {
					URL.createObjectURL = origCreateUrl;
					URL.revokeObjectURL = origRevokeUrl;
					dom.document.createElement = origCreateElement;
				}
			}
		});
	});
});

// ─── 5. Download Filename Sanitization & Blob URL Leak Safety ───

describe("Wave 4 — Download filename sanitization & blob URL revocation", () => {
	it("sanitizeDownloadFilename strips path traversal, NUL/control/BiDi chars, and Windows reserved chars/names", () => {
		assert.equal(sanitizeDownloadFilename("figure.svg"), "figure.svg");
		assert.equal(sanitizeDownloadFilename("IMG_0042.HEIC.png"), "IMG_0042.HEIC.png");
		assert.equal(sanitizeDownloadFilename("page 3.jpg"), "page 3.jpg");
		assert.equal(sanitizeDownloadFilename("../../etc/passwd"), "passwd");
		assert.equal(sanitizeDownloadFilename("..\\..\\Windows\\System32\\evil.svg"), "evil.svg");
		assert.equal(sanitizeDownloadFilename("../.."), "download");
		assert.equal(sanitizeDownloadFilename("..."), "download");
		assert.equal(sanitizeDownloadFilename(".hidden"), "hidden");
		assert.equal(sanitizeDownloadFilename("file\u0000name\r\n\t.svg"), "filename.svg");
		assert.equal(sanitizeDownloadFilename("photo\u202Egpj.exe"), "photogpj.exe");
		assert.equal(sanitizeDownloadFilename('a<b:c"d|e?f*g>.svg'), "a-b-c-d-e-f-g-.svg");
		assert.equal(sanitizeDownloadFilename("CON.svg"), "_CON.svg");
		assert.equal(sanitizeDownloadFilename("nul"), "_nul");
		assert.equal(sanitizeDownloadFilename("COM1.html"), "_COM1.html");
		assert.equal(sanitizeDownloadFilename("lpt9.png"), "_lpt9.png");
		assert.equal(sanitizeDownloadFilename("   "), "download");
		assert.equal(sanitizeDownloadFilename(""), "download");

		const longName = `${"a".repeat(200)}.html`;
		const truncated = sanitizeDownloadFilename(longName);
		assert.ok(truncated.length <= 128);
		assert.ok(truncated.endsWith(".html"));
		assert.doesNotMatch(truncated, /[\\/]|(?:\.\.)/);
	});

	it("slugFilename handles Windows reserved names, control chars, trailing hyphens, and empty titles", () => {
		assert.equal(slugFilename("CON"), "demo-con");
		assert.equal(slugFilename("NUL"), "demo-nul");
		assert.equal(slugFilename("com1"), "demo-com1");
		assert.equal(slugFilename("LPT9"), "demo-lpt9");
		assert.equal(slugFilename("foo\u0000bar\r\nbaz"), "foobarbaz");
		assert.equal(slugFilename(""), "demo");
		assert.equal(slugFilename("../../../"), "demo");
		const capped = slugFilename(`${"word ".repeat(30)}end`);
		assert.ok(capped.length <= 64);
		assert.ok(!capped.endsWith("-"));
	});

	it("downloadFile sanitizes download attribute and always revokes blob URLs even on repeated calls or click failure", async () => {
		await withDom(async (dom) => {
			const origCreateUrl = URL.createObjectURL;
			const origRevokeUrl = URL.revokeObjectURL;
			const origCreateElement = dom.document.createElement;
			const created: string[] = [];
			const revoked: string[] = [];
			const downloads: string[] = [];
			let shouldThrow = false;

			URL.createObjectURL = () => {
				const u = `blob:test-${created.length + 1}`;
				created.push(u);
				return u;
			};
			URL.revokeObjectURL = (u) => {
				revoked.push(u);
			};
			dom.document.createElement = ((...args: Parameters<typeof origCreateElement>) => {
				const el = origCreateElement.apply(dom.document, args);
				if (args[0] === "a") {
					el.click = () => {
						downloads.push(el.getAttribute("download") ?? "");
						if (shouldThrow) throw new Error("click failed");
					};
				}
				return el;
			}) as typeof origCreateElement;

			try {
				downloadFile("../../evil:name?.html", "<p>1</p>", "text/html");
				downloadFile("CON.svg", "<svg/>", "image/svg+xml");
				shouldThrow = true;
				assert.throws(() => downloadFile("boom.txt", "x", "text/plain"), /click failed/);
				assert.deepEqual(downloads, ["evil-name-.html", "_CON.svg", "boom.txt"]);
				assert.deepEqual(revoked, created, "every created object URL is revoked, even when click throws");
			} finally {
				URL.createObjectURL = origCreateUrl;
				URL.revokeObjectURL = origRevokeUrl;
				dom.document.createElement = origCreateElement;
			}
		});
	});
});
