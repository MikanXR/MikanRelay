# Plan

The living plan for the relay. An item is removed when it is done.

## Now

Nothing is in progress.

## Next

Protecting a public relay. The service is open, its identities are free to mint, and its source is public, so each item limits what any client can do and none depends on a secret. What stands today is in [operations.md](operations.md) and [protocol.md](protocol.md).

- [ ] A peer frame budget per member: a cap on messages a second and on bytes a second, sized to a real session with headroom, closing a member past it. Peer frames have no limit today, so two scripted members can spend the free plan's daily allowance in minutes.
- [ ] A lobby that ends on its own: an idle timeout, or a cap on the messages a lobby forwards over its life, so an abandoned or scripted lobby does not run all day.
- [ ] A switch that refuses new lobbies and leaves the open ones running, set as a Worker variable.
- [ ] A departure that wakes a hibernated lobby is not settled: the closing socket is missing from the list the constructor rebuilds members from, so no `member_left` is sent, and an owner's close would not end the lobby or clear its stored member data. A member's TURN grant is still revoked, by the sweep the lobby runs when it starts. Seen in the test runtime only. Settle departures from the socket's attachment id.

## Later

- [ ] Cloudflare rate limiting rules on `/lobby/*` ahead of the Worker, before the relay is announced. They count at the edge, so a refused request spends none of the Worker's requests, and they cover what the per-address limits miss, which Cloudflare counts per location.
- [ ] Turnstile on a lobby's creation, if creates are abused: the host solves a challenge once and the Worker checks its token. It needs a web view in the client and adds a step to hosting.
- [ ] Removing a member from a lobby.
- [ ] A grace period for an owner whose connection drops.
- [ ] A listing of public lobbies.

## Open questions

- [ ] What a revoke does to a relayed connection already using the credential. Cloudflare's pages say a connection is dropped a short while after its credential expires, and say nothing of a revoke. To be checked against the live service before a client relies on it.
- [ ] What a real session sends, in messages and bytes a second for each member, which the peer frame budget is sized from. The engine's transport is not built yet.
- [ ] Whether a person can be kept out at all without an account. An id is a random secret, so a blocked one returns as another. A storefront login or Turnstile on creation are the two ways to make one cost something.

## Not ours to build

- Network and protocol floods, which Cloudflare absorbs ahead of the Worker on every plan.
- A bill past the plan's fee: the free plan has none, and the paid plan takes a spending limit in the account ([operations.md](operations.md), Plan).
- A challenge page or Under Attack mode on the zone. A native client cannot answer a browser challenge, so it is an emergency switch that also shuts out every real member.
