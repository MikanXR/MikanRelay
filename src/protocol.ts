// The wire protocol's constants and its frame codec. docs/protocol.md is the
// contract, and every value here is one it states.

// The newest version the relay speaks, the oldest it still accepts, the
// first that knows the TURN frames, the first that knows held lobbies, and
// the first that knows the store.
export const PROTOCOL_VERSION = 4;
export const MIN_PROTOCOL_VERSION = 1;
export const TURN_PROTOCOL_VERSION = 2;
export const HOLD_PROTOCOL_VERSION = 3;
export const STORE_PROTOCOL_VERSION = 4;

export const SECRET_BYTES = 32;
export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 16;
export const MAX_NAME_BYTES = 63;
export const MAX_KEY_BYTES = 64;
export const MAX_VALUE_BYTES = 1024;
export const MAX_KEYS = 32;
export const MAX_FRAME_BYTES = 1024 * 1024;
export const MAX_CONTROL_FRAMES_PER_SECOND = 20;
export const HELLO_TIMEOUT_MS = 10_000;

// How long a held lobby's code stays its holder's after the owner leaves.
export const HOLD_MS = 30 * 24 * 60 * 60 * 1000;

// The flags a hello and a welcome end with from HOLD_PROTOCOL_VERSION on. The
// hold bit is the only one a hello may set.
export const HELLO_FLAG_HOLD = 0x01;
export const WELCOME_FLAG_HELD = 0x01;

// How long a minted TURN credential lasts, and how long a member waits
// between two mints. A request inside the wait is answered with the last list.
export const TURN_CREDENTIAL_TTL_SECONDS = 60 * 60;
export const TURN_MINT_INTERVAL_MS = 10 * 60 * 1000;
// How long a member is answered `turn_unavailable` after a mint for it failed,
// without another call to Cloudflare.
export const TURN_MINT_FAILURE_BACKOFF_MS = 30 * 1000;
// How many credentials a lobby mints over its life, and how many every lobby
// together mints in one UTC day where the relay's configuration names no
// other figure.
export const TURN_LOBBY_MINT_BUDGET = 64;
export const TURN_DAILY_MINT_BUDGET = 500;

// The store: how many random bytes a member's token is drawn from, how many
// hex characters name an object, and what one object, one member, and one
// lobby may hold.
export const STORE_TOKEN_BYTES = 16;
export const STORE_NAME_HEX_CHARS = 32;
export const MAX_STORE_FILE_BYTES = 90 * 1024 * 1024;
export const MAX_STORE_MEMBER_OBJECTS = 8;
export const MAX_STORE_MEMBER_BYTES = 256 * 1024 * 1024;
export const MAX_STORE_LOBBY_BYTES = 1024 * 1024 * 1024;

// What the width of a count or a length field holds.
export const MAX_TURN_SERVERS = 255;
export const MAX_STR8_BYTES = 255;
export const MAX_STR16_BYTES = 65_535;

// An unreliable frame is dropped for a member whose socket holds more than
// this unsent.
export const SHED_BUFFERED_BYTES = 256 * 1024;

// The peer frame's header: the type byte and the member id.
export const PEER_HEADER_BYTES = 9;

export enum FrameType {
	Hello = 0x01,
	SetLobbyData = 0x02,
	SetMemberData = 0x03,
	TurnRequest = 0x04,
	Reliable = 0x10,
	Unreliable = 0x11,
	Welcome = 0x81,
	MemberJoined = 0x82,
	MemberLeft = 0x83,
	LobbyData = 0x84,
	MemberData = 0x85,
	TurnServers = 0x86,
	Closed = 0x8e,
	Error = 0x8f,
}

export enum CloseReason {
	OwnerLeft = 1,
	NoHello = 2,
	BadVersion = 3,
	AlreadyPresent = 4,
	Malformed = 5,
	Rate = 6,
	Full = 7,
	OwnerAway = 8,
	NotHeld = 9,
}

export enum ErrorCode {
	NotOwner = 1,
	TooManyKeys = 2,
	TurnUnavailable = 3,
}

export enum TurnServerKind {
	Stun = 0,
	TurnUdp = 1,
	TurnTcp = 2,
	TurnTls = 3,
}

// One address a member can try. The username and the credential are empty
// for STUN. `kind` is a number, since a client meets kinds it does not know.
export interface TurnServer {
	kind: number;
	host: string;
	port: number;
	username: string;
	credential: string;
}

export interface Hello {
	version: number;
	secret: Uint8Array;
	memberCap: number;
	name: string;
	// Whether the lobby this member creates is to be held. False below
	// HOLD_PROTOCOL_VERSION, where the frame has no flags.
	hold: boolean;
}

export interface DataWrite {
	key: string;
	value: string;
}

export interface MemberRecord {
	id: bigint;
	name: string;
	data: Map<string, string>;
}

export interface Welcome {
	version: number;
	self: bigint;
	lobby: bigint;
	owner: bigint;
	memberCap: number;
	dataCenter: string;
	members: MemberRecord[];
	data: Map<string, string>;
	// Whether the lobby is held. Not sent below HOLD_PROTOCOL_VERSION.
	held: boolean;
	// The member's token for the store, empty where the relay has none, and
	// the most bytes one stored object may hold. Not sent below
	// STORE_PROTOCOL_VERSION.
	storeToken: string;
	storeFileCap: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// A frame that does not parse. The reader throws it and the caller closes the
// connection as malformed.
export class MalformedFrame extends Error {}

class Reader {
	private offset = 0;
	private readonly view: DataView;

	constructor(private readonly bytes: Uint8Array) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	private take(count: number): number {
		const start = this.offset;

		if (start + count > this.bytes.byteLength) {
			throw new MalformedFrame("the frame ends early");
		}

		this.offset += count;

		return start;
	}

	u8(): number {
		return this.view.getUint8(this.take(1));
	}

	u16(): number {
		return this.view.getUint16(this.take(2), true);
	}

	u32(): number {
		return this.view.getUint32(this.take(4), true);
	}

	u64(): bigint {
		return this.view.getBigUint64(this.take(8), true);
	}

	raw(count: number): Uint8Array {
		const start = this.take(count);

		return this.bytes.subarray(start, start + count);
	}

	text(length: number, limit: number): string {
		if (length > limit) {
			throw new MalformedFrame("a string passes its limit");
		}

		try {
			return decoder.decode(this.raw(length));
		} catch {
			throw new MalformedFrame("a string is not UTF-8");
		}
	}

	str8(limit: number): string {
		return this.text(this.u8(), limit);
	}

	str16(limit: number): string {
		return this.text(this.u16(), limit);
	}

	atEnd(): boolean {
		return this.offset === this.bytes.byteLength;
	}

	end(): void {
		if (this.offset !== this.bytes.byteLength) {
			throw new MalformedFrame("the frame runs long");
		}
	}
}

class Writer {
	private readonly parts: Uint8Array[] = [];

	u8(value: number): this {
		this.parts.push(Uint8Array.of(value));

		return this;
	}

	u16(value: number): this {
		const bytes = new Uint8Array(2);

		new DataView(bytes.buffer).setUint16(0, value, true);
		this.parts.push(bytes);

		return this;
	}

	u32(value: number): this {
		const bytes = new Uint8Array(4);

		new DataView(bytes.buffer).setUint32(0, value, true);
		this.parts.push(bytes);

		return this;
	}

	u64(value: bigint): this {
		const bytes = new Uint8Array(8);

		new DataView(bytes.buffer).setBigUint64(0, value, true);
		this.parts.push(bytes);

		return this;
	}

	raw(bytes: Uint8Array): this {
		this.parts.push(bytes);

		return this;
	}

	str8(text: string): this {
		const bytes = encoder.encode(text);

		return this.u8(bytes.byteLength).raw(bytes);
	}

	str16(text: string): this {
		const bytes = encoder.encode(text);

		return this.u16(bytes.byteLength).raw(bytes);
	}

	data(data: Map<string, string>): this {
		this.u8(data.size);

		for (const [key, value] of data) {
			this.str8(key).str16(value);
		}

		return this;
	}

	finish(): Uint8Array {
		let size = 0;

		for (const part of this.parts) {
			size += part.byteLength;
		}

		const frame = new Uint8Array(size);
		let offset = 0;

		for (const part of this.parts) {
			frame.set(part, offset);
			offset += part.byteLength;
		}

		return frame;
	}
}

export function byteLength(text: string): number {
	return encoder.encode(text).byteLength;
}

// What a member sends.

export function decodeHello(frame: Uint8Array): Hello {
	const reader = new Reader(frame);

	reader.u8();

	const hello: Hello = {
		version: reader.u16(),
		secret: reader.raw(SECRET_BYTES).slice(),
		memberCap: reader.u8(),
		name: "",
		hold: false,
	};

	hello.name = reader.str8(MAX_NAME_BYTES);

	// A hello that names a later version than the relay speaks may be shaped
	// as an earlier one, and is refused for its version, not its shape. So the
	// flags are read where they are present.
	if (hello.version >= HOLD_PROTOCOL_VERSION && !reader.atEnd()) {
		const flags = reader.u8();

		if ((flags & ~HELLO_FLAG_HOLD) !== 0) {
			throw new MalformedFrame("a hello sets a flag the relay does not know");
		}

		hello.hold = (flags & HELLO_FLAG_HOLD) !== 0;
	}

	reader.end();

	return hello;
}

export function decodeDataWrite(frame: Uint8Array): DataWrite {
	const reader = new Reader(frame);

	reader.u8();

	const write: DataWrite = { key: reader.str8(MAX_KEY_BYTES), value: "" };

	write.value = reader.str16(MAX_VALUE_BYTES);
	reader.end();

	if (write.key.length === 0) {
		throw new MalformedFrame("a key is empty");
	}

	return write;
}

export function decodeTurnRequest(frame: Uint8Array): void {
	const reader = new Reader(frame);

	reader.u8();
	reader.end();
}

export function encodeHello(hello: Hello): Uint8Array {
	const writer = new Writer()
		.u8(FrameType.Hello)
		.u16(hello.version)
		.raw(hello.secret)
		.u8(hello.memberCap)
		.str8(hello.name);

	if (hello.version >= HOLD_PROTOCOL_VERSION) {
		writer.u8(hello.hold ? HELLO_FLAG_HOLD : 0);
	}

	return writer.finish();
}

export function encodeDataWrite(
	type: FrameType.SetLobbyData | FrameType.SetMemberData,
	key: string,
	value: string,
): Uint8Array {
	return new Writer().u8(type).str8(key).str16(value).finish();
}

export function encodePeer(
	type: FrameType.Reliable | FrameType.Unreliable,
	member: bigint,
	payload: Uint8Array,
): Uint8Array {
	return new Writer().u8(type).u64(member).raw(payload).finish();
}

export function encodeTurnRequest(): Uint8Array {
	return new Writer().u8(FrameType.TurnRequest).finish();
}

// What the relay sends.

export function encodeWelcome(welcome: Welcome): Uint8Array {
	const writer = new Writer()
		.u8(FrameType.Welcome)
		.u16(welcome.version)
		.u64(welcome.self)
		.u64(welcome.lobby)
		.u64(welcome.owner)
		.u8(welcome.memberCap)
		.str8(welcome.dataCenter)
		.u8(welcome.members.length);

	for (const member of welcome.members) {
		writer.u64(member.id).str8(member.name).data(member.data);
	}

	writer.data(welcome.data);

	if (welcome.version >= HOLD_PROTOCOL_VERSION) {
		writer.u8(welcome.held ? WELCOME_FLAG_HELD : 0);
	}

	if (welcome.version >= STORE_PROTOCOL_VERSION) {
		writer.str8(welcome.storeToken).u32(welcome.storeFileCap);
	}

	return writer.finish();
}

export function encodeMemberJoined(member: bigint, name: string): Uint8Array {
	return new Writer().u8(FrameType.MemberJoined).u64(member).str8(name).finish();
}

export function encodeMemberLeft(member: bigint): Uint8Array {
	return new Writer().u8(FrameType.MemberLeft).u64(member).finish();
}

export function encodeLobbyData(key: string, value: string): Uint8Array {
	return new Writer().u8(FrameType.LobbyData).str8(key).str16(value).finish();
}

export function encodeMemberData(member: bigint, key: string, value: string): Uint8Array {
	return new Writer().u8(FrameType.MemberData).u64(member).str8(key).str16(value).finish();
}

export function encodeTurnServers(servers: TurnServer[]): Uint8Array {
	const writer = new Writer().u8(FrameType.TurnServers).u8(servers.length);

	for (const server of servers) {
		writer
			.u8(server.kind)
			.str8(server.host)
			.u16(server.port)
			.str8(server.username)
			.str16(server.credential);
	}

	return writer.finish();
}

export function encodeClosed(reason: CloseReason, text: string): Uint8Array {
	return new Writer().u8(FrameType.Closed).u8(reason).str8(text).finish();
}

export function encodeError(code: ErrorCode, text: string): Uint8Array {
	return new Writer().u8(FrameType.Error).u8(code).str8(text).finish();
}

// The relay's frames read back, for a client and the tests.

function readData(reader: Reader): Map<string, string> {
	const data = new Map<string, string>();
	const count = reader.u8();

	for (let index = 0; index < count; index++) {
		const key = reader.str8(MAX_KEY_BYTES);

		data.set(key, reader.str16(MAX_VALUE_BYTES));
	}

	return data;
}

export type RelayFrame =
	| ({ type: FrameType.Welcome } & Welcome)
	| { type: FrameType.MemberJoined; member: bigint; name: string }
	| { type: FrameType.MemberLeft; member: bigint }
	| { type: FrameType.LobbyData; key: string; value: string }
	| { type: FrameType.MemberData; member: bigint; key: string; value: string }
	| { type: FrameType.Reliable; member: bigint; payload: Uint8Array }
	| { type: FrameType.Unreliable; member: bigint; payload: Uint8Array }
	| { type: FrameType.TurnServers; servers: TurnServer[] }
	| { type: FrameType.Closed; reason: number; text: string }
	| { type: FrameType.Error; code: number; text: string };

export function decodeRelayFrame(frame: Uint8Array): RelayFrame {
	const reader = new Reader(frame);
	const type = reader.u8();

	switch (type) {
		case FrameType.Welcome: {
			const version = reader.u16();
			const self = reader.u64();
			const lobby = reader.u64();
			const owner = reader.u64();
			const memberCap = reader.u8();
			const dataCenter = reader.str8(255);
			const members: MemberRecord[] = [];
			const count = reader.u8();

			for (let index = 0; index < count; index++) {
				const id = reader.u64();
				const name = reader.str8(MAX_NAME_BYTES);

				members.push({ id, name, data: readData(reader) });
			}

			const data = readData(reader);
			const held = version >= HOLD_PROTOCOL_VERSION && (reader.u8() & WELCOME_FLAG_HELD) !== 0;
			const stores = version >= STORE_PROTOCOL_VERSION;
			const storeToken = stores ? reader.str8(MAX_STR8_BYTES) : "";
			const storeFileCap = stores ? reader.u32() : 0;

			reader.end();

			return {
				type,
				version,
				self,
				lobby,
				owner,
				memberCap,
				dataCenter,
				members,
				data,
				held,
				storeToken,
				storeFileCap,
			};
		}

		case FrameType.MemberJoined: {
			const member = reader.u64();
			const name = reader.str8(MAX_NAME_BYTES);

			reader.end();

			return { type, member, name };
		}

		case FrameType.MemberLeft: {
			const member = reader.u64();

			reader.end();

			return { type, member };
		}

		case FrameType.LobbyData: {
			const key = reader.str8(MAX_KEY_BYTES);
			const value = reader.str16(MAX_VALUE_BYTES);

			reader.end();

			return { type, key, value };
		}

		case FrameType.MemberData: {
			const member = reader.u64();
			const key = reader.str8(MAX_KEY_BYTES);
			const value = reader.str16(MAX_VALUE_BYTES);

			reader.end();

			return { type, member, key, value };
		}

		case FrameType.Reliable:
		case FrameType.Unreliable: {
			const member = reader.u64();

			return { type, member, payload: frame.subarray(PEER_HEADER_BYTES) };
		}

		case FrameType.TurnServers: {
			const servers: TurnServer[] = [];
			const count = reader.u8();

			for (let index = 0; index < count; index++) {
				const kind = reader.u8();
				const host = reader.str8(MAX_STR8_BYTES);
				const port = reader.u16();
				const username = reader.str8(MAX_STR8_BYTES);

				servers.push({ kind, host, port, username, credential: reader.str16(MAX_STR16_BYTES) });
			}

			reader.end();

			return { type, servers };
		}

		case FrameType.Closed: {
			const reason = reader.u8();
			const text = reader.str8(255);

			reader.end();

			return { type, reason, text };
		}

		case FrameType.Error: {
			const code = reader.u8();
			const text = reader.str8(255);

			reader.end();

			return { type, code, text };
		}

		default:
			throw new MalformedFrame(`unknown frame type ${type}`);
	}
}
