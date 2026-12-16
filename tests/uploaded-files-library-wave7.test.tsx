/**
 * Uploaded files library wave 7:
 *   1. GET /api/attachments/list — owner-scoped listing from local disk +
 *      Postgres/RustFS (`uploaded_blobs`) merge by id, newest-first sorting,
 *      strict UUID directory validation, symlink refusal, no host path leaks,
 *      and hosted-mode fail-closed 401.
 *   2. DELETE /api/attachments/[id] — strict UUID validation (400), owner
 *      isolation (404 cross-tenant), symlink refusal, local disk removal, and
 *      Postgres + RustFS blob deletion.
 *   3. UploadedFilesDialog & Sidebar entry — trigger button, loading/empty/
 *      error+retry states, search filter, row Open/Download/Delete with inline
 *      confirm + double-click latch + alert on error, Escape & backdrop
 *      dismiss, and mobile responsive layout classes.
 */
import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import {
	InteractionLayersProvider,
	useInteractionLayers,
	type InteractionLayersController,
} from "../components/interaction-layers.tsx";
import { ServerEventsProvider } from "../components/server-events.tsx";
import { AppShell, SidebarProvider } from "../components/sidebar.tsx";
import {
	UploadedFilesDialog,
	UploadedFilesDialogBody,
	formatFileSize,
	formatUploadDate,
	type UploadedFileItem,
} from "../components/uploaded-files-dialog.tsx";
import { installModalDom } from "./modal-dom.ts";

// config.ts reads LH_DATA_DIR at module import time — isolate before importing routes.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lh-uploaded-files-wave7-"));
const prevDataDir = process.env.LH_DATA_DIR;
const prevAuthFile = process.env.LH_AUTH_FILE;
process.env.LH_DATA_DIR = tmpRoot;
process.env.LH_AUTH_FILE = path.join(tmpRoot, "auth.json");
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { GET: listAttachments } = await import("../app/api/attachments/list/route.ts");
const { DELETE: deleteAttachment } = await import("../app/api/attachments/[id]/route.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { saveUploadedAttachment } = await import("../src/server/attachments.ts");
const { OWNER_HEADER } = await import("../src/server/request-owner.ts");
const { configureStores } = await import("../src/server/stores.ts");

const OWNER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const ENV_KEYS = [
	"HOSTED_MODE",
	"DATABASE_URL",
	"STORAGE_BACKEND",
	"BETTER_AUTH_SECRET",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

let root: Root | undefined;
let cleanupDom: (() => void) | undefined;
let restoreStores: (() => void) | undefined;

function restoreEnvAndPool(): void {
	for (const key of ENV_KEYS) {
		const value = savedEnv[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	const g = globalThis as { __lhPgPool?: unknown; __lhPgPoolUrl?: string };
	delete g.__lhPgPool;
	delete g.__lhPgPoolUrl;
}

function enableHostedFs(): void {
	process.env.HOSTED_MODE = "on";
	process.env.STORAGE_BACKEND = "fs";
	delete process.env.DATABASE_URL;
	process.env.BETTER_AUTH_SECRET = "test-secret-of-sufficient-length-32chars";
}

function listRequest(owner?: string): Promise<Response> {
	const headers: Record<string, string> = {};
	if (owner !== undefined) headers[OWNER_HEADER] = owner;
	return listAttachments(new Request("http://localhost/api/attachments/list", { headers }));
}

function deleteRequest(id: string, owner?: string): Promise<Response> {
	const headers: Record<string, string> = {};
	if (owner !== undefined) headers[OWNER_HEADER] = owner;
	const request = new Request(`http://localhost/api/attachments/${encodeURIComponent(id)}`, {
		method: "DELETE",
		headers,
	});
	return deleteAttachment(request, { params: Promise.resolve({ id }) });
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function createDomFixture() {
	const dom = parseHTML("<html><head></head><body><div id='root'></div></body></html>");
	Object.defineProperty(dom.document, "oninput", { configurable: true, value: null });
	const storage = new Map<string, string>();
	Object.defineProperty(dom.window, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => {
				storage.set(key, String(value));
			},
			removeItem: (key: string) => {
				storage.delete(key);
			},
			clear: () => storage.clear(),
		},
	});
	const restoreModal = installModalDom(dom);
	const htmlProto = dom.window.HTMLElement.prototype;
	const originalScrollIntoView = htmlProto.scrollIntoView;
	if (!originalScrollIntoView) htmlProto.scrollIntoView = () => {};
	class StubResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	const globals: Record<string, unknown> = {
		React,
		window: dom.window,
		document: dom.document,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		MutationObserver: dom.window.MutationObserver,
		ResizeObserver: StubResizeObserver,
		localStorage: dom.window.localStorage,
		self: globalThis,
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	const saved = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	cleanupDom = () => {
		if (!originalScrollIntoView) Reflect.deleteProperty(htmlProto, "scrollIntoView");
		restoreModal();
		for (const [key, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	};
	root = createRoot(dom.document.querySelector("#root")!);
	let controller!: InteractionLayersController;
	function Probe() {
		controller = useInteractionLayers();
		return null;
	}
	const router = {
		bfcacheId: "wave7-fixture",
		push() {},
		replace() {},
		refresh() {},
		back() {},
		forward() {},
		prefetch() {},
	};
	const silentConnect = () => ({ close() {}, onOpen() {}, onEvent() {} });

	return {
		dom,
		controller: () => controller,
		async render(children: React.ReactNode) {
			await act(async () => {
				root!.render(
					<AppRouterContext.Provider value={router}>
						<ServerEventsProvider connect={silentConnect}>
							<InteractionLayersProvider>
								<Probe />
								{children}
							</InteractionLayersProvider>
						</ServerEventsProvider>
					</AppRouterContext.Provider>,
				);
			});
		},
		async renderWithSidebar(children: React.ReactNode) {
			await act(async () => {
				root!.render(
					<AppRouterContext.Provider value={router}>
						<ServerEventsProvider connect={silentConnect}>
							<SidebarProvider>
								<AppShell>{children}</AppShell>
							</SidebarProvider>
						</ServerEventsProvider>
					</AppRouterContext.Provider>,
				);
			});
		},
		async settle() {
			await act(async () => {
				for (let i = 0; i < 6; i++) await Promise.resolve();
				await new Promise((resolve) => setTimeout(resolve, 10));
			});
		},
		async key(target: EventTarget, key: string) {
			const event = new dom.window.Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(event, { key });
			await act(async () => {
				controller?.captureKeyDown(event as unknown as KeyboardEvent);
				target.dispatchEvent(event);
			});
			return event;
		},
	};
}

function byTest(id: string): HTMLElement {
	const el = document.querySelector<HTMLElement>(`[data-testid='${id}']`);
	assert.ok(el, `missing data-testid="${id}"`);
	return el;
}

async function setInputValue(input: HTMLInputElement, value: string) {
	const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
	assert.ok(propsKey, "missing react props key on input");
	const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set;
	const props = (input as unknown as Record<string, { onChange?: (e: { target: { value: string } }) => void }>)[
		propsKey
	]!;
	await act(async () => {
		setter?.call(input, value);
		props.onChange?.({ target: { value } });
	});
}

beforeEach(() => {
	restoreEnvAndPool();
	fs.rmSync(path.join(tmpRoot, "hosted"), { recursive: true, force: true });
	fs.rmSync(path.join(tmpRoot, "uploads"), { recursive: true, force: true });
});

afterEach(async () => {
	await act(async () => {
		root?.unmount();
	});
	root = undefined;
	await new Promise((resolve) => setTimeout(resolve, 5));
	cleanupDom?.();
	cleanupDom = undefined;
	restoreStores?.();
	restoreStores = undefined;
	globalThis.fetch = originalFetch;
	restoreEnvAndPool();
});

after(() => {
	if (prevDataDir === undefined) delete process.env.LH_DATA_DIR;
	else process.env.LH_DATA_DIR = prevDataDir;
	if (prevAuthFile === undefined) delete process.env.LH_AUTH_FILE;
	else process.env.LH_AUTH_FILE = prevAuthFile;
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. Route tests: GET /api/attachments/list & DELETE /api/attachments/[id] ──

describe("GET /api/attachments/list — owner isolation, sorting, symlink safety, and Postgres merge", () => {
	it("returns empty list with strict security headers and fails closed in hosted mode without owner", async () => {
		enableHostedFs();

		const unauthRes = await listRequest(undefined);
		assert.equal(unauthRes.status, 401);
		assert.equal(unauthRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(unauthRes.headers.get("X-Content-Type-Options"), "nosniff");

		const badOwnerRes = await listRequest("not-a-uuid");
		assert.equal(badOwnerRes.status, 401);

		const emptyRes = await listRequest(OWNER_A);
		assert.equal(emptyRes.status, 200);
		assert.equal(emptyRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(emptyRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.deepEqual(await emptyRes.json(), { files: [] });
	});

	it("lists only the current owner's uploads newest-first without leaking host paths", async () => {
		enableHostedFs();

		const olderPdf = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n1 0 obj\n%%EOF\n"], "lecture 1.pdf", { type: "application/pdf" })),
		);
		const newerNotes = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["# Quantum Notes\nWavefunction"], "notes.md", { type: "text/markdown" })),
		);
		const ownerBFile = await runAsOwner(OWNER_B, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n%bob\n"], "bob-secret.pdf", { type: "application/pdf" })),
		);

		// Pin distinct mtimes so sort order is deterministic.
		const olderTime = new Date("2026-11-01T10:00:00.000Z");
		const newerTime = new Date("2026-12-10T15:30:00.000Z");
		const ownerAUploads = path.join(tmpRoot, "hosted", OWNER_A, "uploads");
		fs.utimesSync(path.join(ownerAUploads, olderPdf.id, olderPdf.filename), olderTime, olderTime);
		fs.utimesSync(path.join(ownerAUploads, newerNotes.id, newerNotes.filename), newerTime, newerTime);

		// Create a non-UUID decoy directory that must be ignored.
		const decoyDir = path.join(ownerAUploads, "not-a-uuid");
		fs.mkdirSync(decoyDir, { recursive: true });
		fs.writeFileSync(path.join(decoyDir, "decoy.txt"), "should not appear");

		// Create an outside target and symlink/junction to verify symlink refusal.
		const outsideDir = path.join(tmpRoot, "outside-secret");
		fs.mkdirSync(outsideDir, { recursive: true });
		const outsideSecretFile = path.join(outsideDir, "secret.txt");
		fs.writeFileSync(outsideSecretFile, "TOP SECRET");
		const symlinkDirId = "33333333-3333-4333-8333-333333333333";
		try {
			fs.symlinkSync(
				outsideDir,
				path.join(ownerAUploads, symlinkDirId),
				process.platform === "win32" ? "junction" : "dir",
			);
		} catch {
			// Skip symlink creation if host OS disallows it.
		}

		const resA = await listRequest(OWNER_A);
		assert.equal(resA.status, 200);
		assert.equal(resA.headers.get("Cache-Control"), "private, no-store");
		assert.equal(resA.headers.get("X-Content-Type-Options"), "nosniff");

		const rawText = await resA.text();
		assert.equal(rawText.includes(tmpRoot), false, "response must never leak host filesystem paths");
		assert.equal(rawText.includes("bob-secret.pdf"), false, "owner A never sees owner B's files");
		assert.equal(rawText.includes("decoy.txt"), false, "non-UUID directories are ignored");
		assert.equal(rawText.includes("secret.txt"), false, "symlinked directories are refused");

		const bodyA = JSON.parse(rawText) as { files: UploadedFileItem[] };
		assert.equal(bodyA.files.length, 2);
		assert.deepEqual(
			bodyA.files.map((f) => ({ id: f.id, filename: f.filename, kind: f.kind, virtualPath: f.virtualPath, url: f.url })),
			[
				{
					id: newerNotes.id,
					filename: "notes.md",
					kind: "text",
					virtualPath: `/uploads/${newerNotes.id}/notes.md`,
					url: `/api/attachments/${newerNotes.id}/notes.md`,
				},
				{
					id: olderPdf.id,
					filename: "lecture 1.pdf",
					kind: "pdf",
					virtualPath: `/uploads/${olderPdf.id}/lecture 1.pdf`,
					url: `/api/attachments/${olderPdf.id}/lecture%201.pdf`,
				},
			],
		);
		assert.equal(bodyA.files[0]!.uploadedAt, newerTime.toISOString());
		assert.equal(bodyA.files[1]!.uploadedAt, olderTime.toISOString());
		assert.ok(bodyA.files[0]!.sizeBytes > 0);
		assert.ok(bodyA.files[1]!.sizeBytes > 0);

		// Owner B sees strictly Owner B's file.
		const resB = await listRequest(OWNER_B);
		assert.equal(resB.status, 200);
		const bodyB = (await resB.json()) as { files: UploadedFileItem[] };
		assert.equal(bodyB.files.length, 1);
		assert.equal(bodyB.files[0]!.id, ownerBFile.id);
		assert.equal(bodyB.files[0]!.filename, "bob-secret.pdf");
	});

	it("merges Postgres uploaded_blobs by id when Postgres storage is enabled", async () => {
		process.env.HOSTED_MODE = "on";
		process.env.STORAGE_BACKEND = "postgres";
		process.env.DATABASE_URL = "postgresql://mock.local/test";
		process.env.BETTER_AUTH_SECRET = "test-secret-of-sufficient-length-32chars";

		const diskFile = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n"], "local-and-db.pdf", { type: "application/pdf" })),
		);
		const diskTime = new Date("2026-12-01T12:00:00.000Z");
		const diskPath = path.join(tmpRoot, "hosted", OWNER_A, "uploads", diskFile.id, diskFile.filename);
		fs.utimesSync(diskPath, diskTime, diskTime);

		const archivedOnlyId = "44444444-4444-4444-8444-444444444444";
		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const g = globalThis as { __lhPgPool?: unknown; __lhPgPoolUrl?: string };
		g.__lhPgPoolUrl = process.env.DATABASE_URL;
		g.__lhPgPool = {
			async query(sql: string, params: unknown[]) {
				queries.push({ sql, params });
				return {
					rows: [
						{
							id: archivedOnlyId,
							filename: "cloud archive.pdf",
							mime_type: "application/pdf",
							size_bytes: "204800",
							created_at: new Date("2026-12-15T09:00:00.000Z"),
						},
						{
							// Duplicate id already on local disk — must be deduplicated.
							id: diskFile.id,
							filename: "local-and-db.pdf",
							mime_type: "application/pdf",
							size_bytes: "999999",
							created_at: new Date("2026-12-01T12:00:00.000Z"),
						},
					],
				};
			},
		};

		const res = await listRequest(OWNER_A);
		assert.equal(res.status, 200);
		assert.equal(queries.length, 1);
		assert.match(queries[0]!.sql, /FROM uploaded_blobs/i);
		assert.deepEqual(queries[0]!.params, [OWNER_A]);

		const body = (await res.json()) as { files: UploadedFileItem[] };
		assert.equal(body.files.length, 2, "duplicate id merged cleanly");
		assert.equal(body.files[0]!.id, archivedOnlyId, "newer archived file sorts first");
		assert.equal(body.files[0]!.filename, "cloud archive.pdf");
		assert.equal(body.files[0]!.sizeBytes, 204800);
		assert.equal(body.files[0]!.kind, "pdf");
		assert.equal(body.files[0]!.url, `/api/attachments/${archivedOnlyId}/cloud%20archive.pdf`);
		assert.equal(body.files[1]!.id, diskFile.id);
	});
});

describe("DELETE /api/attachments/[id] — validation, owner isolation, symlink safety, and Postgres/RustFS cleanup", () => {
	it("validates strict UUID (400), fails closed without owner in hosted mode (401), and isolates owners (404)", async () => {
		enableHostedFs();

		const savedA = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["%PDF-1.7\n"], "owner-a.pdf", { type: "application/pdf" })),
		);

		// Missing owner in hosted mode -> 401
		const unauth = await deleteRequest(savedA.id, undefined);
		assert.equal(unauth.status, 401);
		assert.equal(unauth.headers.get("Cache-Control"), "private, no-store");
		assert.equal(unauth.headers.get("X-Content-Type-Options"), "nosniff");

		// Invalid UUIDs -> 400
		for (const badId of ["not-a-uuid", "..", "../settings.json", "12345", `${savedA.id}/extra`, ""]) {
			const res = await deleteRequest(badId, OWNER_A);
			assert.equal(res.status, 400, `expected 400 for id=${JSON.stringify(badId)}`);
			assert.equal(res.headers.get("Cache-Control"), "private, no-store");
			assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
		}

		// Cross-tenant delete attempt: Owner B cannot delete Owner A's upload
		const crossRes = await deleteRequest(savedA.id, OWNER_B);
		assert.equal(crossRes.status, 404);
		assert.deepEqual(await crossRes.json(), { error: "Attachment not found." });

		const savedAPath = path.join(tmpRoot, "hosted", OWNER_A, "uploads", savedA.id, savedA.filename);
		assert.equal(fs.existsSync(savedAPath), true, "Owner A's file remains intact after Owner B's attempt");

		// Non-existent valid UUID -> 404
		const missingRes = await deleteRequest("99999999-9999-4999-8999-999999999999", OWNER_A);
		assert.equal(missingRes.status, 404);
		assert.deepEqual(await missingRes.json(), { error: "Attachment not found." });

		// Valid owner delete -> 200 { deleted: true }
		const delRes = await deleteRequest(savedA.id, OWNER_A);
		assert.equal(delRes.status, 200);
		assert.equal(delRes.headers.get("Cache-Control"), "private, no-store");
		assert.equal(delRes.headers.get("X-Content-Type-Options"), "nosniff");
		assert.deepEqual(await delRes.json(), { deleted: true });
		assert.equal(fs.existsSync(path.dirname(savedAPath)), false, "upload directory removed from disk");

		// Second delete returns 404
		const secondRes = await deleteRequest(savedA.id, OWNER_A);
		assert.equal(secondRes.status, 404);
	});

	it("refuses to delete through symlinked upload directories", async () => {
		enableHostedFs();

		const outsideDir = path.join(tmpRoot, "protected-outside");
		fs.mkdirSync(outsideDir, { recursive: true });
		const sentinel = path.join(outsideDir, "keep-me.txt");
		fs.writeFileSync(sentinel, "do not delete");

		const ownerAUploads = path.join(tmpRoot, "hosted", OWNER_A, "uploads");
		fs.mkdirSync(ownerAUploads, { recursive: true });
		const linkId = "55555555-5555-4555-8555-555555555555";
		let createdLink = false;
		try {
			fs.symlinkSync(
				outsideDir,
				path.join(ownerAUploads, linkId),
				process.platform === "win32" ? "junction" : "dir",
			);
			createdLink = true;
		} catch {
			// Skip if environment cannot create symlinks/junctions.
		}
		if (createdLink) {
			const res = await deleteRequest(linkId, OWNER_A);
			assert.equal(res.status, 404);
			assert.equal(fs.existsSync(sentinel), true, "outside symlink target must never be deleted");
		}
	});

	it("deletes matching (owner_id, id) row from uploaded_blobs and removes blob from RustFS/blobStore", async () => {
		process.env.HOSTED_MODE = "on";
		process.env.STORAGE_BACKEND = "postgres";
		process.env.DATABASE_URL = "postgresql://mock.local/test-del";
		process.env.BETTER_AUTH_SECRET = "test-secret-of-sufficient-length-32chars";

		const targetId = "66666666-6666-4666-8666-666666666666";
		const expectedBlobKey = `${OWNER_A}/uploads/${targetId}.pdf`;
		const deletedBlobKeys: string[] = [];
		restoreStores = configureStores({
			blobStore: {
				async put() {},
				async get() {
					return null;
				},
				async head() {
					return null;
				},
				async delete(key: string) {
					deletedBlobKeys.push(key);
				},
			},
		});

		const dbCalls: Array<{ sql: string; params: unknown[] }> = [];
		const g = globalThis as { __lhPgPool?: unknown; __lhPgPoolUrl?: string };
		g.__lhPgPoolUrl = process.env.DATABASE_URL;
		g.__lhPgPool = {
			async query(sql: string, params: unknown[]) {
				dbCalls.push({ sql, params });
				if (params[0] === OWNER_A && params[1] === targetId) {
					return { rows: [{ id: targetId, blob_key: expectedBlobKey }] };
				}
				return { rows: [] };
			},
		};

		// Cross-tenant delete finds no DB row -> 404 and does not touch blobStore
		const wrongOwner = await deleteRequest(targetId, OWNER_B);
		assert.equal(wrongOwner.status, 404);
		assert.deepEqual(deletedBlobKeys, []);

		// Owning tenant deletes DB row + RustFS blob even when absent from local disk
		const ok = await deleteRequest(targetId, OWNER_A);
		assert.equal(ok.status, 200);
		assert.deepEqual(await ok.json(), { deleted: true });
		assert.deepEqual(deletedBlobKeys, [expectedBlobKey]);
		assert.ok(dbCalls.some((c) => /DELETE FROM uploaded_blobs/i.test(c.sql) && c.params[0] === OWNER_A));
	});
});

// ─── 2. Component & Sidebar UI tests ─────────────────────────────────────────

describe("UploadedFilesDialog & Sidebar Files button", () => {
	const sampleFiles: UploadedFileItem[] = [
		{
			id: "11111111-1111-4111-8111-111111111111",
			filename: "linear-algebra-chapter-4.pdf",
			virtualPath: "/uploads/11111111-1111-4111-8111-111111111111/linear-algebra-chapter-4.pdf",
			url: "/api/attachments/11111111-1111-4111-8111-111111111111/linear-algebra-chapter-4.pdf",
			kind: "pdf",
			sizeBytes: 2_621_440, // 2.5 MB
			uploadedAt: "2026-12-15T14:20:00.000Z",
		},
		{
			id: "22222222-2222-4222-8222-222222222222",
			filename: "proof-notes.md",
			virtualPath: "/uploads/22222222-2222-4222-8222-222222222222/proof-notes.md",
			url: "/api/attachments/22222222-2222-4222-8222-222222222222/proof-notes.md",
			kind: "text",
			sizeBytes: 4_096, // 4 KB
			uploadedAt: "2026-12-14T08:00:00.000Z",
		},
	];

	it("formats file sizes and upload dates cleanly and pins responsive dialog classes in SSR", () => {
		assert.equal(formatFileSize(0), "0 B");
		assert.equal(formatFileSize(512), "512 B");
		assert.equal(formatFileSize(1536), "1.5 KB");
		assert.equal(formatFileSize(4096), "4 KB");
		assert.equal(formatFileSize(2_621_440), "2.5 MB");
		assert.match(formatUploadDate("2026-12-15T12:00:00.000Z"), /^2026-12-1[45]$/);
		assert.equal(formatUploadDate("invalid-date"), "");

		const html = renderToStaticMarkup(
			<UploadedFilesDialogBody
				files={sampleFiles}
				loading={false}
				loadError={null}
				query=""
				confirmingId={null}
				deletingIds={new Set()}
				deleteError={null}
				onQueryChange={() => {}}
				onRetry={() => {}}
				onRequestDelete={() => {}}
				onCancelDelete={() => {}}
				onConfirmDelete={() => {}}
				onDismissDeleteError={() => {}}
				onClose={() => {}}
			/>,
		);
		const doc = parseHTML(html).document;
		const dialog = doc.querySelector('[data-testid="uploaded-files-dialog"]')!;
		assert.equal(dialog.getAttribute("role"), "dialog");
		assert.equal(dialog.getAttribute("aria-modal"), "true");
		assert.ok(dialog.classList.contains("max-w-[95vw]"));
		assert.ok(dialog.classList.contains("sm:max-w-2xl"));
		assert.ok(dialog.classList.contains("max-h-[85dvh]"));
	});

	it("shows loading state, surfaces role=alert + Retry on load failure, and shows empty state when no files exist", async () => {
		const f = createDomFixture();
		const first = deferred<Response>();
		let listCalls = 0;
		globalThis.fetch = (async (input) => {
			if (String(input) === "/api/attachments/list") {
				listCalls++;
				if (listCalls === 1) return first.promise;
				return Response.json({ files: [] });
			}
			return Response.json({});
		}) as typeof fetch;

		await f.render(<UploadedFilesDialog open onClose={() => {}} />);

		assert.ok(byTest("uploaded-files-loading"), "loading indicator visible while fetch is pending");
		assert.equal(document.querySelector('[data-testid="uploaded-files-filter"]'), null);

		await act(async () => {
			first.resolve(Response.json({ error: "Storage temporarily unavailable" }, { status: 503 }));
		});
		await f.settle();

		const alert = byTest("uploaded-files-error");
		assert.equal(alert.getAttribute("role"), "alert");
		assert.match(alert.textContent ?? "", /Storage temporarily unavailable/);

		// Clicking Retry fetches again and lands on empty state
		await act(async () => {
			byTest("uploaded-files-retry").click();
		});
		await f.settle();

		assert.equal(listCalls, 2);
		assert.equal(document.querySelector('[data-testid="uploaded-files-error"]'), null);
		assert.equal(
			byTest("uploaded-files-empty").textContent,
			"No uploaded files yet. Attach a PDF, Markdown, or text file in any session.",
		);
		assert.equal(document.querySelector('[data-testid="uploaded-files-filter"]'), null, "filter hidden when 0 files");
	});

	it("renders files with Open/Download links, filters rows, guards double-click delete, and handles delete errors + success", async () => {
		const f = createDomFixture();
		const pendingDelete = deferred<Response>();
		let deleteCalls = 0;
		const deletedIds: string[] = [];

		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url === "/api/attachments/list") {
				return Response.json({ files: sampleFiles });
			}
			if (url.startsWith("/api/attachments/") && init?.method === "DELETE") {
				deleteCalls++;
				deletedIds.push(url.replace("/api/attachments/", ""));
				if (deleteCalls === 1) return pendingDelete.promise;
				return Response.json({ deleted: true }, { status: 200 });
			}
			return Response.json({});
		}) as typeof fetch;

		let closed = 0;
		await f.render(<UploadedFilesDialog open onClose={() => { closed++; }} />);
		await f.settle();

		// Verify dialog semantics & rows
		const dialogBoundary = document.querySelector('[role="dialog"]')!;
		assert.equal(dialogBoundary.getAttribute("aria-modal"), "true");

		const rows = [...document.querySelectorAll('[data-testid="uploaded-file-row"]')];
		assert.equal(rows.length, 2);

		const firstRow = rows[0]!;
		const firstName = firstRow.querySelector('[data-testid="uploaded-file-name"]')!;
		assert.equal(firstName.textContent, "linear-algebra-chapter-4.pdf");
		assert.equal(firstName.getAttribute("title"), "linear-algebra-chapter-4.pdf");
		assert.ok(firstName.classList.contains("truncate"));
		assert.equal(firstRow.querySelector('[data-testid="uploaded-file-size"]')?.textContent, "2.5 MB");

		const openLink = firstRow.querySelector<HTMLAnchorElement>('[data-testid="uploaded-file-open"]')!;
		assert.equal(openLink.getAttribute("href"), sampleFiles[0]!.url);
		assert.equal(openLink.getAttribute("target"), "_blank");
		assert.equal(openLink.getAttribute("rel"), "noopener noreferrer");

		const downloadLink = firstRow.querySelector<HTMLAnchorElement>('[data-testid="uploaded-file-download"]')!;
		assert.equal(downloadLink.getAttribute("href"), sampleFiles[0]!.url);
		assert.equal(downloadLink.getAttribute("download"), "linear-algebra-chapter-4.pdf");

		// Search filter input works and shows no-matches state
		const filterInput = byTest("uploaded-files-filter") as HTMLInputElement;
		assert.equal(filterInput.getAttribute("placeholder"), "Filter files...");
		await setInputValue(filterInput, "proof");
		assert.equal(document.querySelectorAll('[data-testid="uploaded-file-row"]').length, 1);
		assert.match(document.querySelector('[data-testid="uploaded-file-name"]')?.textContent ?? "", /proof-notes\.md/);

		await setInputValue(filterInput, "nonexistent");
		assert.equal(document.querySelectorAll('[data-testid="uploaded-file-row"]').length, 0);
		assert.ok(byTest("uploaded-files-no-matches"));

		await act(async () => {
			byTest("uploaded-files-filter-clear").click();
		});
		assert.equal(document.querySelectorAll('[data-testid="uploaded-file-row"]').length, 2);

		// Inline confirm + cancel leaves list untouched
		const firstDeleteBtn = document.querySelectorAll<HTMLButtonElement>('[data-testid="uploaded-file-delete"]')[0]!;
		await act(async () => {
			firstDeleteBtn.click();
		});
		assert.ok(byTest("uploaded-file-delete-confirm"));
		await act(async () => {
			byTest("uploaded-file-delete-cancel").click();
		});
		assert.equal(deleteCalls, 0);

		// Inline confirm + rapid same-tick double-click only triggers ONE DELETE request
		await act(async () => {
			document.querySelectorAll<HTMLButtonElement>('[data-testid="uploaded-file-delete"]')[0]!.click();
		});
		const confirmBtn = byTest("uploaded-file-delete-confirm") as HTMLButtonElement;
		await act(async () => {
			confirmBtn.click();
			confirmBtn.click();
		});
		assert.equal(deleteCalls, 1, "ref latch blocks same-tick double delete");
		assert.equal(confirmBtn.disabled, true);

		// First delete fails -> shows role=alert and preserves row
		await act(async () => {
			pendingDelete.resolve(Response.json({ error: "Disk busy" }, { status: 500 }));
		});
		await f.settle();
		const deleteAlert = byTest("uploaded-files-delete-error");
		assert.equal(deleteAlert.getAttribute("role"), "alert");
		assert.match(deleteAlert.textContent ?? "", /Disk busy/);
		assert.equal(document.querySelectorAll('[data-testid="uploaded-file-row"]').length, 2);

		// Retry delete succeeds -> removes row cleanly
		await act(async () => {
			document.querySelectorAll<HTMLButtonElement>('[data-testid="uploaded-file-delete"]')[0]!.click();
		});
		await act(async () => {
			byTest("uploaded-file-delete-confirm").click();
		});
		await f.settle();
		assert.equal(deleteCalls, 2);
		assert.equal(deletedIds[1], sampleFiles[0]!.id);
		assert.equal(document.querySelectorAll('[data-testid="uploaded-file-row"]').length, 1);
		assert.equal(document.querySelector('[data-testid="uploaded-files-delete-error"]'), null);

		// Escape dismisses dialog
		await f.key(document.body, "Escape");
		assert.equal(closed, 1);
	});

	it("dismisses UploadedFilesDialog on backdrop click gesture", async () => {
		const f = createDomFixture();
		globalThis.fetch = (async () => Response.json({ files: [] })) as typeof fetch;

		let closed = 0;
		await f.render(<UploadedFilesDialog open onClose={() => { closed++; }} />);
		await f.settle();

		const backdrop = byTest("uploaded-files-backdrop");
		const propsKey = Object.keys(backdrop).find((k) => k.startsWith("__reactProps$"));
		assert.ok(propsKey);
		const reactProps = (backdrop as unknown as Record<string, {
			onPointerDownCapture?: (e: unknown) => void;
			onPointerUpCapture?: (e: unknown) => void;
			onClickCapture?: (e: unknown) => void;
		}>)[propsKey]!;

		await act(async () => {
			const evt = { isPrimary: true, button: 0, pointerId: 1, target: backdrop, currentTarget: backdrop };
			reactProps.onPointerDownCapture?.(evt);
			reactProps.onPointerUpCapture?.(evt);
			reactProps.onClickCapture?.(evt);
		});
		assert.equal(closed, 1, "backdrop click closes dialog");
	});

	it("Sidebar renders Files entry button and opens UploadedFilesDialog on click without premature fetching", async () => {
		const f = createDomFixture();
		let listFetches = 0;
		globalThis.fetch = (async (input) => {
			const url = String(input);
			if (url.startsWith("/api/chats")) return Response.json({ chats: [] });
			if (url === "/api/attachments/list") {
				listFetches++;
				return Response.json({ files: sampleFiles });
			}
			return Response.json({});
		}) as typeof fetch;

		await f.renderWithSidebar(<div data-testid="main-page" />);
		await f.settle();

		const filesBtn = byTest("sidebar-files-button");
		assert.match(filesBtn.textContent ?? "", /Files/);
		assert.ok(filesBtn.querySelector("svg"), "Files button renders FileTextIcon");
		assert.equal(listFetches, 0, "does not fetch /api/attachments/list until dialog opens");
		assert.equal(document.querySelector('[data-testid="uploaded-files-dialog"]'), null);

		await act(async () => {
			filesBtn.click();
		});
		await f.settle();

		assert.equal(listFetches, 1);
		assert.ok(byTest("uploaded-files-dialog"), "clicking sidebar Files button opens UploadedFilesDialog");
		assert.equal(document.querySelectorAll('[data-testid="uploaded-file-row"]').length, 2);

		await act(async () => {
			byTest("uploaded-files-close").click();
		});
		assert.equal(document.querySelector('[data-testid="uploaded-files-dialog"]'), null);
	});
});
