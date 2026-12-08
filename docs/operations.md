# Operations

## Deployment

The service is the Worker `mikan-relay` with two Durable Object classes, configured in `wrangler.jsonc`: `Lobby`, one object for each lobby, and `MintBudget`, one object for the whole relay that counts the day's TURN mints.

- `wss://relay.mikanxr.org`: the address a shipped client uses. The zone redirects plain HTTP, so it answers `wss://` alone.
- The Worker's `workers.dev` address: answers plain `ws://` as well, for a client that has no TLS yet.

The Deploy workflow deploys the branch it is run on. It is run by hand from the repository's Actions tab, and it runs the typecheck and the tests first and reads `/health` after. It needs two repository secrets:

- `CLOUDFLARE_API_TOKEN`: a token made from Cloudflare's "Edit Cloudflare Workers" template, which covers the Worker and its custom domain
- `CLOUDFLARE_ACCOUNT_ID`: the account the Worker belongs to

Two more are optional, and hold the TURN key described below: `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`. When both are set, the workflow uploads them with the version it deploys as the Worker secrets of the same names.

`npm run deploy` deploys from a checkout signed in with `wrangler login`. It uploads no secrets.

## TURN key

A version 2 member can ask the relay for TURN servers, which the lobby's object mints from Cloudflare Realtime TURN. The mint needs a TURN key, held as two Worker secrets that are no part of `wrangler.jsonc`:

- `TURN_KEY_ID`: the key's id
- `TURN_KEY_API_TOKEN`: the key's secret, which Cloudflare shows once, when the key is created

The key is created in the Cloudflare dashboard under Realtime, TURN Server. Its two values are kept as the repository secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`, and the Deploy workflow uploads them to the Worker. Replacing the key is an edit to the two repository secrets and a run of the workflow.

A deploy only adds or replaces Worker secrets. A run with either repository secret missing uploads neither and leaves the Worker's secrets as they were, so deleting the repository secrets does not take the key off the relay.

Each secret can also be set from a signed-in checkout, where Wrangler asks for its value:

```
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

`wrangler secret put` makes a new version of the Worker and deploys it at once. A value set this way is replaced by the next Deploy run that has the repository secrets.

With either Worker secret unset the relay answers every `turn_request` with `error` `turn_unavailable` and calls nothing. The rest of the relay is unaffected, so the key is optional. Members then connect only where a direct path exists.

The relay revokes a credential when its member leaves and holds a mint budget, described below, so the key may be set on the deployed relay. A Worker secret is removed with `npx wrangler secret delete`, which deploys at once as setting one does.

For `npm run dev`, the two values go in a `.dev.vars` file beside `wrangler.jsonc`, which git ignores. Without it the local relay answers `turn_unavailable`.

The relay logs the HTTP status of a mint or a revoke Cloudflare refused. It never logs the key, a credential, or a credential's username.

### Revoke on leave

The lobby asks Cloudflare to revoke a member's credential when the member leaves, when the lobby ends, and when it mints a newer one for the same member. A lobby's object also revokes, each time it starts and each time a member leaves, any credential it still holds for a member that is not in the lobby. A revoke that fails is logged and not tried again: that credential runs out within its hour.

### Mint budget

Two budgets bound how many credentials the key is asked for. Only a mint that succeeds spends them, and a request past either is answered `turn_unavailable` with no call to Cloudflare.

- A lobby mints at most 64 times over its life. The figure is the constant `TURN_LOBBY_MINT_BUDGET` in `src/protocol.ts`.

- Every lobby together mints at most 500 times in one UTC day. The figure is the variable `TURN_DAILY_MINT_BUDGET` under `vars` in `wrangler.jsonc`, and changing it is an edit there and a deploy. A value that is absent or not a positive integer, zero included, means the default of 500, the constant of the same name in `src/protocol.ts`. To stop all minting, delete a secret.

The day's count is held by the one `MintBudget` object, which every lobby asks before it mints. A lobby takes one of the day's mints before it calls Cloudflare and gives it back if the mint fails. The count of a day gone by is deleted at the first mint of the next.

A lobby logs a warning the first time each budget refuses it, naming the budget.

So the worst case is bounded: 500 credentials a day, each good for at most an hour, and for less when its member leaves. What the relay does not bound is the traffic relayed under a credential while it is good.

## Plan

The service runs on the Workers Free plan. The free plan has no charges, so it needs no spending limit: an account past a daily allowance has further operations of that kind fail until 00:00 UTC.

The allowance that matters is 100,000 Durable Object requests a day, which is 2,000,000 incoming WebSocket messages, shared by every lobby:

| Lobbies exchanging a frame with the owner 60 times a second | Time a day |
| --- | --- |
| 2 members | 4.6 hours |
| 6 members | 55 minutes |

So the free plan serves development and a small test group, and not a public release. Halving the rate members send at doubles the time.

On the Workers Paid plan a spending limit applies. Cloudflare sets one per account for Durable Objects, counting charges past the plan's included usage. At the rates under Cost, $10 a month past the plan's fee is about 450 hours of a 6 member lobby, which is a reasonable first limit, with an alert at half of it. The limit is not exact: messages on connections already open keep flowing after it takes effect.

## Limits

The protocol's limits are listed in [protocol.md](protocol.md) and are constants in `src/protocol.ts`. The two per-address rates are the `ratelimits` entries of `wrangler.jsonc`. Cloudflare counts those per location, so they bound an address loosely and are not exact.

There is no client key. A key shipped in a client is not a secret, so it would keep no one out.

## Held lobbies

A held lobby whose owner is away costs one stored record, its code and the hash of its holder's secret, and one alarm, which deletes the record when the hold runs out. It holds no connection and bills no duration. The hold lasts 30 days from the owner's leaving, `HOLD_MS` in `src/protocol.ts`.

A hold is made only by a create and renewed only by a reopen, and both count toward the limit on creates, so an address makes at most 10 a minute. Nothing else bounds how many codes are held at once. Each held code is one fewer for the draw, out of 2^40, and a create that draws a held code draws again.

MikanXR's editor is the client that holds lobbies, one for each Remote Spout source set to keep its invitation open.

## Cost

Durable Objects bill requests and duration. An incoming WebSocket message counts as one twentieth of a request, and an outgoing one is free.

A lobby whose members each exchange a frame with the owner 60 times a second costs about:

| Members | Messages in an hour | Cost of an hour |
| --- | --- | --- |
| 2 | 432,000 | $0.009 |
| 6 | 2,160,000 | $0.022 |

This is computed from Cloudflare's published rates ($0.15 a million requests, $12.50 a million GB-seconds at 128 MB), not read from a bill. The Workers Paid plan's monthly allowance covers about 9 hours of a 6 member lobby before the rates apply. The free plan's 100,000 requests a day cover less than one such hour.

A lobby whose members are connected but silent hibernates and bills nothing.

TURN traffic is separate from all of the above. Cloudflare bills the data relayed through its TURN servers under the key at its [published rate](https://developers.cloudflare.com/realtime/turn/), on the account that owns the key. A mint costs one outbound request from the lobby's object. The relay sees none of the relayed traffic and sets no cap on it. Any member of any lobby can ask for a credential, and what bounds the cost is the mint budget and the revoke on leave under TURN key: at most 500 credentials a day, each good for at most one hour and no longer than its member stays in its lobby. Each mint also costs one request to the `MintBudget` object.

## Measured latency

Measured with `tools/load.mjs` from one machine entering Cloudflare at Seattle, against the spike this service grew from. Times are one way, from a member's send to another member's receive.

| Run | p50 | p99 |
| --- | --- | --- |
| 2 members, 500 bytes | 45 ms | 57 ms |
| 6 members, 500 bytes, 10 minutes | 45 ms | 65 ms |
| 6 members, 1500 bytes | 53 ms | 73 ms |
| 6 members during a 64 MB transfer paced at 2 MB/s | 45 ms | 69 ms |
| 6 members during a 64 MB transfer unpaced | 45 ms | 483 ms |

- The deployed service, measured the same way over `wss://relay.mikanxr.org` at 6 members, read a p50 of 44 to 54 ms and a p99 of 60 to 98 ms across five runs, with nothing lost.

- A lobby's object runs in one Cloudflare location, chosen by region and not by city. The test's objects ran in San Jose and Los Angeles, so each frame made that detour. A ping to the Seattle edge was 13 ms.

- A large reliable transfer shares the connection with everything else. A client paces it, since an unpaced one stalls the other frames for up to a second.

- Members in different regions and a lossy link were not measured.

## What is not built

A spend cap is a setting of the Cloudflare account. Everything else planned and not built is in [plan.md](plan.md).
