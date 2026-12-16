import dns from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";

/**
 * Fetch for model-chosen URLs (research web_fetch / web_fetch_pdf): only
 * public internet http(s) destinations. A fetched page can steer the
 * researcher, so without this it could read loopback services, the LAN, or
 * cloud metadata (169.254.169.254) and hand the response back to the model.
 *
 * Defense in depth across every hop:
 *  1. Protocol allowlist (`http:` / `https:` only) on the initial URL and every
 *     redirect `Location`.
 *  2. Pre-connect IP-literal validation and DNS lookup filtering (prevents
 *     internal port-scanning oracles and pre-check TCP/TLS contact).
 *  3. Post-connect `socket.remoteAddress` verification before any HTTP bytes
 *     are written, catching DNS rebinding and unexpected routing.
 */

const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CROSS_ORIGIN_STRIP_HEADERS = ["authorization", "cookie", "proxy-authorization", "host"] as const;

const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
	["0.0.0.0", 8], // "this network" / unspecified
	["10.0.0.0", 8], // private (RFC 1918)
	["100.64.0.0", 10], // carrier-grade NAT (RFC 6598)
	["127.0.0.0", 8], // loopback
	["169.254.0.0", 16], // link-local, cloud metadata
	["172.16.0.0", 12], // private (RFC 1918)
	["192.0.0.0", 24], // IETF protocol assignments
	["192.0.2.0", 24], // documentation (TEST-NET-1)
	["192.88.99.0", 24], // 6to4 relay anycast
	["192.168.0.0", 16], // private (RFC 1918)
	["198.18.0.0", 15], // benchmarking
	["198.51.100.0", 24], // documentation (TEST-NET-2)
	["203.0.113.0", 24], // documentation (TEST-NET-3)
	["224.0.0.0", 4], // multicast
	["240.0.0.0", 4], // reserved, broadcast
] as const) NON_PUBLIC.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
	["::", 96], // unspecified (::), loopback (::1), deprecated IPv4-compatible (::/96)
	["::ffff:0:0:0", 96], // IPv4-translated (RFC 2765)
	["64:ff9b::", 96], // NAT64 well-known prefix (RFC 6052)
	["64:ff9b:1::", 48], // local-use NAT64 (RFC 8215)
	["100::", 64], // discard-only
	["2001::", 32], // Teredo tunneling (RFC 4380)
	["2001:2::", 48], // benchmarking (RFC 5180)
	["2001:10::", 28], // ORCHID (deprecated)
	["2001:20::", 28], // ORCHIDv2
	["2001:db8::", 32], // documentation
	["2002::", 16], // 6to4
	["3fff::", 20], // documentation (RFC 9637)
	["5f00::", 16], // Segment Routing (SRv6)
	["fc00::", 7], // unique local
	["fe80::", 10], // link-local
	["fec0::", 10], // deprecated site-local (RFC 3879)
	["ff00::", 8], // multicast
] as const) NON_PUBLIC.addSubnet(network, prefix, "ipv6");

/** Strip balanced `[...]` brackets around an IPv6 literal. Returns null on unbalanced brackets. */
function stripBrackets(address: string): string | null {
	const hasOpen = address.startsWith("[");
	const hasClose = address.endsWith("]");
	if (hasOpen !== hasClose) return null;
	return hasOpen ? address.slice(1, -1) : address;
}

/** Parse a validated IPv6 string (no brackets/zone) into 8 16-bit hextets. */
function parseIpv6Groups(address: string): number[] | null {
	const halves = address.split("::");
	if (halves.length > 2) return null;

	const parseSide = (part: string, allowEmbeddedIpv4: boolean): number[] | null => {
		if (!part) return [];
		const tokens = part.split(":");
		const out: number[] = [];
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			if (token.includes(".")) {
				if (!allowEmbeddedIpv4 || i !== tokens.length - 1 || isIP(token) !== 4) return null;
				const octets = token.split(".").map((n) => Number(n));
				if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
				out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
			} else {
				if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
				out.push(Number.parseInt(token, 16));
			}
		}
		return out;
	};

	if (halves.length === 1) {
		const groups = parseSide(halves[0]!, true);
		return groups && groups.length === 8 ? groups : null;
	}
	const left = parseSide(halves[0]!, false);
	const right = parseSide(halves[1]!, true);
	if (!left || !right) return null;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return null;
	return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

/** Extract embedded IPv4 from any IPv4-mapped IPv6 form (`::ffff:a.b.c.d`,
 *  `::ffff:7f00:1`, `0:0:0:0:0:ffff:a9fe:a9fe`, etc.). */
function extractIpv4Mapped(groups: readonly number[]): string | null {
	if (
		groups.length === 8 &&
		groups[0] === 0 &&
		groups[1] === 0 &&
		groups[2] === 0 &&
		groups[3] === 0 &&
		groups[4] === 0 &&
		groups[5] === 0xffff
	) {
		const hi = groups[6]!;
		const lo = groups[7]!;
		return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
	}
	return null;
}

/** True when an IP address is on the public internet. Every IPv4-mapped IPv6
 *  spelling (dotted-quad or hex) is judged as the IPv4 address it carries.
 *  Zone-scoped IPv6 addresses (`%eth0`, `%1`) are never public. */
export function isPublicAddress(address: string): boolean {
	if (typeof address !== "string" || !address) return false;
	const unbracketed = stripBrackets(address);
	if (!unbracketed || unbracketed.includes("%")) return false;
	const family = isIP(unbracketed);
	if (family === 4) return !NON_PUBLIC.check(unbracketed, "ipv4");
	if (family === 6) {
		const groups = parseIpv6Groups(unbracketed);
		if (!groups) return false;
		const mappedIpv4 = extractIpv4Mapped(groups);
		if (mappedIpv4) return !NON_PUBLIC.check(mappedIpv4, "ipv4");
		return !NON_PUBLIC.check(unbracketed, "ipv6");
	}
	return false;
}

export class BlockedAddressError extends Error {}

function assertHttpUrl(rawUrl: string, context = "URL"): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new BlockedAddressError(`refusing invalid ${context} (${rawUrl})`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new BlockedAddressError(`refusing unsupported protocol (${parsed.protocol})`);
	}
	return parsed;
}

function findBlockedAddressError(error: unknown, depth = 0): BlockedAddressError | null {
	if (!error || depth > 8) return null;
	if (error instanceof BlockedAddressError) return error;
	if (error instanceof AggregateError) {
		for (const item of error.errors) {
			const hit = findBlockedAddressError(item, depth + 1);
			if (hit) return hit;
		}
	}
	if (typeof error === "object" && "cause" in error) {
		return findBlockedAddressError((error as { cause?: unknown }).cause, depth + 1);
	}
	return null;
}

function wrapCheckedLookup(
	baseLookup: LookupFunction,
	allowed: (address: string) => boolean,
): LookupFunction {
	return ((hostname: string, options: unknown, callback?: unknown) => {
		const rawCb = (typeof options === "function" ? options : callback) as (
			err: NodeJS.ErrnoException | null,
			address: string | dns.LookupAddress[],
			family?: number,
		) => void;
		// Always deliver lookup results asynchronously (matching dns.lookup) so
		// Node's net.Socket populates socket.remoteAddress reliably even when a
		// test-injected lookup calls back synchronously.
		const cb: typeof rawCb = (err, address, family) => {
			process.nextTick(() => rawCb(err, address, family));
		};
		const opts = typeof options === "function" ? {} : options;
		(baseLookup as (h: string, o: unknown, c: typeof rawCb) => void)(hostname, opts, (err, address, family) => {
			if (err) {
				cb(err, "");
				return;
			}
			if (Array.isArray(address)) {
				const permitted = address.filter(
					(entry) => entry && typeof entry.address === "string" && allowed(entry.address),
				);
				if (permitted.length === 0) {
					cb(new BlockedAddressError(`refusing to connect to a private or local address (${hostname})`), []);
					return;
				}
				cb(null, permitted);
				return;
			}
			if (!address || !allowed(address)) {
				cb(new BlockedAddressError(`refusing to connect to a private or local address (${hostname})`), "", 4);
				return;
			}
			cb(null, address, family);
		});
	}) as LookupFunction;
}

/** An undici Agent whose connections may only reach addresses `allowed`
 *  accepts (exported with the check injectable, for tests). */
export function createAddressCheckedAgent(
	allowed: (address: string) => boolean = isPublicAddress,
	connectorOptions: Parameters<typeof buildConnector>[0] = {},
): Agent {
	// Optional connector settings let offline tests supply deterministic DNS and
	// a synthetic TLS CA. Production uses the standard connector with checked DNS.
	const baseLookup: LookupFunction =
		("lookup" in connectorOptions && typeof connectorOptions.lookup === "function"
			? connectorOptions.lookup
			: dns.lookup) as LookupFunction;
	const connect = buildConnector({
		...connectorOptions,
		lookup: wrapCheckedLookup(baseLookup, allowed),
	});
	return new Agent({
		connect: (options, callback) => {
			if (options.protocol !== "http:" && options.protocol !== "https:") {
				callback(new BlockedAddressError(`refusing unsupported protocol (${options.protocol})`), null);
				return;
			}
			const rawHost = stripBrackets(options.hostname);
			if (rawHost === null) {
				callback(new BlockedAddressError(`refusing malformed address (${options.hostname})`), null);
				return;
			}
			// Reject disallowed IP literals before opening any TCP socket (prevents
			// internal port-scanning oracles when lookup is bypassed for IP literals).
			if (isIP(rawHost) !== 0 && !allowed(rawHost)) {
				callback(new BlockedAddressError(`refusing to connect to a private or local address (${options.hostname})`), null);
				return;
			}
			connect(options, (error, socket) => {
				if (error || !socket) {
					callback(error ?? new Error("connection failed"), null);
					return;
				}
				const peer = socket.remoteAddress ?? "";
				if (!peer || !allowed(peer)) {
					socket.destroy();
					callback(new BlockedAddressError(`refusing to connect to a private or local address (${options.hostname})`), null);
					return;
				}
				callback(null, socket);
			});
		},
	});
}

const publicOnly = createAddressCheckedAgent();

/** Test seam — undefined in production. Tests that drive the research tools
 *  offline set a canned responder here (stubbing globalThis.fetch no longer
 *  reaches these tools, which use undici's own fetch). */
export const safeFetchOverride: { current?: (url: string, init: RequestInit) => Promise<Response> } = {};

/** fetch() limited to public http(s) addresses, with per-hop redirect
 *  re-validation. A refusal surfaces as its own message instead of undici's
 *  generic "fetch failed". */
export async function safeFetch(url: string, init: RequestInit = {}, dispatcher: Agent = publicOnly): Promise<Response> {
	let currentParsed = assertHttpUrl(url);
	if (safeFetchOverride.current) return safeFetchOverride.current(url, init);

	const redirectMode = init.redirect ?? "follow";
	if (redirectMode !== "follow") {
		try {
			return (await undiciFetch(currentParsed.toString(), { ...(init as object), dispatcher })) as unknown as Response;
		} catch (err) {
			const blocked = findBlockedAddressError(err);
			if (blocked) throw blocked;
			throw err;
		}
	}

	let currentMethod = (init.method ?? "GET").toUpperCase();
	let currentBody = init.body;
	let currentHeaders = init.headers ? new Headers(init.headers) : undefined;

	for (let hops = 0; ; hops++) {
		let response: Response;
		try {
			const hopInit: RequestInit = {
				...init,
				method: currentMethod,
				...(currentBody !== undefined ? { body: currentBody } : { body: undefined }),
				...(currentHeaders ? { headers: currentHeaders } : {}),
				redirect: "manual",
			};
			response = (await undiciFetch(currentParsed.toString(), { ...(hopInit as object), dispatcher })) as unknown as Response;
		} catch (err) {
			const blocked = findBlockedAddressError(err);
			if (blocked) throw blocked;
			throw err;
		}

		if (!REDIRECT_STATUSES.has(response.status)) return response;
		const location = response.headers.get("location");
		if (!location) return response;

		await response.body?.cancel().catch(() => {});
		if (hops >= MAX_REDIRECTS) {
			throw new BlockedAddressError(`refusing redirect chain exceeding ${MAX_REDIRECTS} hops`);
		}

		let nextParsed: URL;
		try {
			nextParsed = new URL(location, currentParsed);
		} catch {
			throw new BlockedAddressError(`refusing invalid redirect location (${location})`);
		}
		nextParsed = assertHttpUrl(nextParsed.toString(), "redirect location");

		if (nextParsed.origin !== currentParsed.origin && currentHeaders) {
			currentHeaders = new Headers(currentHeaders);
			for (const name of CROSS_ORIGIN_STRIP_HEADERS) currentHeaders.delete(name);
		}
		if (
			response.status === 303 ||
			((response.status === 301 || response.status === 302) && currentMethod === "POST")
		) {
			currentMethod = "GET";
			currentBody = undefined;
			if (currentHeaders) {
				currentHeaders = new Headers(currentHeaders);
				currentHeaders.delete("content-length");
				currentHeaders.delete("content-type");
			}
		}
		currentParsed = nextParsed;
	}
}
