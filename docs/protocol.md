# The relay protocol

This is the contract between a member and the relay. A client is written against this document, and a change here is a change of `protocol_version`.

## Lobbies and codes

A lobby is a group of members with one owner, the member that created it. It carries key-value data its owner writes, key-value data each member writes for itself, and a store of objects its members put for each other. A lobby lives while its owner's connection does. A held lobby keeps its code past that, and nothing else.

A lobby's id is a 40-bit value. Its code is that value as 8 characters of Crockford base32, most significant first, in the alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. A code is read without regard to case, with `O` as `0` and `I` and `L` as `1`.

## Held lobbies

An owner can ask the relay to hold its lobby's code, so that it opens a lobby under the same code another day. It asks in the `hello` that creates the lobby, and `welcome` tells every member whether the lobby is held.

- **The holder** is the secret the owner presented in that `hello`. The relay keeps its SHA-256 and nothing else of it.

- **When the owner leaves**, a held lobby closes for its members as any lobby does, and its data, its members' data, its stored objects and its TURN credentials are gone. Its code stays the holder's for 30 days from that moment.

- **While the owner is away**, the code is no open lobby. A join is closed with `owner_away`, which tells a member to try again later where a `404` tells it the code is wrong. The relay never draws a held code for another lobby.

- **The holder reopens the lobby** with `GET /lobby/reopen/<code>` and a `hello` under the same secret. It is the owner again, of an empty lobby under the same code, with an empty store and its count of TURN mints started over, and the hold no longer runs out while it is in. A hold is renewed this way: each time the owner leaves, the 30 days start again.

- **A hold that runs out** frees the code. A reopen after that is closed with `not_held`, and the holder creates a new lobby, which has a new code.

A client cannot choose a code. A code is only ever drawn by the relay.

## Connecting

A member holds one WebSocket to its lobby. Every frame is a binary message.

- `GET /lobby/new` with a WebSocket upgrade creates a lobby. The relay draws the code, which the member learns from `welcome`.
- `GET /lobby/<code>` with a WebSocket upgrade joins one.
- `GET /lobby/reopen/<code>` with a WebSocket upgrade reopens a held lobby for its holder. It counts as a create toward the limit on creates.

A request is refused before the upgrade with an HTTP status:

- `400`: the code is not 8 characters of the alphabet
- `404`: no open lobby holds the code, in a join
- `409`: the lobby is full
- `426`: the request is not a WebSocket upgrade
- `429`: too many creates or joins from this address

The store's requests are no upgrades, and are described under The store.

Two refusals are made after the upgrade, with a `closed` frame, so that a client can tell them from a connection that failed:

- A join of a held lobby whose owner is away is accepted and closed at once with `owner_away`.
- A reopen of a code the relay holds no lobby under, or one whose owner is in, is accepted and closed at once with `not_held`. A reopen of a held lobby is closed with `not_held` after its `hello`, when the secret is not the holder's or the version is below 3.

`GET /health` answers `200` with `{"protocol_version": 4}`, the newest version the relay speaks.

The member's first frame is `hello`. The relay answers `welcome`, and from then on the member is in the lobby. A connection that sends no `hello` within 10 seconds is closed. A lobby cannot be joined until its owner's `hello` has landed.

The relay answers WebSocket protocol pings. A member sends one at least every 30 seconds to keep an idle connection open.

## Versions

A member names its protocol version in `hello`. The relay speaks versions 1 to 4, and closes any other with `bad_version`. `welcome` carries the version the member named, and the relay holds the member to that version for the life of its connection. Members of every version share a lobby.

- Version 1: every frame in this document but `turn_request` and `turn_servers`. A `turn_request` from a version 1 member closes it with `malformed`, as any unknown type does.
- Version 2: adds `turn_request`, `turn_servers`, and the `error` code `turn_unavailable`.
- Version 3: adds held lobbies. `hello` and `welcome` each end with a byte of flags, and a member of this version can hold a lobby and reopen one. An earlier member sends and receives the two frames as before. It can join a held lobby, where it is not told the lobby is held, and it meets `owner_away` as a `closed` frame like any other.
- Version 4: adds the store. `welcome` ends with the member's store token and the store's file cap. An earlier member receives `welcome` as before, has no token, and cannot use the store. It shares a lobby with members that do.

## Identity

A member keeps a 32-byte secret, drawn once at random and never shared with another member. Its id is the first 8 bytes of the secret's SHA-256, read as a little-endian unsigned 64-bit integer. The member presents the secret in `hello`, and the relay derives the id, so an id cannot be claimed without its secret.

A lobby holds an id once. A second connection presenting the same secret is closed with `already_present`.

## Encoding

All integers are little-endian. A frame is one type byte and then its fields in the order listed.

- `u8`, `u16`, `u32`, `u64`: unsigned integers of that width
- `str8`: a `u8` byte length, then that many bytes of UTF-8
- `str16`: a `u16` byte length, then that many bytes of UTF-8
- `bytes`: the rest of the frame

## Frames a member sends

| Type | Name | Fields |
| --- | --- | --- |
| `0x01` | `hello` | `u16` protocol version, 32 bytes secret, `u8` member cap, `str8` name, `u8` flags (version 3) |
| `0x02` | `set_lobby_data` | `str8` key, `str16` value |
| `0x03` | `set_member_data` | `str8` key, `str16` value |
| `0x04` | `turn_request` | none (version 2) |
| `0x10` | `reliable` | `u64` member, `bytes` payload |
| `0x11` | `unreliable` | `u64` member, `bytes` payload |

- `hello`: the member cap counts in a create and a reopen and is ignored in a join. It is held to between 2 and 16.

	The flags are one bit, `0x01`, `hold`: the lobby this `hello` creates is to be held. It counts in a create and is ignored in a join and in a reopen, where the lobby is held already. A `hello` that sets any other bit is closed with `malformed`. A version 3 `hello` that ends at its name is read as one with no flag set.

- `set_lobby_data`: the owner's alone. From any other member it is answered with `error` `not_owner`. An empty value removes the key.

- `set_member_data`: writes a key of the sender's own data. An empty value removes the key.

- `turn_request`: asks for STUN and TURN servers to reach another member through, for members that cannot connect directly. The relay answers the sender with `turn_servers`, or with `error` `turn_unavailable`. It is a control frame and counts toward that limit.

	`turn_unavailable` has four causes, which the member cannot tell apart:

	- the relay holds no TURN key
	- the mint failed
	- the lobby has spent its mint budget
	- the relay has spent its mint budget for the day

- `reliable` and `unreliable`: a payload for one other member, which the relay does not read. The relay drops a frame for a member not in the lobby.

## Frames the relay sends

| Type | Name | Fields |
| --- | --- | --- |
| `0x81` | `welcome` | `u16` protocol version, `u64` own id, `u64` lobby id, `u64` owner id, `u8` member cap, `str8` data center, member list, data list, `u8` flags (version 3), `str8` store token, `u32` store file cap (version 4) |
| `0x82` | `member_joined` | `u64` member, `str8` name |
| `0x83` | `member_left` | `u64` member |
| `0x84` | `lobby_data` | `str8` key, `str16` value |
| `0x85` | `member_data` | `u64` member, `str8` key, `str16` value |
| `0x86` | `turn_servers` | server list (version 2) |
| `0x10` | `reliable` | `u64` member, `bytes` payload |
| `0x11` | `unreliable` | `u64` member, `bytes` payload |
| `0x8E` | `closed` | `u8` reason, `str8` text |
| `0x8F` | `error` | `u8` code, `str8` text |

- A data list is a `u8` count, then that many pairs of `str8` key and `str16` value.

- A member list is a `u8` count, then for each member its `u64` id, its `str8` name, and its data list. It holds every member, the receiver included.

- A server list is a `u8` count, then for each server its `u8` kind, its `str8` host, its `u16` port, its `str8` username, and its `str16` credential.

- `welcome`: the lobby as it stands. The data center is the code of the Cloudflare location the lobby runs in, empty where the relay could not read it. The flags are one bit, `0x01`, `held`: the lobby is a held one. A client ignores a bit it does not know.

	The store token is the member's own for this connection, and is empty on a relay that has no store. The store file cap is the most bytes one stored object may hold. Both are described under The store.

- `member_joined`, `member_left`, `lobby_data`, `member_data`: a change since `welcome`, sent to every member but the one that caused it. The exceptions are the two data frames, which the writer receives too, as its confirmation.

- `reliable` and `unreliable`: the sender's frame with the member field replaced by the sender's id.

- `turn_servers`: the answer to `turn_request`, sent to the member that asked. Each server is one address to try. The username and the credential are empty for a STUN server, and are the short-lived TURN credential for the rest. A credential lasts one hour from its mint. The relay mints for a member at most once in 10 minutes, and a `turn_request` inside that time is answered with the same list, so a member asks again when it needs servers and not on a timer shorter than that. After a mint for a member fails, its requests are answered `turn_unavailable` for 30 seconds without another attempt. A lobby the relay's daily budget has refused is answered `turn_unavailable` for the rest of that UTC day.

	A lobby mints at most 64 times over its life, and every lobby together mints at most 500 times in one UTC day, a figure the relay's operator can change. A request that would need a mint past either budget is answered `turn_unavailable`. A request answered with the last list spends neither, and neither does a mint that fails.

	The relay revokes a member's credential when the member leaves the lobby, when the lobby ends, and when it mints a newer one for the same member. Revoking a credential ends relayed traffic that uses it, so a member keeps its lobby connection open for as long as it needs its TURN servers, and moves to the new list when a later `turn_request` is answered with one.

- `closed`: sent before the relay closes the connection.

- `error`: a control frame the relay refused. The connection stays open.

`closed` reasons:

| Value | Name | Meaning |
| --- | --- | --- |
| 1 | `owner_left` | The owner's connection ended, so the lobby is gone |
| 2 | `no_hello` | No `hello` arrived in time |
| 3 | `bad_version` | The `hello` named a protocol version the relay does not speak |
| 4 | `already_present` | The lobby already holds this id |
| 5 | `malformed` | A frame did not parse, or came before `hello` |
| 6 | `rate` | Too many control frames |
| 7 | `full` | The lobby filled between the upgrade and the `hello` |
| 8 | `owner_away` | The lobby is held and its owner is not in it, so there is nothing to join yet |
| 9 | `not_held` | The reopen is of a code the relay does not hold for this secret |

`error` codes:

| Value | Name | Meaning |
| --- | --- | --- |
| 1 | `not_owner` | `set_lobby_data` from a member that is not the owner |
| 2 | `too_many_keys` | The write would pass the key limit |
| 3 | `turn_unavailable` | `turn_request` on a relay with no TURN key, one whose mint failed, or one past the lobby's or the relay's mint budget |

Server kinds:

| Value | Name | Meaning |
| --- | --- | --- |
| 0 | `stun` | A STUN server |
| 1 | `turn_udp` | A TURN server reached over UDP |
| 2 | `turn_tcp` | A TURN server reached over TCP |
| 3 | `turn_tls` | A TURN server reached over TLS |

A client ignores a server of a kind it does not know.

## Delivery

The relay forwards frames between two members in the order it received them. A WebSocket is one ordered stream, so nothing arrives out of order.

- A `reliable` frame is never dropped while both members are connected.

- An `unreliable` frame is dropped when the receiving member's connection holds more than 256 KiB the relay has not yet sent. A sender that needs the newest state to arrive sends it again, as it would over a lossy link.

- A member that stops reading and resumes receives what queued past the relay's view, which can be seconds old. A receiver discards an `unreliable` payload older than the last it took.

## The store

A lobby's members put objects in its store for each other, over HTTP requests apart from the WebSocket. It is for what is too large for a `reliable` frame's shared stream. The relay keeps an object's bytes as they were put and does not read them, so a member that wants them private encrypts them before the put.

An object's address is `/lobby/<code>/store/<name>` on the relay's host, over `https` where the WebSocket is `wss` and over `http` where it is `ws`. The name is 32 lowercase hexadecimal characters, which the member that puts the object draws at random. How a member tells the others an object's name is the business of the clients.

Every request but `OPTIONS` carries the header `Authorization: Bearer <token>`, with the store token from the member's `welcome`. The token is random, belongs to one member for one connection, and opens nothing once that connection ends. It is not the member's secret. A client treats it as opaque.

| Request | From | Answer |
| --- | --- | --- |
| `PUT` | Any member | `201`, once the object is stored |
| `GET` | Any member | `200` with the object's bytes |
| `DELETE` | The member that put the object | `204` |
| `OPTIONS` | Anyone, with no token | `204`, the answer to a CORS preflight |

- A `PUT` states its body's length in `Content-Length`, and its body is that many bytes. It does not replace an object: a name is used once.

- Every answer carries `Access-Control-Allow-Origin: *`, so a page on any origin can call the store. The token is what a request is trusted by.

- An object whose `PUT` is still arriving counts toward the quotas and cannot be read.

A request is refused with an HTTP status:

- `400`: the code or the name is not one, the `Content-Length` is not a number, or the body is not the length it stated
- `401`: the token is absent or is no member's in this lobby
- `403`: a `DELETE` from a member that did not put the object
- `404`: no such object, the relay has no store, the method is not one of the four, or the lobby let the object go while its `PUT` arrived
- `409`: a `PUT` under a name in use
- `411`: a `PUT` with no `Content-Length`
- `413`: a `PUT` past the file cap
- `429`: too many `PUT` requests from this address
- `507`: a `PUT` past the member's or the lobby's quota

The checks run in this order: the address, then the token's presence, then for a `PUT` the address's rate, the stated length, and the cap, then the token, the name, and the quotas.

An object lasts no longer than its lobby:

- When a member leaves, the objects it put are deleted. A member that connects again has a new token and none of its earlier objects.

- When the owner leaves, every object is deleted, in a held lobby as in any other. A lobby that is reopened has an empty store, and no token or name from before reaches anything in it.

- The relay's operator may also expire objects by age. A `GET` of one that expired answers `404`, and it counts toward the quotas until it is deleted or its uploader leaves.

## Limits

| Limit | Value |
| --- | --- |
| Members in a lobby | The create's cap, 2 to 16 |
| Name | 63 bytes |
| Key | 64 bytes |
| Value | 1024 bytes |
| Keys in a lobby's data, and in each member's | 32 |
| Frame | 1 MiB |
| Control frames from a member | 20 a second |
| TURN mints for a member | 1 in 10 minutes |
| Wait after a failed TURN mint | 30 seconds |
| TURN mints in a lobby's life | 64 |
| TURN mints by every lobby in one UTC day | 500, unless the relay's operator sets another figure |
| TURN credential lifetime | 1 hour |
| Servers in a server list | 255 |
| A held lobby's code, after its owner leaves | 30 days |
| A stored object | 90 MiB, the file cap `welcome` states |
| A stored object's name | 32 hexadecimal characters |
| Stored objects of one member | 8 |
| Stored bytes of one member | 256 MiB |
| Stored bytes of a lobby | 1 GiB |
| Store `PUT` requests from an address | 20 a minute |
| Creates and reopens from an address | 10 a minute |
| Joins from an address | 30 a minute |

A frame past a size limit closes the connection with `malformed`.

## What the relay does not do

Connections between members, their ports, their refusals, and their round trip measurements are the business of the clients, carried in `reliable` and `unreliable` payloads. The relay knows a lobby, its members, and who a payload is for.

What a stored object holds, who it is meant for, and whether it is encrypted are the clients' as well. The relay knows an object's name, its size, and who put it.
