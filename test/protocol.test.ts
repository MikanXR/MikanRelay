import { describe, expect, it } from "vitest";

import { decodeCode, encodeCode, normalizeCode, randomCode } from "../src/code";
import {
	CloseReason,
	FrameType,
	MAX_VALUE_BYTES,
	MalformedFrame,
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
		const hello = decodeHello(encodeHello({ version: 1, secret, memberCap: 6, name: "Jasper ジャスパー" }));

		expect(hello).toEqual({ version: 1, secret, memberCap: 6, name: "Jasper ジャスパー" });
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
		};

		expect(decodeRelayFrame(encodeWelcome(welcome))).toEqual({ type: FrameType.Welcome, ...welcome });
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
		const hello = encodeHello({ version: 1, secret: new Uint8Array(32), memberCap: 2, name: "n" });

		expect(() => decodeHello(hello.subarray(0, hello.length - 1))).toThrow(MalformedFrame);
		expect(() => decodeHello(Uint8Array.of(...hello, 0))).toThrow(MalformedFrame);
		expect(() =>
			decodeHello(encodeHello({ version: 1, secret: new Uint8Array(32), memberCap: 2, name: "n".repeat(64) })),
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
