import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { Pool, PoolClient } from "pg";
import { rangeCutoffMs, type AdminStatsRange } from "../src/core/admin-stats.ts";
import type { BlobStore } from "../src/core/ports.ts";
import { getAdminStats } from "../src/server/admin-stats.ts";
import { runMigrations } from "../src/server/db.ts";
import { createPostgresChatStore } from "../src/store/postgres/chats.ts";
import { createPostgresStores } from "../src/store/postgres/index.ts";
import { withTx } from "../src/store/postgres/tx.ts";

interface QueryCall {
	sql: string;
	params: unknown[] | undefined;
}

interface QueryReply {
	rows: unknown[];
	rowCount?: number;
}

interface MockClientRecord {
	calls: QueryCall[];
	releases: Array<Error | boolean | undefined>;
}

function makeMockPool(
	responder: (call: QueryCall) => QueryReply | Promise<QueryReply>,
) {
	const poolCalls: QueryCall[] = [];
	const clients: MockClientRecord[] = [];
	const pool = {
		poolCalls,
		clients,
		async query(sql: string, params?: unknown[]) {
			const call: QueryCall = { sql, params };
			poolCalls.push(call);
			return responder(call);
		},
		async connect() {
			const record: MockClientRecord = { calls: [], releases: [] };
			clients.push(record);
			const client = {
				async query(sql: string, params?: unknown[]) {
					const call: QueryCall = { sql, params };
					record.calls.push(call);
					return responder(call);
				},
				release(err?: Error | boolean) {
					record.releases.push(err);
				},
			};
			return client as unknown as PoolClient;
		},
	};
	return pool as unknown as Pool & {
		poolCalls: QueryCall[];
		clients: MockClientRecord[];
	};
}

describe("getAdminStats SQL date filtering", () => {
	const NOW = Date.parse("2026-11-26T12:34:56.789Z");

	it('runs unfiltered chats and jobs queries when range is "all"', async () => {
		const pool = makeMockPool(({ sql }) => {
			if (sql.includes('FROM "user"')) {
				return { rows: [{ id: "u-1", email: "alice@example.com" }] };
			}
			return { rows: [] };
		});

		const snapshot = await getAdminStats("all", pool, NOW);
		assert.equal(snapshot.available, true);
		assert.equal(snapshot.range, "all");
		assert.equal(snapshot.generatedAt, new Date(NOW).toISOString());

		const chatsQuery = pool.poolCalls.find((c) => c.sql.includes("FROM chats"));
		const jobsQuery = pool.poolCalls.find((c) => c.sql.includes("FROM jobs"));
		assert.ok(chatsQuery, "queries chats table");
		assert.ok(jobsQuery, "queries jobs table");

		assert.equal(
			chatsQuery.sql,
			"SELECT owner_id, created_at, updated_at, record->'turns' AS turns, record->'extractions' AS extractions FROM chats",
		);
		assert.equal(chatsQuery.params, undefined);

		assert.equal(
			jobsQuery.sql,
			"SELECT owner_id, updated_at, payload->'usage' AS usage FROM jobs WHERE payload ? 'usage'",
		);
		assert.equal(jobsQuery.params, undefined);
	});

	for (const range of ["24h", "7d", "30d"] as const satisfies readonly AdminStatsRange[]) {
		it(`pushes parameterized WHERE >= $1 cutoffs for range "${range}" matching nowMs to the millisecond`, async () => {
			const expectedCutoffMs = rangeCutoffMs(range, NOW);
			assert.notEqual(expectedCutoffMs, null);
			const expectedCutoffIso = new Date(expectedCutoffMs!).toISOString();
			const oneMsBeforeIso = new Date(expectedCutoffMs! - 1).toISOString();

			const pool = makeMockPool(({ sql }) => {
				if (sql.includes('FROM "user"')) {
					return { rows: [{ id: "u-1", email: "alice@example.com" }] };
				}
				if (sql.includes("FROM chats")) {
					return {
						rows: [
							{
								owner_id: "u-1",
								created_at: oneMsBeforeIso,
								updated_at: expectedCutoffIso,
								turns: [
									{
										id: "t-before",
										messageId: "m1",
										at: oneMsBeforeIso,
										model: "m",
										steps: [{ inputTokens: 900, outputTokens: 100 }],
									},
									{
										id: "t-exact",
										messageId: "m2",
										at: expectedCutoffIso,
										model: "m",
										steps: [{ inputTokens: 70, outputTokens: 30 }],
									},
								],
								extractions: null,
							},
						],
					};
				}
				if (sql.includes("FROM jobs")) {
					return {
						rows: [
							{
								owner_id: "u-1",
								updated_at: expectedCutoffIso,
								usage: { model: "m", inputTokens: 20, outputTokens: 5, steps: 1 },
							},
						],
					};
				}
				return { rows: [] };
			});

			const snapshot = await getAdminStats(range, pool, NOW);

			const chatsQuery = pool.poolCalls.find((c) => c.sql.includes("FROM chats"));
			const jobsQuery = pool.poolCalls.find((c) => c.sql.includes("FROM jobs"));
			assert.ok(chatsQuery);
			assert.ok(jobsQuery);

			assert.equal(
				chatsQuery.sql,
				"SELECT owner_id, created_at, updated_at, record->'turns' AS turns, record->'extractions' AS extractions FROM chats WHERE updated_at >= $1 OR created_at >= $1",
			);
			assert.deepEqual(chatsQuery.params, [expectedCutoffIso]);

			assert.equal(
				jobsQuery.sql,
				"SELECT owner_id, updated_at, payload->'usage' AS usage FROM jobs WHERE payload ? 'usage' AND updated_at >= $1",
			);
			assert.deepEqual(jobsQuery.params, [expectedCutoffIso]);

			// Exact millisecond boundary parity between SQL cutoff and buildAdminStats fold:
			// t-exact (at cutoffMs) + job (at cutoffMs) count; t-before (at cutoffMs - 1) is excluded.
			assert.equal(snapshot.generatedAt, new Date(NOW).toISOString());
			assert.equal(snapshot.totals.sessions, 1);
			assert.equal(snapshot.totals.tokens.total, 125);
		});
	}
});

describe("withTx transaction rollback and client release hardening", () => {
	it("never lets a failed ROLLBACK mask the primary error and evicts the broken client", async () => {
		const primaryError = new Error("serialization failure");
		const rollbackError = new Error("socket closed during ROLLBACK");

		const pool = makeMockPool(({ sql }) => {
			if (sql === "ROLLBACK") throw rollbackError;
			return { rows: [] };
		});

		await assert.rejects(
			() =>
				withTx(pool, async () => {
					throw primaryError;
				}),
			(err) => err === primaryError,
		);

		assert.equal(pool.clients.length, 1);
		const client = pool.clients[0]!;
		assert.deepEqual(
			client.calls.map((c) => c.sql),
			["BEGIN", "ROLLBACK"],
		);
		assert.equal(client.releases.length, 1, "pooled client is released exactly once");
		assert.equal(client.releases[0], rollbackError, "broken client is released with rollback error");
	});

	it("returns a clean client to the pool when ROLLBACK succeeds", async () => {
		const primaryError = new Error("domain failure");
		const pool = makeMockPool(() => ({ rows: [] }));

		await assert.rejects(
			() =>
				withTx(pool, async () => {
					throw primaryError;
				}),
			(err) => err === primaryError,
		);

		const client = pool.clients[0]!;
		assert.deepEqual(
			client.calls.map((c) => c.sql),
			["BEGIN", "ROLLBACK"],
		);
		assert.equal(client.releases.length, 1);
		assert.equal(client.releases[0], undefined);
	});

	it("skips ROLLBACK and evicts client when BEGIN itself fails", async () => {
		const beginError = new Error("connection terminated on BEGIN");
		const pool = makeMockPool(({ sql }) => {
			if (sql === "BEGIN") throw beginError;
			return { rows: [] };
		});

		await assert.rejects(
			() => withTx(pool, async () => "never"),
			(err) => err === beginError,
		);

		const client = pool.clients[0]!;
		assert.deepEqual(
			client.calls.map((c) => c.sql),
			["BEGIN"],
		);
		assert.equal(client.releases.length, 1);
		assert.equal(client.releases[0], beginError);
	});

	it("preserves COMMIT error when subsequent ROLLBACK also fails", async () => {
		const commitError = new Error("connection lost on COMMIT");
		const rollbackError = new Error("socket dead on ROLLBACK");
		const pool = makeMockPool(({ sql }) => {
			if (sql === "COMMIT") throw commitError;
			if (sql === "ROLLBACK") throw rollbackError;
			return { rows: [] };
		});

		await assert.rejects(
			() => withTx(pool, async () => "ok"),
			(err) => err === commitError,
		);

		const client = pool.clients[0]!;
		assert.deepEqual(
			client.calls.map((c) => c.sql),
			["BEGIN", "COMMIT", "ROLLBACK"],
		);
		assert.equal(client.releases.length, 1);
		assert.equal(client.releases[0], rollbackError);
	});

	it("preserves primary errors across chatStore, graphStore, and jobStore when ROLLBACK fails", async () => {
		const writeError = new Error("deadlock detected");
		const rollbackError = new Error("client disconnected");
		const makeFailingPool = () =>
			makeMockPool(({ sql }) => {
				if (sql === "ROLLBACK") throw rollbackError;
				if (sql.includes("FOR UPDATE") || sql.startsWith("DELETE FROM graph_nodes")) {
					throw writeError;
				}
				return { rows: [] };
			});

		const chatPool = makeFailingPool();
		await assert.rejects(
			async () => { await createPostgresStores(chatPool).chatStore.saveMessages("c1", []); },
			(err: unknown) => err === writeError,
		);
		assert.equal(chatPool.clients[0]!.releases.length, 1);
		assert.equal(chatPool.clients[0]!.releases[0], rollbackError);

		const graphPool = makeFailingPool();
		await assert.rejects(
			async () => { await createPostgresStores(graphPool).graphStore.rewriteLedgers({ nodes: [] }); },
			(err: unknown) => err === writeError,
		);
		assert.equal(graphPool.clients[0]!.releases.length, 1);
		assert.equal(graphPool.clients[0]!.releases[0], rollbackError);

		const jobPool = makeFailingPool();
		await assert.rejects(
			async () => { await createPostgresStores(jobPool).jobStore.updateJob("j1", { activity: "working" }); },
			(err: unknown) => err === writeError,
		);
		assert.equal(jobPool.clients[0]!.releases.length, 1);
		assert.equal(jobPool.clients[0]!.releases[0], rollbackError);
	});
});

describe("runMigrations rollback and advisory unlock safety", () => {
	function withTempMigrationDir(fn: (dir: string) => Promise<void>) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-mig-hardening-"));
		fs.writeFileSync(path.join(dir, "001_test.sql"), "CREATE TABLE test_t (id INT);");
		return fn(dir).finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
	}

	it("preserves the migration error when both ROLLBACK and pg_advisory_unlock fail on disconnect", async () => {
		await withTempMigrationDir(async (dir) => {
			const migrationError = new Error("syntax error in migration");
			const rollbackError = new Error("connection dropped on ROLLBACK");
			const unlockError = new Error("connection dropped on unlock");

			const pool = makeMockPool(({ sql }) => {
				if (sql === "CREATE TABLE test_t (id INT);") throw migrationError;
				if (sql === "ROLLBACK") throw rollbackError;
				if (sql.includes("pg_advisory_unlock")) throw unlockError;
				return { rows: [] };
			});

			await assert.rejects(
				() => runMigrations(pool, dir),
				(err) => err === migrationError,
			);

			const client = pool.clients[0]!;
			assert.equal(client.releases.length, 1, "client is always released");
			assert.equal(client.releases[0], rollbackError, "client is destroyed on rollback/unlock failure");
		});
	});

	it("preserves the migration error when ROLLBACK succeeds but pg_advisory_unlock disconnects", async () => {
		await withTempMigrationDir(async (dir) => {
			const migrationError = new Error("constraint violation");
			const unlockError = new Error("disconnect during unlock");

			const pool = makeMockPool(({ sql }) => {
				if (sql === "CREATE TABLE test_t (id INT);") throw migrationError;
				if (sql.includes("pg_advisory_unlock")) throw unlockError;
				return { rows: [] };
			});

			await assert.rejects(
				() => runMigrations(pool, dir),
				(err) => err === migrationError,
			);

			const client = pool.clients[0]!;
			assert.equal(client.releases.length, 1);
			assert.equal(client.releases[0], unlockError);
		});
	});

	it("handles a disconnect during pg_advisory_unlock after committed migrations by destroying the client", async () => {
		await withTempMigrationDir(async (dir) => {
			const unlockError = new Error("socket closed after commit");
			const pool = makeMockPool(({ sql }) => {
				if (sql.includes("pg_advisory_unlock")) throw unlockError;
				return { rows: [] };
			});

			const ran = await runMigrations(pool, dir);
			assert.deepEqual(ran, ["001_test.sql"]);

			const client = pool.clients[0]!;
			assert.equal(client.releases.length, 1);
			assert.equal(client.releases[0], unlockError);
		});
	});

	it("does not attempt pg_advisory_unlock if acquiring pg_advisory_lock fails", async () => {
		await withTempMigrationDir(async (dir) => {
			const lockError = new Error("lock timeout");
			const pool = makeMockPool(({ sql }) => {
				if (sql.includes("pg_advisory_lock")) throw lockError;
				return { rows: [] };
			});

			await assert.rejects(
				() => runMigrations(pool, dir),
				(err) => err === lockError,
			);

			const client = pool.clients[0]!;
			assert.equal(
				client.calls.some((c) => c.sql.includes("pg_advisory_unlock")),
				false,
			);
			assert.equal(client.releases.length, 1);
			assert.equal(client.releases[0], lockError);
		});
	});
});

describe("Postgres store query optimizations", () => {
	const ISO = "2026-01-01T00:00:00.000Z";

	it("rewriteLedgers batches inserts with unnest, skips undefined ledgers, and locks tables in canonical order", async () => {
		const pool = makeMockPool(() => ({ rows: [] }));
		await createPostgresStores(pool).graphStore.rewriteLedgers({
			coverage: [
				{ chatId: "c1", fp: "fp1", tokens: 12, foldedAt: ISO },
				{ chatId: "c2", fp: "fp2", tokens: 24, foldedAt: ISO },
			],
			nodes: undefined,
			chains: [],
			checkpoints: [{ chatId: "c1", foldedAt: ISO }],
		});

		const calls = pool.clients[0]!.calls;
		const sqls = calls.map((c) => c.sql);

		// nodes was explicitly undefined -> must NEVER touch graph_nodes.
		assert.equal(sqls.some((s) => s.includes("graph_nodes")), false);

		// Canonical order: chains -> checkpoints -> coverage (regardless of input property order).
		const deleteIndices = [
			sqls.findIndex((s) => s === "DELETE FROM graph_chains WHERE owner_id = $1"),
			sqls.findIndex((s) => s === "DELETE FROM graph_checkpoints WHERE owner_id = $1"),
			sqls.findIndex((s) => s === "DELETE FROM graph_coverage WHERE owner_id = $1"),
		];
		assert.ok(deleteIndices[0]! > 0 && deleteIndices[0]! < deleteIndices[1]! && deleteIndices[1]! < deleteIndices[2]!);

		// Empty chains array emits DELETE only, no INSERT.
		assert.equal(sqls.some((s) => s.startsWith("INSERT INTO graph_chains")), false);

		// Multi-row coverage uses a single batched unnest INSERT preserving exact order.
		const coverageInserts = calls.filter((c) => c.sql.startsWith("INSERT INTO graph_coverage"));
		assert.equal(coverageInserts.length, 1);
		assert.match(coverageInserts[0]!.sql, /unnest\(\$2::text\[\], \$3::jsonb\[\]\) WITH ORDINALITY/);
		const coverageParams = coverageInserts[0]!.params;
		assert.ok(coverageParams);
		assert.deepEqual(coverageParams[1], ["c1", "c2"]);
		assert.equal((coverageParams[2] as string[]).length, 2);
	});

	it("getChat fetches offloaded image snapshots concurrently instead of sequentially", async () => {
		let inFlight = 0;
		let maxInFlight = 0;
		const blobStore: BlobStore = {
			async put() {},
			async head() { return null; },
			async delete() {},
			async get(key) {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 15));
				inFlight -= 1;
				return {
					body: new TextEncoder().encode(`bytes:${key}`),
					contentType: "image/png",
					contentLength: 10,
				};
			},
		};

		const pool = makeMockPool(({ sql }) => {
			if (sql.includes("FROM chats WHERE")) {
				return {
					rows: [{
						id: "chat_1",
						title: "T",
						kind: "teach",
						created_at: ISO,
						updated_at: ISO,
						version: 2,
						message_count: 0,
						phase: "probe",
						pending_question: false,
						pending_problem: false,
						record: { id: "chat_1", title: "T", createdAt: ISO, updatedAt: ISO, messages: [], version: 2 },
					}],
				};
			}
			if (sql.includes("FROM chat_image_snapshots")) {
				return {
					rows: [
						{ snapshot_id: "s1", mime_type: "image/png", data: null, blob_key: "o/images/1.png", width: 10, height: 10 },
						{ snapshot_id: "s2", mime_type: "image/png", data: null, blob_key: "o/images/2.png", width: 10, height: 10 },
						{ snapshot_id: "s3", mime_type: "image/png", data: null, blob_key: "o/images/3.png", width: 10, height: 10 },
					],
				};
			}
			return { rows: [] };
		});

		const chat = await createPostgresChatStore(pool, { blobStore }).getChat("chat_1");
		assert.ok(chat?.imageSnapshots);
		assert.deepEqual(Object.keys(chat.imageSnapshots).sort(), ["s1", "s2", "s3"]);
		assert.equal(maxInFlight, 3, "all three offloaded blobs should be fetched concurrently");
	});

	it("saveImageSnapshot locks only version without selecting full chat record JSONB", async () => {
		const bytes = Buffer.from("snapshot-bytes");
		const snapshotId = createHash("sha256").update(bytes).digest("hex");
		const pool = makeMockPool(({ sql }) => {
			if (sql.includes("FOR UPDATE")) return { rows: [{ version: 2 }] };
			return { rows: [] };
		});

		await createPostgresChatStore(pool).saveImageSnapshot("chat_1", snapshotId, {
			mimeType: "image/png",
			data: bytes.toString("base64"),
			width: 1,
			height: 1,
		});

		const lockQuery = pool.clients[0]!.calls.find((c) => c.sql.includes("FOR UPDATE"));
		assert.ok(lockQuery);
		assert.doesNotMatch(lockQuery.sql, /\brecord\b/i);
	});
});
