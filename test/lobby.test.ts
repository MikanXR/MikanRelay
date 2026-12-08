import { evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { encodeCode } from "../src/code";
import type { Lobby } from "../src/lobby";
import {
	CloseReason,
	ErrorCode,
	FrameType,
	HELLO_TIMEOUT_MS,
	HOLD_MS,
	HOLD_PROTOCOL_VERSION,
	MAX_CONTROL_FRAMES_PER_SECOND,
	MAX_KEYS,
	MIN_PROTOCOL_VERSION,
	PROTOCOL_VERSION,
	SHED_BUFFERED_BYTES,
} from "../src/protocol";
import { connect, createHeldLobby, createLobby, join, reopen, request, settle } from "./client";

// The one lobby whose creator has not said hello, found through storage since
// its code is not told until the welcome.
async function pendingLobby() {
	for (const id of await listDurableObjectIds(env.LOBBY)) {
		const stub = env.LOBBY.get(id);
		const meta = await runInDurableObject(stub, (_instance: Lobby, state) =>
			state.storage.get<{ code: string; owner?: string }>("meta"),
		);

		if (meta && !meta.owner) {
			return { stub, code: meta.code };
		}
	}

	throw new Error("no lobby is pending");
}

describe("the front door", () => {
	it("answers health with the protocol version", async () => {
		const response = await request("/health", false);

		expect(PROTOCOL_VERSION).toBe(3);
		expect(await response.json()).toEqual({ protocol_version: 3 });
	});

	it("refuses what is not a websocket upgrade", async () => {
		expect((await request("/lobby/new", false)).status).toBe(426);
	});

	it("refuses a code that is not one", async () => {
		expect((await request("/lobby/NOTACODE!")).status).toBe(400);
	});

	it("refuses a code no host holds", async () => {
		expect((await request("/lobby/00000000")).status).toBe(404);
	});

	it("knows no other path", async () => {
		expect((await request("/", false)).status).toBe(404);
	});
});

describe("a lobby", () => {
	it("is created with a code and its creator as owner", async () => {
		const { owner, welcome, code } = await createLobby(6);

		expect(code).toHaveLength(8);
		expect(welcome.self).toBe(owner.id);
		expect(welcome.owner).toBe(owner.id);
		expect(welcome.memberCap).toBe(6);
		expect(welcome.version).toBe(PROTOCOL_VERSION);
		expect(welcome.members.map((member) => member.name)).toEqual(["owner"]);
	});

	it("holds the member cap between 2 and 16", async () => {
		expect((await createLobby(0)).welcome.memberCap).toBe(2);
		expect((await createLobby(200)).welcome.memberCap).toBe(16);
	});

	it("is joined by its code, in any case", async () => {
		const { owner, code } = await createLobby();
		const { member, welcome } = await join(code.toLowerCase(), "guest");

		expect(welcome.self).toBe(member.id);
		expect(welcome.owner).toBe(owner.id);
		expect(encodeCode(welcome.lobby)).toBe(code);
		expect(welcome.members.map((entry) => [entry.id, entry.name])).toEqual([
			[owner.id, "owner"],
			[member.id, "guest"],
		]);
		expect(await owner.next(FrameType.MemberJoined)).toMatchObject({ member: member.id, name: "guest" });
	});

	it("cannot be joined before its owner's hello, and is gone if none arrives", async () => {
		const creator = await connect("/lobby/new");
		const pending = await pendingLobby();

		expect((await request(`/lobby/${pending.code}`)).status).toBe(404);

		await runInDurableObject(pending.stub, (_instance: Lobby, state) => {
			for (const socket of state.getWebSockets()) {
				const attachment = socket.deserializeAttachment();

				socket.serializeAttachment({ ...attachment, accepted: Date.now() - HELLO_TIMEOUT_MS - 1 });
			}
		});
		expect(await runDurableObjectAlarm(pending.stub)).toBe(true);
		await creator.untilClosed();
		expect(
			await runInDurableObject(pending.stub, async (_instance: Lobby, state) => (await state.storage.list()).size),
		).toBe(0);
	});

	it("refuses a join when it is full", async () => {
		const { code } = await createLobby(2);

		await join(code, "guest");
		expect((await request(`/lobby/${code}`)).status).toBe(409);
	});

	it("refuses a second connection under one secret", async () => {
		const { owner, code } = await createLobby();
		const twin = await connect(`/lobby/${code}`);

		(twin.secret as Uint8Array).set(owner.secret);
		await expect(twin.hello("twin")).rejects.toThrow();
		expect(twin.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.AlreadyPresent }),
		);
	});

	it("refuses a hello of a protocol version it does not speak", async () => {
		for (const version of [0, PROTOCOL_VERSION + 1]) {
			const creator = await connect("/lobby/new");

			await expect(creator.hello("owner", 6, version)).rejects.toThrow();
			expect(creator.frames).toContainEqual(
				expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.BadVersion }),
			);
		}
	});

	it("welcomes each member in the version it said, and forwards between the two", async () => {
		const { owner, code, welcome } = await createLobby(6, MIN_PROTOCOL_VERSION);
		const { member, welcome: joined } = await join(code, "guest", PROTOCOL_VERSION);

		expect(welcome.version).toBe(1);
		expect(joined.version).toBe(PROTOCOL_VERSION);

		member.sendPeer(FrameType.Reliable, owner.id, [1]);
		owner.sendPeer(FrameType.Reliable, member.id, [2]);
		expect(await owner.next(FrameType.Reliable)).toMatchObject({ member: member.id, payload: Uint8Array.of(1) });
		expect(await member.next(FrameType.Reliable)).toMatchObject({ member: owner.id, payload: Uint8Array.of(2) });
	});

	it("closes a connection that says something else before hello", async () => {
		const creator = await connect("/lobby/new");

		creator.setMemberData("k", "v");
		await creator.untilClosed();
		expect(creator.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.Malformed }),
		);
	});

	it("closes a connection whose hello is overdue", async () => {
		const { code, stub } = await createLobby();
		const silent = await connect(`/lobby/${code}`);

		// The socket is aged past the timeout in place of a 10 second wait.
		await runInDurableObject(stub, (_instance: Lobby, state) => {
			for (const socket of state.getWebSockets()) {
				const attachment = socket.deserializeAttachment();

				if (!attachment.id) {
					socket.serializeAttachment({ ...attachment, accepted: Date.now() - HELLO_TIMEOUT_MS - 1 });
				}
			}
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await silent.untilClosed();
		expect(silent.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.NoHello }),
		);
		// The lobby stands, and the seat is free again.
		expect((await join(code, "guest")).welcome.members).toHaveLength(2);
	});
});

describe("peer frames", () => {
	it("arrive with the sender's id and the payload untouched", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		member.sendPeer(FrameType.Reliable, owner.id, [1, 2, 3]);
		owner.sendPeer(FrameType.Unreliable, member.id, [4, 5]);

		expect(await owner.next(FrameType.Reliable)).toEqual({
			type: FrameType.Reliable,
			member: member.id,
			payload: Uint8Array.of(1, 2, 3),
		});
		expect(await member.next(FrameType.Unreliable)).toEqual({
			type: FrameType.Unreliable,
			member: owner.id,
			payload: Uint8Array.of(4, 5),
		});
	});

	it("keep their order", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		for (let index = 0; index < 50; index++) {
			member.sendPeer(FrameType.Reliable, owner.id, [index]);
		}

		for (let index = 0; index < 50; index++) {
			expect((await owner.next(FrameType.Reliable)).payload[0]).toBe(index);
		}
	});

	it("are dropped for a member not in the lobby", async () => {
		const { owner, stub } = await createLobby();

		owner.sendPeer(FrameType.Reliable, 12345n, [1]);
		await settle();
		expect(await runInDurableObject(stub, (instance: Lobby) => instance.dropped)).toBe(1);
		expect(owner.closed).toBe(false);
	});

	it("are shed for a backed-up member when unreliable, and never when reliable", async () => {
		const { owner, code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		await runInDurableObject(stub, (instance: Lobby) => {
			(instance as unknown as { buffered: () => number }).buffered = () => SHED_BUFFERED_BYTES + 1;
		});
		member.sendPeer(FrameType.Unreliable, owner.id, [1]);
		member.sendPeer(FrameType.Reliable, owner.id, [2]);

		expect((await owner.next(FrameType.Reliable)).payload[0]).toBe(2);
		expect(owner.frames.filter((frame) => frame.type === FrameType.Unreliable)).toHaveLength(0);
		expect(await runInDurableObject(stub, (instance: Lobby) => instance.shed)).toBe(1);
	});
});

describe("lobby data", () => {
	it("is the owner's to write and reaches every member", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		owner.setLobbyData("connect", "relay:1 47620");

		const expected = { type: FrameType.LobbyData, key: "connect", value: "relay:1 47620" };

		expect(await owner.next(FrameType.LobbyData)).toEqual(expected);
		expect(await member.next(FrameType.LobbyData)).toEqual(expected);
		expect((await join(code, "late")).welcome.data).toEqual(new Map([["connect", "relay:1 47620"]]));
	});

	it("is refused from a member that is not the owner", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		member.setLobbyData("connect", "mine");
		expect(await member.next(FrameType.Error)).toMatchObject({ code: ErrorCode.NotOwner });
		await settle();
		expect(owner.frames.filter((frame) => frame.type === FrameType.LobbyData)).toHaveLength(0);
		expect(member.closed).toBe(false);
	});

	it("loses a key written empty", async () => {
		const { owner, code } = await createLobby();

		owner.setLobbyData("k", "v");
		owner.setLobbyData("k", "");
		await owner.next(FrameType.LobbyData);
		await owner.next(FrameType.LobbyData);
		expect((await join(code, "late")).welcome.data.size).toBe(0);
	});

	it("holds a bounded count of keys", async () => {
		const { owner } = await createLobby();

		for (let index = 0; index < MAX_KEYS; index++) {
			owner.setLobbyData(`k${index}`, "v");
			await owner.next(FrameType.LobbyData);

			// The writes are spread past the control frame budget of a second.
			if (index % 10 === 9) {
				await new Promise((resolve) => setTimeout(resolve, 1000));
			}
		}

		owner.setLobbyData("one-more", "v");
		expect(await owner.next(FrameType.Error)).toMatchObject({ code: ErrorCode.TooManyKeys });
	});
});

describe("member data", () => {
	it("is each member's own and is seen by every member", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		member.setMemberData("peer_port", "7");

		const expected = { type: FrameType.MemberData, member: member.id, key: "peer_port", value: "7" };

		expect(await owner.next(FrameType.MemberData)).toEqual(expected);
		expect(await member.next(FrameType.MemberData)).toEqual(expected);

		const late = await join(code, "late");

		expect(late.welcome.members.find((entry) => entry.id === member.id)?.data).toEqual(
			new Map([["peer_port", "7"]]),
		);
	});

	it("goes with its member", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		member.setMemberData("k", "v");
		await owner.next(FrameType.MemberData);
		member.socket.close(1000);
		expect(await owner.next(FrameType.MemberLeft)).toEqual({ type: FrameType.MemberLeft, member: member.id });

		const late = await join(code, "late");

		expect(late.welcome.members.map((entry) => entry.name)).toEqual(["owner", "late"]);
	});
});

describe("control frames", () => {
	it("close a member that sends too many in a second", async () => {
		const { owner } = await createLobby();

		for (let index = 0; index <= MAX_CONTROL_FRAMES_PER_SECOND + 1; index++) {
			owner.setMemberData("k", `${index}`);
		}

		await owner.untilClosed();
		expect(owner.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.Rate }),
		);
	});
});

describe("the owner's leave", () => {
	it("closes every member and frees the code", async () => {
		const { owner, code } = await createLobby();
		const { member } = await join(code, "guest");

		owner.socket.close(1000);
		await member.untilClosed();
		expect(member.frames).toContainEqual(
			expect.objectContaining({ type: FrameType.Closed, reason: CloseReason.OwnerLeft }),
		);
		expect((await request(`/lobby/${code}`)).status).toBe(404);
	});

	it("leaves nothing in storage", async () => {
		const { owner, code, stub } = await createLobby();

		owner.setLobbyData("k", "v");
		await owner.next(FrameType.LobbyData);
		owner.socket.close(1000);
		await settle();
		expect((await request(`/lobby/${code}`)).status).toBe(404);
		expect(await runInDurableObject(stub, async (_instance: Lobby, state) => (await state.storage.list()).size)).toBe(0);
	});
});

// What storage holds of a lobby, by key.
function storedIn(stub: DurableObjectStub) {
	return runInDurableObject(stub, async (_instance: Lobby, state) => await state.storage.list<unknown>());
}

type StoredMeta = { code: string; owner?: string; holder?: string; heldUntil?: number };

// The frame a refused connection was told why with.
function closedWith(reason: CloseReason) {
	return expect.objectContaining({ type: FrameType.Closed, reason });
}

describe("a held lobby", () => {
	it("is told to its owner as held, and an ordinary lobby as not", async () => {
		expect((await createHeldLobby()).welcome.held).toBe(true);
		expect((await createLobby()).welcome.held).toBe(false);
	});

	it("is not held for an owner whose version cannot ask", async () => {
		const { owner, welcome, code, stub } = await createHeldLobby(HOLD_PROTOCOL_VERSION - 1);

		expect(welcome.held).toBe(false);
		owner.socket.close(1000);
		await settle();
		expect((await request(`/lobby/${code}`)).status).toBe(404);
		expect((await storedIn(stub)).size).toBe(0);
	});

	it("is told as held to a member that joins", async () => {
		const { code } = await createHeldLobby();

		expect((await join(code, "guest")).welcome.held).toBe(true);
		expect((await join((await createHeldLobby()).code, "earlier", 2)).welcome.held).toBe(false);
	});

	it("keeps its code and nothing else when its owner leaves", async () => {
		const { owner, code, stub } = await createHeldLobby();
		const { member } = await join(code, "guest");
		const before = Date.now();

		owner.setLobbyData("k", "v");
		member.setMemberData("peer_port", "7");
		await member.next(FrameType.LobbyData);
		await owner.next(FrameType.MemberData);
		owner.socket.close(1000);
		await member.untilClosed();
		expect(member.frames).toContainEqual(closedWith(CloseReason.OwnerLeft));

		const stored = await storedIn(stub);
		const meta = stored.get("meta") as StoredMeta;

		expect([...stored.keys()]).toEqual(["meta"]);
		expect(meta.code).toBe(code);
		expect(meta.owner).toBeUndefined();
		expect(meta.holder).toMatch(/^[0-9a-f]{64}$/);
		expect(meta.heldUntil).toBeGreaterThanOrEqual(before + HOLD_MS);
		expect(meta.heldUntil).toBeLessThanOrEqual(Date.now() + HOLD_MS);
	});

	it("turns a joiner away while its owner is away, over the socket", async () => {
		const { owner, code } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		const early = await connect(`/lobby/${code}`);

		await early.untilClosed();
		expect(early.frames).toContainEqual(closedWith(CloseReason.OwnerAway));
	});

	it("is never drawn for another lobby while it is held", async () => {
		const { owner, code, stub } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		const response = await stub.fetch(
			new Request(`https://lobby/create/${code}`, { headers: { Upgrade: "websocket" } }),
		);

		expect(response.status).toBe(409);
	});

	it("is reopened under its code by the secret that held it", async () => {
		const { owner, code, stub } = await createHeldLobby();

		owner.setLobbyData("k", "v");
		await owner.next(FrameType.LobbyData);
		owner.socket.close(1000);
		await settle();

		const back = await reopen(code, owner.secret);
		const welcome = await back.hello("owner again", 2, PROTOCOL_VERSION, true);

		expect(encodeCode(welcome.lobby)).toBe(code);
		expect(welcome.owner).toBe(owner.id);
		expect(welcome.self).toBe(owner.id);
		expect(welcome.held).toBe(true);
		expect(welcome.data.size).toBe(0);
		expect(welcome.members.map((entry) => entry.name)).toEqual(["owner again"]);

		const meta = (await storedIn(stub)).get("meta") as StoredMeta;

		expect(meta.owner).toBe(owner.id.toString());
		expect(meta.heldUntil).toBeUndefined();

		const { member, welcome: joined } = await join(code, "guest");

		expect(joined.owner).toBe(owner.id);
		expect(await back.next(FrameType.MemberJoined)).toMatchObject({ member: member.id });
	});

	it("is held again each time its owner leaves", async () => {
		const { owner, code, stub } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		const back = await reopen(code, owner.secret);

		await back.hello("owner", 2);
		back.socket.close(1000);
		await settle();
		expect(((await storedIn(stub)).get("meta") as StoredMeta).heldUntil).toBeGreaterThan(Date.now());
		expect(encodeCode((await (await reopen(code, owner.secret)).hello("owner", 2)).lobby)).toBe(code);
	});

	it("is not reopened by another secret, and stays held for its own", async () => {
		const { owner, code } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		const stranger = await connect(`/lobby/reopen/${code}`);

		await expect(stranger.hello("stranger", 2)).rejects.toThrow();
		expect(stranger.frames).toContainEqual(closedWith(CloseReason.NotHeld));

		const earlier = await reopen(code, owner.secret);

		await expect(earlier.hello("owner", 2, HOLD_PROTOCOL_VERSION - 1)).rejects.toThrow();
		expect(earlier.frames).toContainEqual(closedWith(CloseReason.NotHeld));

		expect((await (await reopen(code, owner.secret)).hello("owner", 2)).owner).toBe(owner.id);
	});

	it("answers a reopen of what is not held over the socket", async () => {
		const unknown = await connect("/lobby/reopen/00000000");

		await unknown.untilClosed();
		expect(unknown.frames).toContainEqual(closedWith(CloseReason.NotHeld));
		expect((await storedIn(env.LOBBY.getByName("00000000"))).size).toBe(0);

		const plain = await createLobby();
		const notHeld = await reopen(plain.code, plain.owner.secret);

		await notHeld.untilClosed();
		expect(notHeld.frames).toContainEqual(closedWith(CloseReason.NotHeld));

		const held = await createHeldLobby();
		const ownerIn = await reopen(held.code, held.owner.secret);

		await ownerIn.untilClosed();
		expect(ownerIn.frames).toContainEqual(closedWith(CloseReason.NotHeld));
		expect((await request("/lobby/reopen/NOTACODE!")).status).toBe(400);
	});

	it("gives the code to the first of two that reopen it", async () => {
		const { owner, code } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		const first = await reopen(code, owner.secret);
		const second = await reopen(code, owner.secret);

		expect((await first.hello("first", 2)).owner).toBe(owner.id);
		await expect(second.hello("second", 2)).rejects.toThrow();
		expect(second.frames).toContainEqual(closedWith(CloseReason.NotHeld));
	});

	it("keeps its hold when a reopen never says hello", async () => {
		const { owner, code, stub } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		const silent = await connect(`/lobby/reopen/${code}`);

		await runInDurableObject(stub, (_instance: Lobby, state) => {
			for (const socket of state.getWebSockets()) {
				const attachment = socket.deserializeAttachment();

				socket.serializeAttachment({ ...attachment, accepted: Date.now() - HELLO_TIMEOUT_MS - 1 });
			}
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await silent.untilClosed();
		expect(silent.frames).toContainEqual(closedWith(CloseReason.NoHello));

		// The alarm now waits for the hold's end.
		const { alarm, meta } = await runInDurableObject(stub, async (_instance: Lobby, state) => ({
			alarm: await state.storage.getAlarm(),
			meta: await state.storage.get<StoredMeta>("meta"),
		}));

		expect(alarm).toBe(meta?.heldUntil);
		expect((await (await reopen(code, owner.secret)).hello("owner", 2)).owner).toBe(owner.id);
	});

	it("is gone when its hold runs out", async () => {
		const { owner, code, stub } = await createHeldLobby();

		owner.socket.close(1000);
		await settle();

		// The hold is aged past its end in place of a 30 day wait, in storage
		// and in the object's own copy.
		await runInDurableObject(stub, async (instance: Lobby, state) => {
			const meta = (await state.storage.get<StoredMeta>("meta"))!;

			meta.heldUntil = Date.now() - 1;
			await state.storage.put("meta", meta);
			(instance as unknown as { meta: StoredMeta }).meta.heldUntil = meta.heldUntil;
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await storedIn(stub)).size).toBe(0);
		expect((await request(`/lobby/${code}`)).status).toBe(404);

		const late = await reopen(code, owner.secret);

		await late.untilClosed();
		expect(late.frames).toContainEqual(closedWith(CloseReason.NotHeld));
	});

	it("stays held when its owner leaves after it left memory", async () => {
		const { owner, code, stub } = await createHeldLobby();

		owner.setLobbyData("k", "v");
		await owner.next(FrameType.LobbyData);
		await evictDurableObject(stub);
		owner.socket.close(1000);
		await settle();

		const stored = await storedIn(stub);

		expect([...stored.keys()]).toEqual(["meta"]);
		expect((stored.get("meta") as StoredMeta).owner).toBeUndefined();

		await evictDurableObject(stub);
		expect((await (await reopen(code, owner.secret)).hello("owner", 2)).owner).toBe(owner.id);
	});
});

describe("a lobby that left memory", () => {
	it("carries on with its members, its owner, and its data", async () => {
		const { owner, code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		owner.setLobbyData("connect", "line");
		member.setMemberData("peer_port", "7");
		await member.next(FrameType.LobbyData);
		await owner.next(FrameType.MemberData);

		await evictDurableObject(stub);

		member.sendPeer(FrameType.Reliable, owner.id, [9]);
		expect(await owner.next(FrameType.Reliable)).toMatchObject({ member: member.id });

		const late = await join(code, "late");

		expect(late.welcome.owner).toBe(owner.id);
		expect(late.welcome.data).toEqual(new Map([["connect", "line"]]));
		expect(late.welcome.members.find((entry) => entry.id === member.id)?.data).toEqual(
			new Map([["peer_port", "7"]]),
		);

		member.setLobbyData("connect", "mine");
		expect(await member.next(FrameType.Error)).toMatchObject({ code: ErrorCode.NotOwner });
	});

	it("tells the rest when a member's leaving wakes it", async () => {
		const { owner, code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		member.setMemberData("peer_port", "7");
		await owner.next(FrameType.MemberData);
		await evictDurableObject(stub);
		member.socket.close(1000);
		expect(await owner.next(FrameType.MemberLeft)).toMatchObject({ member: member.id });
		expect([...(await storedIn(stub)).keys()]).toEqual(["meta"]);
		expect((await join(code, "late")).welcome.members).toHaveLength(2);
	});

	it("ends when its owner's leaving wakes it, and leaves nothing in storage", async () => {
		const { owner, code, stub } = await createLobby();
		const { member } = await join(code, "guest");

		owner.setLobbyData("k", "v");
		await member.next(FrameType.LobbyData);
		await evictDurableObject(stub);
		owner.socket.close(1000);
		await member.untilClosed();
		expect(member.frames).toContainEqual(closedWith(CloseReason.OwnerLeft));
		expect((await request(`/lobby/${code}`)).status).toBe(404);
		expect((await storedIn(stub)).size).toBe(0);
	});
});
