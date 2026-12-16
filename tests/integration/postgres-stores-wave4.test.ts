/**
 * Real PostgreSQL 17 (+ RustFS when S3 env vars are set) wave-4 integration tests for:
 *   1. Settings store (`createPostgresSettingsStore`): first-boot null, section roundtrip,
 *      read/write sanitization (clamping, dead `chat` removal, forward-compat preservation),
 *      upsert updates (`ON CONFLICT DO UPDATE`), and multi-tenant isolation.
 *   2. Themes store (`createPostgresThemeStore`): write/read/sorted-list/upsert/delete,
 *      invalid & built-in ID rejection, corrupt-row resilience, and multi-tenant isolation.
 *   3. Prompt overrides store (`createPostgresPromptOverrideStore`): valid segment CRUD,
 *      sorted listing, path traversal & invalid path rejection (including DB-level checks),
 *      and multi-tenant isolation.
 *   4. Source organization store (`createPostgresSourceOrganizationStore`): empty default,
 *      nested folders/placements roundtrip, upsert updates, invalid graph/reference rejection,
 *      owner-scoped event emission, and multi-tenant isolation.
 *   5. Migration concurrency idempotency (`Promise.all([runMigrations, runMigrations])`) and
 *      `withTx` rollback safety (callback throws, SQL errors, commit path, zero connection leaks).
 *   6. Direct S3 / RustFS BlobStore (`createS3BlobStore()`) binary PNG/PDF lifecycle, missing-key
 *      null semantics, idempotent delete, owner-scoped key isolation, and key traversal rejection
 *      (gated on `s3BlobConfigured()`).
 *
 * Skips cleanly when DATABASE_URL is unset so local runs without Postgres exit 0,
 * while CI's live Postgres 17 + RustFS job executes every test.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";
import { subscribe, type ServerEvent } from "../../src/core/events.ts";
import { runAsOwner } from "../../src/core/owner-scope.ts";
import type { BlobStore } from "../../src/core/ports.ts";
import {
	COMPACTION_THRESHOLD_FLOOR,
	CURRENT_SETTINGS_VERSION,
	EXTRACTION_CHUNK_TOKENS_FLOOR,
	type UserSettings,
} from "../../src/core/settings.ts";
import {
	emptySourceOrganization,
	type SourceOrganization,
} from "../../src/core/source-organization.ts";
import type { ThemeFile } from "../../src/core/themes.ts";
import { closePgPool, getPgPool, hasDatabaseUrl, runMigrations } from "../../src/server/db.ts";
import { ownerBlobKey } from "../../src/store/blobs-key.ts";
import {
	createS3BlobStore,
	readS3BlobConfig,
	s3BlobConfigured,
	type S3BlobConfig,
} from "../../src/store/blobs-s3.ts";
import {
	createPostgresPromptOverrideStore,
	createPostgresSettingsStore,
	createPostgresSourceOrganizationStore,
	createPostgresThemeStore,
} from "../../src/store/postgres/index.ts";
import { withTx } from "../../src/store/postgres/tx.ts";

const HAS_DATABASE = hasDatabaseUrl();
const HAS_S3 = s3BlobConfigured();

/** Matches MIGRATION_LOCK_KEY in src/server/db.ts ("lhmigr" in hex). */
const MIGRATION_ADVISORY_LOCK_KEY = 0x6c686d696772;

async function ensureS3Bucket(config: S3BlobConfig): Promise<void> {
	const client = new S3Client({
		endpoint: config.endpoint,
		region: config.region,
		forcePathStyle: true,
		credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
	});
	try {
		await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
	} catch (error: unknown) {
		const name =
			(error as { name?: string; Code?: string })?.name ?? (error as { Code?: string })?.Code ?? "";
		if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
	} finally {
		client.destroy();
	}
}

function makeThemeFile(name: string, mode: ThemeFile["mode"], primaryHex: string): ThemeFile {
	return {
		name,
		mode,
		colors: {
			background: primaryHex,
			surface: "#18181b",
			border: "#27272a",
			text: "#f4f4f5",
			textMuted: "#a1a1aa",
			accent: "#38bdf8",
			bold: "#4ade80",
			italic: "#f472b6",
			code: "#facc15",
			error: "#f87171",
			success: "#34d399",
			warning: "#fbbf24",
		},
	};
}

/** Binary PNG payload covering PNG magic bytes plus every byte value 0x00..0xff. */
function makeBinaryPng(seedOffset: number): Uint8Array {
	const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	const out = new Uint8Array(header.length + 256);
	out.set(header, 0);
	for (let i = 0; i < 256; i += 1) {
		out[header.length + i] = (i + seedOffset) & 0xff;
	}
	return out;
}

/** Binary PDF payload with %PDF-1.7 header, binary comment bytes, and raw stream bytes. */
function makeBinaryPdf(tag: string): Uint8Array {
	const prefix = new TextEncoder().encode("%PDF-1.7\n");
	const binaryComment = new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
	const body = new TextEncoder().encode(`1 0 obj\n<< /Title (${tag}) >>\nstream\n`);
	const rawStream = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x0d, 0x0a, 0x00]);
	const trailer = new TextEncoder().encode("\nendstream\nendobj\n%%EOF\n");
	const total =
		prefix.byteLength +
		binaryComment.byteLength +
		body.byteLength +
		rawStream.byteLength +
		trailer.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of [prefix, binaryComment, body, rawStream, trailer]) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

describe(
	"PostgreSQL 17 + RustFS wave-4 store adapters & resilience integration",
	{ skip: !HAS_DATABASE },
	() => {
		const runTag = randomUUID().slice(0, 8);
		let pool: Pool | undefined;
		let s3BlobStore: BlobStore | undefined;

		function requirePool(): Pool {
			assert.ok(pool, "PostgreSQL pool must be initialized in before()");
			return pool;
		}

		before(async () => {
			pool = getPgPool();
			await runMigrations(pool);
			if (HAS_S3) {
				const config = readS3BlobConfig();
				await ensureS3Bucket(config);
				s3BlobStore = createS3BlobStore();
			}
		});

		after(async () => {
			await closePgPool();
		});

		describe("createPostgresSettingsStore", () => {
			it("returns null on first boot, sanitizes dirty/dead fields on write & read, and updates cleanly via upsert", async () => {
				const db = requirePool();
				const settingsStore = createPostgresSettingsStore(db);
				const owner = randomUUID();

				try {
					// First-boot read returns null for a fresh owner.
					assert.equal(await runAsOwner(owner, () => settingsStore.readSettings()), null);

					// Write appearance, dictation, compaction, graph, general, legacy dead `chat`,
					// out-of-range numbers, invalid colors, unknown nested fields, and a forward-compat key.
					const dirtyInput = {
						version: CURRENT_SETTINGS_VERSION,
						general: {
							autoUpdate: false,
							unknownGeneralKey: "strip-me",
						},
						appearance: {
							theme: "catppuccin-mocha",
							background: "#1e1e2e",
							colors: {
								accent: "#cba6f7",
								surface: "not-a-hex",
								bogusColorKey: "#ffffff",
							},
							fontFamily: "Inter",
							proseFontSize: 99,
							codeLigatures: true,
							sessionNameSerif: false,
							mdRendering: {
								headingWeight: 50,
								boldColor: "#abc",
								italicColor: "rgb(1, 2, 3)",
							},
							mode: "light",
							lightBackground: "#ffffff",
						},
						dictation: {
							language: "fr-CA",
							extraDictationField: true,
						},
						// Known dead top-level section: must be stripped by sanitizer, never persisted or returned.
						chat: {
							model: { provider: "openai", id: "gpt-legacy" },
						},
						compaction: {
							thresholdTokens: 1_000,
							includeReasoning: true,
							unknownCompactionField: "drop-me",
						},
						graph: {
							enabled: false,
							rendering: true,
							extractionChunkTokens: 120,
							embedding: false,
							clustering: true,
						},
						futureExperiment: { enabled: true },
					} as unknown as UserSettings;

					const expectedSanitized: UserSettings = {
						version: CURRENT_SETTINGS_VERSION,
						general: { autoUpdate: false },
						dictation: { language: "fr-CA" },
						appearance: {
							theme: "catppuccin-mocha",
							background: "#1e1e2e",
							colors: {
								surface: null,
								accent: "#cba6f7",
							},
							fontFamily: "Inter",
							proseFontSize: 24,
							codeLigatures: true,
							sessionNameSerif: false,
							mdRendering: {
								headingWeight: 100,
								boldColor: "#abc",
								italicColor: null,
							},
						},
						graph: {
							enabled: false,
							rendering: true,
							extractionChunkTokens: EXTRACTION_CHUNK_TOKENS_FLOOR,
						},
						compaction: {
							includeReasoning: true,
							thresholdTokens: COMPACTION_THRESHOLD_FLOOR,
						},
						futureExperiment: { enabled: true },
					};

					await runAsOwner(owner, () => settingsStore.writeSettings(dirtyInput));
					const loaded = await runAsOwner(owner, () => settingsStore.readSettings());
					assert.deepEqual(loaded, expectedSanitized);
					assert.equal("chat" in (loaded ?? {}), false, "dead chat section must be stripped");

					// Verify the persisted JSONB in PostgreSQL itself was sanitized on write.
					const rawRows = await db.query<{ settings: Record<string, unknown> }>(
						"SELECT settings FROM user_settings WHERE owner_id = $1",
						[owner],
					);
					assert.equal(rawRows.rows.length, 1);
					assert.deepEqual(rawRows.rows[0]?.settings, expectedSanitized);

					// Reject non-object settings payloads cleanly.
					await assert.rejects(async () => {
						await runAsOwner(owner, () =>
							settingsStore.writeSettings(null as unknown as UserSettings),
						);
					}, /settings record must be a JSON object/);

					// Repeated write updates cleanly via ON CONFLICT (owner_id) DO UPDATE.
					const updatedSettings: UserSettings = {
						version: CURRENT_SETTINGS_VERSION,
						dictation: { language: "ja" },
						appearance: {
							theme: "gruvbox-dark",
							background: "#282828",
							proseFontSize: 18,
							codeLigatures: false,
							sessionNameSerif: true,
						},
						compaction: {
							thresholdTokens: 180_000,
							includeReasoning: false,
						},
						graph: {
							enabled: true,
							rendering: false,
							extractionChunkTokens: 8192,
						},
					};
					await runAsOwner(owner, () => settingsStore.writeSettings(updatedSettings));
					assert.deepEqual(
						await runAsOwner(owner, () => settingsStore.readSettings()),
						updatedSettings,
					);

					const countResult = await db.query<{ count: number }>(
						"SELECT COUNT(*)::int AS count FROM user_settings WHERE owner_id = $1",
						[owner],
					);
					assert.equal(countResult.rows[0]?.count, 1);

					// Hand-edited dirty JSONB in PostgreSQL is also sanitized cleanly on read.
					await db.query("UPDATE user_settings SET settings = $2::jsonb WHERE owner_id = $1", [
						owner,
						JSON.stringify({
							chat: { legacy: true },
							dictation: { language: "not-a-language" },
							appearance: { theme: "../escape", background: "invalid-hex", proseFontSize: 4 },
							compaction: { thresholdTokens: 10 },
							graph: { extractionChunkTokens: 10 },
						}),
					]);
					assert.deepEqual(await runAsOwner(owner, () => settingsStore.readSettings()), {
						version: CURRENT_SETTINGS_VERSION,
						dictation: {},
						appearance: {
							background: null,
							proseFontSize: 12,
						},
						graph: {
							extractionChunkTokens: EXTRACTION_CHUNK_TOKENS_FLOOR,
						},
						compaction: {
							thresholdTokens: COMPACTION_THRESHOLD_FLOOR,
						},
					});
				} finally {
					await db.query("DELETE FROM user_settings WHERE owner_id = $1", [owner]);
				}
			});

			it("isolates settings between owners so owner B never sees or clobbers owner A", async () => {
				const db = requirePool();
				const settingsStore = createPostgresSettingsStore(db);
				const ownerA = randomUUID();
				const ownerB = randomUUID();

				try {
					const settingsA: UserSettings = {
						version: CURRENT_SETTINGS_VERSION,
						appearance: { theme: "catppuccin-mocha", background: "#111111", proseFontSize: 20 },
						dictation: { language: "en-GB" },
						compaction: { thresholdTokens: 120_000, includeReasoning: true },
						graph: { enabled: true, rendering: true, extractionChunkTokens: 4096 },
					};
					const settingsB: UserSettings = {
						version: CURRENT_SETTINGS_VERSION,
						appearance: { theme: "gruvbox-dark", background: "#222222", proseFontSize: 14 },
						dictation: { language: "de" },
						compaction: { thresholdTokens: 64_000, includeReasoning: false },
						graph: { enabled: false, rendering: false, extractionChunkTokens: 2048 },
					};

					await runAsOwner(ownerA, () => settingsStore.writeSettings(settingsA));
					assert.equal(await runAsOwner(ownerB, () => settingsStore.readSettings()), null);

					await runAsOwner(ownerB, () => settingsStore.writeSettings(settingsB));
					assert.deepEqual(await runAsOwner(ownerA, () => settingsStore.readSettings()), settingsA);
					assert.deepEqual(await runAsOwner(ownerB, () => settingsStore.readSettings()), settingsB);

					// Updating owner B again never affects owner A.
					const settingsB2: UserSettings = {
						version: CURRENT_SETTINGS_VERSION,
						appearance: { theme: "ivory", background: "#faf9f5" },
					};
					await runAsOwner(ownerB, () => settingsStore.writeSettings(settingsB2));
					assert.deepEqual(await runAsOwner(ownerA, () => settingsStore.readSettings()), settingsA);
					assert.deepEqual(
						await runAsOwner(ownerB, () => settingsStore.readSettings()),
						settingsB2,
					);
				} finally {
					await db.query("DELETE FROM user_settings WHERE owner_id = ANY($1::text[])", [
						[ownerA, ownerB],
					]);
				}
			});
		});

		describe("createPostgresThemeStore", () => {
			it("supports write, read, sorted list, upsert update, delete, invalid/built-in ID guards, and corrupt-row resilience", async () => {
				const db = requirePool();
				const themeStore = createPostgresThemeStore(db);
				const owner = randomUUID();

				try {
					assert.deepEqual(await runAsOwner(owner, () => themeStore.listThemes()), []);
					assert.equal(
						await runAsOwner(owner, () => themeStore.readTheme("nonexistent-theme")),
						null,
					);

					const zestTheme = makeThemeFile("Zest Dark", "dark", "#1a1423");
					const amberTheme = makeThemeFile("Amber Dawn", "light", "#fffbeb");
					const midnightTheme = makeThemeFile("Midnight Teal", "dark", "#042f2e");

					// Insert out of alphabetical order to verify sorted listThemes() output.
					await runAsOwner(owner, async () => {
						await themeStore.writeTheme("zest-dark", zestTheme);
						await themeStore.writeTheme("amber-dawn", amberTheme);
						await themeStore.writeTheme("midnight-teal", midnightTheme);
					});

					assert.deepEqual(await runAsOwner(owner, () => themeStore.readTheme("amber-dawn")), {
						...amberTheme,
						id: "amber-dawn",
						builtin: false,
					});

					const listed = await runAsOwner(owner, () => themeStore.listThemes());
					assert.deepEqual(
						listed.map((t) => t.id),
						["amber-dawn", "midnight-teal", "zest-dark"],
					);
					assert.equal(
						listed.every((t) => t.builtin === false),
						true,
					);

					// Upsert update replaces existing theme cleanly without duplicating rows.
					const amberUpdated = makeThemeFile("Amber Dawn Revised", "light", "#fef3c7");
					await runAsOwner(owner, () => themeStore.writeTheme("amber-dawn", amberUpdated));
					assert.deepEqual(await runAsOwner(owner, () => themeStore.readTheme("amber-dawn")), {
						...amberUpdated,
						id: "amber-dawn",
						builtin: false,
					});
					assert.equal((await runAsOwner(owner, () => themeStore.listThemes())).length, 3);

					// Delete removes theme; reading deleted/missing theme returns null; repeat delete is idempotent.
					await runAsOwner(owner, () => themeStore.deleteTheme("midnight-teal"));
					assert.equal(await runAsOwner(owner, () => themeStore.readTheme("midnight-teal")), null);
					assert.deepEqual(
						(await runAsOwner(owner, () => themeStore.listThemes())).map((t) => t.id),
						["amber-dawn", "zest-dark"],
					);
					await runAsOwner(owner, () => themeStore.deleteTheme("midnight-teal"));

					// Invalid and built-in IDs are rejected on write and ignored on read/delete.
					for (const badId of ["../escape", "Bad_ID", "default", "gruvbox-dark"]) {
						await assert.rejects(async () => {
							await runAsOwner(owner, () => themeStore.writeTheme(badId, zestTheme));
						}, /Invalid custom theme id/);
						assert.equal(await runAsOwner(owner, () => themeStore.readTheme(badId)), null);
						await runAsOwner(owner, () => themeStore.deleteTheme(badId));
					}

					// Corrupt JSONB row in PostgreSQL is skipped cleanly without throwing.
					await db.query(
						"INSERT INTO user_themes (owner_id, id, theme) VALUES ($1, $2, $3::jsonb)",
						[owner, "corrupt-theme", JSON.stringify({ name: "", mode: "invalid", colors: {} })],
					);
					assert.equal(await runAsOwner(owner, () => themeStore.readTheme("corrupt-theme")), null);
					assert.deepEqual(
						(await runAsOwner(owner, () => themeStore.listThemes())).map((t) => t.id),
						["amber-dawn", "zest-dark"],
					);
				} finally {
					await db.query("DELETE FROM user_themes WHERE owner_id = $1", [owner]);
				}
			});

			it("isolates custom themes across owners and never lets owner B delete owner A's theme", async () => {
				const db = requirePool();
				const themeStore = createPostgresThemeStore(db);
				const ownerA = randomUUID();
				const ownerB = randomUUID();

				try {
					const themeAOnly = makeThemeFile("Ocean Slate", "dark", "#0f172a");
					const themeAShared = makeThemeFile("Shared Palette", "dark", "#101010");
					const themeBShared = makeThemeFile("Shared Palette", "light", "#fafafa");
					const themeBOnly = makeThemeFile("Solar Cream", "light", "#fdf6e3");

					await runAsOwner(ownerA, async () => {
						await themeStore.writeTheme("ocean-slate", themeAOnly);
						await themeStore.writeTheme("shared-palette", themeAShared);
					});

					assert.deepEqual(await runAsOwner(ownerB, () => themeStore.listThemes()), []);
					assert.equal(await runAsOwner(ownerB, () => themeStore.readTheme("ocean-slate")), null);
					assert.equal(
						await runAsOwner(ownerB, () => themeStore.readTheme("shared-palette")),
						null,
					);

					await runAsOwner(ownerB, async () => {
						await themeStore.writeTheme("shared-palette", themeBShared);
						await themeStore.writeTheme("solar-cream", themeBOnly);
					});

					assert.equal(
						(await runAsOwner(ownerA, () => themeStore.readTheme("shared-palette")))?.colors
							.background,
						"#101010",
					);
					assert.equal(
						(await runAsOwner(ownerB, () => themeStore.readTheme("shared-palette")))?.colors
							.background,
						"#fafafa",
					);

					// Owner B deleting the same theme ID and Owner A's private theme ID must never touch Owner A.
					await runAsOwner(ownerB, async () => {
						await themeStore.deleteTheme("shared-palette");
						await themeStore.deleteTheme("ocean-slate");
					});

					assert.deepEqual(
						(await runAsOwner(ownerB, () => themeStore.listThemes())).map((t) => t.id),
						["solar-cream"],
					);
					assert.equal(
						await runAsOwner(ownerB, () => themeStore.readTheme("shared-palette")),
						null,
					);

					assert.deepEqual(
						(await runAsOwner(ownerA, () => themeStore.listThemes())).map((t) => t.id),
						["ocean-slate", "shared-palette"],
					);
					assert.equal(
						(await runAsOwner(ownerA, () => themeStore.readTheme("shared-palette")))?.colors
							.background,
						"#101010",
					);
				} finally {
					await db.query("DELETE FROM user_themes WHERE owner_id = ANY($1::text[])", [
						[ownerA, ownerB],
					]);
				}
			});
		});

		describe("createPostgresPromptOverrideStore", () => {
			it("supports valid segment CRUD with sorted listing and rejects traversal/invalid paths", async () => {
				const db = requirePool();
				const overrideStore = createPostgresPromptOverrideStore(db);
				const owner = randomUUID();

				try {
					assert.deepEqual(await runAsOwner(owner, () => overrideStore.listOverrides()), []);
					assert.equal(
						await runAsOwner(owner, () => overrideStore.readOverride("system-prompt.md")),
						null,
					);

					const validSegments: Array<[string, string]> = [
						["teacher/10-planning.md", "# Planning\nGuide the learner step by step (α → β)."],
						["system-prompt.md", "# Base System Prompt\nStay concise and rigorous."],
						["shared/05-learner-files.md", "# Files\nCite source lines accurately."],
						["prober/00-base.md", "# Prober\nDiagnose prerequisites quickly."],
						["practice/00-base.md", "# Practice\nGenerate targeted exercises."],
					];

					await runAsOwner(owner, async () => {
						for (const [segmentPath, content] of validSegments) {
							await overrideStore.writeOverride(segmentPath, content);
						}
					});

					for (const [segmentPath, content] of validSegments) {
						assert.equal(
							await runAsOwner(owner, () => overrideStore.readOverride(segmentPath)),
							content,
						);
					}

					assert.deepEqual(await runAsOwner(owner, () => overrideStore.listOverrides()), [
						"practice/00-base.md",
						"prober/00-base.md",
						"shared/05-learner-files.md",
						"system-prompt.md",
						"teacher/10-planning.md",
					]);

					// Upsert update replaces content without duplicating segment_path rows.
					const updatedPlanning = "# Planning v2\nCheck understanding before advancing.";
					await runAsOwner(owner, () =>
						overrideStore.writeOverride("teacher/10-planning.md", updatedPlanning),
					);
					assert.equal(
						await runAsOwner(owner, () => overrideStore.readOverride("teacher/10-planning.md")),
						updatedPlanning,
					);
					assert.equal((await runAsOwner(owner, () => overrideStore.listOverrides())).length, 5);

					// Delete removes valid segment; reading deleted segment returns null; repeat delete is a no-op.
					await runAsOwner(owner, () => overrideStore.deleteOverride("shared/05-learner-files.md"));
					assert.equal(
						await runAsOwner(owner, () => overrideStore.readOverride("shared/05-learner-files.md")),
						null,
					);
					await runAsOwner(owner, () => overrideStore.deleteOverride("shared/05-learner-files.md"));

					const expectedRemaining = [
						"practice/00-base.md",
						"prober/00-base.md",
						"system-prompt.md",
						"teacher/10-planning.md",
					];
					assert.deepEqual(
						await runAsOwner(owner, () => overrideStore.listOverrides()),
						expectedRemaining,
					);

					// Traversal and invalid paths are ignored/rejected (return null, never stored or returned).
					const invalidPaths = [
						"../escape.md",
						"teacher/../escape.md",
						"/etc/passwd",
						"bad.txt",
						"",
						"teacher/no-number.md",
						"unknown/10-plan.md",
						"teacher/sub/10-nested.md",
						"teacher\\10-planning.md",
					];
					for (const badPath of invalidPaths) {
						await runAsOwner(owner, () =>
							overrideStore.writeOverride(badPath, "malicious payload"),
						);
						assert.equal(
							await runAsOwner(owner, () => overrideStore.readOverride(badPath)),
							null,
							`invalid path ${JSON.stringify(badPath)} must read as null`,
						);
						await runAsOwner(owner, () => overrideStore.deleteOverride(badPath));
					}

					const rawDbRows = await db.query<{ segment_path: string }>(
						"SELECT segment_path FROM prompt_overrides WHERE owner_id = $1 ORDER BY segment_path ASC",
						[owner],
					);
					assert.deepEqual(
						rawDbRows.rows.map((r) => r.segment_path),
						expectedRemaining,
						"invalid/traversal paths must never be written to PostgreSQL",
					);

					// Defense-in-depth: even if an invalid row exists in PostgreSQL, list/read filter it out.
					await db.query(
						"INSERT INTO prompt_overrides (owner_id, segment_path, content) VALUES ($1, $2, $3)",
						[owner, "../injected.md", "injected"],
					);
					assert.equal(
						await runAsOwner(owner, () => overrideStore.readOverride("../injected.md")),
						null,
					);
					assert.deepEqual(
						await runAsOwner(owner, () => overrideStore.listOverrides()),
						expectedRemaining,
					);
				} finally {
					await db.query("DELETE FROM prompt_overrides WHERE owner_id = $1", [owner]);
				}
			});

			it("isolates prompt overrides across owners without leaking or colliding", async () => {
				const db = requirePool();
				const overrideStore = createPostgresPromptOverrideStore(db);
				const ownerA = randomUUID();
				const ownerB = randomUUID();

				try {
					await runAsOwner(ownerA, async () => {
						await overrideStore.writeOverride(
							"teacher/10-planning.md",
							"Owner A planning override",
						);
						await overrideStore.writeOverride("system-prompt.md", "Owner A system override");
					});

					assert.deepEqual(await runAsOwner(ownerB, () => overrideStore.listOverrides()), []);
					assert.equal(
						await runAsOwner(ownerB, () => overrideStore.readOverride("teacher/10-planning.md")),
						null,
					);
					assert.equal(
						await runAsOwner(ownerB, () => overrideStore.readOverride("system-prompt.md")),
						null,
					);

					await runAsOwner(ownerB, () =>
						overrideStore.writeOverride("teacher/10-planning.md", "Owner B planning override"),
					);
					assert.equal(
						await runAsOwner(ownerA, () => overrideStore.readOverride("teacher/10-planning.md")),
						"Owner A planning override",
					);
					assert.equal(
						await runAsOwner(ownerB, () => overrideStore.readOverride("teacher/10-planning.md")),
						"Owner B planning override",
					);

					// Owner B deleting the same segment paths never affects Owner A.
					await runAsOwner(ownerB, async () => {
						await overrideStore.deleteOverride("teacher/10-planning.md");
						await overrideStore.deleteOverride("system-prompt.md");
					});

					assert.deepEqual(await runAsOwner(ownerB, () => overrideStore.listOverrides()), []);
					assert.deepEqual(await runAsOwner(ownerA, () => overrideStore.listOverrides()), [
						"system-prompt.md",
						"teacher/10-planning.md",
					]);
					assert.equal(
						await runAsOwner(ownerA, () => overrideStore.readOverride("teacher/10-planning.md")),
						"Owner A planning override",
					);
					assert.equal(
						await runAsOwner(ownerA, () => overrideStore.readOverride("system-prompt.md")),
						"Owner A system override",
					);
				} finally {
					await db.query("DELETE FROM prompt_overrides WHERE owner_id = ANY($1::text[])", [
						[ownerA, ownerB],
					]);
				}
			});
		});

		describe("createPostgresSourceOrganizationStore", () => {
			it("returns empty default, roundtrips nested folders & placements, updates via upsert, validates writes, and emits owner-scoped events", async () => {
				const db = requirePool();
				const orgStore = createPostgresSourceOrganizationStore(db);
				const ownerA = randomUUID();
				const ownerB = randomUUID();

				const eventsA: ServerEvent[] = [];
				const eventsB: ServerEvent[] = [];
				const offA = subscribe((event) => eventsA.push(event), { owner: ownerA });
				const offB = subscribe((event) => eventsB.push(event), { owner: ownerB });

				try {
					assert.deepEqual(
						await runAsOwner(ownerA, () => orgStore.read()),
						emptySourceOrganization(),
					);

					const orgV1: SourceOrganization = {
						version: 1,
						folders: [
							{
								id: "fld_math",
								name: "Mathematics",
								parentId: null,
								createdAt: "2026-12-01T00:00:00.000Z",
							},
							{
								id: "fld_calc",
								name: "Calculus",
								parentId: "fld_math",
								createdAt: "2026-12-01T00:05:00.000Z",
								importPath: "Mathematics/Calculus",
							},
						],
						placements: {
							chat_101: { folderId: "fld_calc" },
							note_202: { folderId: "fld_math", name: "Linear Algebra Notes" },
							chat_root: { folderId: null },
						},
					};

					await runAsOwner(ownerA, () => orgStore.write(orgV1));
					assert.deepEqual(await runAsOwner(ownerA, () => orgStore.read()), orgV1);
					assert.deepEqual(eventsA, [{ type: "sources-changed" }]);
					assert.deepEqual(eventsB, [], "sources-changed event must not leak to another owner");

					const orgV2: SourceOrganization = {
						version: 1,
						folders: [
							{
								id: "fld_math",
								name: "Applied Mathematics",
								parentId: null,
								createdAt: "2026-12-01T00:00:00.000Z",
							},
							{
								id: "fld_prob",
								name: "Probability",
								parentId: "fld_math",
								createdAt: "2026-12-01T01:00:00.000Z",
							},
						],
						placements: {
							chat_101: { folderId: "fld_prob" },
							note_202: { folderId: null, name: "Renamed Note" },
						},
					};
					await runAsOwner(ownerA, () => orgStore.write(orgV2));
					assert.deepEqual(await runAsOwner(ownerA, () => orgStore.read()), orgV2);

					const countResult = await db.query<{ count: number }>(
						"SELECT COUNT(*)::int AS count FROM source_organization WHERE owner_id = $1",
						[ownerA],
					);
					assert.equal(countResult.rows[0]?.count, 1);

					// Invalid states (dangling folder reference or folder cycle) must be rejected without clobbering stored data.
					const danglingPlacement = {
						version: 1,
						folders: [],
						placements: { chat_101: { folderId: "fld_missing" } },
					} as SourceOrganization;
					const cyclicFolders = {
						version: 1,
						folders: [
							{ id: "fld_a", name: "A", parentId: "fld_b", createdAt: "2026-12-01T00:00:00.000Z" },
							{ id: "fld_b", name: "B", parentId: "fld_a", createdAt: "2026-12-01T00:00:00.000Z" },
						],
						placements: {},
					} as SourceOrganization;

					await assert.rejects(async () => {
						await runAsOwner(ownerA, () => orgStore.write(danglingPlacement));
					}, /Could not read source organization/);
					await assert.rejects(async () => {
						await runAsOwner(ownerA, () => orgStore.write(cyclicFolders));
					}, /Could not read source organization/);
					assert.deepEqual(await runAsOwner(ownerA, () => orgStore.read()), orgV2);
				} finally {
					offA();
					offB();
					await db.query("DELETE FROM source_organization WHERE owner_id = ANY($1::text[])", [
						[ownerA, ownerB],
					]);
				}
			});

			it("isolates source organization across owners", async () => {
				const db = requirePool();
				const orgStore = createPostgresSourceOrganizationStore(db);
				const ownerA = randomUUID();
				const ownerB = randomUUID();

				try {
					const orgA: SourceOrganization = {
						version: 1,
						folders: [
							{
								id: "fld_shared",
								name: "Owner A Physics",
								parentId: null,
								createdAt: "2026-12-01T00:00:00.000Z",
							},
						],
						placements: { src_1: { folderId: "fld_shared", name: "Quantum Notes" } },
					};
					const orgB: SourceOrganization = {
						version: 1,
						folders: [
							{
								id: "fld_shared",
								name: "Owner B History",
								parentId: null,
								createdAt: "2026-12-01T02:00:00.000Z",
							},
						],
						placements: { src_1: { folderId: "fld_shared", name: "Roman Republic" } },
					};

					await runAsOwner(ownerA, () => orgStore.write(orgA));
					assert.deepEqual(
						await runAsOwner(ownerB, () => orgStore.read()),
						emptySourceOrganization(),
					);

					await runAsOwner(ownerB, () => orgStore.write(orgB));
					assert.deepEqual(await runAsOwner(ownerA, () => orgStore.read()), orgA);
					assert.deepEqual(await runAsOwner(ownerB, () => orgStore.read()), orgB);
				} finally {
					await db.query("DELETE FROM source_organization WHERE owner_id = ANY($1::text[])", [
						[ownerA, ownerB],
					]);
				}
			});
		});

		describe("runMigrations idempotency & withTx rollback isolation", () => {
			it("handles concurrent runMigrations(pool) calls with zero lock or duplicate-key errors and releases the advisory lock", async () => {
				const db = requirePool();

				const [first, second] = await Promise.all([runMigrations(db), runMigrations(db)]);
				assert.deepEqual(first, []);
				assert.deepEqual(second, []);

				const burst = await Promise.all(Array.from({ length: 4 }, () => runMigrations(db)));
				for (const applied of burst) {
					assert.deepEqual(applied, []);
				}

				const { rows } = await db.query<{ version: string }>(
					"SELECT version FROM schema_migrations ORDER BY version ASC",
				);
				const versions = rows.map((r) => r.version);
				assert.ok(versions.includes("001_auth_and_admissions.sql"));
				assert.ok(versions.includes("002_domain_stores.sql"));
				assert.ok(versions.includes("003_blob_references.sql"));
				assert.equal(
					new Set(versions).size,
					versions.length,
					"schema_migrations must have unique versions",
				);

				// Confirm the session-level advisory lock was cleanly released after all concurrent runs.
				const client = await db.connect();
				try {
					const lockProbe = await client.query<{ acquired: boolean }>(
						"SELECT pg_try_advisory_lock($1) AS acquired",
						[MIGRATION_ADVISORY_LOCK_KEY],
					);
					assert.equal(
						lockProbe.rows[0]?.acquired,
						true,
						"migration advisory lock must be released after runMigrations",
					);
					await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_KEY]);
				} finally {
					client.release();
				}
			});

			it("rolls back uncommitted inserts on callback and SQL failures, rethrows the original error, commits on success, and leaks zero connections", async () => {
				const db = requirePool();
				const ownerCallbackFail = randomUUID();
				const ownerSqlFail = randomUUID();
				const ownerCommit = randomUUID();
				const ownerLeak = randomUUID();
				const allOwners = [ownerCallbackFail, ownerSqlFail, ownerCommit, ownerLeak];

				try {
					// 1. Failing callback rolls back multi-table uncommitted INSERTs and rethrows the exact original error.
					const originalError = new Error(`wave4-rollback-sentinel-${runTag}`);
					await assert.rejects(
						async () => {
							await withTx(db, async (client) => {
								await client.query(
									"INSERT INTO user_settings (owner_id, settings) VALUES ($1, $2::jsonb)",
									[
										ownerCallbackFail,
										JSON.stringify({ version: 1, appearance: { theme: "gruvbox-dark" } }),
									],
								);
								await client.query(
									"INSERT INTO prompt_overrides (owner_id, segment_path, content) VALUES ($1, $2, $3)",
									[ownerCallbackFail, "system-prompt.md", "uncommitted override"],
								);

								// Confirm rows exist inside the open transaction prior to throwing.
								const insideSettings = await client.query(
									"SELECT 1 FROM user_settings WHERE owner_id = $1",
									[ownerCallbackFail],
								);
								const insideOverrides = await client.query(
									"SELECT 1 FROM prompt_overrides WHERE owner_id = $1",
									[ownerCallbackFail],
								);
								assert.equal(insideSettings.rows.length, 1);
								assert.equal(insideOverrides.rows.length, 1);

								throw originalError;
							});
						},
						(err: unknown) => err === originalError,
					);

					const afterSettings = await db.query("SELECT 1 FROM user_settings WHERE owner_id = $1", [
						ownerCallbackFail,
					]);
					const afterOverrides = await db.query(
						"SELECT 1 FROM prompt_overrides WHERE owner_id = $1",
						[ownerCallbackFail],
					);
					assert.equal(
						afterSettings.rows.length,
						0,
						"uncommitted user_settings insert must be rolled back",
					);
					assert.equal(
						afterOverrides.rows.length,
						0,
						"uncommitted prompt_overrides insert must be rolled back",
					);

					// 2. SQL error inside transaction also rolls back prior uncommitted INSERT cleanly.
					await assert.rejects(async () => {
						await withTx(db, async (client) => {
							await client.query(
								"INSERT INTO user_settings (owner_id, settings) VALUES ($1, $2::jsonb)",
								[ownerSqlFail, JSON.stringify({ version: 1 })],
							);
							await client.query("SELECT 1 / 0");
						});
					});
					const afterSqlFail = await db.query("SELECT 1 FROM user_settings WHERE owner_id = $1", [
						ownerSqlFail,
					]);
					assert.equal(
						afterSqlFail.rows.length,
						0,
						"SQL error inside withTx must roll back earlier inserts",
					);

					// 3. Successful callback commits and returns its value.
					const committed = await withTx(db, async (client) => {
						await client.query(
							"INSERT INTO user_settings (owner_id, settings) VALUES ($1, $2::jsonb)",
							[ownerCommit, JSON.stringify({ version: 1, appearance: { theme: "ivory" } })],
						);
						return "committed-ok";
					});
					assert.equal(committed, "committed-ok");
					const afterCommit = await db.query<{ settings: { appearance?: { theme?: string } } }>(
						"SELECT settings FROM user_settings WHERE owner_id = $1",
						[ownerCommit],
					);
					assert.equal(afterCommit.rows.length, 1);
					assert.equal(afterCommit.rows[0]?.settings.appearance?.theme, "ivory");

					// 4. Connection leak check: 6 consecutive rollbacks on a max: 2 pool must never exhaust the pool.
					const boundedPool = new Pool({
						connectionString: process.env.DATABASE_URL,
						max: 2,
						connectionTimeoutMillis: 5_000,
					});
					boundedPool.on("error", () => {});
					try {
						for (let i = 0; i < 6; i += 1) {
							const iterError = new Error(`bounded-pool-rollback-${i}`);
							await assert.rejects(
								async () => {
									await withTx(boundedPool, async (client) => {
										await client.query(
											"INSERT INTO prompt_overrides (owner_id, segment_path, content) VALUES ($1, $2, $3)",
											[ownerLeak, "system-prompt.md", `attempt-${i}`],
										);
										throw iterError;
									});
								},
								(err: unknown) => err === iterError,
							);
						}
						assert.equal(
							boundedPool.waitingCount,
							0,
							"no callers should be waiting after rollbacks",
						);
						const health = await boundedPool.query<{ ok: number }>("SELECT 1 AS ok");
						assert.equal(health.rows[0]?.ok, 1);
						const leakedRows = await boundedPool.query(
							"SELECT 1 FROM prompt_overrides WHERE owner_id = $1",
							[ownerLeak],
						);
						assert.equal(leakedRows.rows.length, 0);
					} finally {
						await boundedPool.end();
					}
				} finally {
					await db.query("DELETE FROM prompt_overrides WHERE owner_id = ANY($1::text[])", [
						allOwners,
					]);
					await db.query("DELETE FROM user_settings WHERE owner_id = ANY($1::text[])", [allOwners]);
				}
			});
		});

		describe("Direct S3 / RustFS BlobStore lifecycle", { skip: !HAS_S3 }, () => {
			it("roundtrips byte-identical PNG and PDF Uint8Arrays, handles missing keys, overwrites, and deletes idempotently", async () => {
				assert.ok(s3BlobStore, "S3 blobStore must be initialized when S3 env vars are set");
				const blobStore = s3BlobStore;
				const owner = randomUUID();
				const pngKey = ownerBlobKey(owner, "images", `${runTag}-${randomUUID()}.png`);
				const pdfKey = ownerBlobKey(owner, "uploads", `${runTag}-${randomUUID()}.pdf`);
				const neverExistedKey = ownerBlobKey(
					owner,
					"uploads",
					`${runTag}-${randomUUID()}-missing.bin`,
				);
				const keysToClean = [pngKey, pdfKey, neverExistedKey];

				try {
					// Missing key returns null on get and head.
					assert.equal(await blobStore.get(pngKey), null);
					assert.equal(await blobStore.head(pngKey), null);
					assert.equal(await blobStore.get(neverExistedKey), null);

					// Binary PNG put -> head -> get returns byte-identical Uint8Array.
					const pngBytes = makeBinaryPng(17);
					await blobStore.put(pngKey, pngBytes, "image/png");

					const pngHead = await blobStore.head(pngKey);
					assert.ok(pngHead);
					assert.equal(pngHead.contentLength, pngBytes.byteLength);
					assert.match(pngHead.contentType, /^image\/png/);

					const pngObj = await blobStore.get(pngKey);
					assert.ok(pngObj);
					assert.ok(pngObj.body instanceof Uint8Array);
					assert.equal(pngObj.contentLength, pngBytes.byteLength);
					assert.match(pngObj.contentType, /^image\/png/);
					assert.deepEqual(new Uint8Array(pngObj.body), pngBytes);

					// Binary PDF put -> head -> get returns byte-identical Uint8Array.
					const pdfBytes = makeBinaryPdf(`wave4-${runTag}`);
					await blobStore.put(pdfKey, pdfBytes, "application/pdf");

					const pdfHead = await blobStore.head(pdfKey);
					assert.ok(pdfHead);
					assert.equal(pdfHead.contentLength, pdfBytes.byteLength);
					assert.match(pdfHead.contentType, /^application\/pdf/);

					const pdfObj = await blobStore.get(pdfKey);
					assert.ok(pdfObj);
					assert.ok(pdfObj.body instanceof Uint8Array);
					assert.equal(pdfObj.contentLength, pdfBytes.byteLength);
					assert.match(pdfObj.contentType, /^application\/pdf/);
					assert.deepEqual(new Uint8Array(pdfObj.body), pdfBytes);

					// Overwriting an existing key replaces its bytes cleanly.
					const updatedPngBytes = makeBinaryPng(93);
					await blobStore.put(pngKey, updatedPngBytes, "image/png");
					const overwritten = await blobStore.get(pngKey);
					assert.ok(overwritten);
					assert.deepEqual(new Uint8Array(overwritten.body), updatedPngBytes);

					// Delete removes the object so subsequent get/head return null, and repeat/missing delete is idempotent.
					await blobStore.delete(pngKey);
					assert.equal(await blobStore.get(pngKey), null);
					assert.equal(await blobStore.head(pngKey), null);
					await blobStore.delete(pngKey);
					await blobStore.delete(neverExistedKey);
				} finally {
					for (const key of keysToClean) {
						await Promise.resolve(blobStore.delete(key)).catch(() => undefined);
					}
				}
			});

			it("isolates owner-scoped blob keys between Owner A and Owner B and rejects path traversal keys", async () => {
				assert.ok(s3BlobStore, "S3 blobStore must be initialized when S3 env vars are set");
				const blobStore = s3BlobStore;
				const ownerA = randomUUID();
				const ownerB = randomUUID();
				const sharedFilename = `${runTag}-shared.png`;
				const keyA = ownerBlobKey(ownerA, "images", sharedFilename);
				const keyB = ownerBlobKey(ownerB, "images", sharedFilename);

				assert.notEqual(keyA, keyB);
				assert.ok(keyA.startsWith(`${ownerA}/images/`));
				assert.ok(keyB.startsWith(`${ownerB}/images/`));

				const bytesA = makeBinaryPng(11);
				const bytesB = makeBinaryPng(203);

				try {
					await blobStore.put(keyA, bytesA, "image/png");

					// Owner B's identically named key does not see Owner A's blob.
					assert.equal(await blobStore.get(keyB), null);
					assert.equal(await blobStore.head(keyB), null);

					// Owner B writing under its own key never overwrites Owner A's blob.
					await blobStore.put(keyB, bytesB, "image/png");
					const gotA = await blobStore.get(keyA);
					const gotB = await blobStore.get(keyB);
					assert.ok(gotA && gotB);
					assert.deepEqual(new Uint8Array(gotA.body), bytesA);
					assert.deepEqual(new Uint8Array(gotB.body), bytesB);

					// Owner B deleting its own key never deletes Owner A's blob.
					await blobStore.delete(keyB);
					assert.equal(await blobStore.get(keyB), null);
					const gotAAfterBDelete = await blobStore.get(keyA);
					assert.ok(gotAAfterBDelete);
					assert.deepEqual(new Uint8Array(gotAAfterBDelete.body), bytesA);

					// Cross-owner traversal and invalid keys are refused before reaching S3/RustFS.
					const traversalKey = `${ownerB}/images/../../${ownerA}/images/${sharedFilename}`;
					await assert.rejects(async () => {
						await blobStore.get(traversalKey);
					}, /Blob key/);
					await assert.rejects(async () => {
						await blobStore.put(traversalKey, bytesB, "image/png");
					}, /Blob key/);
					await assert.rejects(async () => {
						await blobStore.head("/etc/passwd");
					}, /Blob key/);
					await assert.rejects(async () => {
						await blobStore.delete("");
					}, /Blob key/);

					// Owner A's blob remains untouched after rejected traversal attempts.
					const gotAFinal = await blobStore.get(keyA);
					assert.ok(gotAFinal);
					assert.deepEqual(new Uint8Array(gotAFinal.body), bytesA);
				} finally {
					await Promise.resolve(blobStore.delete(keyA)).catch(() => undefined);
					await Promise.resolve(blobStore.delete(keyB)).catch(() => undefined);
				}
			});
		});
	},
);
