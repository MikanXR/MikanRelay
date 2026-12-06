import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MINT_BUDGET_NAME, type MintBudget } from "../src/budget";
import type { Lobby, RelayEnv } from "../src/lobby";
import {
	CloseReason,
	ErrorCode,
	FrameType,
	MIN_PROTOCOL_VERSION,
	TURN_CREDENTIAL_TTL_SECONDS,
	TURN_DAILY_MINT_BUDGET,
	TURN_LOBBY_MINT_BUDGET,
	TURN_MINT_FAILURE_BACKOFF_MS,
	TURN_MINT_INTERVAL_MS,
	TurnServerKind,
	decodeRelayFrame,
	encodeTurnServers,
} from "../src/protocol";
import { dailyMintBudget, parseIceServers } from "../src/turn";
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

const AUTHORIZATION = `Bearer ${testEnv.TURN_KEY_API_TOKEN}`;

function revokeUrl(username: string): string {
	return `${MINT_ORIGIN}/v1/turn/keys/${testEnv.TURN_KEY_ID}/credentials/${username}/revoke`;
}

// The mints and the revokes the relay has asked for, each answered by
// `answer` or `revokeAnswer` in place of Cloudflare. Any other outbound
// request goes out as it would.
// A call is kept as plain values, since the request itself belongs to the
// lobby's object and cannot be read from a test.
interface Mint {
	url: string;
	method: string;
	authorization: string | null;
	body: unknown;
}

interface Revoke {
	url: string;
	method: string;
	authorization: string | null;
}

let mints: Mint[] = [];
let revokes: Revoke[] = [];
let answer: () => Response;
let revokeAnswer: () => Response;

// An answer whose every mint carries its own username: `user-1`, `user-2`,
// and so on.
function numbered(): () => Response {
	let count = 0;

	return () => {
		const username = `user-${++count}`;

		return Response.json(
			{ iceServers: [CANNED.iceServers[0], { ...CANNED.iceServers[1], username }] },
			{ status: 201 },
		);
	};
}

const budgetStub = () => (env as Env).MINT_BUDGET.getByName(MINT_BUDGET_NAME);

// Sets the daily budget the relay's counter reads from its configuration.
function setDailyBudget(configured: unknown): Promise<void> {
	return runInDurableObject(budgetStub(), (instance: MintBudget) => {
		const holder = instance as unknown as { env: Record<string, unknown> };

		holder.env = { ...holder.env, TURN_DAILY_MINT_BUDGET: configured };
	});
}

function storedDays(): Promise<Map<string, number>> {
	return runInDurableObject(budgetStub(), (_instance: MintBudget, state) => state.storage.list<number>());
}

function storedGrants(stub: DurableObjectStub<Lobby>): Promise<Map<string, { username: string }>> {
	return runInDurableObject(stub, (_instance: Lobby, state) =>
		state.storage.list<{ username: string }>({ prefix: "turn:" }),
	);
}

// Ages every grant of the lobby past the wait, in place of a 10 minute one.
function ageGrants(stub: DurableObjectStub<Lobby>): Promise<void> {
	return runInDurableObject(stub, async (_instance: Lobby, state) => {
		for (const [key, grant] of await state.storage.list<{ minted: number }>({ prefix: "turn:" })) {
			await state.storage.put(key, { ...grant, minted: grant.minted - TURN_MINT_INTERVAL_MS });
		}
	});
}

beforeEach(async () => {
	const outbound = globalThis.fetch;

	// The relay's count starts each test empty, under the configured budget.
	await runInDurableObject(budgetStub(), (_instance: MintBudget, state) => state.storage.deleteAll());
	await setDailyBudget(TURN_DAILY_MINT_BUDGET);

	mints = [];
	revokes = [];
	answer = () => Response.json(CANNED, { status: 201 });
	revokeAnswer = () => new Response(null, { status: 204 });
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input, init);

		if (!request.url.startsWith(MINT_ORIGIN)) {
			return outbound(input, init);
		}

		if (request.url.endsWith("/revoke")) {
			revokes.push({
				url: request.url,
				method: request.method,
				authorization: request.headers.get("Authorization"),
			});

			return revokeAnswer();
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

		await ageGrants(stub);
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

describe("a TURN credential", () => {
	it("is revoked when its member leaves", async () => {
		const { owner, code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		member.turnRequest();
		await member.next(FrameType.TurnServers);
		expect(revokes).toHaveLength(0);

		member.socket.close(1000);
		await owner.next(FrameType.MemberLeft);
		await settle();
		expect(revokes).toEqual([{ url: revokeUrl(USERNAME), method: "POST", authorization: AUTHORIZATION }]);
		expect((await storedGrants(stub)).size).toBe(0);
	});

	it("is revoked for every member when the owner leaves", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		answer = numbered();
		owner.turnRequest();
		await owner.next(FrameType.TurnServers);
		member.turnRequest();
		await member.next(FrameType.TurnServers);

		owner.socket.close(1000);
		await member.untilClosed();
		await settle();
		expect(revokes.map((revoke) => revoke.url).sort()).toEqual([revokeUrl("user-1"), revokeUrl("user-2")]);
	});

	it("is revoked when a newer one replaces it", async () => {
		const { owner, stub } = await createLobby();

		answer = numbered();
		owner.turnRequest();
		await owner.next(FrameType.TurnServers);
		await ageGrants(stub);
		owner.turnRequest();
		await owner.next(FrameType.TurnServers);
		await settle();

		expect(revokes.map((revoke) => revoke.url)).toEqual([revokeUrl("user-1")]);
		expect([...(await storedGrants(stub)).values()].map((grant) => grant.username)).toEqual(["user-2"]);
	});

	it("is forgotten when its revoke fails, and nothing throws", async () => {
		const { owner, code, stub } = await createLobby();
		const answers = [
			() => new Response("no", { status: 500 }),
			() => {
				throw new Error("unreachable");
			},
		];

		for (const next of answers) {
			const { member } = await join(code, "guest");

			revokeAnswer = next;
			member.turnRequest();
			await member.next(FrameType.TurnServers);
			member.socket.close(1000);
			await owner.next(FrameType.MemberLeft);
			await settle();
			expect((await storedGrants(stub)).size).toBe(0);
		}

		expect(revokes).toHaveLength(2);
		owner.setMemberData("k", "v");
		await owner.next(FrameType.MemberData);
		expect(owner.closed).toBe(false);
	});

	it("is revoked by the sweep when its member is not in the lobby", async () => {
		const { owner, code, stub } = await createLobby();
		const stray = (username: string) =>
			runInDurableObject(stub, (_instance: Lobby, state) =>
				state.storage.put("turn:12345", { minted: Date.now(), username, servers: [] }),
			);

		answer = numbered();
		owner.turnRequest();
		await owner.next(FrameType.TurnServers);

		// A departure sweeps.
		await stray("stray-a");

		const { member } = await join(code, "guest");

		member.socket.close(1000);
		await owner.next(FrameType.MemberLeft);
		await settle();
		expect(revokes.map((revoke) => revoke.url)).toEqual([revokeUrl("stray-a")]);

		// So does the object's start, at the first event after it left memory.
		await stray("stray-b");
		await evictDurableObject(stub);
		owner.setMemberData("k", "v");
		await owner.next(FrameType.MemberData);
		await settle();
		expect(revokes.map((revoke) => revoke.url)).toEqual([revokeUrl("stray-a"), revokeUrl("stray-b")]);

		// The grant of a member still here is left alone.
		expect([...(await storedGrants(stub)).values()].map((grant) => grant.username)).toEqual(["user-1"]);
	});
});

describe("the lobby's mint budget", () => {
	it("refuses the mint past it with no call, and outlasts the object's memory", async () => {
		const { owner, code, stub } = await createLobby();
		const members = [owner];

		for (const name of ["a", "b", "c"]) {
			members.push((await join(code, name)).member);
		}

		// Each member's requests stay under the control frame limit.
		for (let round = 0; round < TURN_LOBBY_MINT_BUDGET / members.length; round++) {
			for (const member of members) {
				member.turnRequest();
				await member.next(FrameType.TurnServers);
			}

			await ageGrants(stub);
		}

		expect(mints).toHaveLength(TURN_LOBBY_MINT_BUDGET);

		owner.turnRequest();
		expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });

		await evictDurableObject(stub);
		members[1].turnRequest();
		expect(await members[1].next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		expect(mints).toHaveLength(TURN_LOBBY_MINT_BUDGET);
		expect(owner.closed).toBe(false);

		// A refusal spends nothing of the relay's day.
		expect([...(await storedDays()).values()]).toEqual([TURN_LOBBY_MINT_BUDGET]);
	});
});

describe("the relay's mint budget", () => {
	it("is shared by every lobby, spent by a mint that succeeds, and new each UTC day", async () => {
		const first = await createLobby();
		const second = await createLobby();
		const { member: guest } = await join(first.code, "guest");

		await setDailyBudget(2);

		first.owner.turnRequest();
		await first.owner.next(FrameType.TurnServers);

		// A mint that fails gives back what it took.
		answer = () => new Response("no", { status: 500 });
		second.owner.turnRequest();
		expect(await second.owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		expect([...(await storedDays()).values()]).toEqual([1]);

		answer = () => Response.json(CANNED, { status: 201 });
		await runInDurableObject(second.stub, (instance: Lobby) => instance.failedMints.clear());
		second.owner.turnRequest();
		await second.owner.next(FrameType.TurnServers);
		expect(mints).toHaveLength(3);

		// The day is spent, for a lobby that has minted once as for any other.
		guest.turnRequest();
		expect(await guest.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		expect(mints).toHaveLength(3);
		expect(guest.closed).toBe(false);
		expect([...(await storedDays()).values()]).toEqual([2]);

		// Refused once, the lobby does not ask the budget again that day, even
		// with room made in it.
		await setDailyBudget(3);
		guest.turnRequest();
		expect(await guest.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TurnUnavailable });
		expect(mints).toHaveLength(3);
		expect([...(await storedDays()).values()]).toEqual([2]);
		await setDailyBudget(2);

		// The count is moved to a day gone by in place of waiting for midnight,
		// and the lobby's memory of its refusal with it.
		await runInDurableObject(budgetStub(), async (_instance: MintBudget, state) => {
			await state.storage.deleteAll();
			await state.storage.put("day:2000-01-01", 2);
		});
		await runInDurableObject(first.stub, (instance: Lobby) => {
			instance.relayRefusedDay = "2000-01-01";
		});
		guest.turnRequest();
		expect((await guest.next(FrameType.TurnServers)).servers).toEqual(EXPECTED);
		expect(mints).toHaveLength(4);
		expect([...(await storedDays()).entries()]).toEqual([[`day:${new Date().toISOString().slice(0, 10)}`, 1]]);
	});

	it("is the default where the configured figure is not a positive integer", () => {
		for (const configured of [undefined, null, 0, "0", -3, "-3", 1.5, "1.5", "many", "", Number.NaN, true]) {
			expect(dailyMintBudget(configured)).toBe(TURN_DAILY_MINT_BUDGET);
		}

		expect(dailyMintBudget(7)).toBe(7);
		expect(dailyMintBudget("7")).toBe(7);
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
