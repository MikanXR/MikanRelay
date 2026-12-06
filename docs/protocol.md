# The relay protocol

This is the contract between a member and the relay. A client is written against this document, and a change here is a change of `protocol_version`.

## Lobbies and codes

A lobby is a group of members with one owner, the member that created it. It carries key-value data its owner writes and key-value data each member writes for itself. A lobby lives while its owner's connection does.

A lobby's id is a 40-bit value. Its code is that value as 8 characters of Crockford base32, most significant first, in the alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. A code is read without regard to case, with `O` as `0` and `I` and `L` as `1`.

## Connecting

A member holds one WebSocket to its lobby. Every frame is a binary message.

- `GET /lobby/new` with a WebSocket upgrade creates a lobby. The relay draws the code, which the member learns from `welcome`.
- `GET /lobby/<code>` with a WebSocket upgrade joins one.

A join is refused before the upgrade with an HTTP status:

- `400`: the code is not 8 characters of the alphabet
- `404`: no open lobby holds the code
- `409`: the lobby is full
- `426`: the request is not a WebSocket upgrade
- `429`: too many creates or joins from this address

`GET /health` answers `200` with `{"protocol_version": 2}`, the newest version the relay speaks.

The member's first frame is `hello`. The relay answers `welcome`, and from then on the member is in the lobby. A connection that sends no `hello` within 10 seconds is closed. A lobby cannot be joined until its owner's `hello` has landed.

The relay answers WebSocket protocol pings. A member sends one at least every 30 seconds to keep an idle connection open.

## Versions

A member names its protocol version in `hello`. The relay speaks versions 1 and 2, and closes any other with `bad_version`. `welcome` carries the version the member named, and the relay holds the member to that version for the life of its connection. Members of both versions share a lobby.

- Version 1: every frame in this document but `turn_request` and `turn_servers`. A `turn_request` from a version 1 member closes it with `malformed`, as any unknown type does.
- Version 2: adds `turn_request`, `turn_servers`, and the `error` code `turn_unavailable`.

## Identity

A member keeps a 32-byte secret, drawn once at random and never shared with another member. Its id is the first 8 bytes of the secret's SHA-256, read as a little-endian unsigned 64-bit integer. The member presents the secret in `hello`, and the relay derives the id, so an id cannot be claimed without its secret.

A lobby holds an id once. A second connection presenting the same secret is closed with `already_present`.

## Encoding

All integers are little-endian. A frame is one type byte and then its fields in the order listed.

- `u8`, `u16`, `u64`: unsigned integers of that width
- `str8`: a `u8` byte length, then that many bytes of UTF-8
- `str16`: a `u16` byte length, then that many bytes of UTF-8
- `bytes`: the rest of the frame

## Frames a member sends

| Type | Name | Fields |
| --- | --- | --- |
| `0x01` | `hello` | `u16` protocol version, 32 bytes secret, `u8` member cap, `str8` name |
| `0x02` | `set_lobby_data` | `str8` key, `str16` value |
| `0x03` | `set_member_data` | `str8` key, `str16` value |
| `0x04` | `turn_request` | none (version 2) |
| `0x10` | `reliable` | `u64` member, `bytes` payload |
| `0x11` | `unreliable` | `u64` member, `bytes` payload |

- `hello`: the member cap counts in a create and is ignored in a join. It is held to between 2 and 16.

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
| `0x81` | `welcome` | `u16` protocol version, `u64` own id, `u64` lobby id, `u64` owner id, `u8` member cap, `str8` data center, member list, data list |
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

- `welcome`: the lobby as it stands. The data center is the code of the Cloudflare location the lobby runs in, empty where the relay could not read it.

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
| Creates from an address | 10 a minute |
| Joins from an address | 30 a minute |

A frame past a size limit closes the connection with `malformed`.

## What the relay does not do

Connections between members, their ports, their refusals, and their round trip measurements are the business of the clients, carried in `reliable` and `unreliable` payloads. The relay knows a lobby, its members, and who a payload is for.
