/**
 * Dictation & web file-attachment UX and resilience tests:
 *   - DictationBar accessible live-region feedback (role="alert" / role="status")
 *     and dismiss (×) controls for terminal errors and 5-minute local-cap notices.
 *   - Local capture 5-minute auto-stop notice lifecycle (transcribing -> finished,
 *     cleared on error, cancel, or dismiss).
 *   - AttachFilesButton client-side pre-flight checks (empty, >15 MiB, >25 MiB total),
 *     dismissible error notice, and duplicate `/uploads/...` virtual path deduplication.
 *   - POST /api/attachments multi-file error naming and atomic disk rollback cleanup.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { parseHTML } from "linkedom";
import type { Dictation } from "../components/dictation.tsx";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-dictation-attach-ux-"));
process.env.LH_DATA_DIR = dataDir;

const {
	DICTATION_KEYLESS,
	DICTATION_LOCAL_LIMIT_NOTICE,
	DICTATION_LOCAL_LIMIT_TRANSCRIBING,
	DictationBar,
	MAX_LOCAL_PCM_BYTES,
	useDictation,
} = await import("../components/dictation.tsx");
const {
	MAX_WEB_ATTACHMENT_BYTES,
	MAX_WEB_REQUEST_BYTES,
	validateWebAttachments,
} = await import("../components/attach-files-button.tsx");
const { Composer } = await import("../components/composer.tsx");
const { InteractionLayersProvider } = await import("../components/interaction-layers.tsx");
const { notifySettingsSaved } = await import("../components/settings-signal.ts");
const { ownerPaths } = await import("../config.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { POST } = await import("../app/api/attachments/route.ts");

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function syntheticFile(name: string, size: number, type = "application/pdf", content = "x"): File {
	const file = new File([size === 0 ? "" : content], name, { type });
	if (size !== file.size) {
		Object.defineProperty(file, "size", { value: size });
	}
	return file;
}

let dispose: (() => Promise<void>) | undefined;
let restoreGlobals: (() => void) | undefined;

afterEach(async () => {
	await dispose?.();
	restoreGlobals?.();
	dispose = undefined;
	restoreGlobals = undefined;
});

after(() => {
	fs.rmSync(dataDir, { recursive: true, force: true });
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

function mockDictation(overrides: Partial<Dictation> = {}): Dictation {
	return {
		phase: "idle",
		destinationId: "main",
		error: null,
		notice: null,
		levelRef: { current: 0 },
		active: false,
		toggleFor: () => {},
		finishFor: async () => {},
		toggle: () => {},
		stop: () => {},
		finish: async () => {},
		cancel: () => {},
		clearError: () => {},
		clearNotice: () => {},
		...overrides,
	};
}

describe("DictationBar error accessibility and dismiss", () => {
	it("exposes terminal dictation errors in an accessible role=alert region with a dismiss button", async () => {
		const { doc } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		let error: string | null = "Microphone permission denied";
		let toggles = 0;
		let clears = 0;
		const render = async () => {
			const dictation = mockDictation({
				error,
				toggle: () => {
					toggles++;
				},
				clearError: () => {
					clears++;
					error = null;
				},
			});
			await act(async () => {
				root.render(<DictationBar dictation={dictation} />);
			});
		};

		await render();
		const alert = doc.querySelector<HTMLElement>('[role="alert"]');
		assert.ok(alert, "error renders inside a live role=alert region");
		assert.match(alert.textContent ?? "", /Microphone permission denied/);

		const toggleButton = doc.querySelector<HTMLButtonElement>('[data-testid="dictation-toggle"]')!;
		assert.equal(toggleButton.getAttribute("aria-describedby"), alert.id);

		const dismissButton = doc.querySelector<HTMLButtonElement>('[data-testid="dictation-dismiss"]')!;
		assert.equal(dismissButton.getAttribute("aria-label"), "Dismiss dictation error");

		await act(async () => {
			dismissButton.click();
		});
		assert.equal(clears, 1);
		assert.equal(toggles, 0, "dismissing an error must not start dictation");
		await render();

		assert.equal(doc.querySelector('[role="alert"]'), null);
		assert.equal(doc.querySelector('[role="status"]'), null, "quiet idle bar renders no stray live region");
		assert.equal(doc.querySelector('[data-testid="dictation-toggle"]')?.getAttribute("aria-label"), "Start dictation");
	});

	it("preserves keyless deep-link affordance while allowing independent error dismissal", async () => {
		const { doc } = installDom();
		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		let cleared = 0;
		let toggled = 0;
		await act(async () => {
			root.render(
				<DictationBar
					dictation={mockDictation({
						error: DICTATION_KEYLESS,
						clearError: () => {
							cleared++;
						},
						toggle: () => {
							toggled++;
						},
					})}
				/>,
			);
		});

		const alert = doc.querySelector<HTMLElement>('[role="alert"]');
		assert.ok(alert);
		assert.match(alert.textContent ?? "", /Deepgram key/);
		const toggleButton = doc.querySelector<HTMLButtonElement>('[data-testid="dictation-toggle"]')!;
		assert.match(toggleButton.textContent ?? "", /Set key/);

		// Clicking dismiss clears without toggling recording.
		await act(async () => {
			doc.querySelector<HTMLButtonElement>('[data-testid="dictation-dismiss"]')!.click();
		});
		assert.equal(cleared, 1);
		assert.equal(toggled, 0);
	});
});

describe("Dictation 5-minute local capture cap notice", () => {
	it("surfaces an accessible polite notice when MAX_LOCAL_PCM_BYTES auto-stops local capture, and clears on dismiss or transcribe error", async () => {
		let worklet: { port: { onmessage?: (event: { data: unknown }) => void } } | undefined;
		let transcribeGate = deferred<Response>();
		let failTranscribe = false;

		class AudioGraph {
			state = "running";
			sampleRate = 16000;
			destination = {};
			audioWorklet = { addModule: async () => {} };
			createMediaStreamSource() {
				return { connect() {}, disconnect() {} };
			}
		}
		const setWorklet = (instance: Worklet) => {
			worklet = instance;
		};
		class Worklet {
			port: { onmessage?: (event: { data: unknown }) => void } = {};
			connect() {}
			disconnect() {}
			constructor() {
				setWorklet(this);
			}
		}
		class NoSocket {
			constructor() {
				throw new Error("local mode must not open a WebSocket");
			}
		}

		const { doc } = installDom({
			navigator: {
				userAgent: "",
				platform: "",
				mediaDevices: {
					getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
				},
			},
			WebSocket: NoSocket,
			AudioContext: AudioGraph,
			AudioWorkletNode: Worklet,
			fetch: async (url: string) => {
				if (url === "/api/stt/token") return Response.json({ mode: "local" });
				if (url === "/api/stt/transcribe") {
					const res = await transcribeGate.promise;
					return failTranscribe ? Response.json({ message: "Local STT unavailable" }, { status: 503 }) : res;
				}
				return Response.json({ settings: { version: 1, dictation: { language: "en" } } });
			},
		});

		const { createRoot } = await import("react-dom/client");
		const root = createRoot(doc.getElementById("root")!);
		dispose = async () => {
			await act(async () => {
				root.unmount();
			});
		};

		const appends: string[] = [];
		let latest!: Dictation;
		function Harness() {
			latest = useDictation({
				append: (text) => {
					appends.push(text);
				},
			});
			return <DictationBar dictation={latest} />;
		}

		await act(async () => {
			root.render(<Harness />);
		});
		await act(async () => {
			notifySettingsSaved("dictation");
		});

		// 1. Auto-stop at 5-minute limit surfaces transcribing status, then finished status + dismiss button.
		await act(async () => {
			latest.toggle();
		});
		assert.equal(latest.phase, "recording");

		const halfCap = new Uint8Array(MAX_LOCAL_PCM_BYTES / 2);
		const overflow = new Uint8Array(16);
		await act(async () => {
			worklet!.port.onmessage!({ data: { type: "audio", buffer: halfCap.buffer } });
			worklet!.port.onmessage!({ data: { type: "audio", buffer: halfCap.buffer } });
			worklet!.port.onmessage!({ data: { type: "audio", buffer: overflow.buffer } });
		});

		assert.equal(latest.phase, "stopping");
		assert.equal(latest.notice, DICTATION_LOCAL_LIMIT_TRANSCRIBING);
		const liveStopping = doc.querySelector<HTMLElement>('[role="status"][aria-live="polite"]');
		assert.ok(liveStopping, "auto-stop announces transcribing status in polite live region");
		assert.match(liveStopping.textContent ?? "", /5-minute limit/i);

		await act(async () => {
			transcribeGate.resolve(Response.json({ text: "Full five minute explanation" }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});

		assert.equal(latest.phase, "idle");
		assert.deepEqual(appends, ["Full five minute explanation"]);
		assert.equal(latest.notice, DICTATION_LOCAL_LIMIT_NOTICE);
		const liveIdle = doc.querySelector<HTMLElement>('[role="status"][aria-live="polite"]');
		assert.ok(liveIdle);
		assert.match(liveIdle.textContent ?? "", /5-minute limit/i);

		const dismissNotice = doc.querySelector<HTMLButtonElement>('[data-testid="dictation-dismiss-notice"]')!;
		assert.equal(dismissNotice.getAttribute("aria-label"), "Dismiss dictation notice");
		await act(async () => {
			dismissNotice.click();
		});
		assert.equal(latest.notice, null);
		assert.equal(doc.querySelector('[role="status"]'), null);

		// 2. If transcription fails after auto-stop, the notice clears and role="alert" takes over.
		transcribeGate = deferred<Response>();
		failTranscribe = true;
		await act(async () => {
			latest.toggle();
		});
		await act(async () => {
			worklet!.port.onmessage!({ data: { type: "audio", buffer: halfCap.buffer } });
			worklet!.port.onmessage!({ data: { type: "audio", buffer: halfCap.buffer } });
		});
		assert.equal(latest.phase, "stopping");
		await act(async () => {
			transcribeGate.resolve(Response.json({ message: "Local STT unavailable" }, { status: 503 }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		assert.equal(latest.phase, "idle");
		assert.equal(latest.notice, null, "failed transcription must not leave a stale success notice");
		assert.equal(latest.error, "Local STT unavailable");
		assert.match(doc.querySelector('[role="alert"]')?.textContent ?? "", /Local STT unavailable/);

		// 3. Cancelling during auto-stop clears the transcribing notice and discards speech.
		transcribeGate = deferred<Response>();
		failTranscribe = false;
		await act(async () => {
			latest.toggle();
		});
		await act(async () => {
			worklet!.port.onmessage!({ data: { type: "audio", buffer: halfCap.buffer } });
			worklet!.port.onmessage!({ data: { type: "audio", buffer: halfCap.buffer } });
		});
		assert.equal(latest.phase, "stopping");
		assert.equal(latest.notice, DICTATION_LOCAL_LIMIT_TRANSCRIBING);
		await act(async () => {
			latest.cancel();
		});
		assert.equal(latest.phase, "idle");
		assert.equal(latest.notice, null, "cancel clears the auto-stop notice");
		await act(async () => {
			transcribeGate.resolve(Response.json({ text: "discarded" }));
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		assert.deepEqual(appends, ["Full five minute explanation"]);
	});
});

describe("AttachFilesButton client-side pre-flight checks, dismiss, and dedup", () => {
	it("validateWebAttachments enforces empty, per-file 15 MiB, and total 25 MiB bounds", () => {
		assert.match(validateWebAttachments([syntheticFile("blank.txt", 0, "text/plain")]) ?? "", /"blank\.txt" is empty/);
		assert.match(
			validateWebAttachments([syntheticFile("big.pdf", MAX_WEB_ATTACHMENT_BYTES + 1)]) ?? "",
			/"big\.pdf" exceeds the 15 MB/,
		);
		assert.match(
			validateWebAttachments([
				syntheticFile("part1.pdf", 13 * 1024 * 1024),
				syntheticFile("part2.pdf", 13 * 1024 * 1024),
			]) ?? "",
			/25 MB/,
		);
		// Exact boundaries are accepted.
		assert.equal(validateWebAttachments([syntheticFile("exact15.pdf", MAX_WEB_ATTACHMENT_BYTES)]), null);
		assert.equal(
			validateWebAttachments([
				syntheticFile("a.pdf", MAX_WEB_ATTACHMENT_BYTES),
				syntheticFile("b.pdf", MAX_WEB_REQUEST_BYTES - MAX_WEB_ATTACHMENT_BYTES),
			]),
			null,
		);
	});

	it("blocks empty and >25 MiB batches before fetch, dismisses error banners, and deduplicates /uploads/ paths", async () => {
		let fetchCalls = 0;
		let nextResponse: () => Promise<Response> = async () => Response.json({ attachments: [] });
		const { win, doc } = installDom({
			fetch: async () => {
				fetchCalls++;
				return nextResponse();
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

		let value = "";
		function Harness() {
			return (
				<InteractionLayersProvider>
					<div data-attachment-composer="">
						<Composer
							busy={false}
							value={value}
							onChange={(next) => {
								value = next;
								draw();
							}}
							onSend={() => {}}
							onStop={() => {}}
							canSend
						/>
					</div>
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
		};

		// 1. Empty file rejected client-side without calling fetch; dismiss button clears banner.
		await pick([syntheticFile("empty.md", 0, "text/markdown")]);
		assert.equal(fetchCalls, 0);
		const emptyNotice = doc.querySelector<HTMLElement>('[role="status"]');
		assert.ok(emptyNotice);
		assert.equal(emptyNotice.getAttribute("aria-live"), "polite");
		assert.match(emptyNotice.textContent ?? "", /"empty\.md" is empty/);

		const dismissBtn = doc.querySelector<HTMLButtonElement>('[data-testid="attachment-notice-dismiss"]')!;
		assert.equal(dismissBtn.getAttribute("aria-label"), "Dismiss attachment notice");
		await act(async () => {
			dismissBtn.click();
		});
		assert.equal(doc.querySelector('[role="status"]'), null);

		// 2. Total > 25 MiB rejected client-side without calling fetch.
		await pick([
			syntheticFile("a.pdf", 14 * 1024 * 1024),
			syntheticFile("b.pdf", 12 * 1024 * 1024),
		]);
		assert.equal(fetchCalls, 0);
		assert.match(doc.querySelector('[role="status"]')?.textContent ?? "", /25 MB/);
		await act(async () => {
			doc.querySelector<HTMLButtonElement>('[data-testid="attachment-notice-dismiss"]')!.click();
		});
		assert.equal(doc.querySelector('[role="status"]'), null);

		// 3. Server error displays dismissible banner and leaves draft intact.
		nextResponse = async () =>
			Response.json({ error: 'Unsupported binary file "bad.bin". Upload a PDF or plain-text/Markdown file.' }, { status: 415 });
		await pick([syntheticFile("bad.bin", 32, "application/octet-stream")]);
		assert.equal(fetchCalls, 1);
		assert.equal(value, "");
		assert.match(doc.querySelector('[role="status"]')?.textContent ?? "", /bad\.bin/);
		await act(async () => {
			doc.querySelector<HTMLButtonElement>('[data-testid="attachment-notice-dismiss"]')!.click();
		});
		assert.equal(doc.querySelector('[role="status"]'), null);

		// 4. Duplicate /uploads/... paths within one batch or already in the editor are not inserted twice.
		const dupPath = "/uploads/11111111-1111-4111-8111-111111111111/notes.pdf";
		const secondPath = "/uploads/22222222-2222-4222-8222-222222222222/slides.pdf";
		nextResponse = async () =>
			Response.json({
				attachments: [
					{ kind: "pdf", id: "11111111-1111-4111-8111-111111111111", filename: "notes.pdf", sizeBytes: 64, virtualPath: dupPath },
					{ kind: "pdf", id: "11111111-1111-4111-8111-111111111111", filename: "notes.pdf", sizeBytes: 64, virtualPath: dupPath },
					{ kind: "pdf", id: "22222222-2222-4222-8222-222222222222", filename: "slides.pdf", sizeBytes: 64, virtualPath: secondPath },
				],
			});
		await pick([syntheticFile("notes.pdf", 64), syntheticFile("slides.pdf", 64)]);
		assert.equal(value.split(dupPath).length - 1, 1, "duplicate path inside batch inserted only once");
		assert.equal(value.split(secondPath).length - 1, 1);

		// Re-receiving an already-present virtualPath must not insert another chip.
		nextResponse = async () =>
			Response.json({
				attachments: [
					{ kind: "pdf", id: "11111111-1111-4111-8111-111111111111", filename: "notes.pdf", sizeBytes: 64, virtualPath: dupPath },
				],
			});
		await pick([syntheticFile("notes.pdf", 64)]);
		assert.equal(value.split(dupPath).length - 1, 1, "already-present virtualPath is not duplicated");
	});
});

describe("POST /api/attachments multi-file error handling and cleanup", () => {
	function listUploadEntries(): string[] {
		const uploadsDir = ownerPaths().uploads;
		if (!fs.existsSync(uploadsDir)) return [];
		return fs.readdirSync(uploadsDir);
	}

	it("names the offending file and rolls back earlier saved files when a later file in a batch fails", async () => {
		const owner = "33333333-3333-4333-8333-333333333333";
		await runAsOwner(owner, async () => {
			assert.deepEqual(listUploadEntries(), []);

			const form = new FormData();
			form.append("files", new File(["%PDF-1.7\n%ok\n"], "chapter1.pdf", { type: "application/pdf" }), "chapter1.pdf");
			form.append(
				"files",
				new File([new Uint8Array([0x00, 0x01, 0x02, 0x03])], "corrupt.bin", { type: "application/octet-stream" }),
				"corrupt.bin",
			);

			const res = await POST(new Request("http://localhost/api/attachments", { method: "POST", body: form }));
			assert.equal(res.status, 415);
			assert.equal(res.headers.get("cache-control"), "no-store");
			const body = (await res.json()) as { error?: string; failedFile?: string };
			assert.match(body.error ?? "", /corrupt\.bin/);
			assert.equal(body.failedFile, "corrupt.bin");
			assert.deepEqual(
				listUploadEntries(),
				[],
				"chapter1.pdf saved earlier in the failed batch must be cleaned up with no orphans left on disk",
			);
		});
	});

	it("names empty or oversized offending files in multi-file batches without writing anything to disk", async () => {
		const owner = "44444444-4444-4444-8444-444444444444";
		await runAsOwner(owner, async () => {
			const emptyForm = new FormData();
			emptyForm.append("files", new File(["%PDF-1.7\n"], "good.pdf", { type: "application/pdf" }), "good.pdf");
			emptyForm.append("files", new File([], "zero.txt", { type: "text/plain" }), "zero.txt");

			const emptyRes = await POST(new Request("http://localhost/api/attachments", { method: "POST", body: emptyForm }));
			assert.equal(emptyRes.status, 400);
			const emptyBody = (await emptyRes.json()) as { error?: string; failedFile?: string };
			assert.match(emptyBody.error ?? "", /zero\.txt/);
			assert.equal(emptyBody.failedFile, "zero.txt");
			assert.deepEqual(listUploadEntries(), []);

			const oversizedForm = new FormData();
			oversizedForm.append("files", new File(["%PDF-1.7\n"], "good.pdf", { type: "application/pdf" }), "good.pdf");
			oversizedForm.append(
				"files",
				new File([new Uint8Array(MAX_WEB_ATTACHMENT_BYTES + 1)], "giant.pdf", { type: "application/pdf" }),
				"giant.pdf",
			);
			const oversizedRes = await POST(new Request("http://localhost/api/attachments", { method: "POST", body: oversizedForm }));
			assert.equal(oversizedRes.status, 413);
			const oversizedBody = (await oversizedRes.json()) as { error?: string; failedFile?: string };
			assert.match(oversizedBody.error ?? "", /giant\.pdf/);
			assert.equal(oversizedBody.failedFile, "giant.pdf");
			assert.deepEqual(listUploadEntries(), []);

			const allBadForm = new FormData();
			allBadForm.append(
				"files",
				new File([new Uint8Array([0x00, 0x02])], "first.bin", { type: "application/octet-stream" }),
				"first.bin",
			);
			allBadForm.append(
				"files",
				new File([new Uint8Array([0x00, 0x03])], "second.bin", { type: "application/octet-stream" }),
				"second.bin",
			);
			const allBadRes = await POST(new Request("http://localhost/api/attachments", { method: "POST", body: allBadForm }));
			assert.equal(allBadRes.status, 415);
			const allBadBody = (await allBadRes.json()) as { error?: string; failedFile?: string };
			assert.match(allBadBody.error ?? "", /first\.bin/);
			assert.equal(allBadBody.failedFile, "first.bin");
			assert.deepEqual(listUploadEntries(), []);
		});
	});

	it("saves all files cleanly when every file in a multi-file batch is valid", async () => {
		const owner = "55555555-5555-4555-8555-555555555555";
		await runAsOwner(owner, async () => {
			const form = new FormData();
			form.append("files", new File(["%PDF-1.7\n%doc\n"], "notes.pdf", { type: "application/pdf" }), "notes.pdf");
			form.append("files", new File(["# Outline\nItem 1"], "outline.md", { type: "text/markdown" }), "outline.md");

			const res = await POST(new Request("http://localhost/api/attachments", { method: "POST", body: form }));
			assert.equal(res.status, 200);
			const body = (await res.json()) as { attachments: Array<{ filename: string; kind: string; inlineText?: string }> };
			assert.equal(body.attachments.length, 2);
			assert.equal(body.attachments[0]!.filename, "notes.pdf");
			assert.equal(body.attachments[1]!.filename, "outline.md");
			assert.equal(body.attachments[1]!.inlineText, "# Outline\nItem 1");
			assert.equal(listUploadEntries().length, 2);
		});
	});
});
