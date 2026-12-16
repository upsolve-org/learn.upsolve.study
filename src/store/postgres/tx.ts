/**
 * Shared PostgreSQL transaction helper for the domain stores.
 *
 * Guarantees:
 * - A failed ROLLBACK (e.g. broken or disconnected socket) can never mask the
 *   primary error thrown by BEGIN, fn(client), or COMMIT.
 * - The pooled PoolClient is always released in every path.
 * - If BEGIN or ROLLBACK fails, the client is released with an error flag so
 *   pg-pool destroys the broken/dirty connection instead of returning an
 *   aborted transaction or dead socket to the idle pool.
 */

import type { Pool, PoolClient } from "pg";

export async function withTx<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	let inTransaction = false;
	let destroyClient: Error | boolean = false;
	try {
		await client.query("BEGIN");
		inTransaction = true;
		const result = await fn(client);
		await client.query("COMMIT");
		inTransaction = false;
		return result;
	} catch (error) {
		if (inTransaction) {
			try {
				await client.query("ROLLBACK");
			} catch (rollbackError) {
				destroyClient = rollbackError instanceof Error ? rollbackError : true;
			}
		} else {
			destroyClient = error instanceof Error ? error : true;
		}
		throw error;
	} finally {
		if (destroyClient) client.release(destroyClient);
		else client.release();
	}
}
