/**
 * PostgreSQL LISTEN/NOTIFY bridge for the core event bus (PR 5).
 *
 * The web process and the standalone worker are separate Node processes, so
 * an in-process event bus cannot see the other's emits. This module extends
 * the browser-safe core bus: local emit() -> NOTIFY lh_events; inbound
 * NOTIFY from a DIFFERENT instance -> deliverRemoteEvent() into local SSE
 * subscribers, filtered by the owner captured on the notification.
 *
 * Two independent loop stops:
 *   1. every envelope carries a per-process `origin`; notifications whose
 *      origin is ours are ignored;
 *   2. deliverRemoteEvent() never calls the bridge publisher.
 *
 * NOTIFY is best-effort by design. An oversized payload or a dropped
 * connection is logged and discarded — it NEVER throws into the store write
 * that fired the event. SSE consumers already refetch authoritative state.
 */

import { randomUUID } from "node:crypto";
import { Client, type Notification } from "pg";
import { deliverRemoteEvent, registerEventBridge, type EventEnvelope, type ServerEventType } from "../core/events.ts";
import { hasDatabaseUrl } from "./db.ts";

const CHANNEL = "lh_events";
/** Worker → web: "a sub-agent job of this chat has a pending delivery". */
const JOB_DELIVERY_CHANNEL = "lh_job_delivery";
/** PostgreSQL caps a NOTIFY payload at 8000 bytes including overhead. */
const MAX_PAYLOAD_BYTES = 7500;
const RECONNECT_MS = 2_000;
const MAX_RECONNECT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 5_000;
const KEEPALIVE_INITIAL_DELAY_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 5_000;

export interface PgEventClient {
	connect(): Promise<unknown>;
	query(text: string, values?: unknown[]): Promise<unknown>;
	end(): Promise<unknown>;
	on(event: "notification", listener: (msg: Notification) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	on(event: "end", listener: () => void): unknown;
	removeListener?(event: "notification", listener: (msg: Notification) => void): unknown;
	removeListener?(event: "error", listener: (error: Error) => void): unknown;
	removeListener?(event: "end", listener: () => void): unknown;
}

export interface PgEventsOptions {
	/** Injectable client factory (tests). Defaults to pg.Client with TCP keepalive + connect timeout. */
	createClient?: (connectionString: string) => PgEventClient;
	/** Initial reconnect backoff delay in ms (defaults to 2_000). */
	reconnectMs?: number;
	/** Maximum capped reconnect backoff delay in ms (defaults to 30_000). */
	maxReconnectMs?: number;
	/** Periodic SELECT 1 liveness probe interval in ms (defaults to 30_000; 0 disables). */
	heartbeatMs?: number;
	/** Max ms to wait for a liveness probe before treating the socket as dead (defaults to 5_000). */
	heartbeatTimeoutMs?: number;
}

interface BridgeState {
	instanceId: string;
	/** Active, connected + LISTENing client; cleared immediately on error/end/timeout/stop. */
	client?: PgEventClient;
	/** Client currently executing connect()/LISTEN, tracked so stop() and error events can clean it up. */
	connectingClient?: PgEventClient;
	detachClient?: () => void;
	detachConnecting?: () => void;
	url: string;
	createClient: (connectionString: string) => PgEventClient;
	reconnectMs: number;
	maxReconnectMs: number;
	heartbeatMs: number;
	heartbeatTimeoutMs: number;
	reconnectAttempts: number;
	unregister: () => void;
	reconnectTimer?: ReturnType<typeof setTimeout>;
	heartbeatTimer?: ReturnType<typeof setTimeout>;
	connecting: boolean;
	stopped: boolean;
}

interface PgEventsGlobal {
	__lhPgEventsBridge?: BridgeState;
	__lhJobDeliveryHandler?: JobDeliveryHandler;
}

export interface JobDeliveryNotice {
	/** Absent for unscoped (desktop/plain-dev) work. */
	owner?: string;
	chatId: string;
}
export type JobDeliveryHandler = (notice: JobDeliveryNotice) => void;

const silentErrorHandler = () => {
	// Retired pg.Client instances can still emit late socket errors during/after end().
};

function defaultCreateClient(connectionString: string): PgEventClient {
	return new Client({
		connectionString,
		connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
		keepAlive: true,
		keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
	});
}

function detachClientListeners(
	client: PgEventClient,
	onNotif: (msg: Notification) => void,
	onErr: (error: Error) => void,
	onEnd: () => void,
): void {
	// Keep a silent error sink attached BEFORE removing the active handler so a
	// late error event during/after end() can never crash the process.
	client.on("error", silentErrorHandler);
	client.removeListener?.("notification", onNotif);
	client.removeListener?.("end", onEnd);
	client.removeListener?.("error", onErr);
}

function retireClient(client: PgEventClient, detach?: () => void): void {
	detach?.();
	try {
		void client.end().catch(() => undefined);
	} catch {
		// Ignore synchronous end() errors on an already-broken client.
	}
}

function clearHeartbeat(bridge: BridgeState): void {
	if (bridge.heartbeatTimer) {
		clearTimeout(bridge.heartbeatTimer);
		bridge.heartbeatTimer = undefined;
	}
}

/** Web process: react to the worker's finished-job announcements. The
 *  handler survives bridge restarts; pass undefined to remove it. */
export function setJobDeliveryHandler(handler: JobDeliveryHandler | undefined): void {
	(globalThis as typeof globalThis & PgEventsGlobal).__lhJobDeliveryHandler = handler;
}

function onJobDeliveryNotification(bridge: BridgeState, payload: string): void {
	let notice: { origin?: unknown; owner?: unknown; chatId?: unknown };
	try {
		notice = JSON.parse(payload) as typeof notice;
	} catch {
		return;
	}
	if (!notice || notice.origin === bridge.instanceId || typeof notice.chatId !== "string") return;
	const handler = (globalThis as typeof globalThis & PgEventsGlobal).__lhJobDeliveryHandler;
	if (!handler) return; // e.g. the worker itself: it never delivers
	try {
		handler({ chatId: notice.chatId, ...(typeof notice.owner === "string" ? { owner: notice.owner } : {}) });
	} catch (error) {
		console.warn("[pg-events] job delivery handler failed:", error);
	}
}

/**
 * Worker process: announce that `chatId` has a pending job delivery. Best
 * effort — false when there is no listener connection; the delivery is
 * already durable on the job record and the web sweep restores it.
 */
export async function publishJobDelivery(notice: JobDeliveryNotice): Promise<boolean> {
	const bridge = (globalThis as typeof globalThis & PgEventsGlobal).__lhPgEventsBridge;
	const client = bridge && !bridge.stopped ? bridge.client : undefined;
	if (!bridge || !client) return false;
	const payload = JSON.stringify({ origin: bridge.instanceId, owner: notice.owner, chatId: notice.chatId });
	const bytes = Buffer.byteLength(payload, "utf8");
	if (bytes > MAX_PAYLOAD_BYTES) {
		console.warn(`[pg-events] dropped oversized ${bytes}-byte job delivery notification (limit ${MAX_PAYLOAD_BYTES})`);
		return false;
	}
	try {
		await client.query("SELECT pg_notify($1, $2)", [JOB_DELIVERY_CHANNEL, payload]);
		return true;
	} catch (error) {
		console.warn("[pg-events] job delivery NOTIFY failed:", error);
		return false;
	}
}

function onNotification(bridge: BridgeState, client: PgEventClient, msg: Notification): void {
	if (bridge.stopped || bridge.client !== client || !msg) return;
	if (msg.channel === JOB_DELIVERY_CHANNEL && msg.payload) {
		onJobDeliveryNotification(bridge, msg.payload);
		return;
	}
	if (msg.channel !== CHANNEL || !msg.payload) return;
	let envelope: { origin?: unknown; type?: unknown; payload?: unknown; owner?: unknown };
	try {
		envelope = JSON.parse(msg.payload) as typeof envelope;
	} catch {
		return; // malformed notification — nothing to deliver
	}
	if (!envelope || envelope.origin === bridge.instanceId) return; // loop stop #1
	const type = envelope.type;
	if (typeof type !== "string") return;
	try {
		deliverRemoteEvent(
			type as ServerEventType,
			envelope.payload,
			typeof envelope.owner === "string" ? envelope.owner : undefined,
		);
	} catch (error) {
		console.warn("[pg-events] remote event delivery failed:", error);
	}
}

function scheduleReconnect(bridge: BridgeState): void {
	if (bridge.stopped || bridge.reconnectTimer || bridge.connecting) return;
	const delayMs = Math.min(
		bridge.reconnectMs * 2 ** Math.min(bridge.reconnectAttempts, 10),
		bridge.maxReconnectMs,
	);
	bridge.reconnectAttempts++;
	bridge.reconnectTimer = setTimeout(() => {
		bridge.reconnectTimer = undefined;
		void connect(bridge);
	}, delayMs);
	bridge.reconnectTimer.unref?.();
}

function scheduleHeartbeat(bridge: BridgeState, client: PgEventClient): void {
	if (bridge.stopped || bridge.client !== client || bridge.heartbeatMs <= 0) return;
	clearHeartbeat(bridge);
	bridge.heartbeatTimer = setTimeout(() => {
		bridge.heartbeatTimer = undefined;
		void runHeartbeat(bridge, client);
	}, bridge.heartbeatMs);
	bridge.heartbeatTimer.unref?.();
}

async function runHeartbeat(bridge: BridgeState, client: PgEventClient): Promise<void> {
	if (bridge.stopped || bridge.client !== client) return;
	let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			client.query("SELECT 1"),
			new Promise<never>((_, reject) => {
				timeoutHandle = setTimeout(() => {
					reject(new Error(`LISTEN heartbeat timed out after ${bridge.heartbeatTimeoutMs}ms`));
				}, bridge.heartbeatTimeoutMs);
				timeoutHandle.unref?.();
			}),
		]);
		if (!bridge.stopped && bridge.client === client) {
			scheduleHeartbeat(bridge, client);
		}
	} catch (error) {
		if (bridge.stopped || bridge.client !== client) return;
		console.warn("[pg-events] listener heartbeat failed; reconnecting:", error);
		clearHeartbeat(bridge);
		const detach = bridge.detachClient;
		bridge.client = undefined;
		bridge.detachClient = undefined;
		retireClient(client, detach);
		scheduleReconnect(bridge);
	} finally {
		if (timeoutHandle) clearTimeout(timeoutHandle);
	}
}

async function connect(bridge: BridgeState): Promise<void> {
	if (bridge.stopped || bridge.connecting) return;
	if (bridge.reconnectTimer) {
		clearTimeout(bridge.reconnectTimer);
		bridge.reconnectTimer = undefined;
	}
	bridge.connecting = true;
	clearHeartbeat(bridge);
	if (bridge.client) {
		const previous = bridge.client;
		const previousDetach = bridge.detachClient;
		bridge.client = undefined;
		bridge.detachClient = undefined;
		retireClient(previous, previousDetach);
	}

	let failedDuringConnect = false;
	const client = bridge.createClient(bridge.url);
	const onNotif = (msg: Notification) => onNotification(bridge, client, msg);
	const onError = (error: Error) => {
		if (bridge.stopped) return;
		if (bridge.client === client) {
			console.warn("[pg-events] listener error; reconnecting:", error);
			clearHeartbeat(bridge);
			const detach = bridge.detachClient;
			bridge.client = undefined;
			bridge.detachClient = undefined;
			retireClient(client, detach);
			scheduleReconnect(bridge);
		} else if (bridge.connectingClient === client) {
			failedDuringConnect = true;
			console.warn("[pg-events] listener error during connect; reconnecting:", error);
			const detach = bridge.detachConnecting;
			bridge.connectingClient = undefined;
			bridge.detachConnecting = undefined;
			retireClient(client, detach);
		}
	};
	const onEnd = () => {
		if (bridge.stopped) return;
		if (bridge.client === client) {
			clearHeartbeat(bridge);
			const detach = bridge.detachClient;
			bridge.client = undefined;
			bridge.detachClient = undefined;
			detach?.();
			scheduleReconnect(bridge);
		} else if (bridge.connectingClient === client) {
			failedDuringConnect = true;
			const detach = bridge.detachConnecting;
			bridge.connectingClient = undefined;
			bridge.detachConnecting = undefined;
			detach?.();
		}
	};
	let detached = false;
	const detach = () => {
		if (detached) return;
		detached = true;
		detachClientListeners(client, onNotif, onError, onEnd);
	};
	client.on("notification", onNotif);
	client.on("error", onError);
	client.on("end", onEnd);

	bridge.connectingClient = client;
	bridge.detachConnecting = detach;

	let shouldReconnect = false;
	try {
		if (bridge.stopped) {
			retireClient(client, detach);
			return;
		}
		await client.connect();
		if (bridge.stopped || failedDuringConnect || bridge.connectingClient !== client) {
			retireClient(client, detach);
			shouldReconnect = !bridge.stopped;
			return;
		}
		await client.query(`LISTEN ${CHANNEL}`);
		if (bridge.stopped || failedDuringConnect || bridge.connectingClient !== client) {
			retireClient(client, detach);
			shouldReconnect = !bridge.stopped;
			return;
		}
		await client.query(`LISTEN ${JOB_DELIVERY_CHANNEL}`);
		if (bridge.stopped || failedDuringConnect || bridge.connectingClient !== client) {
			retireClient(client, detach);
			shouldReconnect = !bridge.stopped;
			return;
		}
		// Expose client for NOTIFY only after connect() + both LISTEN queries succeed.
		bridge.connectingClient = undefined;
		bridge.detachConnecting = undefined;
		bridge.client = client;
		bridge.detachClient = detach;
		bridge.reconnectAttempts = 0;
		scheduleHeartbeat(bridge, client);
	} catch (error) {
		if (!bridge.stopped) console.warn("[pg-events] LISTEN setup failed; retrying:", error);
		if (bridge.connectingClient === client) {
			bridge.connectingClient = undefined;
			bridge.detachConnecting = undefined;
		}
		retireClient(client, detach);
		shouldReconnect = !bridge.stopped;
	} finally {
		if (bridge.connectingClient === client) {
			bridge.connectingClient = undefined;
			bridge.detachConnecting = undefined;
		}
		bridge.connecting = false;
	}

	if (shouldReconnect && !bridge.stopped) {
		scheduleReconnect(bridge);
	}
}

function publish(bridge: BridgeState, envelope: EventEnvelope): void {
	if (bridge.stopped) return;
	let serialized: string;
	try {
		serialized = JSON.stringify({
			origin: bridge.instanceId,
			owner: envelope.owner,
			type: envelope.type,
			payload: envelope.payload,
		});
	} catch (error) {
		console.warn("[pg-events] could not serialize event; dropped:", error);
		return;
	}
	const bytes = Buffer.byteLength(serialized, "utf8");
	if (bytes > MAX_PAYLOAD_BYTES) {
		console.warn(`[pg-events] dropped oversized ${bytes}-byte ${envelope.type} notification (limit ${MAX_PAYLOAD_BYTES})`);
		return;
	}
	const client = bridge.client;
	if (!client) return;
	// A NOTIFY is a hint, never a transaction participant: swallow every
	// failure (sync or async) so a database blip cannot fail the write that emitted it.
	try {
		void Promise.resolve(client.query("SELECT pg_notify($1, $2)", [CHANNEL, serialized])).catch((error: unknown) => {
			console.warn("[pg-events] NOTIFY failed:", error);
		});
	} catch (error) {
		console.warn("[pg-events] NOTIFY failed:", error);
	}
}

/** Start the bridge (idempotent). A missing DATABASE_URL is a silent no-op —
 *  fs mode has no database to notify. */
export function startPgEventsBridge(connectionString?: string, options?: PgEventsOptions): void {
	const g = globalThis as typeof globalThis & PgEventsGlobal;
	if (g.__lhPgEventsBridge) return;
	const url = (connectionString ?? process.env.DATABASE_URL ?? "").trim();
	if (!url || !hasDatabaseUrl({ DATABASE_URL: url })) return;

	const reconnectMs =
		typeof options?.reconnectMs === "number" && Number.isFinite(options.reconnectMs) && options.reconnectMs >= 0
			? options.reconnectMs
			: RECONNECT_MS;
	const maxReconnectMs =
		typeof options?.maxReconnectMs === "number" && Number.isFinite(options.maxReconnectMs) && options.maxReconnectMs >= reconnectMs
			? options.maxReconnectMs
			: Math.max(MAX_RECONNECT_MS, reconnectMs);
	const heartbeatMs =
		typeof options?.heartbeatMs === "number" && Number.isFinite(options.heartbeatMs) && options.heartbeatMs >= 0
			? options.heartbeatMs
			: HEARTBEAT_MS;
	const heartbeatTimeoutMs =
		typeof options?.heartbeatTimeoutMs === "number" && Number.isFinite(options.heartbeatTimeoutMs) && options.heartbeatTimeoutMs > 0
			? options.heartbeatTimeoutMs
			: HEARTBEAT_TIMEOUT_MS;

	const bridge: BridgeState = {
		instanceId: randomUUID(),
		url,
		createClient: options?.createClient ?? defaultCreateClient,
		reconnectMs,
		maxReconnectMs,
		heartbeatMs,
		heartbeatTimeoutMs,
		reconnectAttempts: 0,
		unregister: () => {},
		connecting: false,
		stopped: false,
	};
	g.__lhPgEventsBridge = bridge;
	bridge.unregister = registerEventBridge((envelope) => publish(bridge, envelope));
	void connect(bridge);
}

/** Stop listening and unregister the publisher. Safe to call repeatedly. */
export async function stopPgEventsBridge(): Promise<void> {
	const g = globalThis as typeof globalThis & PgEventsGlobal;
	const bridge = g.__lhPgEventsBridge;
	if (!bridge) return;
	bridge.stopped = true;
	g.__lhPgEventsBridge = undefined;
	bridge.unregister();
	if (bridge.reconnectTimer) {
		clearTimeout(bridge.reconnectTimer);
		bridge.reconnectTimer = undefined;
	}
	clearHeartbeat(bridge);

	const activeClient = bridge.client;
	const activeDetach = bridge.detachClient;
	bridge.client = undefined;
	bridge.detachClient = undefined;

	const pendingClient = bridge.connectingClient;
	const pendingDetach = bridge.detachConnecting;
	bridge.connectingClient = undefined;
	bridge.detachConnecting = undefined;

	const closing: Promise<unknown>[] = [];
	if (activeClient) {
		activeDetach?.();
		closing.push(Promise.resolve().then(() => activeClient.end()).catch(() => undefined));
	}
	if (pendingClient && pendingClient !== activeClient) {
		pendingDetach?.();
		closing.push(Promise.resolve().then(() => pendingClient.end()).catch(() => undefined));
	}
	await Promise.allSettled(closing);
}
