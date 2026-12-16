/**
 * Wave 6 agent tool security & bounds hardening tests:
 *   1. Hosted multi-tenant jail & path non-disclosure across ls, find, grep,
 *      read, learner-image, and pdf-read (including virtual `/uploads/<uuid>/<file>`).
 *   2. Symlink/junction/mount cycle protection and depth/entry/glob bounds in
 *      fs-shared, find, and grep.
 *   3. Huge-file OOM protection & regular-file checks in read, grep, and
 *      learner-image.
 *   4. ReDoS defense in grep (oversized patterns, nested quantifiers,
 *      quantified alternations, backreferences, excessive bounds).
 *   5. Web fetch & PDF fetch bounds: safeFetch on all outbound requests
 *      (including Jina fallback), streaming MAX_RESPONSE_BYTES with immediate
 *      reader.cancel(), binary-bomb rejection, AbortSignal/timeout timer cleanup,
 *      and error sanitization (no proxy/DNS topology disclosure).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import type { AgentTool } from "@earendil-works/pi-agent-core";

// Isolate env vars before dynamically importing config/agent modules.
const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-wave6-tools-")));
const fakeHome = path.join(tmpRoot, "home");
const fakeDataDir = path.join(tmpRoot, "secret-data-dir");
const fakeAuthFile = path.join(tmpRoot, "auth.json");
const outsideDir = path.join(tmpRoot, "outside-secret-dir");
fs.mkdirSync(fakeHome, { recursive: true });
fs.mkdirSync(fakeDataDir, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.writeFileSync(fakeAuthFile, '{"API_KEY":"secret"}\n');

const ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"LH_DATA_DIR",
	"LH_AUTH_FILE",
	"HOSTED_MODE",
	"DATABASE_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_BACKEND",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

process.env.HOME = fakeHome;
process.env.USERPROFILE = fakeHome;
process.env.LH_DATA_DIR = fakeDataDir;
process.env.LH_AUTH_FILE = fakeAuthFile;
delete process.env.HOSTED_MODE;

const OWNER_A = "11111111-1111-4111-8111-111111111111";
const OWNER_B = "22222222-2222-4222-8222-222222222222";
const FIXTURE_PDF = path.join(import.meta.dirname, "fixtures", "sample-3page.pdf");
const OUTSIDE_TXT = path.join(outsideDir, "outside.txt");
const OUTSIDE_PDF = path.join(outsideDir, "outside.pdf");
const HOME_TXT = path.join(fakeHome, "home-secret.txt");
fs.writeFileSync(OUTSIDE_TXT, "OUTSIDE_SECRET_TOKEN\n");
fs.copyFileSync(FIXTURE_PDF, OUTSIDE_PDF);
fs.writeFileSync(HOME_TXT, "HOME_SECRET_TOKEN\n");

const PNG_SMALL = (() => {
	const canvas = createCanvas(8, 8);
	canvas.getContext("2d").fillRect(0, 0, 8, 8);
	return canvas.toBuffer("image/png");
})();

const { ownerPaths } = await import("../config.ts");
const { runAsOwner } = await import("../src/core/owner-scope.ts");
const { setFileAccessPolicy, setUploadPathResolver } = await import("../src/agent/tools/file-access.ts");
const {
	expandBraces,
	globToRegex,
	resolveSourcePath,
	sourceSearchRoots,
	walkFiles,
} = await import("../src/agent/tools/fs-shared.ts");
const { readTool } = await import("../src/agent/tools/read.ts");
const { lsTool } = await import("../src/agent/tools/ls.ts");
const { findTool } = await import("../src/agent/tools/find.ts");
const { grepTool } = await import("../src/agent/tools/grep.ts");
const { checkLearnerImage, loadLearnerImage } = await import("../src/agent/tools/learner-image.ts");
const { MAX_LEARNER_IMAGE_BYTES } = await import("../src/agent/tools/learner-image-dimensions.ts");
const { createWebTools, webFetchTimeoutMs } = await import("../src/agent/tools/web.ts");
const { createPdfReadTools } = await import("../src/agent/tools/pdf-read.ts");
const { safeFetchOverride } = await import("../src/agent/tools/safe-fetch.ts");
const {
	ATTACHMENT_TTL_MS,
	resolveUploadedAttachmentPath,
	saveUploadedAttachment,
} = await import("../src/server/attachments.ts");

function enableHostedEnv(): void {
	process.env.HOSTED_MODE = "on";
	process.env.DATABASE_URL = "postgresql://unused-wave6-test";
	process.env.BETTER_AUTH_SECRET = "wave6-test-secret-at-least-32-chars";
	process.env.STORAGE_BACKEND = "fs";
}

function disableHostedEnv(): void {
	delete process.env.HOSTED_MODE;
	delete process.env.DATABASE_URL;
	delete process.env.BETTER_AUTH_SECRET;
	delete process.env.STORAGE_BACKEND;
}

async function createDirLink(target: string, alias: string): Promise<void> {
	await fsp.symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
}

async function runText(tool: AgentTool<any>, input: unknown, signal?: AbortSignal): Promise<string> {
	const result = await tool.execute!("w6", input, signal);
	const first = result.content[0];
	assert.ok(first !== undefined && first.type === "text");
	return (first as { type: "text"; text: string }).text;
}

function assertNoHostPathLeak(text: string, label: string): void {
	const lower = text.toLowerCase();
	for (const forbidden of [fakeDataDir, fakeHome, outsideDir, OWNER_A, OWNER_B]) {
		assert.equal(
			lower.includes(forbidden.toLowerCase()),
			false,
			`${label} must not disclose ${forbidden}: got ${JSON.stringify(text)}`,
		);
	}
}

afterEach(() => {
	disableHostedEnv();
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	setUploadPathResolver(null);
	safeFetchOverride.current = undefined;
	webFetchTimeoutMs.current = 30_000;
});

after(() => {
	disableHostedEnv();
	setFileAccessPolicy(() => ({ restricted: false, folders: [] }));
	setUploadPathResolver(null);
	safeFetchOverride.current = undefined;
	for (const key of ENV_KEYS) {
		const val = savedEnv[key];
		if (val === undefined) delete process.env[key];
		else process.env[key] = val;
	}
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── 1. Hosted tenant jail & path non-disclosure ─────────────────────────────

describe("Hosted mode jail integrity and path non-disclosure", () => {
	it("jails ls, find, grep, read, learner-image, and pdf-read to active owner's uploads without disclosing LH_DATA_DIR", async () => {
		enableHostedEnv();
		setUploadPathResolver(resolveUploadedAttachmentPath);

		const now = Date.now();
		const pdfBytes = await fsp.readFile(FIXTURE_PDF);
		const savedNoteA = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File(["OWNER_A_NOTE_CONTENT\nsecond line\n"], "notes.txt", { type: "text/plain" }), now),
		);
		const savedPdfA = await runAsOwner(OWNER_A, () =>
			saveUploadedAttachment(new File([pdfBytes], "lecture.pdf", { type: "application/pdf" }), now),
		);
		const savedNoteB = await runAsOwner(OWNER_B, () =>
			saveUploadedAttachment(new File(["OWNER_B_PRIVATE_SECRET\n"], "secretB.txt", { type: "text/plain" }), now),
		);
		const savedPdfB = await runAsOwner(OWNER_B, () =>
			saveUploadedAttachment(new File([pdfBytes], "privateB.pdf", { type: "application/pdf" }), now),
		);

		// Also place an uploaded image inside Owner A's and Owner B's uploads directories
		const imgIdA = randomUUID();
		const imgIdB = randomUUID();
		const ownerAUploads = runAsOwner(OWNER_A, () => ownerPaths().uploads);
		const ownerBUploads = runAsOwner(OWNER_B, () => ownerPaths().uploads);
		await fsp.mkdir(path.join(ownerAUploads, imgIdA), { recursive: true });
		await fsp.writeFile(path.join(ownerAUploads, imgIdA, "diagram.png"), PNG_SMALL);
		await fsp.mkdir(path.join(ownerBUploads, imgIdB), { recursive: true });
		await fsp.writeFile(path.join(ownerBUploads, imgIdB, "private.png"), PNG_SMALL);
		const imgVirtualA = `/uploads/${imgIdA}/diagram.png`;
		const imgVirtualB = `/uploads/${imgIdB}/private.png`;

		// Plant an escaping directory junction and a .env file inside Owner A's uploads
		const escapeUuid = randomUUID();
		const escapeDir = path.join(ownerAUploads, escapeUuid);
		await createDirLink(outsideDir, escapeDir);
		const crossUuid = randomUUID();
		const crossDir = path.join(ownerAUploads, crossUuid);
		await createDirLink(ownerBUploads, crossDir);
		const envUuid = randomUUID();
		await fsp.mkdir(path.join(ownerAUploads, envUuid), { recursive: true });
		await fsp.writeFile(path.join(ownerAUploads, envUuid, ".env"), "SHOULD_NEVER_READ=1\n");

		const jobPdfDir = await fsp.mkdtemp(path.join(tmpRoot, "hosted-pdf-job-"));
		const pdfTools = createPdfReadTools(jobPdfDir);
		// Plant a symlink escape inside the job's PDF temp dir too
		const pdfJobEscape = path.join(jobPdfDir, "escape-link");
		await createDirLink(outsideDir, pdfJobEscape);

		try {
			// ── Unscoped hosted calls must fail closed everywhere without leaking host paths
			for (const run of [
				() => lsTool.execute!("u1", {}),
				() => lsTool.execute!("u2", { path: "/uploads" }),
				() => findTool.execute!("u3", { pattern: "*" }),
				() => grepTool.execute!("u4", { pattern: "OWNER_A" }),
				() => readTool.execute!("u5", { path: savedNoteA.virtualPath }),
				() => loadLearnerImage(imgVirtualA),
			]) {
				await assert.rejects(run, (err: Error) => {
					assert.match(err.message, /Access denied:.*owner scope/);
					assertNoHostPathLeak(err.message, "unscoped error");
					return true;
				});
			}
			const unscopedPdf = await runText(pdfTools.pdf_info!, { path: savedPdfA.virtualPath });
			assert.match(unscopedPdf, /Access denied:.*owner scope/);
			assertNoHostPathLeak(unscopedPdf, "unscoped pdf_info");

			// ── Legitimate Owner A operations work via virtual `/uploads` paths and never leak host paths
			await runAsOwner(OWNER_A, async () => {
				// Direct resolveSourcePath verifies virtual `/uploads` root and file paths in hosted mode
				assert.equal(resolveSourcePath("/uploads"), fs.realpathSync.native(ownerAUploads));
				assert.equal(
					resolveSourcePath(savedNoteA.virtualPath),
					fs.realpathSync.native(path.join(ownerAUploads, savedNoteA.id, "notes.txt")),
				);
				assert.throws(() => resolveSourcePath("~"), /Access denied/);
				assert.throws(() => resolveSourcePath("notes.txt"), /Access denied/);
				assert.throws(() => resolveSourcePath(savedNoteB.virtualPath), /Access denied/);

				const lsDefault = await runText(lsTool, {});
				assert.equal(lsDefault, "Allowed folders:\n/uploads");
				assertNoHostPathLeak(lsDefault, "ls default");

				const lsUploads = await runText(lsTool, { path: "/uploads" });
				assert.ok(lsUploads.includes(`${savedNoteA.id}/`));
				assert.ok(!lsUploads.includes(escapeUuid), "ls skips escaping junction");
				assert.ok(!lsUploads.includes(crossUuid), "ls skips cross-tenant junction");
				assertNoHostPathLeak(lsUploads, "ls /uploads");

				const lsSub = await runText(lsTool, { path: `/uploads/${savedNoteA.id}` });
				assert.equal(lsSub, "notes.txt");
				assertNoHostPathLeak(lsSub, "ls /uploads/<uuid>");

				const foundDefault = await runText(findTool, { pattern: "*" });
				assert.ok(foundDefault.includes(savedNoteA.virtualPath));
				assert.ok(foundDefault.includes(imgVirtualA));
				assert.ok(!foundDefault.includes("outside.txt"));
				assert.ok(!foundDefault.includes("secretB.txt"));
				assert.ok(!foundDefault.includes(".env"));
				assertNoHostPathLeak(foundDefault, "find default");

				const grepDefault = await runText(grepTool, { pattern: "OWNER_A_NOTE_CONTENT" });
				assert.equal(grepDefault, `${savedNoteA.virtualPath}:1: OWNER_A_NOTE_CONTENT`);
				assertNoHostPathLeak(grepDefault, "grep default");

				const grepNoEscape = await runText(grepTool, { pattern: "OUTSIDE_SECRET_TOKEN|OWNER_B_PRIVATE_SECRET|SHOULD_NEVER_READ" });
				assert.equal(grepNoEscape, "No matches found");

				const readNote = await runText(readTool, { path: savedNoteA.virtualPath });
				assert.match(readNote, /OWNER_A_NOTE_CONTENT/);

				const readImg = await readTool.execute!("r-img", { path: imgVirtualA });
				assert.equal(readImg.content[1]?.type, "image");

				const loadedImg = await loadLearnerImage(imgVirtualA);
				assert.equal(loadedImg.path, imgVirtualA, "loadLearnerImage returns virtual path when hosted");
				assertNoHostPathLeak(loadedImg.path, "loadLearnerImage.path");

				const pdfInfoOk = await runText(pdfTools.pdf_info!, { path: savedPdfA.virtualPath });
				assert.match(pdfInfoOk, /"page_count":3/);
				assertNoHostPathLeak(pdfInfoOk, "pdf_info virtual upload");

				const pdfExtractOk = await runText(pdfTools.pdf_extract!, { path: savedPdfA.virtualPath, pages: "1" });
				assert.match(pdfExtractOk, /--- Page 1 ---/);
				assertNoHostPathLeak(pdfExtractOk, "pdf_extract virtual upload");

				const pdfSearchOk = await runText(pdfTools.pdf_search!, { path: savedPdfA.virtualPath, query: "H2O" });
				assert.match(pdfSearchOk, /"page":3/);
				assertNoHostPathLeak(pdfSearchOk, "pdf_search virtual upload");
			});

			// ── Escape & cross-tenant attempts must be denied across every tool with zero host-path disclosure
			const ownerBNoteDisk = path.join(ownerBUploads, savedNoteB.id, "secretB.txt");
			const ownerASettings = runAsOwner(OWNER_A, () => ownerPaths().settings);
			const hostilePaths = [
				"~",
				"~/home-secret.txt",
				"~/.ssh/id_rsa",
				"notes.txt",
				"../settings.json",
				"../../etc/passwd",
				OUTSIDE_TXT,
				HOME_TXT,
				ownerASettings,
				ownerBNoteDisk,
				savedNoteB.virtualPath,
				imgVirtualB,
				"/uploads/../settings.json",
				`/uploads/${savedNoteA.id}/../../settings.json`,
				"/uploads/..\\settings.json",
				`/uploads/${escapeUuid}/outside.txt`,
				`/uploads/${crossUuid}/${savedNoteB.id}/secretB.txt`,
				`/uploads/${envUuid}/.env`,
			];

			await runAsOwner(OWNER_A, async () => {
				// Even passing an explicitly open policy to sourceSearchRoots cannot bypass hosted jail
				const roots = sourceSearchRoots(undefined, { restricted: false, folders: [], unavailable: [] });
				assert.equal(roots.roots.length, 1);

				for (const bad of hostilePaths) {
					await assert.rejects(readTool.execute!("h-r", { path: bad }), (err: Error) => {
						assert.match(err.message, /Access denied/);
						assertNoHostPathLeak(err.message, `read(${bad})`);
						return true;
					});
					await assert.rejects(lsTool.execute!("h-l", { path: bad }), (err: Error) => {
						assert.match(err.message, /Access denied/);
						assertNoHostPathLeak(err.message, `ls(${bad})`);
						return true;
					});
					await assert.rejects(findTool.execute!("h-f", { path: bad, pattern: "*" }), (err: Error) => {
						assert.match(err.message, /Access denied/);
						assertNoHostPathLeak(err.message, `find(${bad})`);
						return true;
					});
					await assert.rejects(grepTool.execute!("h-g", { path: bad, pattern: "x" }), (err: Error) => {
						assert.match(err.message, /Access denied/);
						assertNoHostPathLeak(err.message, `grep(${bad})`);
						return true;
					});
					await assert.rejects(loadLearnerImage(bad), (err: Error) => {
						assert.match(err.message, /Access denied/);
						assertNoHostPathLeak(err.message, `loadLearnerImage(${bad})`);
						return true;
					});
				}

				// pdf-read refuses cross-tenant UUIDs, traversal, and job-dir symlink escape
				for (const badPdf of [
					savedPdfB.virtualPath,
					"/uploads/../settings.json",
					`/uploads/${escapeUuid}/outside.pdf`,
					OUTSIDE_PDF,
					path.join(pdfJobEscape, "outside.pdf"),
					"escape-link/outside.pdf",
					"../../etc/passwd",
				]) {
					const out = await runText(pdfTools.pdf_info!, { path: badPdf });
					assert.match(out, /^pdf_info failed: (?:Access denied|path must stay inside)/, `pdf_info(${badPdf}): ${out}`);
					assertNoHostPathLeak(out, `pdf_info(${badPdf})`);
				}

				// Missing paths inside Owner A's uploads produce sanitized errors (no LH_DATA_DIR)
				await assert.rejects(lsTool.execute!("m-l", { path: "/uploads/missing-subdir" }), (err: Error) => {
					assert.match(err.message, /Path not found: \/uploads\/missing-subdir/);
					assertNoHostPathLeak(err.message, "ls missing subdir");
					return true;
				});

				// Opt-in expired upload (> 7 days with explicit TTL) is refused by read and loadLearnerImage when resolver is wired
				setUploadPathResolver((raw) => resolveUploadedAttachmentPath(raw, now + ATTACHMENT_TTL_MS + 60_000, ATTACHMENT_TTL_MS));
				await assert.rejects(readTool.execute!("exp-r", { path: savedNoteA.virtualPath }), /Access denied/);
				await assert.rejects(loadLearnerImage(imgVirtualA), /Access denied/);
			});

			// ── web_fetch_pdf in hosted mode returns job-relative filename (no host path leak)
			safeFetchOverride.current = async () =>
				new Response(pdfBytes.slice().buffer as ArrayBuffer, { headers: { "content-type": "application/pdf" } });
			await runAsOwner(OWNER_A, async () => {
				const fetched = await pdfTools.web_fetch_pdf!.execute!("h-fetch", { url: "https://example.com/paper.pdf" });
				const summary = fetched.details as { path: string; page_count: number };
				assert.equal(summary.page_count, 3);
				assert.ok(!summary.path.includes(jobPdfDir), "hosted web_fetch_pdf does not disclose host temp dir");
				assert.ok(!path.isAbsolute(summary.path), "hosted web_fetch_pdf returns job-relative filename");
				assertNoHostPathLeak(JSON.stringify(summary), "hosted web_fetch_pdf summary");
				const info = await runText(pdfTools.pdf_info!, { path: summary.path });
				assert.match(info, /"page_count":3/);
			});
		} finally {
			await fsp.rm(escapeDir, { force: true });
			await fsp.rm(crossDir, { force: true });
			await fsp.rm(pdfJobEscape, { force: true });
			await fsp.rm(jobPdfDir, { recursive: true, force: true });
		}
	});
});

// ─── 2. Symlink cycles & walk / glob bounds ──────────────────────────────────

describe("Symlink cycle safety and tree-walk / glob bounds", () => {
	it("breaks real symlink/junction cycles in walkFiles, find, and grep without hanging", async () => {
		const root = await fsp.mkdtemp(path.join(tmpRoot, "cycle-"));
		const dirA = path.join(root, "a");
		const dirB = path.join(dirA, "b");
		await fsp.mkdir(dirB, { recursive: true });
		await fsp.writeFile(path.join(dirA, "one.txt"), "cycle_needle_one\n");
		await fsp.writeFile(path.join(dirB, "two.txt"), "cycle_needle_two\n");
		await createDirLink(root, path.join(dirB, "back-to-root"));
		await createDirLink(dirA, path.join(dirA, "self-loop"));

		try {
			const seen: string[] = [];
			const started = Date.now();
			const res = await walkFiles(root, (file) => {
				seen.push(path.basename(file));
				return false;
			});
			assert.equal(res.timedOut, false);
			assert.equal(res.aborted, false);
			assert.deepEqual(seen.sort(), ["one.txt", "two.txt"]);
			assert.ok(Date.now() - started < 5_000);

			const found = await runText(findTool, { path: root, pattern: "*.txt" });
			assert.match(found, /a\/one\.txt/);
			assert.match(found, /a\/b\/two\.txt/);

			const matched = await runText(grepTool, { path: root, pattern: "cycle_needle" });
			assert.match(matched, /one\.txt:1: cycle_needle_one/);
			assert.match(matched, /two\.txt:1: cycle_needle_two/);
		} finally {
			await fsp.rm(path.join(dirB, "back-to-root"), { force: true });
			await fsp.rm(path.join(dirA, "self-loop"), { force: true });
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("visited-directory tracking stops bind-mount-like cycles even when Dirent.isSymbolicLink is false", async (t) => {
		const root = await fsp.mkdtemp(path.join(tmpRoot, "bind-cycle-"));
		const child = path.join(root, "child");
		await fsp.mkdir(child, { recursive: true });
		await fsp.writeFile(path.join(root, "ok.txt"), "hello\n");

		// Model a bind mount where readdir reports a directory entry whose lstat is
		// not a symlink and whose realpath resolves back to `root`.
		const realReaddir = fsp.readdir;
		const realLstat = fsp.lstat;
		const realRealpath = fsp.realpath;
		const mountEntry = path.join(child, "bind-back");
		t.mock.method(fsp, "readdir", async (dir: Parameters<typeof fsp.readdir>[0], opts?: unknown) => {
			const entries = await (realReaddir as (d: unknown, o?: unknown) => Promise<unknown[]>)(dir, opts);
			if (String(dir) === child && opts && typeof opts === "object" && "withFileTypes" in opts) {
				entries.push({
					name: "bind-back",
					isDirectory: () => true,
					isFile: () => false,
					isSymbolicLink: () => false,
				});
			}
			return entries;
		});
		t.mock.method(fsp, "lstat", async (p: Parameters<typeof fsp.lstat>[0]) => {
			if (String(p) === mountEntry) return realLstat(root);
			return realLstat(p);
		});
		t.mock.method(fsp, "realpath", async (p: Parameters<typeof fsp.realpath>[0]) => {
			if (String(p) === mountEntry) return realRealpath(root);
			return realRealpath(p);
		});

		try {
			const seen: string[] = [];
			const res = await walkFiles(root, (file) => {
				seen.push(path.basename(file));
				return false;
			});
			assert.equal(res.timedOut, false);
			assert.deepEqual(seen, ["ok.txt"]);
		} finally {
			t.mock.restoreAll();
			await fsp.rm(root, { recursive: true, force: true });
		}
	});

	it("enforces maxDepth, maxEntries, brace expansion cap, and repeated double-star glob safety", async () => {
		const root = await fsp.mkdtemp(path.join(tmpRoot, "bounds-"));
		let cur = root;
		for (let i = 0; i < 6; i++) {
			cur = path.join(cur, `d${i}`);
			await fsp.mkdir(cur, { recursive: true });
			await fsp.writeFile(path.join(cur, `f${i}.txt`), "x\n");
		}
		try {
			const shallow: string[] = [];
			await walkFiles(root, (f) => { shallow.push(path.basename(f)); return false; }, undefined, { maxDepth: 2 });
			assert.deepEqual(shallow.sort(), ["f0.txt", "f1.txt"], "maxDepth stops deeper traversal");

			const limited: string[] = [];
			await walkFiles(root, (f) => { limited.push(path.basename(f)); return false; }, undefined, { maxEntries: 3 });
			assert.ok(limited.length <= 2, "maxEntries bounds total scanned entries");
		} finally {
			await fsp.rm(root, { recursive: true, force: true });
		}

		// Exponential brace bomb must remain tightly capped
		const expanded = expandBraces("{a,b}".repeat(20));
		assert.ok(expanded.length <= 64, `brace expansions capped (got ${expanded.length})`);

		// Repeated double-star glob must evaluate in linear time
		const started = Date.now();
		const re = globToRegex(`${"**/".repeat(30)}target.txt`);
		assert.equal(re.test(`${"a/".repeat(40)}other.md`), false);
		assert.ok(Date.now() - started < 500, "glob regex did not backtrack");
	});
});

// ─── 3. Huge-file OOM protection & regular-file checks ───────────────────────

describe("Huge-file OOM protection and non-regular file guards", () => {
	it("read streams huge multi-line and single-line files in bounded memory without OOM", async () => {
		const dir = await fsp.mkdtemp(path.join(tmpRoot, "huge-read-"));
		const multiLine = path.join(dir, "huge-lines.txt");
		const singleLine = path.join(dir, "huge-single.txt");
		const oversizedPng = path.join(dir, "huge.png");

		// > 4 MiB multi-line text file (~5 MiB)
		const block = Array.from({ length: 1000 }, (_, i) => `row-${i + 1}: ${"x".repeat(80)}`).join("\n") + "\n";
		const fh1 = await fsp.open(multiLine, "w");
		try {
			for (let i = 0; i < 60; i++) await fh1.write(block);
		} finally {
			await fh1.close();
		}

		// > 4 MiB single-line file with zero newlines (~5 MiB)
		const chunk = Buffer.alloc(1024 * 1024, "a");
		const fh2 = await fsp.open(singleLine, "w");
		try {
			for (let i = 0; i < 5; i++) await fh2.write(chunk);
		} finally {
			await fh2.close();
		}

		// > 25 MiB sparse PNG image
		await fsp.writeFile(oversizedPng, PNG_SMALL);
		await fsp.truncate(oversizedPng, MAX_LEARNER_IMAGE_BYTES + 1024);

		try {
			// Default read of huge multi-line file returns bounded 50KB prefix + continuation notice
			const head = await runText(readTool, { path: multiLine });
			assert.ok(head.includes("row-1:"));
			assert.match(head, /50\.0KB limit, file is .*Use offset=\d+ to continue\./);
			assert.ok(Buffer.byteLength(head, "utf-8") < 52 * 1024);

			// Explicit offset + limit works on huge streaming file
			const slice = await runText(readTool, { path: multiLine, offset: 500, limit: 3 });
			assert.match(slice, /^row-500:.*\nrow-501:.*\nrow-502:/);
			assert.match(slice, /More lines remain in file.*Use offset=503 to continue/);

			// Huge single-line file returns bounded 50KB prefix rather than OOM or 1-0 loop
			const oneLine = await runText(readTool, { path: singleLine });
			assert.ok(oneLine.startsWith("a".repeat(100)));
			assert.match(oneLine, /50\.0KB limit; line truncated/);
			assert.ok(Buffer.byteLength(oneLine, "utf-8") < 52 * 1024);

			// Huge offset beyond MAX_TEXT_SCAN_BYTES (10 MiB) on a 12 MiB file fails cleanly
			const giant = path.join(dir, "giant-12mb.txt");
			const fh3 = await fsp.open(giant, "w");
			try {
				await fh3.write("first line\n");
				await fh3.truncate(12 * 1024 * 1024);
			} finally {
				await fh3.close();
			}
			await assert.rejects(readTool.execute!("huge-off", { path: giant, offset: 999_999 }), /too large to seek/);

			// Oversized image file is rejected before full read / processImage
			await assert.rejects(readTool.execute!("huge-img", { path: oversizedPng }), /25 MiB/);

			// Reading a directory is rejected cleanly
			await assert.rejects(readTool.execute!("dir-read", { path: dir }), /EISDIR|directory/i);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("grep skips oversized individual files (> 2 MiB) and binary files cleanly", async () => {
		const dir = await fsp.mkdtemp(path.join(tmpRoot, "huge-grep-"));
		const small = path.join(dir, "small.txt");
		const huge = path.join(dir, "huge.txt");
		const binary = path.join(dir, "bin.dat");

		await fsp.writeFile(small, "UNIQUE_GREP_TARGET in small file\n");
		// Sparse > 2 MiB file starting with the needle
		const fh = await fsp.open(huge, "w");
		try {
			await fh.write("UNIQUE_GREP_TARGET in huge file\n");
			await fh.truncate(3 * 1024 * 1024);
		} finally {
			await fh.close();
		}
		await fsp.writeFile(binary, Buffer.concat([Buffer.from("UNIQUE_GREP_TARGET"), Buffer.from([0x00, 0x01, 0x02])]));

		try {
			const out = await runText(grepTool, { path: dir, pattern: "UNIQUE_GREP_TARGET" });
			assert.equal(out, "small.txt:1: UNIQUE_GREP_TARGET in small file");
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("learner-image enforces size cap, regular-file check, and AbortSignal before reading/decoding", async () => {
		const dir = await fsp.mkdtemp(path.join(tmpRoot, "img-bounds-"));
		const hugeImg = path.join(dir, "oversized.png");
		await fsp.writeFile(hugeImg, PNG_SMALL);
		await fsp.truncate(hugeImg, MAX_LEARNER_IMAGE_BYTES + 1);
		try {
			await assert.rejects(checkLearnerImage(hugeImg), /25 MiB/);
			await assert.rejects(loadLearnerImage(hugeImg), /25 MiB/);
			await assert.rejects(checkLearnerImage(dir), /not a regular file/);

			const ac = new AbortController();
			ac.abort();
			await assert.rejects(checkLearnerImage(hugeImg, ac.signal), { name: "AbortError" });
			await assert.rejects(loadLearnerImage(hugeImg, ac.signal), { name: "AbortError" });
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});

// ─── 4. grep ReDoS guard ─────────────────────────────────────────────────────

describe("grep ReDoS defense", () => {
	it("rejects oversized, nested-quantifier, quantified-alternation, backreference, and excessive-bound regexes while keeping safe regexes and literal mode working", async () => {
		const dir = await fsp.mkdtemp(path.join(tmpRoot, "grep-redos-"));
		const target = path.join(dir, "sample.txt");
		await fsp.writeFile(target, `${"a".repeat(80)}!\nexport async function solve() {}\nH2O and water\n`);

		try {
			const badRegexes: Array<[string, RegExp]> = [
				["a".repeat(501), /exceeds 500/],
				["(a+)+$", /nested quantifiers/],
				["([a-z]+)*b", /nested quantifiers/],
				["(a*)*x", /nested quantifiers/],
				["(a?)+$", /nested quantifiers/],
				["((a+)){2,}", /nested quantifiers/],
				["(.*a){20}", /nested quantifiers/],
				["(a|aa)+$", /nested quantifiers/],
				["((a|aa))+$", /nested quantifiers/],
				["(a)\\1+", /backreferences/],
				["a{1,5000}", /quantifier bound exceeds/],
				["a.*b.*c.*d.*e.*f.*g.*h.*i.*j", /too many unbounded quantifiers/],
			];

			for (const [pattern, expected] of badRegexes) {
				const started = Date.now();
				await assert.rejects(
					grepTool.execute!("redos", { path: dir, pattern }),
					expected,
					`expected rejection for ${pattern}`,
				);
				assert.ok(Date.now() - started < 500, `rejected promptly: ${pattern}`);

				// Literal mode treats the exact same strings safely with zero error
				const lit = await runText(grepTool, { path: dir, pattern, literal: true });
				assert.equal(lit, "No matches found");
			}

			// Safe regexes continue to work cleanly
			const fnMatch = await runText(grepTool, { path: dir, pattern: "^export\\s+(async\\s+)?function\\s+\\w+" });
			assert.match(fnMatch, /sample\.txt:2: export async function solve/);
			const altMatch = await runText(grepTool, { path: dir, pattern: "(H2O|water)" });
			assert.match(altMatch, /sample\.txt:3: H2O and water/);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});

// ─── 5. web_fetch & web_fetch_pdf bounds, cancellation, Jina, sanitization ───

describe("web_fetch and web_fetch_pdf streaming bounds, cancellation, and error sanitization", () => {
	it("cancels streaming response immediately when chunked body exceeds MAX_RESPONSE_BYTES without Content-Length", async () => {
		const { web_fetch } = createWebTools(() => null);
		let pulls = 0;
		let cancelled = false;
		const chunk = new Uint8Array(1024 * 1024).fill(0x61); // 1 MiB of 'a'
		safeFetchOverride.current = async () => {
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					pulls++;
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			});
			return new Response(stream, { headers: { "content-type": "text/plain" } });
		};

		const out = await runText(web_fetch!, { url: "https://example.com/huge-stream" });
		assert.match(out, /Response too large/);
		assert.equal(cancelled, true, "stream reader.cancel() must be invoked on overflow");
		assert.ok(pulls <= 8, `stopped pulling after crossing 5 MiB (pulled ${pulls} chunks)`);
	});

	it("cancels streaming web_fetch_pdf immediately when chunked PDF exceeds 25 MiB", async () => {
		const dir = await fsp.mkdtemp(path.join(tmpRoot, "pdf-overflow-"));
		const tools = createPdfReadTools(dir);
		let pulls = 0;
		let cancelled = false;
		const chunk = new Uint8Array(4 * 1024 * 1024).fill(0x25); // 4 MiB chunks
		safeFetchOverride.current = async () => {
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					pulls++;
					controller.enqueue(chunk);
				},
				cancel() {
					cancelled = true;
				},
			});
			return new Response(stream, { headers: { "content-type": "application/pdf" } });
		};

		try {
			const out = await runText(tools.web_fetch_pdf!, { url: "https://example.com/giant.pdf" });
			assert.match(out, /PDF too large/);
			assert.equal(cancelled, true, "PDF stream reader.cancel() must be invoked on overflow");
			assert.ok(pulls <= 9, `stopped pulling after crossing 25 MiB (pulled ${pulls} chunks)`);
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects binary bombs by Content-Type and by payload sniffing (with reader.cancel)", async () => {
		const { web_fetch } = createWebTools(() => null);

		// 1. Disallowed Content-Type cancels body without buffering
		let ctCancelled = false;
		safeFetchOverride.current = async () =>
			new Response(
				new ReadableStream({
					pull() {},
					cancel() { ctCancelled = true; },
				}),
				{ headers: { "content-type": "application/octet-stream" } },
			);
		const badCt = await runText(web_fetch!, { url: "https://example.com/file.bin" });
		assert.match(badCt, /Unsupported content type: application\/octet-stream/);
		assert.equal(ctCancelled, true);

		// 2. Lying `text/html` serving NUL / ZIP binary bomb cancels on first chunk
		let bombCancelled = false;
		let bombPulls = 0;
		safeFetchOverride.current = async () =>
			new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						bombPulls++;
						controller.enqueue(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]));
					},
					cancel() { bombCancelled = true; },
				}),
				{ headers: { "content-type": "text/html" } },
			);
		const bomb = await runText(web_fetch!, { url: "https://example.com/fake.html" });
		assert.match(bomb, /Unsupported binary response/);
		assert.equal(bombCancelled, true);
		assert.ok(bombPulls <= 2);

		// 3. Mislabeled PDF body served as text/plain still redirects cleanly to web_fetch_pdf
		safeFetchOverride.current = async () =>
			new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]), {
				headers: { "content-type": "text/plain" },
			});
		const mislabeledPdf = await runText(web_fetch!, { url: "https://example.com/download" });
		assert.match(mislabeledPdf, /web_fetch_pdf/);
	});

	it("routes Jina Reader fallback through safeFetch (never raw global fetch) and bounds its response", async (t) => {
		const { web_fetch } = createWebTools(() => null);
		// Ensure raw globalThis.fetch is NEVER called
		t.mock.method(globalThis, "fetch", async () => {
			throw new Error("raw globalThis.fetch must never be called");
		});

		const fetchedUrls: string[] = [];
		safeFetchOverride.current = async (url) => {
			fetchedUrls.push(url);
			if (url.startsWith("https://r.jina.ai/")) {
				return new Response(
					`Title: Rendered\nMarkdown Content:\n${"Useful rendered markdown paragraph. ".repeat(15)}`,
					{ headers: { "content-type": "text/markdown" } },
				);
			}
			// JS-only shell where Readability cannot extract article text
			return new Response("<html><body><div id='root'></div></body></html>", {
				headers: { "content-type": "text/html" },
			});
		};

		const out = await runText(web_fetch!, { url: "https://spa.example.com/app" });
		assert.match(out, /Useful rendered markdown paragraph/);
		assert.deepEqual(fetchedUrls, ["https://spa.example.com/app", "https://r.jina.ai/https://spa.example.com/app"]);

		// Jina fallback is skipped if the URL carries embedded credentials
		fetchedUrls.length = 0;
		const withCreds = await runText(web_fetch!, { url: "https://user:pass@spa.example.com/app" });
		assert.match(withCreds, /Could not extract readable content/);
		assert.deepEqual(fetchedUrls, ["https://user:pass@spa.example.com/app"]);

		// Oversized chunked Jina response cancels reader cleanly without OOM
		let jinaCancelled = false;
		const jinaChunk = new Uint8Array(1024 * 1024).fill(0x61);
		safeFetchOverride.current = async (url) => {
			if (url.startsWith("https://r.jina.ai/")) {
				return new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) { controller.enqueue(jinaChunk); },
						cancel() { jinaCancelled = true; },
					}),
					{ headers: { "content-type": "text/markdown" } },
				);
			}
			return new Response("<html><body><div id='root'></div></body></html>", {
				headers: { "content-type": "text/html" },
			});
		};
		const jinaOverflow = await runText(web_fetch!, { url: "https://spa.example.com/giant-jina" });
		assert.match(jinaOverflow, /Could not extract readable content/);
		assert.equal(jinaCancelled, true, "oversized Jina stream is cancelled immediately");
	});

	it("aborts stalled streams on timeout/AbortSignal and cleans up timers in finally", async () => {
		const { web_fetch } = createWebTools(() => null);
		webFetchTimeoutMs.current = 50;
		let cancelled = false;
		safeFetchOverride.current = async () =>
			new Response(
				new ReadableStream({
					pull() {
						// Never resolves — simulates stalled body tarpit
						return new Promise(() => {});
					},
					cancel() {
						cancelled = true;
					},
				}),
				{ headers: { "content-type": "text/plain" } },
			);

		const started = Date.now();
		const timedOut = await runText(web_fetch!, { url: "https://example.com/tarpit" });
		assert.match(timedOut, /Request timed out/);
		assert.equal(cancelled, true, "stalled reader cancelled on timeout");
		assert.ok(Date.now() - started < 2_000);

		// Also verify explicit AbortSignal cancels immediately
		webFetchTimeoutMs.current = 30_000;
		let abortedCancel = false;
		const ac = new AbortController();
		safeFetchOverride.current = async () =>
			new Response(
				new ReadableStream({
					pull() {
						return new Promise(() => {});
					},
					cancel() {
						abortedCancel = true;
					},
				}),
				{ headers: { "content-type": "text/plain" } },
			);
		setTimeout(() => ac.abort(), 25);
		const aborted = await runText(web_fetch!, { url: "https://example.com/abort-me" }, ac.signal);
		assert.match(aborted, /Operation aborted/);
		assert.equal(abortedCancel, true);
	});

	it("sanitizes raw proxy and DNS errors so internal topology is never echoed", async () => {
		const { web_fetch } = createWebTools(() => null);
		const dir = await fsp.mkdtemp(path.join(tmpRoot, "pdf-err-"));
		const { web_fetch_pdf } = createPdfReadTools(dir);

		try {
			safeFetchOverride.current = async () => {
				const cause = Object.assign(
					new Error("getaddrinfo ENOTFOUND secret-internal.corp.local via 10.0.0.53:53"),
					{ code: "ENOTFOUND" },
				);
				throw Object.assign(new Error("fetch failed via proxy http://10.0.1.4:3128"), { cause });
			};

			const webErr = await runText(web_fetch!, { url: "https://example.com/fail" });
			assert.match(webErr, /DNS lookup failed/);
			assert.ok(!webErr.includes("10.0.0.53"));
			assert.ok(!webErr.includes("10.0.1.4"));
			assert.ok(!webErr.includes("corp.local"));
			assert.ok(!webErr.includes("proxy"));

			const pdfErr = await runText(web_fetch_pdf!, { url: "https://example.com/fail.pdf" });
			assert.match(pdfErr, /DNS lookup failed/);
			assert.ok(!pdfErr.includes("10.0.0.53"));
			assert.ok(!pdfErr.includes("10.0.1.4"));
			assert.ok(!pdfErr.includes("proxy"));
		} finally {
			await fsp.rm(dir, { recursive: true, force: true });
		}
	});
});
