// TURN credentials: the calls to Cloudflare that mint and revoke them, and
// the mint's answer read into the server list the protocol carries. The TURN
// key never leaves the Worker, and neither it nor a minted credential is ever
// logged.

import {
	MAX_STR16_BYTES,
	MAX_STR8_BYTES,
	MAX_TURN_SERVERS,
	TURN_CREDENTIAL_TTL_SECONDS,
	TURN_DAILY_MINT_BUDGET,
	TurnServerKind,
	byteLength,
	type TurnServer,
} from "./protocol";

const MINT_ORIGIN = "https://rtc.live.cloudflare.com";
const MINT_TIMEOUT_MS = 5000;

// The ports a URL without one means.
const DEFAULT_PORT = 3478;
const DEFAULT_TLS_PORT = 5349;

const ICE_URL = /^(stun|turns?):(\[[^\]]+\]|[^:?[\]]+)(?::(\d{1,5}))?(?:\?transport=(\w+))?$/i;

// One mint: its servers, and the username they share, which names the
// credential in a revoke.
export interface TurnMint {
	username: string;
	servers: TurnServer[];
}

function mintUrl(keyId: string): string {
	return `${MINT_ORIGIN}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
}

function revokeUrl(keyId: string, username: string): string {
	return `${MINT_ORIGIN}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/${encodeURIComponent(username)}/revoke`;
}

// The relay's daily mint budget as its configuration gives it. Anything but a
// positive integer, zero included, is the default.
export function dailyMintBudget(configured: unknown): number {
	const value =
		typeof configured === "string" && /^\d+$/.test(configured.trim()) ? Number(configured) : configured;

	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : TURN_DAILY_MINT_BUDGET;
}

// One URL of an ICE server entry as a server, or undefined where it does not
// parse or does not fit the frame.
function parseIceUrl(url: string, username: string, credential: string): TurnServer | undefined {
	const match = ICE_URL.exec(url);

	if (!match) {
		return undefined;
	}

	const scheme = match[1].toLowerCase();
	const host = match[2].replace(/^\[|\]$/g, "");
	const tls = scheme === "turns";
	const port = match[3] === undefined ? (tls ? DEFAULT_TLS_PORT : DEFAULT_PORT) : Number(match[3]);
	const transport = match[4]?.toLowerCase();

	if (port < 1 || port > 0xffff || byteLength(host) > MAX_STR8_BYTES) {
		return undefined;
	}

	if (scheme === "stun") {
		return transport === undefined
			? { kind: TurnServerKind.Stun, host, port, username: "", credential: "" }
			: undefined;
	}

	if (byteLength(username) > MAX_STR8_BYTES || byteLength(credential) > MAX_STR16_BYTES) {
		return undefined;
	}

	if (tls) {
		return { kind: TurnServerKind.TurnTls, host, port, username, credential };
	}

	if (transport === undefined || transport === "udp") {
		return { kind: TurnServerKind.TurnUdp, host, port, username, credential };
	}

	if (transport === "tcp") {
		return { kind: TurnServerKind.TurnTcp, host, port, username, credential };
	}

	return undefined;
}

// Cloudflare's answer as a server list: every URL of every entry is one
// server, and a URL that does not parse is skipped. Undefined where the
// answer is not a list of entries.
export function parseIceServers(body: unknown): TurnServer[] | undefined {
	const entries = (body as { iceServers?: unknown } | null)?.iceServers;

	if (!Array.isArray(entries)) {
		return undefined;
	}

	const servers: TurnServer[] = [];

	for (const entry of entries as { urls?: unknown; username?: unknown; credential?: unknown }[]) {
		const urls = typeof entry?.urls === "string" ? [entry.urls] : entry?.urls;

		if (!Array.isArray(urls)) {
			continue;
		}

		const username = typeof entry.username === "string" ? entry.username : "";
		const credential = typeof entry.credential === "string" ? entry.credential : "";

		for (const url of urls) {
			const server = typeof url === "string" ? parseIceUrl(url, username, credential) : undefined;

			if (server && servers.length < MAX_TURN_SERVERS) {
				servers.push(server);
			}
		}
	}

	return servers;
}

// Asks Cloudflare for credentials under the TURN key. Undefined where the
// call fails, Cloudflare answers with an error, or the answer holds no TURN
// server.
export async function mintTurnServers(keyId: string, apiToken: string): Promise<TurnMint | undefined> {
	// A timer cleared when the call settles, so none is left pending to hold
	// the lobby's object in memory.
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), MINT_TIMEOUT_MS);

	try {
		const response = await fetch(mintUrl(keyId), {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
			body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
			signal: abort.signal,
		});

		if (!response.ok) {
			console.warn(`the TURN mint answered ${response.status}`);

			return undefined;
		}

		const servers = parseIceServers(await response.json());
		const username = servers?.find((server) => server.username)?.username;

		return servers && username ? { username, servers } : undefined;
	} catch {
		console.warn("the TURN mint failed");

		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

// Asks Cloudflare to revoke the credential a mint made. It never throws, and
// a revoke that fails is logged without the username: the credential then
// runs out on its own.
export async function revokeTurnCredential(keyId: string, apiToken: string, username: string): Promise<boolean> {
	const abort = new AbortController();
	const timer = setTimeout(() => abort.abort(), MINT_TIMEOUT_MS);

	try {
		const response = await fetch(revokeUrl(keyId, username), {
			method: "POST",
			headers: { Authorization: `Bearer ${apiToken}` },
			signal: abort.signal,
		});

		if (!response.ok) {
			console.warn(`the TURN revoke answered ${response.status}`);
		}

		return response.ok;
	} catch {
		console.warn("the TURN revoke failed");

		return false;
	} finally {
		clearTimeout(timer);
	}
}
