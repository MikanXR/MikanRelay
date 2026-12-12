# MikanRelay

The relay that carries a MikanStudio collab session between people who cannot reach each other directly. A host creates a lobby and reads out its 8-character code. Guests join by the code. Everyone connects outward to the relay over a WebSocket, so no one forwards a port and no one learns another's address.

It is a Cloudflare Worker with one Durable Object per lobby. The object holds the lobby (its owner, its members, and their key-value data) and forwards each member's frames to the member they name. It does not read what the members say to each other.

A lobby also has a store, an R2 bucket behind the Worker, where its members put large objects for each other over HTTPS. The relay does not read those either, and deletes them when their uploader or the lobby's owner leaves.

## Docs

- [docs/protocol.md](docs/protocol.md): the wire contract a client is written against
- [docs/operations.md](docs/operations.md): deployment, limits, cost, and the measured latency
- [docs/plan.md](docs/plan.md): what is planned and not yet built

## Layout

```
src/index.ts       the Worker: routes, rate limits, the code draw
src/lobby.ts       the Lobby Durable Object
src/store.ts       the store's routes and its bucket keys
src/protocol.ts    the frame codec and the protocol's limits
src/turn.ts        the TURN credential mint and revoke
src/budget.ts      the MintBudget Durable Object, the relay's daily mint count
src/code.ts        lobby codes
test/              vitest, run inside the Workers runtime
tools/load.mjs     a load and latency check against a running relay
```

## Working on it

Node 22 or later.

```
npm install
npm test
npm run typecheck
npm run dev
```

`npm run dev` serves the relay at `ws://127.0.0.1:8787`. To drive it:

```
node tools/load.mjs --members 6 --seconds 30
```

The same tool measures a deployment with `--url wss://relay.mikanxr.org`.

## License

MIT. See [LICENSE](LICENSE).
