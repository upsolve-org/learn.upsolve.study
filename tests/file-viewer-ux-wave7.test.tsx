/**
 * Wave 7: File Viewer, clickable draft FilePathChip, and reliable attachment
 * collection / upload UX tests:
 *   - FileViewerPanel: PDF fetch validation (no raw JSON 404/401/500 in iframe),
 *     accessible role="alert" error view + Retry for PDF and text previews,
 *     blob URL creation + revokeObjectURL cleanup + fallback when createObjectURL
 *     is unavailable, Download link alongside Open in new tab, MAX_PREVIEW_CHARS
 *     truncation banner, and responsive overlay classes.
 *   - FilePathChip + PathInput + Composer: clickable `/uploads/...` draft chips
 *     inside contentEditable with mousedown preventDefault, Enter/Space keydown
 *     isolation, and atomic editing preservation.
 *   - uploaded-attachments: special filenames with spaces, underscores, and
 *     parentheses across parseComposerTokens, parseUploadedAttachmentPath,
 *     collectUploadedAttachments, collectUploadedAttachmentsFromMessages (user,
 *     assistant, tool input/output, steers, practice thinking), and
 *     mergeActiveUploadedFile (draft preview before sending).
 *   - AttachFilesButton: zero silent drops on empty responses, invalid paths, or
 *     disconnected editors; end-to-end upload -> draft chip click -> viewer open.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import { FileViewerPanel, MAX_PREVIEW_CHARS } from "../components/file-viewer-panel.tsx";
import { FilePathChip, FileViewerContext } from "../components/file-path-chip.tsx";
import { Composer } from "../components/composer.tsx";
import { InteractionLayersProvider } from "../components/interaction-layers.tsx";
import { PATH_SOURCE_ATTRIBUTE, readPathInput, restorePathSelection } from "../components/path-input-dom.ts";
import {
	collectUploadedAttachments,
	collectUploadedAttachmentsFromMessages,
	mergeActiveUploadedFile,
	parseComposerTokens,
	parseUploadedAttachmentPath,
	quoteFilePath,
	type LhViewMessage,
	type UploadedAttachmentRef,
} from "../src/core/index.ts";

let dispose: (() => Promise<void>) | undefined;
let restoreGlobals: (() => void) | undefined;

afterEach(async () => {
	await dispose?.();
	restoreGlobals?.();
	dispose = undefined;
	restoreGlobals = undefined;
});

function installDom(extra: Record<string, unknown> = {}) {
	const { window: win, document: doc } = parseHTML("<html><body><div id='root'></div></body></html>");
	let active: Element = doc.body;
	Object.defineProperty(doc, "activeElement", { get: () => active });
	const selection = {
		anchorNode: null as Node | null,
		anchorOffset: 0,
		focusNode: null as Node | null,
		focusOffset: 0,
		setBaseAndExtent(anchorNode: Node, anchorOffset: number, focusNode: Node, focusOffset: number) {
			Object.assign(this, { anchorNode, anchorOffset, focusNode, focusOffset });
		},
	};
	Object.assign(doc, { getSelection: () => selection, oninput: null });
	const setActive = (el: Element) => {
		active = el;
	};
	win.HTMLElement.prototype.focus = function (this: Element) {
		setActive(this);
	};
	win.HTMLElement.prototype.getBoundingClientRect = () => ({
		x: 200,
		y: 600,
		left: 200,
		right: 240,
		top: 600,
		bottom: 640,
		width: 40,
		height: 40,
		toJSON() {},
	});
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const [key, value] of Object.entries({
		React,
		window: win,
		document: doc,
		Node: win.Node,
		HTMLElement: win.HTMLElement,
		Element: win.Element,
		Event: win.Event,
		CustomEvent: win.CustomEvent,
		IS_REACT_ACT_ENVIRONMENT: true,
		innerWidth: 1000,
		innerHeight: 800,
		ResizeObserver: class {
			observe() {}
			disconnect() {}
		},
		...extra,
	})) {
		previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	restoreGlobals = () => {
		for (const [key, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete (globalThis as Record<string, unknown>)[key];
		}
	};
	return { win, doc };
}

async function flushMicrotasks() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("uploaded attachment tokenization & collection (spaces, underscores, parentheses)", () => {
	const ID1 = "11111111-1111-4111-8111-111111111111";
	const ID2 = "22222222-2222-4222-8222-222222222222";
	const ID3 = "33333333-3333-4333-8333-333333333333";
	const ID4 = "44444444-4444-4444-8444-444444444444";
	const ID5 = "55555555-5555-4555-8555-555555555555";

	const SPECIAL_FILENAMES = [
		[ID1, "STUDENT MODULE 10 Student Module Reading.pdf"],
		[ID2, "ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf"],
		[ID3, "Copy of _BA 141_ Group 4 Stock Valuation_compressed.pdf"],
		[ID4, "6_Names_ Bindings and Lifetime _1_.pdf"],
		[ID5, "Lecture (1) Final [Draft].pdf"],
	] as const;

	it("tokenizes, parses, and collects filenames with spaces, underscores, and parentheses", () => {
		for (const [id, filename] of SPECIAL_FILENAMES) {
			const virtualPath = `/uploads/${id}/${filename}`;
			const quoted = quoteFilePath(virtualPath);
			const text = `Please summarize ${quoted} for my exam.`;

			const tokens = parseComposerTokens(text);
			assert.deepEqual(
				tokens.map((t) => t.kind),
				["text", "path", "text"],
				`parseComposerTokens should chip ${filename}`,
			);
			assert.equal(tokens[1]!.kind === "path" ? tokens[1]!.path : "", virtualPath);

			const parsed = parseUploadedAttachmentPath(virtualPath);
			assert.deepEqual(parsed, {
				path: virtualPath,
				id,
				filename,
				kind: "pdf",
				url: `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`,
			});

			const collected = collectUploadedAttachments([text]);
			assert.equal(collected.length, 1);
			assert.equal(collected[0]!.filename, filename);
			assert.equal(collected[0]!.path, virtualPath);
			assert.equal(collected[0]!.url, `/api/attachments/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`);
		}
	});

	it("collects bare tool-input paths, double-quoted paths, and unquoted prose paths while rejecting traversal", () => {
		const barePath = `/uploads/${ID1}/STUDENT MODULE 10 Student Module Reading.pdf`;
		const quotedInJson = `{"path":"/uploads/${ID2}/ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf"}`;
		const unquotedProse = `Review /uploads/${ID3}/Copy of _BA 141_ Group 4 Stock Valuation_compressed.pdf and /uploads/${ID4}/6_Names_ Bindings and Lifetime _1_.pdf.`;
		const traversal = `Bad /uploads/${ID5}/../secret.pdf and /uploads/${ID5}/sub/file.pdf and /uploads/not-a-uuid/file.pdf`;

		const collected = collectUploadedAttachments([barePath, quotedInJson, unquotedProse, traversal]);
		assert.deepEqual(
			collected.map((f) => f.filename),
			[
				"STUDENT MODULE 10 Student Module Reading.pdf",
				"ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf",
				"Copy of _BA 141_ Group 4 Stock Valuation_compressed.pdf",
				"6_Names_ Bindings and Lifetime _1_.pdf",
			],
		);
		assert.equal(parseUploadedAttachmentPath(`/uploads/${ID1}/bad\nname.pdf`), null);
	});

	it("collectUploadedAttachmentsFromMessages gathers files from text, tool inputs/outputs, steers, and practice thinking", () => {
		const userPath = `/uploads/${ID1}/STUDENT MODULE 10 Student Module Reading.pdf`;
		const toolPath = `/uploads/${ID2}/6_Names_ Bindings and Lifetime _1_.pdf`;
		const answerPath = `/uploads/${ID3}/notes.md`;
		const practicePath = `/uploads/${ID4}/Copy of _BA 141_ Group 4 Stock Valuation_compressed.pdf`;
		const steerPath = `/uploads/${ID5}/ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf`;

		const messages: LhViewMessage[] = [
			{
				id: "m1",
				role: "user",
				parts: [{ type: "text", text: `Read ${quoteFilePath(userPath)}` }],
			},
			{
				id: "m2",
				role: "assistant",
				parts: [
					{
						type: "tool-pdf_read",
						toolCallId: "tc1",
						state: "output-available",
						input: { path: toolPath, pages: [1, 2] },
					},
					{
						type: "tool-quiz",
						toolCallId: "tc2",
						state: "output-available",
						output: { answer: `See ${quoteFilePath(answerPath)}` },
					},
				],
			},
			{
				id: "m3",
				role: "user",
				parts: [
					{
						type: "data-practice-thinking",
						data: { text: `Using ${quoteFilePath(practicePath)}` },
					},
				],
			},
		];

		const files = collectUploadedAttachmentsFromMessages(messages, [`Also check ${quoteFilePath(steerPath)}`]);
		assert.deepEqual(
			files.map((f) => ({ id: f.id, filename: f.filename, kind: f.kind })),
			[
				{ id: ID1, filename: "STUDENT MODULE 10 Student Module Reading.pdf", kind: "pdf" },
				{ id: ID2, filename: "6_Names_ Bindings and Lifetime _1_.pdf", kind: "pdf" },
				{ id: ID3, filename: "notes.md", kind: "text" },
				{ id: ID4, filename: "Copy of _BA 141_ Group 4 Stock Valuation_compressed.pdf", kind: "pdf" },
				{ id: ID5, filename: "ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf", kind: "pdf" },
			],
		);
	});

	it("mergeActiveUploadedFile merges clicked draft chips before sending without duplicating or accepting invalid paths", () => {
		const sent = parseUploadedAttachmentPath(`/uploads/${ID1}/chapter1.pdf`)!;
		const draftPath = `/uploads/${ID2}/STUDENT MODULE 10 Student Module Reading.pdf`;

		// Empty transcript + valid draft chip -> panel can open immediately.
		const onlyDraft = mergeActiveUploadedFile([], draftPath);
		assert.equal(onlyDraft.length, 1);
		assert.equal(onlyDraft[0]!.path, draftPath);

		// Existing transcript file + new draft chip -> merged in order.
		const merged = mergeActiveUploadedFile([sent], draftPath);
		assert.deepEqual(
			merged.map((f) => f.path),
			[sent.path, draftPath],
		);

		// Already present -> no duplicate.
		assert.equal(mergeActiveUploadedFile([sent], sent.path).length, 1);

		// Invalid or null path -> unchanged.
		assert.deepEqual(mergeActiveUploadedFile([sent], "/etc/passwd"), [sent]);
		assert.deepEqual(mergeActiveUploadedFile([], "/etc/passwd"), []);
		assert.deepEqual(mergeActiveUploadedFile([sent], null), [sent]);
	});
});

describe("FileViewerPanel PDF error handling, Download, Retry, and blob cleanup", () => {
	const PDF_REF: UploadedAttachmentRef = parseUploadedAttachmentPath(
		"/uploads/11111111-1111-4111-8111-111111111111/STUDENT MODULE 10 Student Module Reading.pdf",
	)!;
	const TXT_REF: UploadedAttachmentRef = parseUploadedAttachmentPath(
		"/uploads/22222222-2222-4222-8222-222222222222/study_notes.md",
	)!;

	it("shows accessible role=alert error instead of raw JSON 404 inside PDF iframe, recovers on Retry, exposes Download, and revokes blob URLs", async () => {
		let attempt = 0;
		const createdUrls: string[] = [];
		const revokedUrls: string[] = [];
		const origCreate = URL.createObjectURL;
		const origRevoke = URL.revokeObjectURL;

		const { doc } = installDom({
			fetch: async (url: string) => {
				assert.equal(url, PDF_REF.url);
				attempt++;
				if (attempt === 1) {
					return Response.json({ error: "Attachment not found or expired." }, { status: 404 });
				}
				return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
					status: 200,
					headers: { "Content-Type": "application/pdf" },
				});
			},
		});
		URL.createObjectURL = () => {
			const blobUrl = `blob:test-pdf-${createdUrls.length + 1}`;
			createdUrls.push(blobUrl);
			return blobUrl;
		};
		URL.revokeObjectURL = (url: string) => {
			revokedUrls.push(url);
		};

		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
			URL.createObjectURL = origCreate;
			URL.revokeObjectURL = origRevoke;
		};

		await act(async () => {
			root.render(
				<FileViewerPanel
					files={[PDF_REF, TXT_REF]}
					activePath={PDF_REF.path}
					onSelect={() => {}}
					onClose={() => {}}
				/>,
			);
		});
		await flushMicrotasks();

		// 1. 404 JSON must NEVER render an iframe; shows clean role="alert" + Retry.
		assert.equal(doc.querySelector('[data-testid="file-viewer-pdf"]'), null, "failed PDF must not mount iframe");
		const alert = doc.querySelector<HTMLElement>('[role="alert"]');
		assert.ok(alert, "renders accessible alert on PDF 404");
		assert.match(alert.textContent ?? "", /Attachment not found or expired\./);
		assert.doesNotMatch(alert.textContent ?? "", /\{"error":/, "never exposes raw JSON text");

		// Download link sits alongside Open in new tab with download attribute set to filename.
		const downloadLink = doc.querySelector<HTMLAnchorElement>('[data-testid="file-viewer-download"]');
		assert.ok(downloadLink);
		assert.equal(downloadLink.getAttribute("href"), PDF_REF.url);
		assert.equal(downloadLink.getAttribute("download"), PDF_REF.filename);
		assert.ok(doc.querySelector('a[aria-label="Open file in new tab"]'));

		// Responsive drawer classes stay intact.
		const aside = doc.querySelector<HTMLElement>('[data-testid="file-viewer-panel"]')!;
		assert.match(aside.className, /\babsolute\b/);
		assert.match(aside.className, /\bmd:static\b/);

		// 2. Clicking Retry re-fetches and mounts PDF iframe using created blob URL.
		const retryBtn = doc.querySelector<HTMLButtonElement>('[data-testid="file-viewer-retry"]');
		assert.ok(retryBtn);
		await act(async () => {
			retryBtn.click();
		});
		await flushMicrotasks();

		assert.equal(attempt, 2);
		assert.equal(doc.querySelector('[role="alert"]'), null);
		const iframe = doc.querySelector<HTMLIFrameElement>('[data-testid="file-viewer-pdf"]');
		assert.ok(iframe, "PDF iframe mounts after successful Retry");
		assert.equal(iframe.getAttribute("src"), "blob:test-pdf-1");
		assert.equal(iframe.getAttribute("title"), PDF_REF.filename);

		// 3. Unmounting revokes the created blob URL cleanly.
		await act(async () => {
			root.unmount();
		});
		assert.deepEqual(revokedUrls, ["blob:test-pdf-1"]);
	});

	it("falls back to direct active.url when URL.createObjectURL is unavailable", async () => {
		const origCreate = URL.createObjectURL;
		const { doc } = installDom({
			fetch: async () =>
				new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
					status: 200,
					headers: { "Content-Type": "application/pdf" },
				}),
		});
		Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: undefined });

		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
			Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: origCreate });
		};

		await act(async () => {
			root.render(
				<FileViewerPanel files={[PDF_REF]} activePath={PDF_REF.path} onSelect={() => {}} onClose={() => {}} />,
			);
		});
		await flushMicrotasks();

		const iframe = doc.querySelector<HTMLIFrameElement>('[data-testid="file-viewer-pdf"]');
		assert.ok(iframe);
		assert.equal(iframe.getAttribute("src"), PDF_REF.url);
	});

	it("handles text preview failure with Retry and preserves MAX_PREVIEW_CHARS truncation banner", async () => {
		let calls = 0;
		const oversizedText = "A".repeat(MAX_PREVIEW_CHARS + 512);
		const { doc } = installDom({
			fetch: async (url: string) => {
				assert.equal(url, TXT_REF.url);
				calls++;
				if (calls === 1) {
					return new Response("<html><body>502 Bad Gateway</body></html>", {
						status: 502,
						headers: { "Content-Type": "text/html" },
					});
				}
				return new Response(oversizedText, {
					status: 200,
					headers: { "Content-Type": "text/plain; charset=utf-8" },
				});
			},
		});

		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		await act(async () => {
			root.render(
				<FileViewerPanel files={[TXT_REF]} activePath={TXT_REF.path} onSelect={() => {}} onClose={() => {}} />,
			);
		});
		await flushMicrotasks();

		const alert = doc.querySelector<HTMLElement>('[role="alert"]');
		assert.ok(alert);
		assert.match(alert.textContent ?? "", /502/);
		assert.doesNotMatch(alert.textContent ?? "", /<html>/, "HTML proxy error body must not leak into alert");

		await act(async () => {
			doc.querySelector<HTMLButtonElement>('[data-testid="file-viewer-retry"]')!.click();
		});
		await flushMicrotasks();

		assert.equal(calls, 2);
		assert.ok(doc.querySelector('[data-testid="file-viewer-truncated"]'), "truncation banner renders above cap");
		const pre = doc.querySelector<HTMLElement>('[data-testid="file-viewer-text"]')!;
		assert.equal(pre.textContent?.length, MAX_PREVIEW_CHARS);
		assert.equal(doc.querySelector<HTMLAnchorElement>('[data-testid="file-viewer-download"]')?.getAttribute("download"), TXT_REF.filename);
	});
});

describe("clickable draft /uploads/... chips inside contentEditable composer", () => {
	const DRAFT_PATH = "/uploads/11111111-1111-4111-8111-111111111111/STUDENT MODULE 10 Student Module Reading.pdf";

	it("renders clickable button with contentEditable=false and prevents mousedown focus steal", async () => {
		const opened: string[] = [];
		const { win, doc } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		await act(async () => {
			root.render(
				<FileViewerContext.Provider value={{ openFile: (p) => opened.push(p) }}>
					<FilePathChip path={DRAFT_PATH} contentEditable={false} />
				</FileViewerContext.Provider>,
			);
		});

		const btn = doc.querySelector<HTMLButtonElement>("button");
		assert.ok(btn, "uploaded chip renders as clickable button even with contentEditable=false");
		assert.equal(btn.getAttribute("aria-label"), "View STUDENT MODULE 10 Student Module Reading.pdf");
		const editableAttr = btn.getAttributeNames().find((n) => n.toLowerCase() === "contenteditable");
		assert.equal(editableAttr ? btn.getAttribute(editableAttr) : null, "false");

		const mousedown = new win.Event("mousedown", { bubbles: true, cancelable: true });
		await act(async () => {
			btn.dispatchEvent(mousedown);
		});
		assert.equal(mousedown.defaultPrevented, true, "mousedown prevents caret disruption in contentEditable");

		await act(async () => {
			btn.click();
		});
		assert.deepEqual(opened, [DRAFT_PATH]);
	});

	it("lets learners click a draft /uploads/... chip in Composer before Send while keeping atomic PathInput editing", async () => {
		const opened: string[] = [];
		let sends = 0;
		const { win, doc } = installDom();
		Object.defineProperty(win, "lh", { configurable: true, value: undefined });

		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		let draft = `Summarize ${quoteFilePath(DRAFT_PATH)} and ${quoteFilePath("/tmp/local-only.pdf")}`;
		function draw() {
			root.render(
				<InteractionLayersProvider>
					<FileViewerContext.Provider value={{ openFile: (p) => opened.push(p) }}>
						<div data-attachment-composer="">
							<Composer
								busy={false}
								value={draft}
								onChange={(next) => {
									draft = next;
									draw();
								}}
								onSend={() => {
									sends++;
								}}
								onStop={() => {}}
								canSend
							/>
						</div>
					</FileViewerContext.Provider>
				</InteractionLayersProvider>,
			);
		}
		await act(async () => {
			draw();
		});

		const editor = doc.querySelector<HTMLElement>("[data-file-path-input]")!;
		assert.equal(readPathInput(editor), draft, "editor preserves full quoted source losslessly");

		// Uploaded chip inside PathInput portal is a clickable button; local path stays non-clickable role="img".
		const uploadChip = editor.querySelector<HTMLButtonElement>(
			'button[aria-label="View STUDENT MODULE 10 Student Module Reading.pdf"]',
		);
		assert.ok(uploadChip, "uploaded draft chip is clickable inside PathInput");
		assert.ok(editor.querySelector('[role="img"][title="/tmp/local-only.pdf"]'), "non-upload path stays inert");

		// Clicking draft chip opens viewer and does NOT submit the composer.
		await act(async () => {
			uploadChip.click();
		});
		assert.deepEqual(opened, [DRAFT_PATH]);
		assert.equal(sends, 0);

		// Pressing Enter on the focused draft chip button must not submit the composer.
		const enter = Object.assign(new win.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
		await act(async () => {
			uploadChip.dispatchEvent(enter);
		});
		assert.equal(sends, 0, "Enter on draft chip button does not bubble to composer submit");

		// Atomic Backspace immediately after the uploaded chip deletes the entire chip token cleanly.
		const chipEnd = draft.indexOf(" and ");
		editor.focus();
		restorePathSelection(editor, { anchor: chipEnd, focus: chipEnd });
		doc.dispatchEvent(new win.Event("selectionchange"));
		await act(async () => {
			const backspace = Object.assign(new win.Event("keydown", { bubbles: true, cancelable: true }), {
				key: "Backspace",
			});
			editor.dispatchEvent(backspace);
		});
		assert.equal(draft, `Summarize  and ${quoteFilePath("/tmp/local-only.pdf")}`);
		assert.equal(editor.querySelectorAll(`[${PATH_SOURCE_ATTRIBUTE}]`).length, 1);
	});
});

describe("AttachFilesButton web upload reliability & draft preview integration", () => {
	it("uploads a space-named PDF, inserts a clickable draft chip, opens FileViewerPanel, and surfaces notices without silent drops", async () => {
		const UPLOADED_PATH =
			"/uploads/66666666-6666-4666-8666-666666666666/ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf";
		let nextUploadResponse: () => Promise<Response> = async () =>
			Response.json({
				attachments: [
					{
						kind: "pdf",
						id: "66666666-6666-4666-8666-666666666666",
						filename: "ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf",
						sizeBytes: 512,
						virtualPath: UPLOADED_PATH,
					},
				],
			});

		const { win, doc } = installDom({
			fetch: async (input: string) => {
				if (String(input) === "/api/attachments") return nextUploadResponse();
				if (String(input).startsWith("/api/attachments/")) {
					return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
						status: 200,
						headers: { "Content-Type": "application/pdf" },
					});
				}
				return Response.json({ error: "unexpected" }, { status: 500 });
			},
		});
		Object.defineProperty(win, "lh", { configurable: true, value: undefined });

		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		let draft = "";
		let openPath: string | null = null;
		function Harness() {
			const viewerFiles = mergeActiveUploadedFile([], openPath);
			return (
				<InteractionLayersProvider>
					<FileViewerContext.Provider
						value={{
							openFile: (path) => {
								openPath = path;
								draw();
							},
						}}
					>
						<div data-attachment-composer="">
							<Composer
								busy={false}
								value={draft}
								onChange={(next) => {
									draft = next;
									draw();
								}}
								onSend={() => {}}
								onStop={() => {}}
								canSend
							/>
						</div>
						{openPath && viewerFiles.length > 0 && (
							<FileViewerPanel
								files={viewerFiles}
								activePath={openPath}
								onSelect={(p) => {
									openPath = p;
									draw();
								}}
								onClose={() => {
									openPath = null;
									draw();
								}}
							/>
						)}
					</FileViewerContext.Provider>
				</InteractionLayersProvider>
			);
		}
		function draw() {
			root.render(<Harness />);
		}
		await act(async () => {
			draw();
		});

		const picker = doc.querySelector<HTMLInputElement>('[data-testid="attach-files-input"]')!;
		const pick = async (files: File[]) => {
			Object.defineProperty(picker, "files", { configurable: true, value: files });
			await act(async () => {
				picker.dispatchEvent(new win.Event("change", { bubbles: true }));
			});
			await flushMicrotasks();
		};

		// 1. Upload space-named PDF -> draft chip appears -> clicking it opens FileViewerPanel immediately.
		await pick([
			new File(["%PDF-1.7"], "ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf", {
				type: "application/pdf",
			}),
		]);
		assert.equal(draft, quoteFilePath(UPLOADED_PATH));
		const draftChip = doc.querySelector<HTMLButtonElement>(
			'button[aria-label="View ECON 101_ Major Schools of Macroeconomic Thought _1_.pdf"]',
		);
		assert.ok(draftChip, "uploaded space-named PDF becomes a clickable draft chip");

		await act(async () => {
			draftChip.click();
		});
		await flushMicrotasks();
		assert.ok(doc.querySelector('[data-testid="file-viewer-panel"]'), "FileViewerPanel opens from draft chip");
		assert.ok(doc.querySelector('[data-testid="file-viewer-pdf"]'), "PDF previews cleanly before Send");

		// 2. Empty attachments array from server surfaces an accessible notice (no silent drop).
		nextUploadResponse = async () => Response.json({ attachments: [] });
		await pick([new File(["%PDF-1.7"], "empty-response.pdf", { type: "application/pdf" })]);
		const notice = doc.querySelector<HTMLElement>('[role="status"]');
		assert.ok(notice, "empty attachments response surfaces accessible notice");
		assert.match(notice.textContent ?? "", /Could not upload file/i);

		// 3. Partial invalid path in batch still inserts valid attachment and surfaces a warning notice.
		const VALID_SECOND = "/uploads/77777777-7777-4777-8777-777777777777/valid.pdf";
		nextUploadResponse = async () =>
			Response.json({
				attachments: [
					{ kind: "pdf", id: "bad", filename: "bad.pdf", sizeBytes: 10, virtualPath: "relative-invalid-path.pdf" },
					{ kind: "pdf", id: "77777777-7777-4777-8777-777777777777", filename: "valid.pdf", sizeBytes: 10, virtualPath: VALID_SECOND },
				],
			});
		await pick([
			new File(["%PDF-1.7"], "bad.pdf", { type: "application/pdf" }),
			new File(["%PDF-1.7"], "valid.pdf", { type: "application/pdf" }),
		]);
		assert.ok(draft.includes(quoteFilePath(VALID_SECOND)), "valid file in mixed batch is still inserted");
		assert.match(doc.querySelector('[role="status"]')?.textContent ?? "", /Some uploaded files could not be attached/i);
	});
});
