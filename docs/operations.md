# Operations

## Deployment

The service is the Worker `mikan-relay` with the Durable Object class `Lobby`, configured in `wrangler.jsonc`.

- `wss://relay.mikanxr.org`: the address a shipped client uses. The zone redirects plain HTTP, so it answers `wss://` alone.
- The Worker's `workers.dev` address: answers plain `ws://` as well, for a client that has no TLS yet.

The Deploy workflow deploys the branch it is run on. It is run by hand from the repository's Actions tab, and it runs the typecheck and the tests first and reads `/health` after. It needs two repository secrets:

- `CLOUDFLARE_API_TOKEN`: a token made from Cloudflare's "Edit Cloudflare Workers" template, which covers the Worker and its custom domain
- `CLOUDFLARE_ACCOUNT_ID`: the account the Worker belongs to

`npm run deploy` does the same from a checkout signed in with `wrangler login`.

## TURN key

A version 2 member can ask the relay for TURN servers, which the lobby's object mints from Cloudflare Realtime TURN. The mint needs a TURN key, held as two Worker secrets that are no part of `wrangler.jsonc`:

- `TURN_KEY_ID`: the key's id
- `TURN_KEY_API_TOKEN`: the key's secret, which Cloudflare shows once, when the key is created

The key is created in the Cloudflare dashboard under Realtime, TURN Server. Each secret is set from a signed-in checkout, and Wrangler asks for its value:

```
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

`wrangler secret put` makes a new version of the Worker and deploys it at once. Replacing the key is the same two commands with the new key's values.

With either secret unset the relay answers every `turn_request` with `error` `turn_unavailable` and calls nothing. The rest of the relay is unaffected, so the key is optional and the Deploy workflow does not check for it. Members then connect only where a direct path exists.

The deployed relay runs with the key unset until the relay revokes credentials on leave and holds a mint budget, both listed in [plan.md](plan.md). A secret is removed with `npx wrangler secret delete`, which deploys at once as setting one does.

For `npm run dev`, the two values go in a `.dev.vars` file beside `wrangler.jsonc`, which git ignores. Without it the local relay answers `turn_unavailable`.

The relay logs the HTTP status of a mint Cloudflare refused. It never logs the key or a credential.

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

## Cost

Durable Objects bill requests and duration. An incoming WebSocket message counts as one twentieth of a request, and an outgoing one is free.

A lobby whose members each exchange a frame with the owner 60 times a second costs about:

| Members | Messages in an hour | Cost of an hour |
| --- | --- | --- |
| 2 | 432,000 | $0.009 |
| 6 | 2,160,000 | $0.022 |

This is computed from Cloudflare's published rates ($0.15 a million requests, $12.50 a million GB-seconds at 128 MB), not read from a bill. The Workers Paid plan's monthly allowance covers about 9 hours of a 6 member lobby before the rates apply. The free plan's 100,000 requests a day cover less than one such hour.

A lobby whose members are connected but silent hibernates and bills nothing.

TURN traffic is separate from all of the above. Cloudflare bills the data relayed through its TURN servers under the key at its [published rate](https://developers.cloudflare.com/realtime/turn/), on the account that owns the key. A mint costs one outbound request from the lobby's object. The relay sees none of the relayed traffic and sets no cap on it: a credential is good for one hour for whoever holds it, and any member of any lobby can ask for one.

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
