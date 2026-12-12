// A member as the tests drive it: a WebSocket to the Worker, the frames it
// has received, and the sends the protocol names.

import { env, exports } from "cloudflare:workers";

import { encodeCode } from "../src/code";
import {
	FrameType,
	PROTOCOL_VERSION,
	decodeRelayFrame,
	encodeDataWrite,
	encodeHello,
	encodePeer,
	encodeTurnRequest,
	type RelayFrame,
	type Welcome,
} from "../src/protocol";

export function request(path: string, upgrade = true): Promise<Response> {
	return exports.default.fetch(
		new Request(`https://relay.test${path}`, upgrade ? { headers: { Upgrade: "websocket" } } : {}),
	);
}

export async function idOf(secret: Uint8Array): Promise<bigint> {
	return new DataView(await crypto.subtle.digest("SHA-256", secret)).getBigUint64(0, true);
}

export class Member {
	readonly secret = crypto.getRandomValues(new Uint8Array(32));
	readonly frames: RelayFrame[] = [];
	closed = false;
	id = 0n;

	private waiting: (() => void)[] = [];

	constructor(readonly socket: WebSocket) {
		socket.binaryType = "arraybuffer";
		socket.accept();
		socket.addEventListener("message", (event) => {
			this.frames.push(decodeRelayFrame(new Uint8Array(event.data as ArrayBuffer)));
			this.wake();
		});
		socket.addEventListener("close", () => {
			this.closed = true;
			this.wake();
		});
	}

	private wake(): void {
		for (const resolve of this.waiting.splice(0)) {
			resolve();
		}
	}

	// The next frame of the type, taken off the list, waiting for it to arrive.
	async next<T extends RelayFrame["type"]>(type: T): Promise<Extract<RelayFrame, { type: T }>> {
		for (;;) {
			const index = this.frames.findIndex((frame) => frame.type === type);

			if (index >= 0) {
				return this.frames.splice(index, 1)[0] as Extract<RelayFrame, { type: T }>;
			}

			if (this.closed) {
				throw new Error(`closed while waiting for frame type ${type}`);
			}

			await new Promise<void>((resolve) => this.waiting.push(resolve));
		}
	}

	async untilClosed(): Promise<void> {
		while (!this.closed) {
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		}
	}

	async hello(name: string, memberCap = 0, version = PROTOCOL_VERSION, hold = false): Promise<Welcome> {
		this.id = await idOf(this.secret);
		this.socket.send(encodeHello({ version, secret: this.secret, memberCap, name, hold }));

		return this.next(FrameType.Welcome);
	}

	setLobbyData(key: string, value: string): void {
		this.socket.send(encodeDataWrite(FrameType.SetLobbyData, key, value));
	}

	setMemberData(key: string, value: string): void {
		this.socket.send(encodeDataWrite(FrameType.SetMemberData, key, value));
	}

	turnRequest(): void {
		this.socket.send(encodeTurnRequest());
	}

	sendPeer(type: FrameType.Reliable | FrameType.Unreliable, to: bigint, payload: number[]): void {
		this.socket.send(encodePeer(type, to, Uint8Array.from(payload)));
	}
}

export async function connect(path: string): Promise<Member> {
	const response = await request(path);

	if (response.status !== 101 || !response.webSocket) {
		throw new Error(`the upgrade answered ${response.status}`);
	}

	return new Member(response.webSocket);
}

// A lobby with its owner in it.
export async function createLobby(memberCap = 6, version = PROTOCOL_VERSION) {
	const owner = await connect("/lobby/new");
	const welcome = await owner.hello("owner", memberCap, version);
	const code = encodeCode(welcome.lobby);

	return { owner, welcome, code, stub: env.LOBBY.getByName(code) };
}

// A held lobby with its owner in it.
export async function createHeldLobby(version = PROTOCOL_VERSION) {
	const owner = await connect("/lobby/new");
	const welcome = await owner.hello("owner", 2, version, true);
	const code = encodeCode(welcome.lobby);

	return { owner, welcome, code, stub: env.LOBBY.getByName(code) };
}

// A connection that came for a held lobby's code, under the secret given. Its
// hello is still to be said.
export async function reopen(code: string, secret: Uint8Array): Promise<Member> {
	const member = await connect(`/lobby/reopen/${code}`);

	(member.secret as Uint8Array).set(secret);

	return member;
}

export async function join(code: string, name: string, version = PROTOCOL_VERSION) {
	const member = await connect(`/lobby/${code}`);
	const welcome = await member.hello(name, 0, version);

	return { member, welcome };
}

// A name for a stored object, as a member draws one.
export function objectName(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

let addresses = 0;

// A request to the store. It states the body's length and comes from an
// address of its own, so the upload limit counts it alone, unless the headers
// given say otherwise. A null token sends no Authorization.
export function store(
	method: string,
	code: string,
	name: string,
	token: string | null,
	body?: Uint8Array,
	headers: Record<string, string> = {},
): Promise<Response> {
	const all = new Headers(headers);

	if (token !== null) {
		all.set("Authorization", `Bearer ${token}`);
	}

	if (body && !all.has("Content-Length")) {
		all.set("Content-Length", String(body.byteLength));
	}

	if (!all.has("CF-Connecting-IP")) {
		all.set("CF-Connecting-IP", `test-${++addresses}`);
	}

	return exports.default.fetch(
		new Request(`https://relay.test/lobby/${code}/store/${name}`, { method, headers: all, body }),
	);
}

// A turn of the event loop, for a frame that must not arrive.
export function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 50));
}
