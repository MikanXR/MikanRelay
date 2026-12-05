# CLAUDE.md

Guidance for Claude Code in this repository. MikanRelay is the relay service for MikanStudio's collab session: a Cloudflare Worker with one Durable Object per lobby. [README.md](README.md) covers what it is and how to run it.

## Docs

- **[docs/protocol.md](docs/protocol.md)**: the wire contract. Clients in other repos are written against it, so it is the load-bearing document here.
- **[docs/operations.md](docs/operations.md)**: deployment, limits, cost, and the measured numbers. Keep it current when a limit or the deployment changes.
- **[docs/plan.md](docs/plan.md)**: the living plan (Now / Next / Later / Open questions). Remove an item when it is done, and remove a question when it is answered.

## Rules

- A change to a frame, a limit, a status code, or a close reason is a protocol change. Update `docs/protocol.md` in the same change, and raise `PROTOCOL_VERSION` when an existing client would misread the result.
- Every value `docs/protocol.md` states is a named constant in `src/protocol.ts`. Do not write one inline.
- The relay does not read a peer frame's payload. Connections, ports, and refusals between members belong to the clients.
- The lobby object can leave memory while its sockets stay open. Anything it needs afterward goes in storage or a socket's attachment, written before the copy in memory.
- Cloudflare's APIs move. Read the current documentation before using a runtime API, a Wrangler setting, or a test helper, instead of writing it from memory.

## Verification

- `npm test` and `npm run typecheck` before calling a change done.
- A change to forwarding or to the lobby's lifetime also gets a run of `tools/load.mjs` against `npm run dev`, which must read zero lost and zero reordered.

## Working agreements

- Git is handled by the user: read state freely, and commit, push, or deploy only when asked.
- Commit messages are a single line with no tags or attribution.
- Plain text in docs and comments: no em dashes, no emoji, sparing use of semicolons.
