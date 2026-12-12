import { describe, expect, it } from "vitest";

import { decodeCode, encodeCode, normalizeCode, randomCode } from "../src/code";
import {
	CloseReason,
	FrameType,
	HELLO_FLAG_HOLD,
	HOLD_PROTOCOL_VERSION,
	MAX_STORE_FILE_BYTES,
	MAX_VALUE_BYTES,
	MalformedFrame,
	STORE_PROTOCOL_VERSION,
	WELCOME_FLAG_HELD,
	decodeDataWrite,
	decodeHello,
	decodeRelayFrame,
	encodeClosed,
	encodeDataWrite,
	encodeHello,
	encodeMemberData,
	encodePeer,
	encodeWelcome,
} from "../src/protocol";

describe("lobby codes", () => {
	it("round trip a 40-bit id", () => {
		for (const id of [0n, 1n, 31n, 32n, (1n << 40n) - 1n, 0x12_3456_789an]) {
			const code = encodeCode(id);

			expect(code).toHaveLength(8);
			expect(decodeCode(code)).toBe(id);
		}
	});

	it("read a typed code without regard to case and look-alikes", () => {
		expect(normalizeCode("abcdefgh")).toBe("ABCDEFGH");
		expect(normalizeCode("oOiIlL00")).toBe("00111100");
	});

	it("refuse what is not a code", () => {
		expect(normalizeCode("ABCDEFG")).toBeNull();
		expect(normalizeCode("ABCDEFGHJ")).toBeNull();
		expect(normalizeCode("ABCDEFGU")).toBeNull();
		expect(normalizeCode("ABCD-FGH")).toBeNull();
	});

	it("draw canonical codes", () => {
		for (let draw = 0; draw < 100; draw++) {
			const code = randomCode();

			expect(normalizeCode(code)).toBe(code);
		}
	});
});

describe("frames", () => {
	it("round trip a hello", () => {
		const secret = crypto.getRandomValues(new Uint8Array(32));
		const sent = { version: 1, secret, memberCap: 6, name: "Jasper ジャスパー", hold: false };

		expect(decodeHello(encodeHello(sent))).toEqual(sent);
	});

	it("round trip a hello that holds its lobby", () => {
		const secret = crypto.getRandomValues(new Uint8Array(32));

		for (const hold of [false, true]) {
			const sent = { version: HOLD_PROTOCOL_VERSION, secret, memberCap: 2, name: "editor", hold };
			const frame = encodeHello(sent);

			expect(frame.at(-1)).toBe(hold ? HELLO_FLAG_HOLD : 0);
			expect(decodeHello(frame)).toEqual(sent);
		}
	});

	it("leave an earlier hello as it was", () => {
		const secret = new Uint8Array(32);
		const earlier = encodeHello({ version: 2, secret, memberCap: 2, name: "n", hold: true });
		const later = encodeHello({ version: HOLD_PROTOCOL_VERSION, secret, memberCap: 2, name: "n", hold: true });

		// No flags below the version that knows them, so the hold is not sent.
		expect(later).toHaveLength(earlier.length + 1);
		expect(decodeHello(earlier).hold).toBe(false);
		expect(() => decodeHello(Uint8Array.of(...earlier, HELLO_FLAG_HOLD))).toThrow(MalformedFrame);
	});

	it("read a later version's hello in an earlier shape, for its version to be refused", () => {
		const frame = encodeHello({ version: 2, secret: new Uint8Array(32), memberCap: 2, name: "n", hold: false });

		new DataView(frame.buffer).setUint16(1, 99, true);
		expect(decodeHello(frame)).toMatchObject({ version: 99, hold: false });
	});

	it("refuse a hello that sets a flag it does not know", () => {
		const frame = encodeHello({
			version: HOLD_PROTOCOL_VERSION,
			secret: new Uint8Array(32),
			memberCap: 2,
			name: "n",
			hold: true,
		});

		frame[frame.length - 1] = HELLO_FLAG_HOLD | 0x02;
		expect(() => decodeHello(frame)).toThrow(MalformedFrame);
		expect(() => decodeHello(Uint8Array.of(...frame.subarray(0, frame.length - 1), 0, 0))).toThrow(MalformedFrame);
	});

	it("round trip a welcome", () => {
		const welcome = {
			version: 1,
			self: 2n,
			lobby: 0xff_ffff_ffffn,
			owner: 0xffff_ffff_ffff_ffffn,
			memberCap: 6,
			dataCenter: "SJC",
			members: [
				{ id: 0xffff_ffff_ffff_ffffn, name: "owner", data: new Map([["peer_port", "7"]]) },
				{ id: 2n, name: "", data: new Map<string, string>() },
			],
			data: new Map([["connect", "relay:18446744073709551615 47620"]]),
			held: false,
			storeToken: "",
			storeFileCap: 0,
		};

		expect(decodeRelayFrame(encodeWelcome(welcome))).toEqual({ type: FrameType.Welcome, ...welcome });

		// A held lobby is told from HOLD_PROTOCOL_VERSION on, in one byte at
		// the end. An earlier member's welcome is the same frame as before.
		const earlier = encodeWelcome({ ...welcome, held: true });
		const later = encodeWelcome({ ...welcome, version: HOLD_PROTOCOL_VERSION, held: true });

		expect(earlier).toEqual(encodeWelcome(welcome));
		expect(later).toHaveLength(earlier.length + 1);
		expect(later.at(-1)).toBe(WELCOME_FLAG_HELD);
		expect(decodeRelayFrame(later)).toEqual({
			type: FrameType.Welcome,
			...welcome,
			version: HOLD_PROTOCOL_VERSION,
			held: true,
		});
		expect(() => decodeRelayFrame(later.subarray(0, later.length - 1))).toThrow(MalformedFrame);
	});

	it("round trip a welcome that carries the store", () => {
		const welcome = {
			version: STORE_PROTOCOL_VERSION,
			self: 2n,
			lobby: 1n,
			owner: 2n,
			memberCap: 6,
			dataCenter: "",
			members: [{ id: 2n, name: "owner", data: new Map<string, string>() }],
			data: new Map<string, string>(),
			held: true,
			storeToken: "00112233445566778899aabbccddeeff",
			storeFileCap: MAX_STORE_FILE_BYTES,
		};
		const frame = encodeWelcome(welcome);
		const earlier = encodeWelcome({ ...welcome, version: HOLD_PROTOCOL_VERSION });

		// The token and the cap follow the flags, from STORE_PROTOCOL_VERSION
		// on. An earlier member's welcome is the same frame as before.
		expect(frame).toHaveLength(earlier.length + 1 + welcome.storeToken.length + 4);
		expect(new DataView(frame.buffer).getUint32(frame.length - 4, true)).toBe(MAX_STORE_FILE_BYTES);
		expect(decodeRelayFrame(frame)).toEqual({ type: FrameType.Welcome, ...welcome });
		expect(decodeRelayFrame(earlier)).toMatchObject({ held: true, storeToken: "", storeFileCap: 0 });

		// A relay with no store sends an empty token.
		expect(decodeRelayFrame(encodeWelcome({ ...welcome, storeToken: "" }))).toMatchObject({ storeToken: "" });
		expect(() => decodeRelayFrame(frame.subarray(0, frame.length - 1))).toThrow(MalformedFrame);
	});

	it("round trip the small frames", () => {
		expect(decodeRelayFrame(encodeMemberData(9n, "k", "v"))).toEqual({
			type: FrameType.MemberData,
			member: 9n,
			key: "k",
			value: "v",
		});
		expect(decodeRelayFrame(encodeClosed(CloseReason.OwnerLeft, "the owner left"))).toEqual({
			type: FrameType.Closed,
			reason: CloseReason.OwnerLeft,
			text: "the owner left",
		});
		expect(decodeRelayFrame(encodePeer(FrameType.Unreliable, 7n, Uint8Array.of(1, 2, 3)))).toEqual({
			type: FrameType.Unreliable,
			member: 7n,
			payload: Uint8Array.of(1, 2, 3),
		});
	});

	it("refuse a frame that ends early, runs long, or passes a limit", () => {
		const hello = encodeHello({ version: 1, secret: new Uint8Array(32), memberCap: 2, name: "n", hold: false });

		expect(() => decodeHello(hello.subarray(0, hello.length - 1))).toThrow(MalformedFrame);
		expect(() => decodeHello(Uint8Array.of(...hello, 0))).toThrow(MalformedFrame);
		expect(() =>
			decodeHello(
				encodeHello({ version: 1, secret: new Uint8Array(32), memberCap: 2, name: "n".repeat(64), hold: false }),
			),
		).toThrow(MalformedFrame);
		expect(() =>
			decodeDataWrite(encodeDataWrite(FrameType.SetLobbyData, "k", "v".repeat(MAX_VALUE_BYTES + 1))),
		).toThrow(MalformedFrame);
		expect(() => decodeDataWrite(encodeDataWrite(FrameType.SetLobbyData, "", "v"))).toThrow(MalformedFrame);
		expect(() => decodeRelayFrame(Uint8Array.of(0x7f))).toThrow(MalformedFrame);
	});

	it("refuse a string that is not UTF-8", () => {
		const frame = encodeDataWrite(FrameType.SetMemberData, "k", "v");

		frame[frame.length - 1] = 0xff;
		expect(() => decodeDataWrite(frame)).toThrow(MalformedFrame);
	});
});
