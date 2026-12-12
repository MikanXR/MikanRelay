// The relay's front door: it checks a request, limits how often an address
// creates, joins, and uploads, hands the WebSocket upgrade to the lobby's
// object, and answers the store's routes.

import { normalizeCode, randomCode } from "./code";
import { PROTOCOL_VERSION } from "./protocol";
import { handleStore, isStoreName, storePath, storeReply } from "./store";

export { MintBudget } from "./budget";
export { Lobby } from "./lobby";

// A drawn code that is already a lobby is drawn again. Forty bits make a
// second collision in a row a sign of a fault, not of bad luck.
const CODE_DRAWS = 4;

function limitKey(request: Request): string {
	return request.headers.get("CF-Connecting-IP") ?? "local";
}

function toLobby(env: Env, verb: "create" | "join" | "reopen", code: string, request: Request) {
	return env.LOBBY.getByName(code).fetch(new Request(`https://lobby/${verb}/${code}`, request));
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const { pathname } = new URL(request.url);

		if (pathname === "/health") {
			return Response.json({ protocol_version: PROTOCOL_VERSION });
		}

		const stored = storePath(pathname);

		if (stored) {
			const code = normalizeCode(stored.code);

			if (!code || !isStoreName(stored.name)) {
				return storeReply(400, "not a stored object's address");
			}

			return handleStore(request, env, code, stored.name, limitKey(request));
		}

		const match = /^\/lobby\/(?:(reopen)\/)?([^/]+)$/.exec(pathname);

		if (!match || request.method !== "GET") {
			return new Response("not found", { status: 404 });
		}

		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("expected a websocket upgrade", { status: 426 });
		}

		if (!match[1] && match[2] === "new") {
			if (!(await env.CREATE_LIMIT.limit({ key: limitKey(request) })).success) {
				return new Response("too many creates", { status: 429 });
			}

			for (let draw = 0; draw < CODE_DRAWS; draw++) {
				const response = await toLobby(env, "create", randomCode(), request);

				if (response.status !== 409) {
					return response;
				}
			}

			return new Response("no free code was drawn", { status: 503 });
		}

		const code = normalizeCode(match[2]);

		if (!code) {
			return new Response("not a lobby code", { status: 400 });
		}

		// A reopen takes a held lobby's code back for its holder. It is held to
		// the create limit, since it opens a lobby as a create does.
		if (match[1]) {
			if (!(await env.CREATE_LIMIT.limit({ key: limitKey(request) })).success) {
				return new Response("too many creates", { status: 429 });
			}

			return toLobby(env, "reopen", code, request);
		}

		if (!(await env.JOIN_LIMIT.limit({ key: limitKey(request) })).success) {
			return new Response("too many joins", { status: 429 });
		}

		return toLobby(env, "join", code, request);
	},
} satisfies ExportedHandler<Env>;
