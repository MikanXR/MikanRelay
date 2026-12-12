// The store: objects a lobby's members put for each other, held in a bucket
// under the lobby's code. The relay never reads one. The Worker answers the
// store's routes here: it asks the lobby's object whether a request may go
// ahead and moves the bytes to and from the bucket itself, so an object's
// bytes never pass through the lobby's object.

import { MAX_STORE_FILE_BYTES, STORE_NAME_HEX_CHARS } from "./protocol";

// What the lobby's object keeps of a stored object. `pending` marks one whose
// bytes are still arriving, which counts toward the quotas and cannot be read.
export interface StoreRecord {
	uploader: string;
	size: number;
	pending?: boolean;
}

// The lobby's answer to a store request. `key` is the object's key in the
// bucket where `status` is STORE_GRANTED, and `text` says why it is not.
export interface StoreAnswer {
	status: number;
	text: string;
	key: string;
}

export const STORE_GRANTED = 200;

const STORE_PATH = /^\/lobby\/([^/]+)\/store\/([^/]+)$/;
const STORE_NAME = new RegExp(`^[0-9a-f]{${STORE_NAME_HEX_CHARS}}$`);
const BEARER = /^Bearer (.+)$/;

// How long a browser may keep a preflight's answer.
const PREFLIGHT_MAX_AGE_SECONDS = 86_400;

// How many keys one delete call takes.
const DELETE_BATCH = 1000;

// The token is the authority, so a page on any origin may call.
const CORS = { "Access-Control-Allow-Origin": "*" };

// The code and the name a store path spells, or null for any other path.
// Neither is checked here.
export function storePath(pathname: string): { code: string; name: string } | null {
	const match = STORE_PATH.exec(pathname);

	return match ? { code: match[1], name: match[2] } : null;
}

export function isStoreName(name: string): boolean {
	return STORE_NAME.test(name);
}

// Every object of every lobby that had the code is under its prefix, and one
// lobby's are under its epoch, so a later lobby with the code reaches none of
// an earlier one's.
export function storePrefix(code: string): string {
	return `${code}/`;
}

export function storeKey(code: string, epoch: string, name: string): string {
	return `${storePrefix(code)}${epoch}/${name}`;
}

export async function deleteStored(bucket: R2Bucket, keys: string[]): Promise<void> {
	for (let start = 0; start < keys.length; start += DELETE_BATCH) {
		await bucket.delete(keys.slice(start, start + DELETE_BATCH));
	}
}

// Deletes whatever the bucket holds under the prefix.
export async function emptyStorePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
	let cursor: string | undefined;

	do {
		const listed = await bucket.list({ prefix, cursor });

		await deleteStored(
			bucket,
			listed.objects.map((object) => object.key),
		);
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor !== undefined);
}

export function storeReply(status: number, text: string | null = null): Response {
	return new Response(text, { status, headers: CORS });
}

function preflight(): Response {
	return new Response(null, {
		status: 204,
		headers: {
			...CORS,
			"Access-Control-Allow-Methods": "GET, PUT, DELETE, OPTIONS",
			"Access-Control-Allow-Headers": "Authorization, Content-Type",
			"Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE_SECONDS),
		},
	});
}

// The request's body as a stream of exactly the length it stated, which is
// what the bucket takes a stream as. A body of another length fails the put.
function bodyOf(request: Request, size: number): ReadableStream | ArrayBuffer {
	if (!request.body) {
		if (size !== 0) {
			throw new Error("the request has no body");
		}

		return new ArrayBuffer(0);
	}

	const exact = new FixedLengthStream(size);

	// A body of another length fails the pipe as well as the put, and the
	// put's failure is the one that is answered.
	request.body.pipeTo(exact.writable).catch(() => {});

	return exact.readable;
}

async function put(request: Request, env: Env, code: string, name: string, token: string, address: string) {
	if (!(await env.UPLOAD_LIMIT.limit({ key: address })).success) {
		return storeReply(429, "too many uploads");
	}

	const stated = request.headers.get("Content-Length");

	if (stated === null) {
		return storeReply(411, "a put states its length");
	}

	if (!/^\d+$/.test(stated)) {
		return storeReply(400, "not a length");
	}

	const size = Number(stated);

	if (size > MAX_STORE_FILE_BYTES) {
		return storeReply(413, "the object passes the size limit");
	}

	const lobby = env.LOBBY.getByName(code);
	const grant = await lobby.storeReserve(token, name, size);

	if (grant.status !== STORE_GRANTED) {
		return storeReply(grant.status, grant.text);
	}

	try {
		await env.STORE.put(grant.key, bodyOf(request, size));
	} catch {
		await lobby.storeRelease(name, grant.key);

		return storeReply(400, "the body did not arrive whole");
	}

	// The member may have left, or the lobby ended, while the bytes arrived.
	// The lobby has then let the object go, and nothing would delete it later.
	if (!(await lobby.storeCommit(name, grant.key))) {
		await env.STORE.delete(grant.key);

		return storeReply(404, "the lobby let the object go");
	}

	return storeReply(201);
}

async function get(env: Env, code: string, name: string, token: string) {
	const grant = await env.LOBBY.getByName(code).storeRead(token, name);

	if (grant.status !== STORE_GRANTED) {
		return storeReply(grant.status, grant.text);
	}

	const object = await env.STORE.get(grant.key);

	if (!object) {
		return storeReply(404, "no such object");
	}

	return new Response(object.body, {
		headers: {
			...CORS,
			"Content-Length": String(object.size),
			"Content-Type": "application/octet-stream",
			"Cache-Control": "no-store",
		},
	});
}

// Answers a request for a store path the Worker has already checked the code
// and the name of. `address` is what the upload limit counts by.
export async function handleStore(
	request: Request,
	env: Env,
	code: string,
	name: string,
	address: string,
): Promise<Response> {
	if (request.method === "OPTIONS") {
		return preflight();
	}

	// A relay configured without the bucket has no store.
	if ((env.STORE as R2Bucket | undefined) === undefined) {
		return storeReply(404, "the relay has no store");
	}

	const token = BEARER.exec(request.headers.get("Authorization") ?? "")?.[1];

	if (!token) {
		return storeReply(401, "a store request carries a token");
	}

	if (request.method === "PUT") {
		return put(request, env, code, name, token, address);
	}

	if (request.method === "GET") {
		return get(env, code, name, token);
	}

	if (request.method === "DELETE") {
		const answer = await env.LOBBY.getByName(code).storeDelete(token, name);

		return answer.status === STORE_GRANTED ? storeReply(204) : storeReply(answer.status, answer.text);
	}

	return storeReply(404, "not found");
}
