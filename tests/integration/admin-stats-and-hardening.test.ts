/**
 * Real PostgreSQL 17 (+ RustFS when S3 env vars are set) integration tests for:
 *   1. getAdminStats SQL date pushdown (all / 7d / 24h), exact millisecond
 *      cutoffs, disjoint token accounting across turns/extractions/jobs,
 *      JSONB `payload ? 'usage'` filtering, and lastActiveAt tracking.
 *   2. Batched graphStore.rewriteLedgers (`unnest ... WITH ORDINALITY`)
 *      preserving exact insertion `seq` order across all four ledgers and
 *      isolating owners cleanly.
 *   3. Multi-tenant isolation across chats, user_settings, user_themes, and
 *      jobs in live PostgreSQL.
 *   4. Concurrent saveImageSnapshot + parallel getChat hydration (inline
 *      Postgres rows and, when S3 env vars are configured, RustFS offload).
 *
 * Skips cleanly when DATABASE_URL is unset so local runs without Postgres do
 * not fail, while CI's live Postgres 17 + RustFS job executes every test.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import type { Pool } from "pg";
import {
	emptyTokenBreakdown,
	rangeCutoffMs,
	type AdminStatsSnapshot,
	type TokenBreakdown,
} from "../../src/core/admin-stats.ts";
import type {
	CoverageEntry,
	ExtractionRunUsage,
	GraphChain,
	GraphNode,
	ImageSnapshot,
	JobUsage,
	SessionCheckpoint,
	TurnUsage,
} from "../../src/core/contracts.ts";
import { runAsOwner } from "../../src/core/owner-scope.ts";
import type { BlobStore } from "../../src/core/ports.ts";
import { sanitizeUserSettings } from "../../src/core/settings.ts";
import type { ThemeFile } from "../../src/core/themes.ts";
import { getAdminStats } from "../../src/server/admin-stats.ts";
import { closePgPool, getPgPool, hasDatabaseUrl, runMigrations } from "../../src/server/db.ts";
import {
	createS3BlobStore,
	readS3BlobConfig,
	s3BlobConfigured,
	type S3BlobConfig,
} from "../../src/store/blobs-s3.ts";
import { createPostgresChatStore } from "../../src/store/postgres/chats.ts";
import { createPostgresStores } from "../../src/store/postgres/index.ts";

const HAS_DATABASE = hasDatabaseUrl();
const HAS_S3 = s3BlobConfigured();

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
		const name = (error as { name?: string; Code?: string })?.name ?? (error as { Code?: string })?.Code ?? "";
		if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
	} finally {
		client.destroy();
	}
}

function makeSnapshotFixture(
	label: string,
	mimeType: ImageSnapshot["mimeType"],
	sizeBytes: number,
	width: number,
	height: number,
): { snapshotId: string; image: ImageSnapshot; rawBytes: Buffer } {
	const header = mimeType === "image/png"
		? Buffer.from("89504e470d0a1a0a", "hex")
		: Buffer.from("ffd8ffe000104a464946", "hex");
	const seed = createHash("sha256").update(label).digest();
	const body = Buffer.alloc(sizeBytes);
	header.copy(body, 0, 0, Math.min(header.length, sizeBytes));
	for (let i = header.length; i < sizeBytes; i += 1) {
		body[i] = (seed[i % seed.length]! + i) & 0xff;
	}
	const snapshotId = createHash("sha256").update(body).digest("hex");
	return {
		snapshotId,
		rawBytes: body,
		image: {
			mimeType,
			data: body.toString("base64"),
			width,
			height,
		},
	};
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

function assertTotalsConsistent(snapshot: AdminStatsSnapshot): void {
	assert.equal(snapshot.totals.users, snapshot.users.length);
	const expectedTokens: TokenBreakdown = emptyTokenBreakdown();
	let expectedSessions = 0;
	let expectedActiveUsers = 0;
	for (const user of snapshot.users) {
		expectedSessions += user.sessions;
		expectedTokens.input += user.tokens.input;
		expectedTokens.output += user.tokens.output;
		expectedTokens.cacheRead += user.tokens.cacheRead;
		expectedTokens.cacheWrite += user.tokens.cacheWrite;
		expectedTokens.reasoning += user.tokens.reasoning;
		expectedTokens.total += user.tokens.total;
		assert.equal(
			user.tokens.total,
			user.tokens.input + user.tokens.output + user.tokens.cacheRead + user.tokens.cacheWrite,
			"total must equal sum of disjoint buckets (reasoning is a subset of output)",
		);
		if (user.sessions > 0 || user.tokens.total > 0) expectedActiveUsers += 1;
	}
	assert.equal(snapshot.totals.sessions, expectedSessions);
	assert.equal(snapshot.totals.activeUsers, expectedActiveUsers);
	assert.deepEqual(snapshot.totals.tokens, expectedTokens);
}

describe("PostgreSQL 17 + RustFS admin stats & hardening integration", { skip: !HAS_DATABASE }, () => {
	const runTag = randomUUID().slice(0, 8);

	// Dedicated owner UUIDs per test section for full isolation and deterministic cleanup.
	const STATS_ALICE = randomUUID();
	const STATS_BOB = randomUUID();
	const STATS_CHARLIE = randomUUID();
	const STATS_DAVE = randomUUID();

	const GRAPH_OWNER_A = randomUUID();
	const GRAPH_OWNER_B = randomUUID();

	const TENANT_A = randomUUID();
	const TENANT_B = randomUUID();

	const SNAPSHOT_OWNER_INLINE = randomUUID();
	const SNAPSHOT_OWNER_S3 = randomUUID();
	const SNAPSHOT_OWNER_OTHER = randomUUID();

	const ALL_OWNERS: string[] = [
		STATS_ALICE,
		STATS_BOB,
		STATS_CHARLIE,
		STATS_DAVE,
		GRAPH_OWNER_A,
		GRAPH_OWNER_B,
		TENANT_A,
		TENANT_B,
		SNAPSHOT_OWNER_INLINE,
		SNAPSHOT_OWNER_S3,
		SNAPSHOT_OWNER_OTHER,
	];
	const STATS_USER_IDS: string[] = [STATS_ALICE, STATS_BOB, STATS_CHARLIE, STATS_DAVE];

	let pool: Pool | undefined;
	let pgStores: ReturnType<typeof createPostgresStores> | undefined;
	let s3BlobStore: BlobStore | undefined;
	const createdBlobKeys: string[] = [];

	function requireDb(): { pool: Pool; stores: ReturnType<typeof createPostgresStores> } {
		assert.ok(pool && pgStores, "PostgreSQL pool and stores must be initialized in before()");
		return { pool, stores: pgStores };
	}

	before(async () => {
		pool = getPgPool();
		await runMigrations(pool);
		pgStores = createPostgresStores(pool);
		if (HAS_S3) {
			const config = readS3BlobConfig();
			s3BlobStore = createS3BlobStore(config);
			await ensureS3Bucket(config);
		}
	});

	after(async () => {
		for (const key of createdBlobKeys) {
			await Promise.resolve(s3BlobStore?.delete(key)).catch(() => undefined);
		}
		if (pool) {
			await pool.query("DELETE FROM graph_nodes WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM graph_chains WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM graph_checkpoints WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM graph_coverage WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM chats WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM jobs WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM user_settings WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query("DELETE FROM user_themes WHERE owner_id = ANY($1::text[])", [ALL_OWNERS]);
			await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [STATS_USER_IDS]);
		}
		await closePgPool();
	});

	describe("getAdminStats SQL date pushdown against live Postgres", () => {
		it("pushes range cutoffs into SQL and returns exact sessions, disjoint tokens, and lastActiveAt across all/7d/24h", async () => {
			const { pool: db, stores } = requireDb();

			const NOW_MS = Date.parse("2026-12-01T12:00:00.000Z");
			const cutoff24hMs = rangeCutoffMs("24h", NOW_MS);
			const cutoff7dMs = rangeCutoffMs("7d", NOW_MS);
			assert.notEqual(cutoff24hMs, null);
			assert.notEqual(cutoff7dMs, null);

			const T_RECENT_NO_USAGE_JOB = "2026-12-01T11:55:00.000Z";
			const T_RECENT_JOB = "2026-12-01T11:30:00.000Z";
			const T_RECENT_EXTRACTION = "2026-12-01T11:00:00.000Z";
			const T_RECENT_TURN = "2026-12-01T10:00:00.000Z";
			const T_EXACT_24H_CUTOFF = new Date(cutoff24hMs!).toISOString();
			const T_BEFORE_24H_BY_1MS = new Date(cutoff24hMs! - 1).toISOString();
			const T_MID_JOB = "2026-11-28T15:00:00.000Z";
			const T_MID_TURN = "2026-11-28T10:00:00.000Z";
			const T_MID_EXTRACTION = "2026-11-27T09:00:00.000Z";
			const T_EXACT_7D_CUTOFF = new Date(cutoff7dMs!).toISOString();
			const T_BEFORE_7D_BY_1MS = new Date(cutoff7dMs! - 1).toISOString();
			const T_OLD_JOB = "2026-11-20T08:00:00.000Z";
			const T_OLD_EXTRACTION = "2026-11-19T14:00:00.000Z";
			const T_OLD_TURN = "2026-11-18T12:00:00.000Z";
			const T_ANCIENT_CHAT = "2026-11-10T09:00:00.000Z";
			const T_ANCIENT_JOB = "2026-11-10T10:00:00.000Z";

			const aliceEmailRaw = `Alice-${runTag}@Example.Test`;
			const aliceEmail = aliceEmailRaw.toLowerCase();
			const bobEmail = `bob-${runTag}@example.test`;
			const charlieEmail = `charlie-${runTag}@example.test`;
			const daveEmail = `dave-${runTag}@example.test`;

			await db.query(
				'INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3), ($4, $5, $6), ($7, $8, $9), ($10, $11, $12)',
				[
					STATS_ALICE, "Alice", aliceEmailRaw,
					STATS_BOB, "Bob", bobEmail,
					STATS_CHARLIE, "Charlie", charlieEmail,
					STATS_DAVE, "Dave", daveEmail,
				],
			);

			async function setChatTimestamps(ownerId: string, chatId: string, createdAt: string, updatedAt: string): Promise<void> {
				await db.query(
					"UPDATE chats SET created_at = $3::timestamptz, updated_at = $4::timestamptz WHERE owner_id = $1 AND id = $2",
					[ownerId, chatId, createdAt, updatedAt],
				);
			}

			// ── Alice: spanning chat (old + 7d + 24h), exact 24h boundary chat, pre-7d chat, and jobs ──
			const chatA1 = await runAsOwner(STATS_ALICE, () => stores.chatStore.createChat("Alice Spanning"));
			const aliceSpanningTurns: TurnUsage[] = [
				{
					id: "t-a1-old",
					messageId: "m-a1-1",
					at: T_OLD_TURN,
					model: "openai:gpt-5",
					steps: [
						{ inputTokens: 1000, outputTokens: 300, cacheReadTokens: 200, cacheWriteTokens: 50, reasoningTokens: 80 },
						{ inputTokens: 200, outputTokens: 100, cacheReadTokens: undefined, cacheWriteTokens: undefined, reasoningTokens: undefined },
					],
				},
				{
					id: "t-a1-mid",
					messageId: "m-a1-2",
					at: T_MID_TURN,
					model: "openai:gpt-5",
					steps: [
						{ inputTokens: 500, outputTokens: 200, cacheReadTokens: 100, cacheWriteTokens: 40, reasoningTokens: 60 },
					],
				},
				{
					id: "t-a1-recent",
					messageId: "m-a1-3",
					at: T_RECENT_TURN,
					model: "openai:gpt-5",
					steps: [
						{ inputTokens: 120, outputTokens: 80, cacheReadTokens: 60, cacheWriteTokens: 20, reasoningTokens: 25 },
					],
				},
			];
			const aliceSpanningExtractions: ExtractionRunUsage[] = [
				{
					startedAt: 1001,
					at: T_OLD_EXTRACTION,
					durationMs: 400,
					stages: {
						extractor: {
							model: "openai:gpt-5",
							steps: [{ inputTokens: 400, outputTokens: 150, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 20 }],
						},
						auditor: {
							model: "openai:gpt-5",
							steps: [{ inputTokens: 100, outputTokens: 50, cacheReadTokens: 20, cacheWriteTokens: 0, reasoningTokens: 10 }],
						},
					},
				},
				{
					startedAt: 1002,
					at: T_MID_EXTRACTION,
					durationMs: 350,
					stages: {
						extractor: {
							model: "openai:gpt-5",
							steps: [{ inputTokens: 250, outputTokens: 90, cacheReadTokens: 45, cacheWriteTokens: 15, reasoningTokens: 18 }],
						},
						auditor: {
							model: "openai:gpt-5",
							steps: [{ inputTokens: 80, outputTokens: 30, cacheReadTokens: 15, cacheWriteTokens: 5, reasoningTokens: 7 }],
						},
					},
				},
				{
					startedAt: 1003,
					at: T_RECENT_EXTRACTION,
					durationMs: 250,
					stages: {
						extractor: {
							model: "openai:gpt-5",
							steps: [{ inputTokens: 90, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 5, reasoningTokens: 12 }],
						},
						auditor: {
							model: "openai:gpt-5",
							steps: [{ inputTokens: 60, outputTokens: 20, cacheReadTokens: 15, cacheWriteTokens: 3, reasoningTokens: 8 }],
						},
					},
				},
			];
			for (const turn of aliceSpanningTurns) {
				await runAsOwner(STATS_ALICE, () => stores.chatStore.appendTurnUsage(chatA1.id, turn));
			}
			for (const extraction of aliceSpanningExtractions) {
				await runAsOwner(STATS_ALICE, () => stores.chatStore.appendExtractionUsage(chatA1.id, extraction));
			}
			await setChatTimestamps(STATS_ALICE, chatA1.id, T_OLD_TURN, T_RECENT_TURN);

			const chatA2 = await runAsOwner(STATS_ALICE, () => stores.chatStore.createChat("Alice Exact 24h Boundary"));
			await runAsOwner(STATS_ALICE, () =>
				stores.chatStore.appendTurnUsage(chatA2.id, {
					id: "t-a2-before-24h",
					messageId: "m-a2-1",
					at: T_BEFORE_24H_BY_1MS,
					model: "openai:gpt-5",
					steps: [{ inputTokens: 700, outputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, reasoningTokens: 30 }],
				}),
			);
			await runAsOwner(STATS_ALICE, () =>
				stores.chatStore.appendTurnUsage(chatA2.id, {
					id: "t-a2-exact-24h",
					messageId: "m-a2-2",
					at: T_EXACT_24H_CUTOFF,
					model: "openai:gpt-5",
					steps: [{ inputTokens: 70, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5, reasoningTokens: 9 }],
				}),
			);
			await setChatTimestamps(STATS_ALICE, chatA2.id, T_BEFORE_24H_BY_1MS, T_EXACT_24H_CUTOFF);

			const chatA3 = await runAsOwner(STATS_ALICE, () => stores.chatStore.createChat("Alice Pre-7d"));
			await setChatTimestamps(STATS_ALICE, chatA3.id, T_ANCIENT_CHAT, T_BEFORE_7D_BY_1MS);

			const jobARecent = await runAsOwner(STATS_ALICE, () =>
				stores.jobStore.createJob({ kind: "research", chatId: chatA1.id, toolCallId: "tc-a-recent" }),
			);
			const jobARecentUsage: JobUsage = {
				model: "openai:gpt-5",
				inputTokens: 70,
				outputTokens: 35,
				cacheReadTokens: 15,
				cacheWriteTokens: 6,
				reasoningTokens: 10,
				steps: 2,
				calls: [
					{ inputTokens: 40, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 4, reasoningTokens: 6 },
					{ inputTokens: 30, outputTokens: 15, cacheReadTokens: 5, cacheWriteTokens: 2, reasoningTokens: 4 },
				],
			};
			await runAsOwner(STATS_ALICE, () =>
				stores.jobStore.updateJob(jobARecent.id, { status: "done", updatedAt: T_RECENT_JOB, usage: jobARecentUsage }),
			);

			const jobAOld = await runAsOwner(STATS_ALICE, () =>
				stores.jobStore.createJob({ kind: "visual", chatId: chatA1.id, toolCallId: "tc-a-old" }),
			);
			await runAsOwner(STATS_ALICE, () =>
				stores.jobStore.updateJob(jobAOld.id, {
					status: "done",
					updatedAt: T_OLD_JOB,
					usage: {
						model: "openai:gpt-5",
						inputTokens: 300,
						outputTokens: 150,
						cacheReadTokens: 25,
						cacheWriteTokens: 12,
						reasoningTokens: 40,
						steps: 1,
					},
				}),
			);

			// Job WITHOUT payload.usage at a newer timestamp: Postgres `WHERE payload ? 'usage'` must exclude it
			// so it neither adds tokens nor advances Alice's lastActiveAt beyond T_RECENT_JOB.
			const jobANoUsage = await runAsOwner(STATS_ALICE, () =>
				stores.jobStore.createJob({ kind: "demo", chatId: chatA1.id, toolCallId: "tc-a-nousage" }),
			);
			await runAsOwner(STATS_ALICE, () =>
				stores.jobStore.updateJob(jobANoUsage.id, { status: "done", updatedAt: T_RECENT_NO_USAGE_JOB }),
			);

			// ── Bob: 7d activity (ending 1ms before 24h cutoff) + ancient activity ──
			const chatB1 = await runAsOwner(STATS_BOB, () => stores.chatStore.createChat("Bob 7d Boundary"));
			await runAsOwner(STATS_BOB, () =>
				stores.chatStore.appendTurnUsage(chatB1.id, {
					id: "t-b1-7d",
					messageId: "m-b1-1",
					at: T_EXACT_7D_CUTOFF,
					model: "anthropic:claude-sonnet",
					steps: [{ inputTokens: 200, outputTokens: 90, cacheReadTokens: 30, cacheWriteTokens: 10, reasoningTokens: 15 }],
				}),
			);
			await setChatTimestamps(STATS_BOB, chatB1.id, T_EXACT_7D_CUTOFF, T_BEFORE_24H_BY_1MS);

			const jobB1 = await runAsOwner(STATS_BOB, () =>
				stores.jobStore.createJob({ kind: "research", chatId: chatB1.id, toolCallId: "tc-b-mid" }),
			);
			await runAsOwner(STATS_BOB, () =>
				stores.jobStore.updateJob(jobB1.id, {
					status: "done",
					updatedAt: T_MID_JOB,
					usage: {
						model: "anthropic:claude-sonnet",
						inputTokens: 160,
						outputTokens: 70,
						cacheReadTokens: 20,
						cacheWriteTokens: 5,
						reasoningTokens: 10,
						steps: 1,
					},
				}),
			);

			const chatB2 = await runAsOwner(STATS_BOB, () => stores.chatStore.createChat("Bob Ancient"));
			await runAsOwner(STATS_BOB, () =>
				stores.chatStore.appendTurnUsage(chatB2.id, {
					id: "t-b2-old",
					messageId: "m-b2-1",
					at: T_ANCIENT_CHAT,
					model: "anthropic:claude-sonnet",
					steps: [{ inputTokens: 600, outputTokens: 240, cacheReadTokens: 80, cacheWriteTokens: 20, reasoningTokens: 50 }],
				}),
			);
			await setChatTimestamps(STATS_BOB, chatB2.id, T_ANCIENT_CHAT, T_ANCIENT_CHAT);

			// ── Charlie: ancient-only activity (outside both 24h and 7d) ──
			const chatC1 = await runAsOwner(STATS_CHARLIE, () => stores.chatStore.createChat("Charlie Ancient"));
			await runAsOwner(STATS_CHARLIE, () =>
				stores.chatStore.appendTurnUsage(chatC1.id, {
					id: "t-c1-old",
					messageId: "m-c1-1",
					at: T_ANCIENT_CHAT,
					model: "openai:gpt-5",
					steps: [{ inputTokens: 110, outputTokens: 45, cacheReadTokens: 15, cacheWriteTokens: 5, reasoningTokens: 10 }],
				}),
			);
			await setChatTimestamps(STATS_CHARLIE, chatC1.id, T_ANCIENT_CHAT, T_ANCIENT_CHAT);

			const jobC1 = await runAsOwner(STATS_CHARLIE, () =>
				stores.jobStore.createJob({ kind: "pdf", chatId: chatC1.id, toolCallId: "tc-c-old" }),
			);
			await runAsOwner(STATS_CHARLIE, () =>
				stores.jobStore.updateJob(jobC1.id, {
					status: "done",
					updatedAt: T_ANCIENT_JOB,
					usage: {
						model: "openai:gpt-5",
						inputTokens: 50,
						outputTokens: 25,
						cacheReadTokens: 5,
						cacheWriteTokens: 2,
						reasoningTokens: 4,
						steps: 1,
					},
				}),
			);

			const [statsAll, stats7d, stats24h] = await Promise.all([
				getAdminStats("all", db, NOW_MS),
				getAdminStats("7d", db, NOW_MS),
				getAdminStats("24h", db, NOW_MS),
			]);

			const findUser = (snapshot: AdminStatsSnapshot, userId: string) => {
				const found = snapshot.users.find((u) => u.userId === userId);
				assert.ok(found, `expected user ${userId} in ${snapshot.range} snapshot`);
				return found;
			};

			// ── "all" range ──
			assert.equal(statsAll.available, true);
			assert.equal(statsAll.range, "all");
			assert.equal(statsAll.generatedAt, new Date(NOW_MS).toISOString());
			assertTotalsConsistent(statsAll);

			assert.deepEqual(findUser(statsAll, STATS_ALICE), {
				userId: STATS_ALICE,
				email: aliceEmail,
				sessions: 3,
				tokens: { input: 3940, output: 1375, cacheRead: 595, cacheWrite: 196, reasoning: 329, total: 6106 },
				lastActiveAt: T_RECENT_JOB,
			});
			assert.deepEqual(findUser(statsAll, STATS_BOB), {
				userId: STATS_BOB,
				email: bobEmail,
				sessions: 2,
				tokens: { input: 960, output: 400, cacheRead: 130, cacheWrite: 35, reasoning: 75, total: 1525 },
				lastActiveAt: T_BEFORE_24H_BY_1MS,
			});
			assert.deepEqual(findUser(statsAll, STATS_CHARLIE), {
				userId: STATS_CHARLIE,
				email: charlieEmail,
				sessions: 1,
				tokens: { input: 160, output: 70, cacheRead: 20, cacheWrite: 7, reasoning: 14, total: 257 },
				lastActiveAt: T_ANCIENT_JOB,
			});
			assert.deepEqual(findUser(statsAll, STATS_DAVE), {
				userId: STATS_DAVE,
				email: daveEmail,
				sessions: 0,
				tokens: emptyTokenBreakdown(),
				lastActiveAt: null,
			});

			// Verify ranking order among seeded users (tokens desc).
			const allOrder = statsAll.users
				.filter((u) => u.userId !== null && STATS_USER_IDS.includes(u.userId))
				.map((u) => u.userId);
			assert.deepEqual(allOrder, [STATS_ALICE, STATS_BOB, STATS_CHARLIE, STATS_DAVE]);

			// ── "7d" range ──
			assert.equal(stats7d.available, true);
			assert.equal(stats7d.range, "7d");
			assert.equal(stats7d.generatedAt, new Date(NOW_MS).toISOString());
			assertTotalsConsistent(stats7d);

			assert.deepEqual(findUser(stats7d, STATS_ALICE), {
				userId: STATS_ALICE,
				email: aliceEmail,
				sessions: 2,
				tokens: { input: 1940, output: 625, cacheRead: 320, cacheWrite: 124, reasoning: 179, total: 3009 },
				lastActiveAt: T_RECENT_JOB,
			});
			assert.deepEqual(findUser(stats7d, STATS_BOB), {
				userId: STATS_BOB,
				email: bobEmail,
				sessions: 1,
				tokens: { input: 360, output: 160, cacheRead: 50, cacheWrite: 15, reasoning: 25, total: 585 },
				lastActiveAt: T_BEFORE_24H_BY_1MS,
			});
			assert.deepEqual(findUser(stats7d, STATS_CHARLIE), {
				userId: STATS_CHARLIE,
				email: charlieEmail,
				sessions: 0,
				tokens: emptyTokenBreakdown(),
				lastActiveAt: null,
			});
			assert.deepEqual(findUser(stats7d, STATS_DAVE), {
				userId: STATS_DAVE,
				email: daveEmail,
				sessions: 0,
				tokens: emptyTokenBreakdown(),
				lastActiveAt: null,
			});

			// ── "24h" range ──
			assert.equal(stats24h.available, true);
			assert.equal(stats24h.range, "24h");
			assert.equal(stats24h.generatedAt, new Date(NOW_MS).toISOString());
			assertTotalsConsistent(stats24h);

			assert.deepEqual(findUser(stats24h, STATS_ALICE), {
				userId: STATS_ALICE,
				email: aliceEmail,
				sessions: 2,
				tokens: { input: 410, output: 205, cacheRead: 110, cacheWrite: 39, reasoning: 64, total: 764 },
				lastActiveAt: T_RECENT_JOB,
			});
			assert.deepEqual(findUser(stats24h, STATS_BOB), {
				userId: STATS_BOB,
				email: bobEmail,
				sessions: 0,
				tokens: emptyTokenBreakdown(),
				lastActiveAt: null,
			});
			assert.deepEqual(findUser(stats24h, STATS_CHARLIE), {
				userId: STATS_CHARLIE,
				email: charlieEmail,
				sessions: 0,
				tokens: emptyTokenBreakdown(),
				lastActiveAt: null,
			});
			assert.deepEqual(findUser(stats24h, STATS_DAVE), {
				userId: STATS_DAVE,
				email: daveEmail,
				sessions: 0,
				tokens: emptyTokenBreakdown(),
				lastActiveAt: null,
			});
		});
	});

	describe("batched graphStore.rewriteLedgers (unnest WITH ORDINALITY)", () => {
		it("preserves exact insertion seq order across all four ledgers and isolates owners cleanly", async () => {
			const { pool: db, stores } = requireDb();
			const ISO = "2026-12-01T00:00:00.000Z";

			const makeNode = (id: string, name: string, statement: string): GraphNode => ({
				id,
				name,
				statement,
				aliases: [`alias:${name}`],
				createdAt: ISO,
				provenance: [{ chatId: "chat_seed", messageId: `msg_${id}` }],
			});
			const makeChain = (id: string, premises: string[], conclusion: string): GraphChain => ({
				id,
				premises,
				conclusion,
				provenance: [{ chatId: "chat_seed", messageId: "" }],
				createdAt: ISO,
			});

			// Seed initial rows for both Owner A and Owner B in all four ledger tables.
			const initialNodeA = makeNode("n_stale_a", "Stale A", "Stale proposition A");
			const initialChainA = makeChain("arg_stale_a", ["n_stale_a"], "n_stale_a");
			const initialCheckpointA: SessionCheckpoint = { chatId: "chat_stale_a", foldedAt: ISO };
			const initialCoverageA: CoverageEntry = { chatId: "chat_stale_a", fp: "fp_stale_a", tokens: 10, foldedAt: ISO };

			const ownerBNodes: GraphNode[] = [
				makeNode("n_b_second", "Owner B Second", "Owner B proposition 1"),
				makeNode("n_b_first", "Owner B First", "Owner B proposition 2"),
			];
			const ownerBChains: GraphChain[] = [makeChain("arg_b_1", ["n_b_second"], "n_b_first")];
			const ownerBCheckpoints: SessionCheckpoint[] = [{ chatId: "chat_b_1", foldedAt: ISO }];
			const ownerBCoverage: CoverageEntry[] = [{ chatId: "chat_b_1", fp: "fp_b_1", tokens: 42, foldedAt: ISO }];

			await runAsOwner(GRAPH_OWNER_A, async () => {
				await stores.graphStore.appendNode(initialNodeA);
				await stores.graphStore.appendChain(initialChainA);
				await stores.graphStore.appendCheckpoint(initialCheckpointA);
				await stores.graphStore.appendCoverage(initialCoverageA);
			});
			await runAsOwner(GRAPH_OWNER_B, async () => {
				for (const node of ownerBNodes) await stores.graphStore.appendNode(node);
				for (const chain of ownerBChains) await stores.graphStore.appendChain(chain);
				for (const checkpoint of ownerBCheckpoints) await stores.graphStore.appendCheckpoint(checkpoint);
				for (const entry of ownerBCoverage) await stores.graphStore.appendCoverage(entry);
			});

			async function readSeqAndKeys(
				table: "graph_nodes" | "graph_chains" | "graph_checkpoints" | "graph_coverage",
				keyColumn: "id" | "chat_id",
				ownerId: string,
			): Promise<Array<{ seq: bigint; key: string }>> {
				const { rows } = await db.query<{ seq: string; key: string }>(
					`SELECT seq, ${keyColumn} AS key FROM ${table} WHERE owner_id = $1 ORDER BY seq ASC`,
					[ownerId],
				);
				return rows.map((row) => ({ seq: BigInt(row.seq), key: row.key }));
			}

			const preRewriteASeq = {
				nodes: (await readSeqAndKeys("graph_nodes", "id", GRAPH_OWNER_A))[0]!.seq,
				chains: (await readSeqAndKeys("graph_chains", "id", GRAPH_OWNER_A))[0]!.seq,
				checkpoints: (await readSeqAndKeys("graph_checkpoints", "chat_id", GRAPH_OWNER_A))[0]!.seq,
				coverage: (await readSeqAndKeys("graph_coverage", "chat_id", GRAPH_OWNER_A))[0]!.seq,
			};
			const preRewriteB = {
				nodes: await readSeqAndKeys("graph_nodes", "id", GRAPH_OWNER_B),
				chains: await readSeqAndKeys("graph_chains", "id", GRAPH_OWNER_B),
				checkpoints: await readSeqAndKeys("graph_checkpoints", "chat_id", GRAPH_OWNER_B),
				coverage: await readSeqAndKeys("graph_coverage", "chat_id", GRAPH_OWNER_B),
			};

			// Intentionally non-alphabetical multi-row replacement arrays (with duplicate IDs for link-appends).
			const nextNodesA: GraphNode[] = [
				makeNode("n_z", "Zeta", "Zeta first (unicode: α → β)"),
				makeNode("n_a", "Alpha", "Alpha definition"),
				makeNode("n_m", "Mu", "Mu proposition"),
				makeNode("n_a", "Alpha", "Alpha link-append phrasing"),
				makeNode("n_b", "Beta", "Beta last"),
			];
			const nextChainsA: GraphChain[] = [
				makeChain("arg_z", ["n_z"], "n_a"),
				makeChain("arg_b", ["n_a", "n_m"], "n_b"),
				makeChain("arg_y", ["n_m"], "n_z"),
				makeChain("arg_a", ["n_b"], "n_a"),
			];
			const nextCheckpointsA: SessionCheckpoint[] = [
				{ chatId: "chat_9", foldedAt: "2026-12-01T01:00:00.000Z" },
				{ chatId: "chat_1", foldedAt: "2026-12-01T02:00:00.000Z" },
				{ chatId: "chat_5", foldedAt: "2026-12-01T03:00:00.000Z" },
				{ chatId: "chat_2", foldedAt: "2026-12-01T04:00:00.000Z" },
			];
			const nextCoverageA: CoverageEntry[] = [
				{ chatId: "chat_9", fp: "fp_1", tokens: 100, foldedAt: ISO },
				{ chatId: "chat_1", fp: "fp_2", tokens: 50, foldedAt: ISO },
				{ chatId: "chat_9", fp: "fp_3", tokens: 75, foldedAt: ISO },
				{ chatId: "chat_3", fp: "fp_4", tokens: 25, foldedAt: ISO },
				{ chatId: "chat_2", fp: "fp_5", tokens: 60, foldedAt: ISO },
			];

			await runAsOwner(GRAPH_OWNER_A, () =>
				stores.graphStore.rewriteLedgers({
					nodes: nextNodesA,
					chains: nextChainsA,
					checkpoints: nextCheckpointsA,
					coverage: nextCoverageA,
				}),
			);

			// Verify store reads match exact insertion order and payloads.
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_A, () => stores.graphStore.readNodes()), nextNodesA);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_A, () => stores.graphStore.readChains()), nextChainsA);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_A, () => stores.graphStore.readCheckpoints()), nextCheckpointsA);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_A, () => stores.graphStore.readCoverage()), nextCoverageA);

			// Verify raw Postgres seq monotonicity, key-column order, and replacement past stale seq.
			const assertStrictSeqOrder = (
				rows: Array<{ seq: bigint; key: string }>,
				expectedKeys: string[],
				previousMaxSeq: bigint,
			) => {
				assert.deepEqual(rows.map((r) => r.key), expectedKeys);
				assert.ok(rows[0]!.seq > previousMaxSeq, "re-inserted rows must receive fresh seq values");
				for (let i = 1; i < rows.length; i += 1) {
					assert.ok(rows[i]!.seq > rows[i - 1]!.seq, "seq must strictly increase with WITH ORDINALITY order");
				}
			};

			const nodesRowsA = await readSeqAndKeys("graph_nodes", "id", GRAPH_OWNER_A);
			const chainsRowsA = await readSeqAndKeys("graph_chains", "id", GRAPH_OWNER_A);
			const checkpointsRowsA = await readSeqAndKeys("graph_checkpoints", "chat_id", GRAPH_OWNER_A);
			const coverageRowsA = await readSeqAndKeys("graph_coverage", "chat_id", GRAPH_OWNER_A);

			assertStrictSeqOrder(nodesRowsA, ["n_z", "n_a", "n_m", "n_a", "n_b"], preRewriteASeq.nodes);
			assertStrictSeqOrder(chainsRowsA, ["arg_z", "arg_b", "arg_y", "arg_a"], preRewriteASeq.chains);
			assertStrictSeqOrder(checkpointsRowsA, ["chat_9", "chat_1", "chat_5", "chat_2"], preRewriteASeq.checkpoints);
			assertStrictSeqOrder(coverageRowsA, ["chat_9", "chat_1", "chat_9", "chat_3", "chat_2"], preRewriteASeq.coverage);

			// Partial rewrite: undefined ledgers must remain completely untouched (even preserving seq),
			// while an empty array clears its ledger.
			const singleCoverage: CoverageEntry = { chatId: "chat_only", fp: "fp_only", tokens: 12, foldedAt: ISO };
			await runAsOwner(GRAPH_OWNER_A, () =>
				stores.graphStore.rewriteLedgers({
					chains: [],
					coverage: [singleCoverage],
				}),
			);

			assert.deepEqual(await readSeqAndKeys("graph_nodes", "id", GRAPH_OWNER_A), nodesRowsA);
			assert.deepEqual(await readSeqAndKeys("graph_checkpoints", "chat_id", GRAPH_OWNER_A), checkpointsRowsA);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_A, () => stores.graphStore.readChains()), []);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_A, () => stores.graphStore.readCoverage()), [singleCoverage]);

			// Owner B's ledgers and raw seq numbers must be completely untouched.
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_B, () => stores.graphStore.readNodes()), ownerBNodes);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_B, () => stores.graphStore.readChains()), ownerBChains);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_B, () => stores.graphStore.readCheckpoints()), ownerBCheckpoints);
			assert.deepEqual(await runAsOwner(GRAPH_OWNER_B, () => stores.graphStore.readCoverage()), ownerBCoverage);
			assert.deepEqual(await readSeqAndKeys("graph_nodes", "id", GRAPH_OWNER_B), preRewriteB.nodes);
			assert.deepEqual(await readSeqAndKeys("graph_chains", "id", GRAPH_OWNER_B), preRewriteB.chains);
			assert.deepEqual(await readSeqAndKeys("graph_checkpoints", "chat_id", GRAPH_OWNER_B), preRewriteB.checkpoints);
			assert.deepEqual(await readSeqAndKeys("graph_coverage", "chat_id", GRAPH_OWNER_B), preRewriteB.coverage);
		});
	});

	describe("multi-tenant isolation across Postgres stores", () => {
		it("keeps owner A's chats, user_settings, user_themes, and jobs completely invisible to owner B", async () => {
			const { stores } = requireDb();

			// ── chats ──
			const chatA = await runAsOwner(TENANT_A, () => stores.chatStore.createChat("Tenant A Secret Lesson"));
			const chatB = await runAsOwner(TENANT_B, () => stores.chatStore.createChat("Tenant B Practice", "practice"));
			const snapFixture = makeSnapshotFixture("tenant-a-snap", "image/png", 128, 16, 16);
			await runAsOwner(TENANT_A, () =>
				stores.chatStore.saveImageSnapshot(chatA.id, snapFixture.snapshotId, snapFixture.image),
			);

			assert.deepEqual((await runAsOwner(TENANT_A, () => stores.chatStore.listChats())).map((c) => c.id), [chatA.id]);
			assert.deepEqual((await runAsOwner(TENANT_B, () => stores.chatStore.listChats())).map((c) => c.id), [chatB.id]);
			assert.equal(await runAsOwner(TENANT_B, () => stores.chatStore.getChat(chatA.id)), null);
			assert.equal(await runAsOwner(TENANT_A, () => stores.chatStore.getChat(chatB.id)), null);
			assert.equal(await runAsOwner(TENANT_B, () => stores.chatStore.deleteChat(chatA.id)), false);
			await assert.rejects(
				async () => {
					await runAsOwner(TENANT_B, () => stores.chatStore.renameChat(chatA.id, "Hijacked"));
				},
				/Chat not found/,
			);
			assert.equal(
				await runAsOwner(TENANT_B, () => stores.chatStore.updateSideChats(chatA.id, () => [])),
				null,
			);
			const chatAAfterCrossAttempts = await runAsOwner(TENANT_A, () => stores.chatStore.getChat(chatA.id));
			assert.equal(chatAAfterCrossAttempts?.title, "Tenant A Secret Lesson");
			assert.equal(chatAAfterCrossAttempts?.imageSnapshots?.[snapFixture.snapshotId]?.data, snapFixture.image.data);

			// ── user_settings ──
			const settingsAInput = sanitizeUserSettings({ appearance: { theme: "catppuccin-mocha", background: "#111111" } });
			const settingsBInput = sanitizeUserSettings({ appearance: { theme: "gruvbox-dark", background: "#222222" } });
			assert.ok(settingsAInput && settingsBInput);

			await runAsOwner(TENANT_A, () => stores.settingsStore.writeSettings(settingsAInput));
			assert.equal(await runAsOwner(TENANT_B, () => stores.settingsStore.readSettings()), null);

			await runAsOwner(TENANT_B, () => stores.settingsStore.writeSettings(settingsBInput));
			assert.deepEqual(await runAsOwner(TENANT_A, () => stores.settingsStore.readSettings()), settingsAInput);
			assert.deepEqual(await runAsOwner(TENANT_B, () => stores.settingsStore.readSettings()), settingsBInput);

			// ── user_themes ──
			const themeAOnly = makeThemeFile("Ocean Midnight", "dark", "#0f172a");
			const themeAShared = makeThemeFile("Shared Custom", "dark", "#101010");
			const themeBShared = makeThemeFile("Shared Custom", "light", "#fafafa");
			const themeBOnly = makeThemeFile("Solar Paper", "light", "#fdf6e3");

			await runAsOwner(TENANT_A, async () => {
				await stores.themeStore.writeTheme("ocean-midnight", themeAOnly);
				await stores.themeStore.writeTheme("shared-custom", themeAShared);
			});

			assert.deepEqual(await runAsOwner(TENANT_B, () => stores.themeStore.listThemes()), []);
			assert.equal(await runAsOwner(TENANT_B, () => stores.themeStore.readTheme("ocean-midnight")), null);
			assert.equal(await runAsOwner(TENANT_B, () => stores.themeStore.readTheme("shared-custom")), null);

			await runAsOwner(TENANT_B, async () => {
				await stores.themeStore.writeTheme("shared-custom", themeBShared);
				await stores.themeStore.writeTheme("solar-paper", themeBOnly);
			});

			const themesA = await runAsOwner(TENANT_A, () => stores.themeStore.listThemes());
			const themesB = await runAsOwner(TENANT_B, () => stores.themeStore.listThemes());
			assert.deepEqual(themesA.map((t) => t.id), ["ocean-midnight", "shared-custom"]);
			assert.deepEqual(themesB.map((t) => t.id), ["shared-custom", "solar-paper"]);
			assert.equal((await runAsOwner(TENANT_A, () => stores.themeStore.readTheme("shared-custom")))?.colors.background, "#101010");
			assert.equal((await runAsOwner(TENANT_B, () => stores.themeStore.readTheme("shared-custom")))?.colors.background, "#fafafa");

			// Cross-tenant delete must never remove owner A's themes.
			await runAsOwner(TENANT_B, async () => {
				await stores.themeStore.deleteTheme("ocean-midnight");
				await stores.themeStore.deleteTheme("shared-custom");
			});
			assert.deepEqual(
				(await runAsOwner(TENANT_A, () => stores.themeStore.listThemes())).map((t) => t.id),
				["ocean-midnight", "shared-custom"],
			);
			assert.deepEqual(
				(await runAsOwner(TENANT_B, () => stores.themeStore.listThemes())).map((t) => t.id),
				["solar-paper"],
			);

			// ── jobs ──
			const jobA = await runAsOwner(TENANT_A, () =>
				stores.jobStore.createJob({ kind: "research", chatId: chatA.id, toolCallId: "tc_shared" }),
			);
			await runAsOwner(TENANT_A, () => stores.jobStore.updateJob(jobA.id, { status: "done", activity: "owner-a-complete" }));

			assert.equal(await runAsOwner(TENANT_B, () => stores.jobStore.getJob(jobA.id)), null);
			assert.deepEqual(await runAsOwner(TENANT_B, () => stores.jobStore.listJobs(chatA.id)), []);
			assert.equal(await runAsOwner(TENANT_B, () => stores.jobStore.findJobByToolCallId(chatA.id, "tc_shared")), null);
			assert.equal(await runAsOwner(TENANT_B, () => stores.jobStore.updateJob(jobA.id, { activity: "hijacked" })), null);
			assert.equal(await runAsOwner(TENANT_B, () => stores.jobStore.deleteJobsForChat(chatA.id)), 0);

			const jobB = await runAsOwner(TENANT_B, () =>
				stores.jobStore.createJob({ kind: "visual", chatId: chatB.id, toolCallId: "tc_shared" }),
			);
			const reloadedJobA = await runAsOwner(TENANT_A, () => stores.jobStore.getJob(jobA.id));
			assert.equal(reloadedJobA?.activity, "owner-a-complete");
			assert.deepEqual((await runAsOwner(TENANT_A, () => stores.jobStore.listJobs(chatA.id))).map((j) => j.id), [jobA.id]);
			assert.deepEqual((await runAsOwner(TENANT_B, () => stores.jobStore.listJobs(chatB.id))).map((j) => j.id), [jobB.id]);
		});
	});

	describe("concurrent saveImageSnapshot + parallel getChat hydration", () => {
		it("saves multiple inline snapshots concurrently and hydrates byte-identical payloads across parallel getChat reads", async () => {
			const { pool: db } = requireDb();
			const inlineChatStore = createPostgresChatStore(db);
			const chat = await runAsOwner(SNAPSHOT_OWNER_INLINE, () => inlineChatStore.createChat("Concurrent Inline Snapshots"));

			const fixtures = [
				makeSnapshotFixture(`inline-1-${runTag}`, "image/png", 256, 32, 32),
				makeSnapshotFixture(`inline-2-${runTag}`, "image/jpeg", 1024, 64, 48),
				makeSnapshotFixture(`inline-3-${runTag}`, "image/png", 4096, 128, 96),
				makeSnapshotFixture(`inline-4-${runTag}`, "image/jpeg", 8192, 256, 192),
				makeSnapshotFixture(`inline-5-${runTag}`, "image/png", 16384, 512, 384),
			];

			// Issue concurrent inserts for all 5 unique snapshots plus duplicate retries (ON CONFLICT DO NOTHING).
			await Promise.all([
				...fixtures.map((f) =>
					runAsOwner(SNAPSHOT_OWNER_INLINE, () => inlineChatStore.saveImageSnapshot(chat.id, f.snapshotId, f.image)),
				),
				runAsOwner(SNAPSHOT_OWNER_INLINE, () =>
					inlineChatStore.saveImageSnapshot(chat.id, fixtures[0]!.snapshotId, fixtures[0]!.image),
				),
				runAsOwner(SNAPSHOT_OWNER_INLINE, () =>
					inlineChatStore.saveImageSnapshot(chat.id, fixtures[4]!.snapshotId, fixtures[4]!.image),
				),
			]);

			const { rows } = await db.query<{ snapshot_id: string; data: string | null; blob_key: string | null }>(
				"SELECT snapshot_id, data, blob_key FROM chat_image_snapshots WHERE owner_id = $1 AND chat_id = $2",
				[SNAPSHOT_OWNER_INLINE, chat.id],
			);
			assert.equal(rows.length, fixtures.length);
			for (const row of rows) {
				assert.ok(row.data, "inline snapshot must store base64 data in Postgres");
				assert.equal(row.blob_key, null, "inline snapshot must leave blob_key NULL");
			}

			// Read back in parallel via multiple concurrent getChat calls.
			const reads = await Promise.all(
				Array.from({ length: 6 }, async () =>
					runAsOwner(SNAPSHOT_OWNER_INLINE, () => inlineChatStore.getChat(chat.id)),
				),
			);
			for (const loaded of reads) {
				const snapshots = loaded?.imageSnapshots;
				assert.ok(snapshots, "parallel getChat must hydrate all snapshots");
				assert.equal(Object.keys(snapshots).length, fixtures.length);
				for (const fixture of fixtures) {
					const hydrated: ImageSnapshot | undefined = snapshots[fixture.snapshotId];
					assert.ok(hydrated, `missing snapshot ${fixture.snapshotId}`);
					assert.equal(hydrated.mimeType, fixture.image.mimeType);
					assert.equal(hydrated.width, fixture.image.width);
					assert.equal(hydrated.height, fixture.image.height);
					assert.deepEqual(Buffer.from(hydrated.data, "base64"), fixture.rawBytes);
				}
			}

			// Another owner must never see this chat or its snapshots.
			assert.equal(await runAsOwner(SNAPSHOT_OWNER_OTHER, () => inlineChatStore.getChat(chat.id)), null);

			// Deleting the chat cascades to chat_image_snapshots.
			assert.equal(await runAsOwner(SNAPSHOT_OWNER_INLINE, () => inlineChatStore.deleteChat(chat.id)), true);
			const afterDelete = await db.query<{ snapshot_id: string }>(
				"SELECT snapshot_id FROM chat_image_snapshots WHERE owner_id = $1 AND chat_id = $2",
				[SNAPSHOT_OWNER_INLINE, chat.id],
			);
			assert.equal(afterDelete.rows.length, 0);
		});

		it(
			"offloads multiple snapshots concurrently to RustFS and rehydrates byte-identical payloads across parallel getChat reads",
			{ skip: !HAS_S3 },
			async () => {
				const { pool: db } = requireDb();
				assert.ok(s3BlobStore, "S3 blobStore must be initialized when S3 env vars are set");

				const offloadedChatStore = createPostgresChatStore(db, {
					blobStore: s3BlobStore,
					offloadSnapshots: true,
				});
				const chat = await runAsOwner(SNAPSHOT_OWNER_S3, () =>
					offloadedChatStore.createChat("Concurrent RustFS Snapshots"),
				);

				const fixtures = [
					makeSnapshotFixture(`rustfs-1-${runTag}`, "image/png", 512, 40, 30),
					makeSnapshotFixture(`rustfs-2-${runTag}`, "image/jpeg", 2048, 80, 60),
					makeSnapshotFixture(`rustfs-3-${runTag}`, "image/png", 6144, 160, 120),
					makeSnapshotFixture(`rustfs-4-${runTag}`, "image/jpeg", 12288, 320, 240),
					makeSnapshotFixture(`rustfs-5-${runTag}`, "image/png", 24576, 640, 480),
				];

				// Issue concurrent RustFS uploads + Postgres inserts, including duplicate retries.
				await Promise.all([
					...fixtures.map((f) =>
						runAsOwner(SNAPSHOT_OWNER_S3, () => offloadedChatStore.saveImageSnapshot(chat.id, f.snapshotId, f.image)),
					),
					runAsOwner(SNAPSHOT_OWNER_S3, () =>
						offloadedChatStore.saveImageSnapshot(chat.id, fixtures[1]!.snapshotId, fixtures[1]!.image),
					),
					runAsOwner(SNAPSHOT_OWNER_S3, () =>
						offloadedChatStore.saveImageSnapshot(chat.id, fixtures[3]!.snapshotId, fixtures[3]!.image),
					),
				]);

				const { rows } = await db.query<{ snapshot_id: string; data: string | null; blob_key: string | null }>(
					"SELECT snapshot_id, data, blob_key FROM chat_image_snapshots WHERE owner_id = $1 AND chat_id = $2",
					[SNAPSHOT_OWNER_S3, chat.id],
				);
				assert.equal(rows.length, fixtures.length);
				for (const row of rows) {
					assert.equal(row.data, null, "offloaded snapshot must not store inline base64 in Postgres");
					assert.ok(row.blob_key, "offloaded snapshot must record blob_key");
					createdBlobKeys.push(row.blob_key);
				}

				// Parallel getChat calls each concurrently fetch all 5 blobs from live RustFS.
				const reads = await Promise.all(
					Array.from({ length: 6 }, async () =>
						runAsOwner(SNAPSHOT_OWNER_S3, () => offloadedChatStore.getChat(chat.id)),
					),
				);
				for (const loaded of reads) {
					const snapshots = loaded?.imageSnapshots;
					assert.ok(snapshots, "parallel getChat must rehydrate all offloaded snapshots");
					assert.equal(Object.keys(snapshots).length, fixtures.length);
					for (const fixture of fixtures) {
						const hydrated: ImageSnapshot | undefined = snapshots[fixture.snapshotId];
						assert.ok(hydrated, `missing offloaded snapshot ${fixture.snapshotId}`);
						assert.equal(hydrated.mimeType, fixture.image.mimeType);
						assert.equal(hydrated.width, fixture.image.width);
						assert.equal(hydrated.height, fixture.image.height);
						assert.deepEqual(Buffer.from(hydrated.data, "base64"), fixture.rawBytes);
					}
				}

				// Another owner must never read this chat or its offloaded snapshots.
				assert.equal(await runAsOwner(SNAPSHOT_OWNER_OTHER, () => offloadedChatStore.getChat(chat.id)), null);
			},
		);
	});
});
