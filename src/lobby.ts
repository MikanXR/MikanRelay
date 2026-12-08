// One lobby: its members' WebSockets, its owner, and its data. The object
// forwards a member's peer frames to the member they name and tells every
// member what changes. It lives while its owner's connection does.
//
// The object can leave memory between events while its sockets stay open, so
// everything it needs to carry on is in storage or a socket's attachment, and
// the constructor rebuilds the rest.

import { DurableObject } from "cloudflare:workers";

import { decodeCode } from "./code";
import {
	CloseReason,
	ErrorCode,
	FrameType,
	HELLO_TIMEOUT_MS,
	MAX_CONTROL_FRAMES_PER_SECOND,
	MAX_FRAME_BYTES,
	MAX_KEYS,
	MAX_MEMBERS,
	MIN_MEMBERS,
	MIN_PROTOCOL_VERSION,
	MalformedFrame,
	PEER_HEADER_BYTES,
	PROTOCOL_VERSION,
	SHED_BUFFERED_BYTES,
	TURN_LOBBY_MINT_BUDGET,
	TURN_MINT_FAILURE_BACKOFF_MS,
	TURN_MINT_INTERVAL_MS,
	TURN_PROTOCOL_VERSION,
	decodeDataWrite,
	decodeHello,
	decodeTurnRequest,
	encodeClosed,
	encodeError,
	encodeLobbyData,
	encodeMemberData,
	encodeMemberJoined,
	encodeMemberLeft,
	encodeTurnServers,
	encodeWelcome,
	type MemberRecord,
	type TurnServer,
} from "./protocol";
import { MINT_BUDGET_NAME, utcDay } from "./budget";
import { mintTurnServers, revokeTurnCredential } from "./turn";

// The TURN key, which is two secrets and no part of the Wrangler
// configuration. Both are absent on a relay that hands out no TURN servers.
// An intersection, since the generated `Env` already names them as required
// in a checkout that holds a `.dev.vars` file.
export type RelayEnv = Env & {
	TURN_KEY_ID?: string;
	TURN_KEY_API_TOKEN?: string;
};

// What storage holds of the lobby itself. It is absent until a create, and
// `owner` is absent until the creator's hello.
interface Meta {
	code: string;
	owner?: string;
	memberCap: number;
	dataCenter: string;
}

// What a socket carries across hibernation. `id`, `name`, and `version` are
// absent until its hello.
interface Attachment {
	accepted: number;
	creator: boolean;
	id?: string;
	name?: string;
	version?: number;
}

// What storage holds of a member's last TURN mint. `username` is the one its
// TURN servers share, which names the credential in a revoke.
interface TurnGrant {
	minted: number;
	username: string;
	servers: TurnServer[];
}

// The two budgets a mint is held to.
type Budget = "lobby" | "relay";

interface ControlBudget {
	second: number;
	count: number;
}

const META_KEY = "meta";
const DATA_PREFIX = "data:";
const TURN_PREFIX = "turn:";
const MINTS_KEY = "mints";
const REFUSED_PREFIX = "refused:";
const LOBBY_SCOPE = "lobby";
const WEBSOCKET_POLICY_VIOLATION = 1008;
const DATA_CENTER_TIMEOUT_MS = 1000;

function dataKey(scope: string, key: string): string {
	return `${DATA_PREFIX}${scope}:${key}`;
}

function turnKey(member: bigint): string {
	return `${TURN_PREFIX}${member}`;
}

export class Lobby extends DurableObject<RelayEnv> {
	private meta: Meta | undefined;
	private members = new Map<bigint, WebSocket>();
	private lobbyData = new Map<string, string>();
	private memberData = new Map<bigint, Map<string, string>>();
	private budgets = new WeakMap<WebSocket, ControlBudget>();

	// The sockets whose leaving has been settled, so one that is refused and
	// then raises its own close is settled once.
	private settled = new WeakSet<WebSocket>();
	private minting = new Map<bigint, Promise<TurnServer[] | undefined>>();

	// How many mints have succeeded over the lobby's life, and the budgets
	// whose first refusal has been logged.
	private mints = 0;
	private refusedBy = new Set<string>();

	// The UTC day the relay's budget last refused this lobby. The budget is
	// not asked again that day, so a member that keeps asking costs no
	// further call to it. Kept in memory only, and aged by the tests through
	// the instance.
	relayRefusedDay: string | undefined;

	// When a member's last mint failed. Kept in memory only: a lobby that
	// hibernates has stopped asking. The tests age it through the instance.
	failedMints = new Map<bigint, number>();

	// Counted for the tests, which read them through the instance.
	dropped = 0;
	shed = 0;

	constructor(ctx: DurableObjectState, env: RelayEnv) {
		super(ctx, env);

		ctx.blockConcurrencyWhile(async () => {
			const stored = await ctx.storage.list<unknown>();
			const grants = new Map<string, TurnGrant>();

			for (const [key, value] of stored) {
				if (key === META_KEY) {
					this.meta = value as Meta;
				} else if (key === MINTS_KEY) {
					this.mints = value as number;
				} else if (key.startsWith(REFUSED_PREFIX)) {
					this.refusedBy.add(key.slice(REFUSED_PREFIX.length));
				} else if (key.startsWith(TURN_PREFIX)) {
					grants.set(key, value as TurnGrant);
				} else if (key.startsWith(DATA_PREFIX)) {
					const rest = key.slice(DATA_PREFIX.length);
					const split = rest.indexOf(":");
					const scope = rest.slice(0, split);
					const name = rest.slice(split + 1);

					if (scope === LOBBY_SCOPE) {
						this.lobbyData.set(name, value as string);
					} else {
						this.dataOf(BigInt(scope)).set(name, value as string);
					}
				}
			}

			for (const socket of ctx.getWebSockets()) {
				const attachment = socket.deserializeAttachment() as Attachment;

				if (attachment.id) {
					this.members.set(BigInt(attachment.id), socket);
				}
			}

			this.sweepGrants(grants);
		});
	}

	// The Worker reaches the object at /create/<code> or /join/<code>, each a
	// WebSocket upgrade it has already checked.
	async fetch(request: Request): Promise<Response> {
		const [, verb, code] = new URL(request.url).pathname.split("/");

		if (verb === "create") {
			if (this.meta) {
				return new Response("the code is taken", { status: 409 });
			}

			this.meta = { code, memberCap: MAX_MEMBERS, dataCenter: "" };
			this.ctx.storage.put(META_KEY, this.meta);

			return this.accept(true);
		}

		if (!this.meta?.owner) {
			return new Response("no such lobby", { status: 404 });
		}

		if (this.ctx.getWebSockets().length >= this.meta.memberCap) {
			return new Response("the lobby is full", { status: 409 });
		}

		return this.accept(false);
	}

	private async accept(creator: boolean): Promise<Response> {
		const pair = new WebSocketPair();
		const attachment: Attachment = { accepted: Date.now(), creator };

		this.ctx.acceptWebSocket(pair[1]);
		pair[1].serializeAttachment(attachment);

		if ((await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(attachment.accepted + HELLO_TIMEOUT_MS);
		}

		return new Response(null, { status: 101, webSocket: pair[0] });
	}

	async webSocketMessage(socket: WebSocket, message: ArrayBuffer | string): Promise<void> {
		if (typeof message === "string" || message.byteLength < 1) {
			await this.refuse(socket, CloseReason.Malformed, "a frame is binary");
			return;
		}

		if (message.byteLength > MAX_FRAME_BYTES) {
			await this.refuse(socket, CloseReason.Malformed, "a frame passes the size limit");
			return;
		}

		const attachment = socket.deserializeAttachment() as Attachment;
		const type = new DataView(message).getUint8(0);

		if (attachment.id && (type === FrameType.Reliable || type === FrameType.Unreliable)) {
			this.forward(BigInt(attachment.id), type, message);
			return;
		}

		try {
			if (!attachment.id) {
				if (type !== FrameType.Hello) {
					throw new MalformedFrame("the first frame is hello");
				}

				await this.hello(socket, attachment, new Uint8Array(message));
				return;
			}

			if (!this.withinBudget(socket)) {
				await this.refuse(socket, CloseReason.Rate, "too many control frames");
				return;
			}

			const member = BigInt(attachment.id);

			if (type === FrameType.SetLobbyData) {
				this.setLobbyData(socket, member, new Uint8Array(message));
			} else if (type === FrameType.SetMemberData) {
				this.setMemberData(socket, member, new Uint8Array(message));
			} else if (type === FrameType.TurnRequest && (attachment.version ?? 0) >= TURN_PROTOCOL_VERSION) {
				await this.turnRequest(socket, member, new Uint8Array(message));
			} else {
				throw new MalformedFrame(`unknown frame type ${type}`);
			}
		} catch (error) {
			if (!(error instanceof MalformedFrame)) {
				throw error;
			}

			await this.refuse(socket, CloseReason.Malformed, error.message);
		}
	}

	// The peer frame's path, which every tick of every member takes: no
	// decode, the member id rewritten in place.
	private forward(sender: bigint, type: number, message: ArrayBuffer): void {
		if (message.byteLength < PEER_HEADER_BYTES) {
			this.dropped++;
			return;
		}

		const view = new DataView(message);
		const target = this.members.get(view.getBigUint64(1, true));

		if (!target) {
			this.dropped++;
			return;
		}

		if (type === FrameType.Unreliable && this.buffered(target) > SHED_BUFFERED_BYTES) {
			this.shed++;
			return;
		}

		view.setBigUint64(1, sender, true);
		this.send(target, message);
	}

	// How much the socket holds unsent, as the runtime reports it.
	protected buffered(socket: WebSocket): number {
		return (socket as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
	}

	private async hello(socket: WebSocket, attachment: Attachment, frame: Uint8Array): Promise<void> {
		const hello = decodeHello(frame);
		const meta = this.meta;

		if (!meta) {
			await this.refuse(socket, CloseReason.OwnerLeft, "the lobby is gone");
			return;
		}

		if (hello.version < MIN_PROTOCOL_VERSION || hello.version > PROTOCOL_VERSION) {
			await this.refuse(
				socket,
				CloseReason.BadVersion,
				`the relay speaks versions ${MIN_PROTOCOL_VERSION} to ${PROTOCOL_VERSION}`,
			);
			return;
		}

		const digest = await crypto.subtle.digest("SHA-256", hello.secret);
		const id = new DataView(digest).getBigUint64(0, true);

		if (this.members.has(id)) {
			await this.refuse(socket, CloseReason.AlreadyPresent, "the lobby already holds this id");
			return;
		}

		if (attachment.creator) {
			meta.owner = id.toString();
			meta.memberCap = Math.min(MAX_MEMBERS, Math.max(MIN_MEMBERS, hello.memberCap));
			meta.dataCenter = await this.readDataCenter();
			this.ctx.storage.put(META_KEY, meta);
		} else if (this.members.size >= meta.memberCap) {
			await this.refuse(socket, CloseReason.Full, "the lobby is full");
			return;
		}

		attachment.id = id.toString();
		attachment.name = hello.name;
		attachment.version = hello.version;
		socket.serializeAttachment(attachment);

		this.broadcast(encodeMemberJoined(id, hello.name));
		this.members.set(id, socket);

		const members: MemberRecord[] = [];

		for (const [memberId, memberSocket] of this.members) {
			members.push({
				id: memberId,
				name: (memberSocket.deserializeAttachment() as Attachment).name ?? "",
				data: this.memberData.get(memberId) ?? new Map(),
			});
		}

		this.send(
			socket,
			encodeWelcome({
				version: hello.version,
				self: id,
				lobby: decodeCode(meta.code),
				owner: BigInt(meta.owner!),
				memberCap: meta.memberCap,
				dataCenter: meta.dataCenter,
				members,
				data: this.lobbyData,
			}),
		);
	}

	// The Cloudflare location this object runs in, empty where it cannot be
	// read. Asked once, at the owner's hello.
	private async readDataCenter(): Promise<string> {
		try {
			const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
				signal: AbortSignal.timeout(DATA_CENTER_TIMEOUT_MS),
			});

			return /^colo=(\w{1,8})$/m.exec(await response.text())?.[1] ?? "";
		} catch {
			return "";
		}
	}

	private setLobbyData(socket: WebSocket, member: bigint, frame: Uint8Array): void {
		const write = decodeDataWrite(frame);

		if (member.toString() !== this.meta?.owner) {
			this.send(socket, encodeError(ErrorCode.NotOwner, "the owner writes the lobby's data"));
			return;
		}

		if (!this.write(socket, LOBBY_SCOPE, this.lobbyData, write.key, write.value)) {
			return;
		}

		this.broadcast(encodeLobbyData(write.key, write.value));
	}

	private setMemberData(socket: WebSocket, member: bigint, frame: Uint8Array): void {
		const write = decodeDataWrite(frame);

		if (!this.write(socket, member.toString(), this.dataOf(member), write.key, write.value)) {
			return;
		}

		this.broadcast(encodeMemberData(member, write.key, write.value));
	}

	// Storage first, then the copy in memory. An empty value removes the key.
	private write(
		socket: WebSocket,
		scope: string,
		data: Map<string, string>,
		key: string,
		value: string,
	): boolean {
		if (value.length === 0) {
			this.ctx.storage.delete(dataKey(scope, key));
			data.delete(key);

			return true;
		}

		if (!data.has(key) && data.size >= MAX_KEYS) {
			this.send(socket, encodeError(ErrorCode.TooManyKeys, `at most ${MAX_KEYS} keys`));

			return false;
		}

		this.ctx.storage.put(dataKey(scope, key), value);
		data.set(key, value);

		return true;
	}

	private async turnRequest(socket: WebSocket, member: bigint, frame: Uint8Array): Promise<void> {
		decodeTurnRequest(frame);

		const servers = await this.turnServers(socket, member);

		if (this.members.get(member) !== socket) {
			return;
		}

		this.send(
			socket,
			servers
				? encodeTurnServers(servers)
				: encodeError(ErrorCode.TurnUnavailable, "the relay has no TURN servers to give"),
		);
	}

	// The member's last mint while it is young enough, and a new one
	// otherwise, where the relay holds a TURN key and the lobby is inside its
	// budget. Requests that arrive during a mint share it.
	private async turnServers(socket: WebSocket, member: bigint): Promise<TurnServer[] | undefined> {
		const grant = await this.ctx.storage.get<TurnGrant>(turnKey(member));

		if (grant && Date.now() - grant.minted < TURN_MINT_INTERVAL_MS) {
			return grant.servers;
		}

		// A member that keeps asking while Cloudflare is failing does not turn
		// each request into another call.
		const failed = this.failedMints.get(member);

		if (failed !== undefined && Date.now() - failed < TURN_MINT_FAILURE_BACKOFF_MS) {
			return undefined;
		}

		let mint = this.minting.get(member);

		if (!mint) {
			const { TURN_KEY_ID: keyId, TURN_KEY_API_TOKEN: apiToken } = this.env;

			if (!keyId || !apiToken) {
				return undefined;
			}

			// The mints under way count, so the lobby never passes its budget.
			if (this.mints + this.minting.size >= TURN_LOBBY_MINT_BUDGET) {
				this.refused("lobby");

				return undefined;
			}

			mint = this.mint(socket, member, keyId, apiToken, grant?.username).finally(() =>
				this.minting.delete(member),
			);
			this.minting.set(member, mint);
		}

		return mint;
	}

	// Undefined where the relay's budget for the day is spent or the mint
	// fails. One of the day's mints is taken before the call and given back
	// if it fails, so the budgets count the mints that succeed. The grant is
	// stored only for a member still here, and a credential minted for one
	// that left is revoked at once, so none outlives its member.
	private async mint(
		socket: WebSocket,
		member: bigint,
		keyId: string,
		apiToken: string,
		replaced: string | undefined,
	): Promise<TurnServer[] | undefined> {
		if (this.relayRefusedDay === utcDay()) {
			return undefined;
		}

		const relayBudget = this.env.MINT_BUDGET.getByName(MINT_BUDGET_NAME);
		let day: string | undefined;

		try {
			day = await relayBudget.reserve();
		} catch {
			console.warn("the relay's TURN mint budget could not be reached");

			return undefined;
		}

		if (day === undefined) {
			this.relayRefusedDay = utcDay();
			this.refused("relay");

			return undefined;
		}

		const minted = await mintTurnServers(keyId, apiToken);

		if (!minted) {
			this.failedMints.set(member, Date.now());

			try {
				await relayBudget.release(day);
			} catch {
				console.warn("a failed TURN mint was not given back to the relay's budget");
			}

			return undefined;
		}

		this.failedMints.delete(member);

		if (!this.meta || this.members.get(member) !== socket) {
			this.revoke(minted.username);

			return minted.servers;
		}

		const grant: TurnGrant = { minted: Date.now(), username: minted.username, servers: minted.servers };

		this.ctx.storage.put(MINTS_KEY, this.mints + 1);
		this.mints++;
		this.ctx.storage.put(turnKey(member), grant);

		if (replaced) {
			this.revoke(replaced);
		}

		return minted.servers;
	}

	// Logs the first time each budget refuses this lobby a mint.
	private refused(budget: Budget): void {
		if (!this.meta || this.refusedBy.has(budget)) {
			return;
		}

		this.ctx.storage.put(REFUSED_PREFIX + budget, true);
		this.refusedBy.add(budget);
		console.warn(
			budget === "lobby"
				? "a lobby is past its TURN mint budget"
				: "a lobby was refused a TURN mint by the relay's daily budget",
		);
	}

	// Asks Cloudflare to revoke a credential, without holding up the caller.
	// The object stays in memory until the call settles.
	private revoke(username: string): void {
		const { TURN_KEY_ID: keyId, TURN_KEY_API_TOKEN: apiToken } = this.env;

		if (!keyId || !apiToken || !username) {
			return;
		}

		this.ctx.waitUntil(revokeTurnCredential(keyId, apiToken, username));
	}

	// Revokes and deletes every grant whose member is not in the lobby, which
	// covers a member whose leaving was never settled here.
	private sweepGrants(grants: Map<string, TurnGrant>): void {
		for (const [key, grant] of grants) {
			if (!this.members.has(BigInt(key.slice(TURN_PREFIX.length)))) {
				this.ctx.storage.delete(key);
				this.revoke(grant.username);
			}
		}
	}

	private dataOf(member: bigint): Map<string, string> {
		let data = this.memberData.get(member);

		if (!data) {
			data = new Map();
			this.memberData.set(member, data);
		}

		return data;
	}

	private withinBudget(socket: WebSocket): boolean {
		const second = Math.floor(Date.now() / 1000);
		let budget = this.budgets.get(socket);

		if (!budget || budget.second !== second) {
			budget = { second, count: 0 };
			this.budgets.set(socket, budget);
		}

		return ++budget.count <= MAX_CONTROL_FRAMES_PER_SECOND;
	}

	async webSocketClose(socket: WebSocket, code: number): Promise<void> {
		try {
			socket.close(code === 1005 || code === 1006 ? 1000 : code);
		} catch {
			// Already closed.
		}

		await this.departed(socket);
	}

	async webSocketError(socket: WebSocket): Promise<void> {
		await this.departed(socket);
	}

	// A socket is gone: the owner's takes the lobby with it, a member's is
	// told to the rest, and one that never said hello leaves nothing.
	private async departed(socket: WebSocket): Promise<void> {
		const attachment = socket.deserializeAttachment() as Attachment | null;

		if (!attachment || !this.meta || this.settled.has(socket)) {
			return;
		}

		this.settled.add(socket);

		if (!attachment.id) {
			if (attachment.creator) {
				await this.closeLobby(CloseReason.OwnerLeft, "the lobby was never opened");
			}

			return;
		}

		// The member is the one the attachment names. A socket whose close
		// woke the object is missing from the list the members were rebuilt
		// from, so the map may not hold it. Another socket under the id is
		// another connection's, and this one's leaving settles nothing.
		const id = BigInt(attachment.id);
		const seated = this.members.get(id);

		if (seated !== undefined && seated !== socket) {
			return;
		}

		if (attachment.id === this.meta.owner) {
			await this.closeLobby(CloseReason.OwnerLeft, "the owner left");

			return;
		}

		this.members.delete(id);

		for (const key of this.memberData.get(id)?.keys() ?? []) {
			this.ctx.storage.delete(dataKey(attachment.id, key));
		}

		this.memberData.delete(id);
		this.failedMints.delete(id);
		this.broadcast(encodeMemberLeft(id));

		// The member's own grant, now that it is not in the lobby, and any
		// other left behind.
		this.sweepGrants(await this.ctx.storage.list<TurnGrant>({ prefix: TURN_PREFIX }));
	}

	private async closeLobby(reason: CloseReason, text: string): Promise<void> {
		// Cleared first, so the sockets closed below settle nothing more.
		this.meta = undefined;
		this.members.clear();

		for (const socket of this.ctx.getWebSockets()) {
			await this.refuse(socket, reason, text);
		}

		this.lobbyData.clear();
		this.memberData.clear();
		this.mints = 0;
		this.refusedBy.clear();

		for (const grant of (await this.ctx.storage.list<TurnGrant>({ prefix: TURN_PREFIX })).values()) {
			this.revoke(grant.username);
		}

		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
	}

	// Closes the sockets whose hello is overdue, and comes back for the next.
	async alarm(): Promise<void> {
		const now = Date.now();
		let next = Infinity;

		for (const socket of this.ctx.getWebSockets()) {
			const attachment = socket.deserializeAttachment() as Attachment;

			if (attachment.id) {
				continue;
			}

			const deadline = attachment.accepted + HELLO_TIMEOUT_MS;

			if (deadline <= now) {
				await this.refuse(socket, CloseReason.NoHello, "no hello arrived in time");
			} else {
				next = Math.min(next, deadline);
			}
		}

		if (this.meta && next !== Infinity) {
			await this.ctx.storage.setAlarm(next);
		}
	}

	private broadcast(frame: Uint8Array): void {
		for (const socket of this.members.values()) {
			this.send(socket, frame);
		}
	}

	private send(socket: WebSocket, frame: ArrayBuffer | Uint8Array): void {
		try {
			socket.send(frame);
		} catch {
			// The socket is closing, and its close event does the rest.
		}
	}

	// Tells the socket why, closes it, and settles what its leaving means
	// here, since the relay's own close raises no close event to do it.
	private async refuse(socket: WebSocket, reason: CloseReason, text: string): Promise<void> {
		this.send(socket, encodeClosed(reason, text));

		try {
			socket.close(WEBSOCKET_POLICY_VIOLATION, text);
		} catch {
			// Already closed.
		}

		await this.departed(socket);
	}
}
