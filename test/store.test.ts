import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { Lobby } from "../src/lobby";
import {
	FrameType,
	HOLD_PROTOCOL_VERSION,
	MAX_STORE_FILE_BYTES,
	MAX_STORE_LOBBY_BYTES,
	MAX_STORE_MEMBER_BYTES,
	MAX_STORE_MEMBER_OBJECTS,
	STORE_NAME_HEX_CHARS,
	STORE_TOKEN_BYTES,
} from "../src/protocol";
import { STORE_GRANTED, type StoreRecord } from "../src/store";
import { createHeldLobby, createLobby, join, objectName, reopen, settle, store } from "./client";

const BYTES = Uint8Array.of(1, 2, 3, 4, 5);

// The keys the bucket holds under a lobby's code.
async function keysUnder(code: string): Promise<string[]> {
	return (await env.STORE.list({ prefix: `${code}/` })).objects.map((object) => object.key);
}

// A put the test expects to land.
async function put(code: string, token: string, bytes = BYTES): Promise<string> {
	const name = objectName();
	const response = await store("PUT", code, name, token, bytes);

	expect(response.status).toBe(201);
	await response.arrayBuffer();

	return name;
}

async function statusOf(response: Promise<Response>): Promise<number> {
	const answered = await response;

	await answered.arrayBuffer();

	return answered.status;
}

// Records the lobby is told it holds, in place of uploads of their size.
function seed(stub: DurableObjectStub, records: StoreRecord[]) {
	return runInDurableObject(stub, (instance: Lobby) => {
		const stored = (instance as unknown as { stored: Map<string, StoreRecord> }).stored;

		for (const record of records) {
			stored.set(objectName(), record);
		}
	});
}

function storedRecords(stub: DurableObjectStub) {
	return runInDurableObject(stub, async (_instance: Lobby, state) => [
		...(await state.storage.list<StoreRecord>({ prefix: "store:" })).keys(),
	]);
}

describe("the store's token", () => {
	it("is told in the welcome with the file cap, to each member its own", async () => {
		const { welcome, code } = await createLobby();
		const { welcome: joined } = await join(code, "guest");

		expect(welcome.storeToken).toMatch(new RegExp(`^[0-9a-f]{${2 * STORE_TOKEN_BYTES}}$`));
		expect(welcome.storeFileCap).toBe(MAX_STORE_FILE_BYTES);
		expect(joined.storeToken).toHaveLength(2 * STORE_TOKEN_BYTES);
		expect(joined.storeToken).not.toBe(welcome.storeToken);
	});

	it("is not told to an earlier member, which shares the lobby as before", async () => {
		const { owner, welcome, code } = await createLobby(6, HOLD_PROTOCOL_VERSION);
		const { member, welcome: joined } = await join(code, "guest");

		expect(welcome.storeToken).toBe("");
		expect(joined.storeToken).not.toBe("");

		// The later member stores in a lobby an earlier one owns.
		const name = await put(code, joined.storeToken);

		member.sendPeer(FrameType.Reliable, owner.id, [1]);
		expect(await owner.next(FrameType.Reliable)).toMatchObject({ member: member.id });
		expect(await statusOf(store("GET", code, name, joined.storeToken))).toBe(200);
	});

	it("opens no other lobby", async () => {
		const first = await createLobby();
		const second = await createLobby();
		const name = await put(first.code, first.welcome.storeToken);

		expect(await statusOf(store("GET", second.code, name, first.welcome.storeToken))).toBe(401);
		expect(await statusOf(store("PUT", second.code, objectName(), first.welcome.storeToken, BYTES))).toBe(401);
	});
});

describe("a stored object", () => {
	it("is put by one member and read by another, byte for byte", async () => {
		const { welcome, code } = await createLobby();
		const { welcome: joined } = await join(code, "guest");
		const bytes = crypto.getRandomValues(new Uint8Array(40_000));
		const name = objectName();
		const stored = await store("PUT", code, name, welcome.storeToken, bytes);

		expect(stored.status).toBe(201);
		expect(stored.headers.get("Access-Control-Allow-Origin")).toBe("*");

		const read = await store("GET", code, name, joined.storeToken);

		expect(read.status).toBe(200);
		expect(read.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(read.headers.get("Content-Length")).toBe("40000");
		expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes);
		expect(await keysUnder(code)).toHaveLength(1);
	});

	it("may be empty", async () => {
		const { welcome, code } = await createLobby();
		const name = await put(code, welcome.storeToken, new Uint8Array(0));
		const read = await store("GET", code, name, welcome.storeToken);

		expect(read.status).toBe(200);
		expect((await read.arrayBuffer()).byteLength).toBe(0);
	});

	it("is deleted by its uploader", async () => {
		const { welcome, code } = await createLobby();
		const name = await put(code, welcome.storeToken);
		const deleted = await store("DELETE", code, name, welcome.storeToken);

		expect(deleted.status).toBe(204);
		expect(deleted.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(await statusOf(store("GET", code, name, welcome.storeToken))).toBe(404);
		expect(await statusOf(store("DELETE", code, name, welcome.storeToken))).toBe(404);
		expect(await keysUnder(code)).toEqual([]);
	});

	it("is not another member's to delete", async () => {
		const { welcome, code } = await createLobby();
		const { welcome: joined } = await join(code, "guest");
		const name = await put(code, welcome.storeToken);

		expect(await statusOf(store("DELETE", code, name, joined.storeToken))).toBe(403);
		expect(await statusOf(store("GET", code, name, joined.storeToken))).toBe(200);
	});

	it("is still read after the lobby left memory", async () => {
		const { welcome, code, stub } = await createLobby();
		const { welcome: joined } = await join(code, "guest");
		const name = await put(code, welcome.storeToken);

		await evictDurableObject(stub);
		expect(await statusOf(store("GET", code, name, joined.storeToken))).toBe(200);
		expect(await statusOf(store("DELETE", code, name, joined.storeToken))).toBe(403);
		expect(await statusOf(store("DELETE", code, name, welcome.storeToken))).toBe(204);
	});
});

describe("a store request", () => {
	it("is refused without a member's token", async () => {
		const { welcome, code } = await createLobby();
		const name = await put(code, welcome.storeToken);

		expect(await statusOf(store("GET", code, name, null))).toBe(401);
		expect(await statusOf(store("GET", code, name, "0".repeat(2 * STORE_TOKEN_BYTES)))).toBe(401);
		expect(await statusOf(store("PUT", code, objectName(), null, BYTES))).toBe(401);
		expect(await statusOf(store("DELETE", code, name, "nobody"))).toBe(401);
		expect(await statusOf(store("GET", "00000000", name, welcome.storeToken))).toBe(401);
	});

	it("is refused for an address that names no object", async () => {
		const { welcome, code } = await createLobby();

		expect(await statusOf(store("GET", "NOTACODE!", objectName(), welcome.storeToken))).toBe(400);
		expect(await statusOf(store("GET", code, "short", welcome.storeToken))).toBe(400);
		expect(await statusOf(store("GET", code, "G".repeat(STORE_NAME_HEX_CHARS), welcome.storeToken))).toBe(400);
		expect(await statusOf(store("GET", code, objectName().toUpperCase(), welcome.storeToken))).toBe(400);
		expect(await statusOf(store("GET", code, objectName(), welcome.storeToken))).toBe(404);
		expect(await statusOf(store("POST", code, objectName(), welcome.storeToken))).toBe(404);
	});

	it("is refused a name in use", async () => {
		const { welcome, code } = await createLobby();
		const { welcome: joined } = await join(code, "guest");
		const name = await put(code, welcome.storeToken);

		expect(await statusOf(store("PUT", code, name, welcome.storeToken, BYTES))).toBe(409);
		expect(await statusOf(store("PUT", code, name, joined.storeToken, BYTES))).toBe(409);
	});

	it("is refused a put that states no length, or one past the cap", async () => {
		const { welcome, code } = await createLobby();

		expect(await statusOf(store("PUT", code, objectName(), welcome.storeToken))).toBe(411);
		expect(
			await statusOf(
				store("PUT", code, objectName(), welcome.storeToken, BYTES, {
					"Content-Length": String(MAX_STORE_FILE_BYTES + 1),
				}),
			),
		).toBe(413);
		expect(
			await statusOf(store("PUT", code, objectName(), welcome.storeToken, BYTES, { "Content-Length": "five" })),
		).toBe(400);
		expect(await keysUnder(code)).toEqual([]);
	});

	it("is refused a body that is not the length it stated, and keeps nothing of it", async () => {
		const { welcome, code, stub } = await createLobby();
		const name = objectName();

		for (const stated of ["3", "9"]) {
			expect(
				await statusOf(store("PUT", code, name, welcome.storeToken, BYTES, { "Content-Length": stated })),
			).toBe(400);
		}

		expect(await storedRecords(stub)).toEqual([]);
		expect(await statusOf(store("PUT", code, name, welcome.storeToken, BYTES))).toBe(201);
	});

	it("is refused past the uploads an address may make in a minute", async () => {
		const { welcome, code } = await createLobby();
		const from = { "CF-Connecting-IP": "203.0.113.7" };
		const statuses: number[] = [];

		for (let upload = 0; upload < 21; upload++) {
			statuses.push(await statusOf(store("PUT", code, objectName(), welcome.storeToken, BYTES, from)));
		}

		// The member's object quota answers ahead of the address's limit.
		expect(statuses.slice(0, MAX_STORE_MEMBER_OBJECTS)).toEqual(Array(MAX_STORE_MEMBER_OBJECTS).fill(201));
		expect(statuses.slice(MAX_STORE_MEMBER_OBJECTS, 20)).toEqual(Array(20 - MAX_STORE_MEMBER_OBJECTS).fill(507));
		expect(statuses[20]).toBe(429);

		// Reads and deletes are not uploads.
		expect(await statusOf(store("GET", code, objectName(), welcome.storeToken, undefined, from))).toBe(404);
	});

	it("answers a preflight from any origin, with no token", async () => {
		const response = await store("OPTIONS", "00000000", objectName(), null, undefined, {
			Origin: "https://chat.example",
			"Access-Control-Request-Method": "PUT",
			"Access-Control-Request-Headers": "authorization",
		});

		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		expect(response.headers.get("Access-Control-Allow-Methods")).toBe("GET, PUT, DELETE, OPTIONS");
		expect(response.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type");
	});

	it("carries the CORS header on a refusal", async () => {
		const response = await store("GET", "00000000", objectName(), null);

		expect(response.status).toBe(401);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		await response.arrayBuffer();
	});
});

describe("the store's quotas", () => {
	it("hold a member to a count of objects", async () => {
		const { welcome, code } = await createLobby();
		const { welcome: joined } = await join(code, "guest");
		const names: string[] = [];

		for (let object = 0; object < MAX_STORE_MEMBER_OBJECTS; object++) {
			names.push(await put(code, welcome.storeToken));
		}

		expect(await statusOf(store("PUT", code, objectName(), welcome.storeToken, BYTES))).toBe(507);

		// The count is the member's own, and a delete gives one back.
		await put(code, joined.storeToken);
		expect(await statusOf(store("DELETE", code, names[0], welcome.storeToken))).toBe(204);
		await put(code, welcome.storeToken);
	});

	it("hold a member to a count of bytes", async () => {
		const { owner, welcome, code, stub } = await createLobby();
		const { welcome: joined } = await join(code, "guest");

		await seed(stub, [{ uploader: owner.id.toString(), size: MAX_STORE_MEMBER_BYTES - BYTES.byteLength }]);
		expect(
			await statusOf(store("PUT", code, objectName(), welcome.storeToken, Uint8Array.of(...BYTES, 6))),
		).toBe(507);
		await put(code, welcome.storeToken);
		expect(await statusOf(store("PUT", code, objectName(), welcome.storeToken, Uint8Array.of(1)))).toBe(507);
		await put(code, joined.storeToken);
	});

	it("hold a lobby to a count of bytes", async () => {
		const { owner, welcome, code, stub } = await createLobby();
		const guests = [await join(code, "one"), await join(code, "two"), await join(code, "three")];
		const each = MAX_STORE_MEMBER_BYTES;
		const left = MAX_STORE_LOBBY_BYTES - 4 * each + BYTES.byteLength;

		// Four members at their own quota leave the lobby short of its own by
		// nothing, so one of them is seeded short of it.
		expect(left).toBe(BYTES.byteLength);
		await seed(stub, [
			{ uploader: owner.id.toString(), size: each - BYTES.byteLength },
			...guests.map(({ member }) => ({ uploader: member.id.toString(), size: each })),
		]);

		const late = await join(code, "late");

		expect(
			await statusOf(store("PUT", code, objectName(), late.welcome.storeToken, Uint8Array.of(...BYTES, 6))),
		).toBe(507);
		await put(code, late.welcome.storeToken);
		expect(await statusOf(store("PUT", code, objectName(), late.welcome.storeToken, Uint8Array.of(1)))).toBe(507);
	});

	it("count an object whose bytes are still arriving, and do not let it be read", async () => {
		const { welcome, code, stub } = await createLobby();
		const name = objectName();
		const grant = await stub.storeReserve(welcome.storeToken, name, BYTES.byteLength);

		expect(grant.status).toBe(STORE_GRANTED);
		expect(grant.key).toMatch(new RegExp(`^${code}/[0-9a-f]{16}/${name}$`));
		expect(await statusOf(store("GET", code, name, welcome.storeToken))).toBe(404);
		expect(await statusOf(store("PUT", code, name, welcome.storeToken, BYTES))).toBe(409);
		expect(await stub.storeCommit(name, `${code}/0000000000000000/${name}`)).toBe(false);
		expect(await stub.storeCommit(name, grant.key)).toBe(true);
		expect(await stub.storeCommit(name, grant.key)).toBe(false);
	});
});

describe("a member's leave", () => {
	it("deletes the objects it stored and leaves the rest", async () => {
		const { welcome, code, stub } = await createLobby();
		const { member, welcome: joined } = await join(code, "guest");
		const kept = await put(code, welcome.storeToken);
		const gone = await put(code, joined.storeToken);

		expect(await keysUnder(code)).toHaveLength(2);
		member.socket.close(1000);
		await settle();
		expect(await statusOf(store("GET", code, gone, welcome.storeToken))).toBe(404);
		expect(await statusOf(store("GET", code, kept, welcome.storeToken))).toBe(200);
		expect(await statusOf(store("GET", code, kept, joined.storeToken))).toBe(401);
		expect(await storedRecords(stub)).toEqual([`store:${kept}`]);
		expect(await keysUnder(code)).toEqual([expect.stringMatching(new RegExp(`/${kept}$`))]);
	});

	it("deletes its objects when its leaving wakes the lobby", async () => {
		const { welcome, code, stub } = await createLobby();
		const { member, welcome: joined } = await join(code, "guest");
		const kept = await put(code, welcome.storeToken);

		await put(code, joined.storeToken);
		await evictDurableObject(stub);
		member.socket.close(1000);
		await settle();
		expect(await storedRecords(stub)).toEqual([`store:${kept}`]);
		expect(await keysUnder(code)).toHaveLength(1);
	});

	it("lets go of an object whose bytes were still arriving", async () => {
		const { welcome, code, stub } = await createLobby();
		const { member, welcome: joined } = await join(code, "guest");
		const name = objectName();
		const grant = await stub.storeReserve(joined.storeToken, name, BYTES.byteLength);

		member.socket.close(1000);
		await settle();
		expect(await stub.storeCommit(name, grant.key)).toBe(false);
		expect(await storedRecords(stub)).toEqual([]);
		expect(await statusOf(store("GET", code, name, welcome.storeToken))).toBe(404);
	});
});

describe("the owner's leave", () => {
	it("empties the lobby's prefix", async () => {
		const { owner, welcome, code, stub } = await createLobby();
		const { member, welcome: joined } = await join(code, "guest");
		const name = await put(code, welcome.storeToken);

		await put(code, joined.storeToken);
		expect(await keysUnder(code)).toHaveLength(2);
		owner.socket.close(1000);
		await member.untilClosed();
		await settle();
		expect(await keysUnder(code)).toEqual([]);
		expect(await storedRecords(stub)).toEqual([]);
		expect(await statusOf(store("GET", code, name, joined.storeToken))).toBe(401);
	});

	it("empties a held lobby's prefix, and a reopen reads nothing of what was there", async () => {
		const { owner, welcome, code, stub } = await createHeldLobby();
		const { member, welcome: joined } = await join(code, "guest");
		const name = await put(code, welcome.storeToken);

		await put(code, joined.storeToken);
		owner.socket.close(1000);
		await member.untilClosed();
		await settle();
		expect(await keysUnder(code)).toEqual([]);
		expect(await storedRecords(stub)).toEqual([]);

		// An object a failed delete left under the code, as the bucket would
		// hold it.
		const left = `${code}/0123456789abcdef/${name}`;

		await env.STORE.put(left, BYTES);

		const again = await (await reopen(code, owner.secret)).hello("owner", 2);

		expect(again.storeToken).not.toBe(welcome.storeToken);
		expect(await statusOf(store("GET", code, name, again.storeToken))).toBe(404);
		expect(await statusOf(store("GET", code, name, welcome.storeToken))).toBe(401);

		// The same name is free in the lobby's new epoch.
		expect(await statusOf(store("PUT", code, name, again.storeToken, BYTES))).toBe(201);
		expect((await keysUnder(code)).sort()).toEqual(
			[left, expect.stringMatching(new RegExp(`^${code}/[0-9a-f]{16}/${name}$`))].sort(),
		);
	});

	it("leaves nothing under a held code whose hold runs out", async () => {
		const { owner, welcome, code, stub } = await createHeldLobby();

		await put(code, welcome.storeToken);
		owner.socket.close(1000);
		await settle();
		await env.STORE.put(`${code}/0123456789abcdef/${objectName()}`, BYTES);
		await runInDurableObject(stub, async (instance: Lobby, state) => {
			const meta = (await state.storage.get<{ heldUntil?: number }>("meta"))!;

			meta.heldUntil = Date.now() - 1;
			await state.storage.put("meta", meta);
			(instance as unknown as { meta: { heldUntil?: number } }).meta.heldUntil = meta.heldUntil;
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await keysUnder(code)).toEqual([]);
	});
});
