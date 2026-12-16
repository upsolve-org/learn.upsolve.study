/**
 * Wave-5 low-level storage layer hardening test suite:
 *   1. `blobs-key`: traversal, control chars, Windows drive letters / ADS /
 *      reserved device names, trailing dots/spaces, byte-length & depth caps,
 *      and structural `ownerBlobKey` validation.
 *   2. `blobs-fs`: canonical `realpathSync.native` + `lstatSync` containment
 *      against directory junctions & symlinks, regular-file checks on
 *      `get()`/`head()`/`put()`/`delete()`, atomic write rollback & sidecar
 *      cleanup, reserved sidecar/temp collision blocking, and idempotent delete.
 *   3. `blobs-s3`: env/config validation, URL & timeout validation, per-command
 *      `AbortSignal` timeout enforcement, 404/NoSuchKey/NotFound vs NoSuchBucket
 *      and non-404 error propagation, stream/body cleanup on error/abort, and
 *      pre-flight key validation.
 *   4. `atomic-write`: non-finite/invalid option & input validation, guaranteed
 *      temp cleanup across write/fsync/fchmod/rename failures, binary writes,
 *      and fallback safety.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, describe, it, type TestContext } from "node:test";
import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	PutObjectCommand,
	type S3Client,
} from "@aws-sdk/client-s3";
import { removeLeftoverTemps, writeFileAtomicSync } from "../src/store/atomic-write.ts";
import { createFsBlobStore } from "../src/store/blobs-fs.ts";
import {
	extForMime,
	MAX_BLOB_KEY_BYTES,
	MAX_BLOB_KEY_SEGMENTS,
	MAX_BLOB_SEGMENT_BYTES,
	ownerBlobKey,
	validateBlobKey,
} from "../src/store/blobs-key.ts";
import {
	createS3BlobStore,
	DEFAULT_S3_CONNECTION_TIMEOUT_MS,
	DEFAULT_S3_REQUEST_TIMEOUT_MS,
	readS3BlobConfig,
	s3BlobConfigured,
	type S3BlobConfig,
} from "../src/store/blobs-s3.ts";

const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-store-wave5-"));
after(() => fs.rmSync(rootTmp, { recursive: true, force: true }));

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(rootTmp, prefix));
}

function modelWindows(t: TestContext): void {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { value: "win32" });
	t.after(() => Object.defineProperty(process, "platform", platform));
}

const VALID_S3_ENV = {
	S3_ENDPOINT: "http://127.0.0.1:9000",
	S3_BUCKET: "blobs",
	S3_ACCESS_KEY_ID: "ak",
	S3_SECRET_ACCESS_KEY: "sk",
};

const VALID_S3_CONFIG: S3BlobConfig = {
	endpoint: "http://127.0.0.1:9000",
	bucket: "blobs",
	accessKeyId: "ak",
	secretAccessKey: "sk",
	region: "us-east-1",
};

interface S3MockCall {
	command: object;
	options: { abortSignal?: AbortSignal } | undefined;
}

function createS3Mock(
	responder: (command: object, options?: { abortSignal?: AbortSignal }) => Promise<unknown> | unknown,
) {
	const calls: S3MockCall[] = [];
	const client = {
		async send(command: object, options?: { abortSignal?: AbortSignal }) {
			calls.push({ command, options });
			return responder(command, options);
		},
	} as unknown as Pick<S3Client, "send">;
	return { client, calls };
}

// ─── blobs-key ───────────────────────────────────────────────────────────────

describe("blobs-key hardening", () => {
	it("rejects traversal, separators, NUL/control chars, whitespace, drive letters, ADS, trailing dots/spaces, and reserved names", () => {
		const invalidKeys = [
			"",
			"/",
			"///",
			"   ",
			"owner/   /a.png",
			"/owner/images/a.png",
			"owner/images/a.png/",
			"owner\\images\\a.png",
			"owner/images/a\0.png",
			"owner/images/a\n.png",
			"owner/images/a\r.png",
			"owner/images/a\t.png",
			"owner/images/a\x01.png",
			"owner/images/a\x1f.png",
			"owner/images/a\x7f.png",
			".",
			"..",
			"owner/./a.png",
			"owner/../secret",
			"owner/images/..",
			"C:/Windows/win.ini",
			"C:secret.txt",
			"d:relative/file.bin",
			"owner/D:file.bin",
			"owner/images/pic.png:hidden",
			"owner/images/pic.png.",
			"owner/images/pic.png ",
			"owner./images/pic.png",
			"owner /images/pic.png",
			"CON",
			"owner/images/NUL.txt",
			"owner/PRN/pic.png",
			"owner/images/aux",
			"owner/images/COM1.bin",
			"owner/images/lpt9.png",
		];
		for (const key of invalidKeys) {
			assert.throws(() => validateBlobKey(key), /Blob key/, `expected rejection for ${JSON.stringify(key)}`);
		}
		assert.throws(() => validateBlobKey(null as unknown as string), /Blob key/);
		assert.throws(() => validateBlobKey(123 as unknown as string), /Blob key/);
	});

	it("enforces UTF-8 byte-length, segment-length, and nesting-depth bounds", () => {
		const exactSegment = "a".repeat(MAX_BLOB_SEGMENT_BYTES);
		assert.equal(validateBlobKey(exactSegment), exactSegment);
		assert.throws(() => validateBlobKey("a".repeat(MAX_BLOB_SEGMENT_BYTES + 1)), /Blob key/);

		// Multi-byte UTF-8 segment exceeding MAX_BLOB_SEGMENT_BYTES bytes despite < 200 code units.
		const multibyteSegment = "é".repeat(Math.floor(MAX_BLOB_SEGMENT_BYTES / 2) + 1);
		assert.throws(() => validateBlobKey(multibyteSegment), /Blob key/);

		// Nesting depth boundary.
		const maxDepthKey = Array.from({ length: MAX_BLOB_KEY_SEGMENTS }, (_, i) => `s${i}`).join("/");
		assert.equal(validateBlobKey(maxDepthKey), maxDepthKey);
		const tooDeepKey = Array.from({ length: MAX_BLOB_KEY_SEGMENTS + 1 }, (_, i) => `s${i}`).join("/");
		assert.throws(() => validateBlobKey(tooDeepKey), /Blob key/);

		// Overall UTF-8 byte length boundary (1024 bytes).
		const seg = "x".repeat(100);
		const tooLongKey = Array.from({ length: 11 }, () => seg).join("/"); // 1110 bytes > 1024
		assert.ok(Buffer.byteLength(tooLongKey, "utf8") > MAX_BLOB_KEY_BYTES);
		assert.throws(() => validateBlobKey(tooLongKey), /Blob key/);

		const exactTotalKey = [
			"a".repeat(170),
			"b".repeat(170),
			"c".repeat(170),
			"d".repeat(170),
			"e".repeat(170),
			"f".repeat(169),
		].join("/"); // 5*170 + 169 + 5 slashes = 1024 bytes
		assert.equal(Buffer.byteLength(exactTotalKey, "utf8"), MAX_BLOB_KEY_BYTES);
		assert.equal(validateBlobKey(exactTotalKey), exactTotalKey);
		assert.throws(() => validateBlobKey(`${exactTotalKey}z`), /Blob key/);
	});

	it("enforces structural single-segment owner and filename in ownerBlobKey", () => {
		assert.equal(ownerBlobKey("user-1", "images", "snap.png"), "user-1/images/snap.png");
		assert.equal(ownerBlobKey("__local__", "uploads", "doc.pdf"), "__local__/uploads/doc.pdf");

		assert.throws(() => ownerBlobKey("alice/bob", "images", "a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("alice\\bob", "images", "a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("..", "images", "a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("", "images", "a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("user-1", "secrets" as never, "a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("user-1", "images", "sub/a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("user-1", "images", "a\\b.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("user-1", "images", "C:a.png"), /Blob key/);
		assert.throws(() => ownerBlobKey("user-1", "images", "a.png:ads"), /Blob key/);
	});

	it("extForMime safely defaults on non-string runtime inputs", () => {
		assert.equal(extForMime(undefined as unknown as string), "bin");
		assert.equal(extForMime(null as unknown as string), "bin");
		assert.equal(extForMime(""), "bin");
	});
});

// ─── blobs-fs ────────────────────────────────────────────────────────────────

describe("blobs-fs hardening", () => {
	it("rejects empty or NUL-containing rootDir and non-Uint8Array bodies", async () => {
		assert.throws(() => createFsBlobStore(""), /Blob store root/);
		assert.throws(() => createFsBlobStore("foo\0bar"), /Blob store root/);

		const store = createFsBlobStore(makeTempDir("fs-body-"));
		await assert.rejects(
			async () => { await store.put("owner/images/a.png", "not-bytes" as unknown as Uint8Array, "image/png"); },
			TypeError,
		);
	});

	it("blocks directory junction/symlink escape on get, head, put, and delete", async () => {
		const fixture = makeTempDir("fs-junction-");
		const blobRoot = path.join(fixture, "blobs");
		const outside = path.join(fixture, "outside");
		fs.mkdirSync(blobRoot, { recursive: true });
		fs.mkdirSync(outside, { recursive: true });
		const outsideSecret = path.join(outside, "secret.txt");
		fs.writeFileSync(outsideSecret, "top-secret");

		// Junctions work without admin rights on Windows; directory symlinks work on POSIX.
		const escapeDir = path.join(blobRoot, "owner-escape");
		fs.symlinkSync(outside, escapeDir, process.platform === "win32" ? "junction" : "dir");

		const store = createFsBlobStore(blobRoot);
		await assert.rejects(async () => { await store.get("owner-escape/secret.txt"); }, /symbolic link|escapes/i);
		await assert.rejects(async () => { await store.head("owner-escape/secret.txt"); }, /symbolic link|escapes/i);
		await assert.rejects(
			async () => { await store.put("owner-escape/pwned.txt", new Uint8Array([1, 2, 3]), "text/plain"); },
			/symbolic link|escapes/i,
		);
		await assert.rejects(async () => { await store.delete("owner-escape/secret.txt"); }, /symbolic link|escapes/i);

		assert.equal(fs.existsSync(path.join(outside, "pwned.txt")), false, "outside directory must not be written");
		assert.equal(fs.readFileSync(outsideSecret, "utf8"), "top-secret", "outside file must remain intact");
	});

	it("rejects a blob root that is itself a symlink/junction", async () => {
		const fixture = makeTempDir("fs-root-link-");
		const realDir = path.join(fixture, "real");
		const linkRoot = path.join(fixture, "link-root");
		fs.mkdirSync(realDir, { recursive: true });
		fs.symlinkSync(realDir, linkRoot, process.platform === "win32" ? "junction" : "dir");

		const store = createFsBlobStore(linkRoot);
		await assert.rejects(async () => { await store.put("owner/a.txt", new Uint8Array([1]), "text/plain"); }, /real directory/);
		await assert.rejects(async () => { await store.get("owner/a.txt"); }, /real directory/);
		await assert.rejects(async () => { await store.head("owner/a.txt"); }, /real directory/);
		await assert.rejects(async () => { await store.delete("owner/a.txt"); }, /real directory/);
	});

	it("blocks leaf file symlinks, metadata symlinks, and dangling symlinks", async (t) => {
		const fixture = makeTempDir("fs-file-link-");
		const blobRoot = path.join(fixture, "blobs");
		const outside = path.join(fixture, "outside");
		fs.mkdirSync(path.join(blobRoot, "owner", "images"), { recursive: true });
		fs.mkdirSync(outside, { recursive: true });

		const outsideFile = path.join(outside, "secret.txt");
		const outsideMeta = path.join(outside, "meta.json");
		fs.writeFileSync(outsideFile, "outside-secret");
		fs.writeFileSync(outsideMeta, JSON.stringify({ contentType: "text/html" }));

		const leafLink = path.join(blobRoot, "owner", "images", "linked.png");
		const realBlob = path.join(blobRoot, "owner", "images", "real.png");
		const metaLink = `${realBlob}.meta.json`;
		const danglingLink = path.join(blobRoot, "owner", "images", "dangling.png");
		try {
			fs.symlinkSync(outsideFile, leafLink, "file");
			fs.writeFileSync(realBlob, "bytes");
			fs.symlinkSync(outsideMeta, metaLink, "file");
			fs.symlinkSync(path.join(outside, "nonexistent.txt"), danglingLink, "file");
		} catch {
			t.skip("file symlinks need extra rights on this machine");
			return;
		}

		const store = createFsBlobStore(blobRoot);
		await assert.rejects(async () => { await store.get("owner/images/linked.png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.head("owner/images/linked.png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.put("owner/images/linked.png", new Uint8Array([9]), "image/png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.delete("owner/images/linked.png"); }, /symbolic link/);

		await assert.rejects(async () => { await store.get("owner/images/real.png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.head("owner/images/real.png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.put("owner/images/real.png", new Uint8Array([9]), "image/png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.delete("owner/images/real.png"); }, /symbolic link/);

		await assert.rejects(async () => { await store.get("owner/images/dangling.png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.put("owner/images/dangling.png", new Uint8Array([9]), "image/png"); }, /symbolic link/);
		await assert.rejects(async () => { await store.delete("owner/images/dangling.png"); }, /symbolic link/);

		assert.equal(fs.readFileSync(outsideFile, "utf8"), "outside-secret");
		assert.equal(fs.readFileSync(outsideMeta, "utf8"), JSON.stringify({ contentType: "text/html" }));
	});

	it("enforces regular-file checks on get/head/put/delete and treats directories as non-blobs", async () => {
		const blobRoot = makeTempDir("fs-regular-");
		const store = createFsBlobStore(blobRoot);
		await store.put("owner/images/pic.png", new Uint8Array([1, 2, 3]), "image/png");

		// Prefix directories are not regular files: get/head return null; put/delete refuse.
		assert.equal(await store.head("owner/images"), null);
		assert.equal(await store.get("owner/images"), null);
		await assert.rejects(
			async () => { await store.put("owner/images", new Uint8Array([4]), "application/octet-stream"); },
			/not a regular file/,
		);
		await assert.rejects(async () => { await store.delete("owner/images"); }, /not a regular file/);

		// Paths beneath an existing regular file are absent on read and rejected on write.
		assert.equal(await store.get("owner/images/pic.png/nested"), null);
		assert.equal(await store.head("owner/images/pic.png/nested"), null);
		await assert.rejects(
			async () => { await store.put("owner/images/pic.png/nested", new Uint8Array([5]), "text/plain"); },
			/not a directory/,
		);

		// Original blob survived intact.
		assert.deepEqual((await store.get("owner/images/pic.png"))?.body, new Uint8Array([1, 2, 3]));
	});

	it("blocks keys targeting internal .meta.json sidecars or .tmp- temp files", async () => {
		const blobRoot = makeTempDir("fs-sidecar-");
		const store = createFsBlobStore(blobRoot);
		await store.put("owner/images/pic.png", new Uint8Array([7, 8]), "image/png");

		for (const reserved of [
			"owner/images/pic.png.meta.json",
			"owner/images/pic.png.tmp-1234",
			"owner/dir.meta.json/file.bin",
		]) {
			await assert.rejects(
				async () => { await store.put(reserved, new Uint8Array([1]), "text/html"); },
				/internal metadata or temporary/,
			);
			await assert.rejects(async () => { await store.get(reserved); }, /internal metadata or temporary/);
			await assert.rejects(async () => { await store.head(reserved); }, /internal metadata or temporary/);
			await assert.rejects(async () => { await store.delete(reserved); }, /internal metadata or temporary/);
		}
		assert.equal((await store.head("owner/images/pic.png"))?.contentType, "image/png");
	});

	it("writes atomically via writeFileAtomicSync, preserving old bytes on rename failure and cleaning up leftovers", async (t) => {
		const blobRoot = makeTempDir("fs-atomic-");
		const store = createFsBlobStore(blobRoot);
		const key = "owner/images/pic.png";
		const dir = path.join(blobRoot, "owner", "images");

		await store.put(key, new Uint8Array([1, 2, 3]), "image/png");
		assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);

		// Fail the data file rename on a brand-new key -> orphan meta + temps are cleaned up.
		const realRename = fs.renameSync;
		let failNextDataRename = true;
		t.mock.method(fs, "renameSync", (...args: Parameters<typeof realRename>) => {
			const dest = String(args[1]);
			if (failNextDataRename && dest.endsWith("fresh.png")) {
				failNextDataRename = false;
				throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
			}
			return realRename(...args);
		});
		await assert.rejects(
			async () => { await store.put("owner/images/fresh.png", new Uint8Array([9, 9]), "image/png"); },
			{ code: "EIO" },
		);
		assert.equal(await store.get("owner/images/fresh.png"), null);
		assert.equal(fs.existsSync(path.join(dir, "fresh.png.meta.json")), false, "orphan sidecar removed");
		assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);

		// Fail the data file rename on overwrite -> old bytes remain intact and no temp remains.
		t.mock.restoreAll();
		t.mock.method(fs, "renameSync", (...args: Parameters<typeof realRename>) => {
			const dest = String(args[1]);
			if (dest.endsWith("pic.png")) {
				throw Object.assign(new Error("simulated overwrite EIO"), { code: "EIO" });
			}
			return realRename(...args);
		});
		await assert.rejects(
			async () => { await store.put(key, new Uint8Array([9, 9, 9, 9]), "image/png"); },
			{ code: "EIO" },
		);
		t.mock.restoreAll();
		assert.deepEqual((await store.get(key))?.body, new Uint8Array([1, 2, 3]));
		assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes(".tmp-")), []);
	});

	it("provides idempotent delete, missing-root safety, leftover cleanup, and owner isolation", async () => {
		const missingRoot = path.join(rootTmp, `never-created-${Date.now()}`);
		const emptyStore = createFsBlobStore(missingRoot);
		assert.equal(await emptyStore.get("owner/a.txt"), null);
		assert.equal(await emptyStore.head("owner/a.txt"), null);
		await emptyStore.delete("owner/a.txt"); // no-op when root does not exist
		assert.equal(fs.existsSync(missingRoot), false);

		const blobRoot = makeTempDir("fs-iso-");
		const store = createFsBlobStore(blobRoot);
		const keyA = ownerBlobKey("owner-a", "images", "same.png");
		const keyB = ownerBlobKey("owner-b", "images", "same.png");
		await store.put(keyA, new Uint8Array([1, 1]), "image/png");
		await store.put(keyB, new Uint8Array([2, 2, 2]), "image/png");

		// Plant crash leftovers beside owner-a's blob and sidecar.
		const dirA = path.join(blobRoot, "owner-a", "images");
		fs.writeFileSync(path.join(dirA, "same.png.tmp-crash"), "stale");
		fs.writeFileSync(path.join(dirA, "same.png.meta.json.tmp-crash"), "stale");

		await store.delete(keyA);
		await store.delete(keyA); // idempotent
		assert.equal(await store.get(keyA), null);
		assert.deepEqual(fs.readdirSync(dirA).filter((f) => f.includes(".tmp-")), []);
		// Owner B is completely unaffected.
		assert.deepEqual((await store.get(keyB))?.body, new Uint8Array([2, 2, 2]));
	});
});

// ─── blobs-s3 ────────────────────────────────────────────────────────────────

describe("blobs-s3 hardening", () => {
	it("validates env vars, endpoint URLs, and optional timeout configuration", () => {
		assert.equal(s3BlobConfigured({}), false);
		assert.equal(s3BlobConfigured(VALID_S3_ENV), true);
		assert.equal(s3BlobConfigured({ ...VALID_S3_ENV, S3_ACCESS_KEY_ID: "   " }), false);

		assert.throws(() => readS3BlobConfig({}), /Missing S3 configuration/);
		assert.throws(
			() => readS3BlobConfig({ ...VALID_S3_ENV, S3_ENDPOINT: "not-a-url" }),
			/S3_ENDPOINT/,
		);
		assert.throws(
			() => readS3BlobConfig({ ...VALID_S3_ENV, S3_ENDPOINT: "file:///etc/passwd" }),
			/S3_ENDPOINT/,
		);
		assert.throws(
			() => readS3BlobConfig({ ...VALID_S3_ENV, S3_REQUEST_TIMEOUT_MS: "0" }),
			/S3_REQUEST_TIMEOUT_MS/,
		);
		assert.throws(
			() => readS3BlobConfig({ ...VALID_S3_ENV, S3_REQUEST_TIMEOUT_MS: "-50" }),
			/S3_REQUEST_TIMEOUT_MS/,
		);
		assert.throws(
			() => readS3BlobConfig({ ...VALID_S3_ENV, S3_CONNECTION_TIMEOUT_MS: "abc" }),
			/S3_CONNECTION_TIMEOUT_MS/,
		);
		assert.throws(
			() => readS3BlobConfig({ ...VALID_S3_ENV, S3_CONNECTION_TIMEOUT_MS: "12.5" }),
			/S3_CONNECTION_TIMEOUT_MS/,
		);

		const parsed = readS3BlobConfig({
			...VALID_S3_ENV,
			S3_ENDPOINT: "  https://s3.example.test  ",
			S3_REGION: "  ",
			S3_CONNECTION_TIMEOUT_MS: "2500",
			S3_REQUEST_TIMEOUT_MS: "8000",
		});
		assert.equal(parsed.endpoint, "https://s3.example.test");
		assert.equal(parsed.region, "us-east-1");
		assert.equal(parsed.connectionTimeoutMs, 2500);
		assert.equal(parsed.requestTimeoutMs, 8000);

		// Explicit config validation inside createS3BlobStore.
		assert.throws(() => createS3BlobStore({ ...VALID_S3_CONFIG, bucket: "  " }), /Missing S3 configuration/);
		assert.throws(() => createS3BlobStore({ ...VALID_S3_CONFIG, endpoint: "ftp://s3.example" }), /S3_ENDPOINT/);
		assert.throws(() => createS3BlobStore({ ...VALID_S3_CONFIG, requestTimeoutMs: Number.NaN }), /requestTimeoutMs/);
		assert.throws(() => createS3BlobStore({ ...VALID_S3_CONFIG, connectionTimeoutMs: Number.POSITIVE_INFINITY }), /connectionTimeoutMs/);
		assert.throws(() => createS3BlobStore({ ...VALID_S3_CONFIG, requestTimeoutMs: 0 }), /requestTimeoutMs/);

		// Real S3Client construction with default timeouts works cleanly.
		assert.ok(DEFAULT_S3_CONNECTION_TIMEOUT_MS > 0);
		assert.ok(DEFAULT_S3_REQUEST_TIMEOUT_MS > 0);
		const realAdapter = createS3BlobStore(VALID_S3_CONFIG);
		assert.equal(typeof realAdapter.get, "function");
	});

	it("validates keys BEFORE issuing any S3 command across put, get, head, and delete", async () => {
		const { client, calls } = createS3Mock(() => ({}));
		const store = createS3BlobStore(VALID_S3_CONFIG, client);

		for (const badKey of ["", "../escape", "/leading", "owner\\win", "C:/win.ini", "a/b\nc", "a/b\0c", "a/b.png:ads"]) {
			await assert.rejects(async () => { await store.put(badKey, new Uint8Array([1]), "text/plain"); }, /Blob key/);
			await assert.rejects(async () => { await store.get(badKey); }, /Blob key/);
			await assert.rejects(async () => { await store.head(badKey); }, /Blob key/);
			await assert.rejects(async () => { await store.delete(badKey); }, /Blob key/);
		}
		assert.equal(calls.length, 0, "no S3 commands should be issued for invalid keys");
	});

	it("passes an AbortSignal to every command and enforces requestTimeoutMs on hung calls", async () => {
		const { client, calls } = createS3Mock((command) => {
			if (command instanceof GetObjectCommand) return { Body: new Uint8Array([1]), ContentType: "text/plain", ContentLength: 1 };
			if (command instanceof HeadObjectCommand) return { ContentType: "text/plain", ContentLength: 1 };
			return {};
		});
		const store = createS3BlobStore(VALID_S3_CONFIG, client);
		await store.put("owner//images///a.png", new Uint8Array([1]), "image/png");
		await store.get("owner/images/a.png");
		await store.head("owner/images/a.png");
		await store.delete("owner/images/a.png");

		assert.equal(calls.length, 4);
		assert.equal((calls[0]!.command as PutObjectCommand).input.Key, "owner/images/a.png");
		assert.ok(calls[1]!.command instanceof GetObjectCommand);
		assert.ok(calls[2]!.command instanceof HeadObjectCommand);
		assert.ok(calls[3]!.command instanceof DeleteObjectCommand);
		for (const call of calls) {
			assert.ok(call.options?.abortSignal instanceof AbortSignal, "each S3 send receives an AbortSignal");
		}

		// Hung client.send rejects with TimeoutError and aborts the signal.
		let seenSignal: AbortSignal | undefined;
		let lateDestroyed = false;
		let resolveLate!: (value: unknown) => void;
		const latePromise = new Promise((resolve) => { resolveLate = resolve; });
		const { client: hungClient } = createS3Mock((_cmd, options) => {
			seenSignal = options?.abortSignal;
			return latePromise;
		});
		const timedStore = createS3BlobStore({ ...VALID_S3_CONFIG, requestTimeoutMs: 25 }, hungClient);
		await assert.rejects(async () => { await timedStore.get("owner/slow.bin"); }, { name: "TimeoutError" });
		assert.equal(seenSignal?.aborted, true);

		// Late response body after timeout is immediately destroyed so sockets don't leak.
		resolveLate({ Body: { destroy() { lateDestroyed = true; } } });
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(lateDestroyed, true, "late response body must be destroyed");
	});

	it("maps 404/NoSuchKey/NotFound to null/no-op while propagating NoSuchBucket and non-404 errors", async () => {
		const notFoundErrors = [
			Object.assign(new Error("missing"), { name: "NoSuchKey" }),
			Object.assign(new Error("missing"), { name: "NotFound" }),
			Object.assign(new Error("missing"), { Code: "NotFound" }),
			Object.assign(new Error("missing"), { code: "NoSuchKey" }),
			Object.assign(new Error("head 404"), { $metadata: { httpStatusCode: 404 } }),
			Object.assign(new Error("status 404"), { statusCode: 404 }),
		];
		for (const err of notFoundErrors) {
			const { client } = createS3Mock(() => { throw err; });
			const store = createS3BlobStore(VALID_S3_CONFIG, client);
			assert.equal(await store.get("owner/missing.bin"), null);
			assert.equal(await store.head("owner/missing.bin"), null);
			await store.delete("owner/missing.bin");
		}

		const fatalErrors = [
			Object.assign(new Error("bucket missing"), { name: "NoSuchBucket", $metadata: { httpStatusCode: 404 } }),
			Object.assign(new Error("bucket missing"), { Code: "NoSuchBucket", $metadata: { httpStatusCode: 404 } }),
			Object.assign(new Error("forbidden"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }),
			Object.assign(new Error("server error"), { name: "InternalError", $metadata: { httpStatusCode: 500 } }),
		];
		for (const err of fatalErrors) {
			const { client } = createS3Mock(() => { throw err; });
			const store = createS3BlobStore(VALID_S3_CONFIG, client);
			await assert.rejects(async () => { await store.get("owner/a.bin"); }, (e) => e === err);
			await assert.rejects(async () => { await store.head("owner/a.bin"); }, (e) => e === err);
			await assert.rejects(async () => { await store.delete("owner/a.bin"); }, (e) => e === err);
		}
	});

	it("cleans up streaming bodies on transform errors, stream errors, timeouts, and unsupported bodies", async () => {
		// 1. transformToByteArray rejects (even with name="NotFound" after HTTP 200 -> must NOT swallow as null).
		let destroyed1 = false;
		const bodyErr = Object.assign(new Error("stream reset"), { name: "NotFound" });
		const { client: c1 } = createS3Mock(() => ({
			Body: {
				async transformToByteArray() { throw bodyErr; },
				destroy() { destroyed1 = true; },
			},
		}));
		await assert.rejects(
			async () => { await createS3BlobStore(VALID_S3_CONFIG, c1).get("owner/a.bin"); },
			(e) => e === bodyErr,
		);
		assert.equal(destroyed1, true, "failing transformToByteArray body must be destroyed");

		// 2. Node Readable stream errors mid-read -> destroyed and error propagates.
		const failingReadable = new Readable({
			read() {
				this.push(Buffer.from([1, 2]));
				this.destroy(new Error("mid-stream ECONNRESET"));
			},
		});
		const { client: c2 } = createS3Mock(() => ({ Body: failingReadable }));
		await assert.rejects(
			async () => { await createS3BlobStore(VALID_S3_CONFIG, c2).get("owner/a.bin"); },
			/mid-stream ECONNRESET/,
		);
		assert.equal(failingReadable.destroyed, true);

		// 3. Stalled async iterable times out and triggers return() + destroy() cleanup.
		let iterReturned = false;
		let iterDestroyed = false;
		const stalledBody = {
			destroy() { iterDestroyed = true; },
			[Symbol.asyncIterator]() {
				return {
					next() { return new Promise(() => {}); },
					return() {
						iterReturned = true;
						return Promise.resolve({ value: undefined, done: true });
					},
				};
			},
		};
		const { client: c3 } = createS3Mock(() => ({ Body: stalledBody }));
		await assert.rejects(
			async () => { await createS3BlobStore({ ...VALID_S3_CONFIG, requestTimeoutMs: 25 }, c3).get("owner/a.bin"); },
			{ name: "TimeoutError" },
		);
		assert.equal(iterDestroyed, true, "stalled iterable body must be destroyed");
		assert.equal(iterReturned, true, "stalled iterator return() must be invoked");

		// 4. Web ReadableStream succeeds normally and cancels cleanly on error.
		const webGood = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([10, 20]));
				controller.enqueue(new Uint8Array([30]));
				controller.close();
			},
		});
		const { client: c4 } = createS3Mock(() => ({ Body: webGood, ContentType: "  " }));
		const gotWeb = await createS3BlobStore(VALID_S3_CONFIG, c4).get("owner/web.bin");
		assert.deepEqual(gotWeb?.body, new Uint8Array([10, 20, 30]));
		assert.equal(gotWeb?.contentType, "application/octet-stream");

		let webCancelled = false;
		const webBad = new ReadableStream<Uint8Array>({
			pull() {
				return new Promise(() => {}); // stall until timeout
			},
			cancel() {
				webCancelled = true;
			},
		});
		const { client: c5 } = createS3Mock(() => ({ Body: webBad }));
		await assert.rejects(
			async () => { await createS3BlobStore({ ...VALID_S3_CONFIG, requestTimeoutMs: 25 }, c5).get("owner/web-bad.bin"); },
			{ name: "TimeoutError" },
		);
		assert.equal(webCancelled, true, "timed-out Web ReadableStream must be cancelled");

		// 5. Unsupported body object with destroy() is still cleaned up.
		let unsupportedDestroyed = false;
		const { client: c6 } = createS3Mock(() => ({ Body: { destroy() { unsupportedDestroyed = true; } } }));
		await assert.rejects(
			async () => { await createS3BlobStore(VALID_S3_CONFIG, c6).get("owner/bad.bin"); },
			/Unsupported S3 response body/,
		);
		assert.equal(unsupportedDestroyed, true);
	});
});

// ─── atomic-write ────────────────────────────────────────────────────────────

describe("atomic-write edge cases and cleanup", () => {
	const tempsIn = (dir: string) => fs.readdirSync(dir).filter((f) => f.includes(".tmp-"));

	it("rejects non-finite/invalid options and invalid inputs before touching the filesystem", (t) => {
		const dir = makeTempDir("aw-opts-");
		const file = path.join(dir, "record.json");
		const open = t.mock.method(fs, "openSync");

		for (const badOptions of [
			null,
			"invalid",
			{ mode: Number.NaN },
			{ mode: Number.POSITIVE_INFINITY },
			{ mode: Number.NEGATIVE_INFINITY },
			{ mode: -1 },
			{ mode: 0.5 },
			{ mode: 0o1000 },
			{ mode: "0600" },
			{ allowInPlaceFallback: "yes" },
		]) {
			assert.throws(() => writeFileAtomicSync(file, "x", badOptions as never));
		}

		assert.throws(() => writeFileAtomicSync("", "x"));
		assert.throws(() => writeFileAtomicSync(`${file}\0evil`, "x"));
		assert.throws(() => writeFileAtomicSync(file, null as unknown as string));
		assert.throws(() => writeFileAtomicSync(file, undefined as unknown as string));
		assert.throws(() => writeFileAtomicSync(file, 42 as unknown as string));
		assert.throws(() => removeLeftoverTemps(""));
		assert.throws(() => removeLeftoverTemps(`${file}\0evil`));

		assert.equal(open.mock.callCount(), 0, "invalid calls must never open or create temp files");
		assert.deepEqual(tempsIn(dir), []);
	});

	it("supports raw Uint8Array payloads without corrupting binary bytes", () => {
		const dir = makeTempDir("aw-bin-");
		const file = path.join(dir, "blob.bin");
		const payload = Uint8Array.from({ length: 256 }, (_, i) => i);
		writeFileAtomicSync(file, payload);
		assert.deepEqual(new Uint8Array(fs.readFileSync(file)), payload);
		assert.deepEqual(tempsIn(dir), []);
	});

	it("cleans up temp file when writeFileSync, fsyncSync, or fchmodSync fails", (t) => {
		const dir = makeTempDir("aw-fail-");
		const file = path.join(dir, "record.json");
		fs.writeFileSync(file, "original");

		// 1. writeFileSync throws ENOSPC
		t.mock.method(fs, "writeFileSync", () => { throw Object.assign(new Error("no space"), { code: "ENOSPC" }); });
		assert.throws(() => writeFileAtomicSync(file, "new"), { code: "ENOSPC" });
		t.mock.restoreAll();
		assert.equal(fs.readFileSync(file, "utf8"), "original");
		assert.deepEqual(tempsIn(dir), []);

		// 2. fsyncSync throws EIO
		t.mock.method(fs, "fsyncSync", () => { throw Object.assign(new Error("sync io"), { code: "EIO" }); });
		assert.throws(() => writeFileAtomicSync(file, "new"), { code: "EIO" });
		t.mock.restoreAll();
		assert.equal(fs.readFileSync(file, "utf8"), "original");
		assert.deepEqual(tempsIn(dir), []);

		// 3. fchmodSync throws EPERM
		t.mock.method(fs, "fchmodSync", () => { throw Object.assign(new Error("chmod denied"), { code: "EPERM" }); });
		assert.throws(() => writeFileAtomicSync(file, "new", { mode: 0o600 }), { code: "EPERM" });
		t.mock.restoreAll();
		assert.equal(fs.readFileSync(file, "utf8"), "original");
		assert.deepEqual(tempsIn(dir), []);
	});

	it("still removes the temp file after a successful in-place fallback even if console.warn throws", (t) => {
		modelWindows(t);
		const dir = makeTempDir("aw-warn-");
		const file = path.join(dir, "record.json");
		fs.writeFileSync(file, "old");

		t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("held"), { code: "EPERM" }); });
		t.mock.method(console, "warn", () => { throw new Error("logger failed"); });

		assert.throws(() => writeFileAtomicSync(file, "new", { allowInPlaceFallback: true }), /logger failed/);
		assert.equal(fs.readFileSync(file, "utf8"), "new");
		assert.deepEqual(tempsIn(dir), [], "temp file must still be cleaned up in finally");
	});
});
