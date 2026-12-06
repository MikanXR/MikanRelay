import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Lobby, RelayEnv } from "../src/lobby";
import {
	CloseReason,
	ErrorCode,
	FrameType,
	MIN_PROTOCOL_VERSION,
	TURN_CREDENTIAL_TTL_SECONDS,
	TURN_MINT_FAILURE_BACKOFF_MS,
	TURN_MINT_INTERVAL_MS,
	TurnServerKind,
	decodeRelayFrame,
	encodeTurnServers,
} from "../src/protocol";
import { parseIceServers } from "../src/turn";
import { createLobby, join, settle } from "./client";

const USERNAME = "canned-username";
const CREDENTIAL = "canned-credential";

// Cloudflare's answer in the shape its documentation shows.
const CANNED = {
	iceServers: [
		{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"] },
		{
			urls: [
				"turn:turn.cloudflare.com:3478?transport=udp",
				"turn:turn.cloudflare.com:3478?transport=tcp",
				"turns:turn.cloudflare.com:5349?transport=tcp",
				"turn:turn.cloudflare.com:443?transport=udp",
				"turn:turn.cloudflare.com:80?transport=tcp",
				"turns:turn.cloudflare.com:443?transport=tcp",
			],
			username: USERNAME,
			credential: CREDENTIAL,
		},
	],
};

const stun = (port: number) => ({
	kind: TurnServerKind.Stun,
	host: "stun.cloudflare.com",
	port,
	username: "",
	credential: "",
});

const turn = (kind: TurnServerKind, port: number) => ({
	kind,
	host: "turn.cloudflare.com",
	port,
	username: USERNAME,
	credential: CREDENTIAL,
});

const EXPECTED = [
	stun(3478),
	stun(443),
	turn(TurnServerKind.TurnUdp, 3478),
	turn(TurnServerKind.TurnTcp, 3478),
	turn(TurnServerKind.TurnTls, 5349),
	turn(TurnServerKind.TurnUdp, 443),
	turn(TurnServerKind.TurnTcp, 80),
	turn(TurnServerKind.TurnTls, 443),
];

const testEnv = env as RelayEnv;
const MINT_ORIGIN = "https://rtc.live.cloudflare.com";
const MINT_URL = `${MINT_ORIGIN}/v1/turn/keys/${testEnv.TURN_KEY_ID}/credentials/generate-ice-servers`;

// The mints the relay has asked for, each answered by `answer` in place of
// Cloudflare. Any other outbound request goes out as it would.
// A mint is kept as plain values, since the request itself belongs to the
// lobby's object and cannot be read from a test.
interface Mint {
	url: string;
	method: string;
	authorization: string | null;
	body: unknown;
}

let mints: Mint[] = [];
let answer: () => Response;

beforeEach(() => {
	const outbound = globalThis.fetch;

	mints = [];
	answer = () => Response.json(CANNED, { status: 201 });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);

		if (!request.url.startsWith(MINT_ORIGIN)) {
			return outbound(input, init);
		}

		mints.push({
			url: request.url,
			method: request.method,
			authorization: request.headers.get("Authorization"),
			body: await request.json(),
		});

		return answer();
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a turn request", () => {
	it("is answered with the servers Cloudflare minted", async () => {
		const { owner } = await createLobby();

		owner.turnRequest();
		expect((await owner.next(FrameType.TurnServers)).servers).toEqual(EXPECTED);

		expect(mints).toEqual([
			{
				url: MINT_URL,
				method: "POST",
				authorization: `Bearer ${testEnv.TURN_KEY_API_TOKEN}`,
				body: { ttl: TURN_CREDENTIAL_TTL_SECONDS },
			},
		]);
	});

	it("is answered from the last mint inside the wait, with no second call", async () => {
		const { owner, code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		owner.turnRequest();
		await owner.next(FrameType.TurnServers);
		owner.turnRequest();
		expect((await owner.next(FrameType.TurnServers)).servers).toEqual(EXPECTED);
		expect(mints).toHaveLength(1);

		// The wait is each member's own, and it outlasts the object's memory.
		member.turnRequest();
		await member.next(FrameType.TurnServers);
		expect(mints).toHaveLength(2);

		await evictDurableObject(stub);
		owner.turnRequest();
		expect((await owner.next(FrameType.TurnServers)).servers).toEqual(EXPECTED);
		expect(mints).toHaveLength(2);
	});

	it("mints again once the wait has passed", async () => {
		const { owner, stub } = await createLobby();

		owner.turnRequest();
		await owner.next(FrameType.TurnServers);

		// The grant is aged past the wait in place of a 10 minute one.
		await runInDurableObject(stub, async (_instance: Lobby, state) => {
			for (const [key, grant] of await state.storage.list<{ minted: number }>({ prefix: "turn:" })) {
				await state.storage.put(key, { ...grant, minted: grant.minted - TURN_MINT_INTERVAL_MS });
			}
		});
		owner.turnRequest();
		await owner.next(FrameType.TurnServers);
		expect(mints).toHaveLength(2);
	});

	it("shares one mint between requests that arrive during it", async () => {
		const { owner } = await createLobby();

		owner.turnRequest();
		owner.turnRequest();
		await owner.next(FrameType.TurnServers);
		await owner.next(FrameType.TurnServers);
		expect(mints).toHaveLength(1);
	});

	it("is refused as unavailable with no TURN key set, and the connection stays open", async () => {
		const { owner, stub } = await createLobby();

		await runInDurableObject(stub, (instance: Lobby) => {
			const holder = instance as unknown as { env: RelayEnv };

			const { TURN_KEY_ID: _id, TURN_KEY_API_TOKEN: _token, ...rest } = holder.env;

			holder.env = rest as RelayEnv;
		});
		owner.turnRequest();
		expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		expect(mints).toHaveLength(0);

		owner.setMemberData("k", "v");
		await owner.next(FrameType.MemberData);
		expect(owner.closed).toBe(false);
	});

	it("is refused as unavailable when Cloudflare answers with an error", async () => {
		for (const status of [401, 500]) {
			const { owner } = await createLobby();

			mints.length = 0;
			answer = () => new Response("no", { status });
			owner.turnRequest();
			expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
			expect(mints).toHaveLength(1);
			expect(owner.closed).toBe(false);
		}
	});

	it("does not call Cloudflare again for a member whose mint just failed", async () => {
		const { owner, stub } = await createLobby();

		answer = () => new Response("no", { status: 500 });
		owner.turnRequest();
		expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });

		// Cloudflare has recovered, but the member is still inside the wait.
		answer = () => Response.json(CANNED, { status: 201 });
		owner.turnRequest();
		expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		expect(mints).toHaveLength(1);

		// The failure is aged past the wait in place of a 30 second one.
		await runInDurableObject(stub, (instance: Lobby) => {
			for (const [member, failed] of instance.failedMints) {
				instance.failedMints.set(member, failed - TURN_MINT_FAILURE_BACKOFF_MS);
			}
		});
		owner.turnRequest();
		expect((await owner.next(FrameType.TurnServers)).servers).toEqual(EXPECTED);
		expect(mints).toHaveLength(2);
	});

	it("is refused as unavailable when the mint fails or answers nothing of use", async () => {
		const { owner, stub } = await createLobby();
		const answers = [
			() => {
				throw new Error("unreachable");
			},
			() => new Response("not json", { status: 201 }),
			() => Response.json({ iceServers: [{ urls: ["http://example.com"] }] }, { status: 201 }),
		];

		for (const next of answers) {
			// Each answer is tried as a first failure.
			await runInDurableObject(stub, (instance: Lobby) => instance.failedMints.clear());
			answer = next;
			owner.turnRequest();
			expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		}

		expect(owner.closed).toBe(false);
	});

	it("closes a version 1 member as malformed", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest", MIN_PROTOCOL_VERSION);

		member.turnRequest();
		await member.untilClosed();
		expect(member.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.Malformed }),
		);
		expect(mints).toHaveLength(0);
		expect(await owner.next(FrameType.MemberLeft)).toMatchObject({ member: member.id });
	});

	it("closes a member that sends it with fields", async () => {
		const { owner } = await createLobby();

		owner.socket.send(Uint8Array.of(FrameType.TurnRequest, 0));
		await owner.untilClosed();
		expect(owner.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.Malformed }),
		);
	});

	it("leaves nothing in storage for a member that left", async () => {
		const { code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		member.turnRequest();
		await member.next(FrameType.TurnServers);
		member.socket.close(1000);
		await settle();
		expect(
			await runInDurableObject(
				stub,
				async (_instance: Lobby, state) => (await state.storage.list({ prefix: "turn:" })).size,
			),
		).toBe(0);
	});
});

describe("an ICE server list", () => {
	it("round trips as a frame", () => {
		expect(decodeRelayFrame(encodeTurnServers(EXPECTED))).toEqual({ type: FrameType.TurnServers, servers: EXPECTED });
	});

	it("is read one server to a URL, skipping a URL that does not parse", () => {
		expect(
			parseIceServers({
				iceServers: [
					{ urls: "stun:stun.example.org" },
					{
						urls: [
							"turn:turn.example.org",
							"turns:turn.example.org",
							"turn:[2001:db8::1]:3478?transport=tcp",
							"turn:turn.example.org:3478?transport=sctp",
							"turn:turn.example.org:70000",
							"https://turn.example.org",
							7,
						],
						username: "u",
						credential: "c",
					},
					{ username: "u" },
				],
			}),
		).toEqual([
			{ kind: TurnServerKind.Stun, host: "stun.example.org", port: 3478, username: "", credential: "" },
			{ kind: TurnServerKind.TurnUdp, host: "turn.example.org", port: 3478, username: "u", credential: "c" },
			{ kind: TurnServerKind.TurnTls, host: "turn.example.org", port: 5349, username: "u", credential: "c" },
			{ kind: TurnServerKind.TurnTcp, host: "2001:db8::1", port: 3478, username: "u", credential: "c" },
		]);
	});

	it("is nothing where the answer is not one", () => {
		expect(parseIceServers(null)).toBeUndefined();
		expect(parseIceServers({ iceServers: { urls: [] } })).toBeUndefined();
	});
});
