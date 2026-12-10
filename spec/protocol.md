# The arco protocol

How clients (the `arco` command, the dashboard, `arco attach`, agents' hooks) talk to the arco daemon. This is the
contract any implementation of either side keeps. The TypeScript implementation is `packages/core/src/protocol.ts`
(frames), `client.ts` (a client) and `daemon.ts` (the daemon); the golden vectors in `vectors/` are generated from
it, and every implementation is tested against them.

Protocol version: **1**. "Must", "must not" and "may" are used in their usual specification sense.

## Transport

One daemon per arco home (`ARCO_HOME`, default `~/.arco`), listening on a local endpoint:

- **Unix (Linux, macOS):** a Unix domain socket at `<ARCO_HOME>/arcod.sock`. A daemon starting up removes a
  socket file left there before it listens.
- **Windows:** a named pipe `\\.\pipe\arco-<user>-<hash>`:
  - `<user>` is the OS user name with every character outside `A-Z a-z 0-9 _ -` replaced by `_`;
  - `<hash>` is the first 8 characters of the lowercase hexadecimal form, without leading zeros, of the 64-bit
    hash of the arco home path as Bun's `Bun.hash` computes it (wyhash, seed 0). `vectors/pipes.json` pins it,
    paths outside ASCII included.
- **`ARCO_SOCKET`**, when set, is the endpoint instead (a socket path, or a pipe name on Windows). Tests use it.

A daemon may also listen for **remote devices** (below: WebSocket transport). A client never starts a daemon on
another machine.

A client that finds nothing listening may start the daemon: it runs the daemon command (`arco daemon run`, or the
JSON argv in `ARCO_DAEMON_COMMAND`) detached, in the arco home, with no console window on Windows, then tries to
connect again for up to 8 seconds.

## Frames

Every frame is a 4-byte big-endian unsigned length, then that many bytes: a 1-byte type and the body.

| Type | Name | Body |
| --- | --- | --- |
| 1 | JSON | One message, UTF-8 JSON. |
| 2 | DATA | A 4-byte big-endian unsigned channel number, then raw terminal bytes (any bytes, possibly none). |

- The length counts the type byte and the body: it is at least 1 and at most 64 MiB (67,108,864).
- A frame may arrive in any number of pieces, and one read may hold several frames.
- A frame of any other type must be skipped whole: later versions may add types.
- A length out of range, a JSON body that doesn't parse, or a DATA body shorter than 4 bytes is a protocol error.
  The receiver closes the connection. A daemon must never crash on what a client sends.

Terminal bytes never travel inside JSON.

## Messages

A JSON frame holds one of three messages, told apart by `t`. Unknown fields must be ignored.

**Request** (client to daemon): `{"t": "req", "id": <integer>, "method": <string>, "params"?: <object>}`

- `id` is chosen by the client, unique among its requests still waiting on that connection.
- `params` may be left out; the daemon then takes `{}`.

**Response** (daemon to client), exactly one per request:

- success: `{"t": "res", "id": <id>, "ok": true, "result": <value>}`, where `result` is `null` when there's nothing to
  return;
- failure: `{"t": "res", "id": <id>, "ok": false, "error": {"reason": <string>, "message": <string>, "next"?: <string>}}`.

Responses may come in any order. A response to an id the client isn't waiting on is ignored. The daemon handles
requests concurrently.

**Event** (daemon to client): `{"t": "evt", "event": <string>, "data": <value>}`

Any other message, or one a side doesn't expect (a request sent to a client), is ignored.

### Errors

- `reason` is a stable identifier that programs branch on (for example `not_found`, `invalid_arguments`,
  `missing_argument`, `not_running`, `unknown_method`).
- `message` is a sentence for people.
- `next` is at most one exact command that helps.

`internal_error` means the daemon failed: a bug, logged by the daemon. `unknown_method` answers a method the daemon
doesn't know. A client needing a newer daemon says so and suggests `arco daemon restart`. The `arco` command
treats `missing_argument`, `invalid_arguments`, `unknown_command` and `unknown_option` as usage errors (exit 2).

## A connection

1. **`hello`**, first: params `{"client", "pid"}`, `client` naming the kind of client (`cli`, `tui`, `attach`, `hook`,
   `mcp`, `acp-bridge`). The result is
   `{"version": <arco version>, "protocol": 1, "pid": <daemon pid>, "startedAt": <ms since epoch>}`. A client may
   refuse a daemon whose `protocol` it doesn't know.
2. Then any requests.
3. **`subscribe`** returns `{"sessions": [...], "conflicts": [...]}`, everything as it is now. From then on the
   connection gets events:

| Event | Data | When |
| --- | --- | --- |
| `session.updated` | a session (`SessionInfo`) | anything about a session changed, or a new one started |
| `session.removed` | `{"id"}` | a session was removed |
| `conflicts.updated` | a `ConflictReport` | a repository's conflict scan changed |
| `run.updated` | a pipeline run | a pipeline run moved on |

`daemon.stopping` (`{"restart": <bool>}`) goes to **every** connection just before the daemon stops. With
`restart: true` a new daemon follows at once; clients wait for it and connect again, instead of giving up.

Closing the connection detaches its terminals (below) and never stops a session.

## Terminals

A session's terminal is reached through a channel:

- **`session.attach`** `{"id", "cols", "rows", "interactive"?: true, "claim"?: true}` returns
  `{"channel": <integer>, "session": <SessionInfo>, "answersQueries": <bool>}`.
  - Channel numbers are unique across the daemon while in use.
  - Right after the response, the daemon sends on the channel `ESC [0m ESC [H ESC [2J`, then the screen as it is,
    then live output.
- **DATA frames from the client** on an interactive channel are typed into the session. On another channel, or on a
  session not running, they're dropped.
- **`session.resize`** `{"channel", "cols", "rows", "claim"?}`, **`session.claim`** `{"channel", "cols"?, "rows"?}`
  and **`session.detach`** `{"channel"}`. The terminal takes the size of the channel that most recently typed or
  claimed it.
- **`session.exit`** (an event, to every connection attached to the session, subscribed or not):
  `{"id", "channel", "code", "daemonStopping"}` when the session's process ends. `daemonStopping` says it ended
  because the daemon is stopping, not by itself.
- **`answersQueries`:** when true, the daemon answers the session's terminal queries (cursor position, colours,
  device attributes) itself. A client then must not pass its own terminal's replies on as input.

## Methods

The daemon answers the methods listed in `methods.json` (generated from the daemon's request tables). Each one's
params and result are TypeScript types, inferred from its handler in `packages/core/src/api.ts`. Every method's
behaviour is fixed by the end-to-end tests in `packages/cli/test`, which an implementation of the daemon runs by
setting `ARCO_DAEMON_COMMAND`.

## WebSocket transport (remote devices)

A daemon with remote access on (`[remote] enabled`, `arco serve on`, or a device being paired) also listens on
HTTP at `[remote] bind`:`[remote] port` (default `127.0.0.1:7178`; `ARCO_REMOTE_PORT` overrides the port, `0` for
any free one). Reaching it from elsewhere (Tailscale, an SSH tunnel, a relay) is outside this protocol: those
carry the bytes, and the device signs in the same way over each. `[remote] publicUrl`, the address a proxy in front
of it serves (`tailscale serve`'s `https://<machine>.<tailnet>.ts.net`, or one of the user's own), comes first in
pairing links, and a page served from it may open a socket (Origin check).

### HTTP

| Request | Answer |
| --- | --- |
| `GET /health` | `{"app": "arco", "hostId", "label", "version", "protocol"}`: nothing private. A device checks `hostId` before it sends a secret or signs anything. |
| `POST /pair` `{"secret", "publicKey", "label"?, "platform"?}` | `200 {"hostId", "deviceId", "label", "scopes"}`; `401 pairing_invalid` (unknown, used or expired); `409 key_in_use`; `429 too_many_attempts` (20 failures a minute). |
| `GET /ws` | the WebSocket upgrade. A request with an `Origin` whose host isn't the request's `Host` is refused (`403`). |

- **Pairing:** the host makes a one-time secret (32 random bytes, base64url), valid 5 minutes by default (1 to 60),
  and keeps only its SHA-256. A pairing link is `<listener>/#pair=<secret>&host=<hostId>`: the secret is in the
  fragment, so it never reaches a server that serves the page.
- **`publicKey`** is the device's ECDSA P-256 public key as a JWK (`kty`, `crv`, `x`, `y`). The device keeps the
  private half (a browser: non-extractable, in IndexedDB).
- The label given when the pairing was made wins over the device's own.

### Frames and signing in

- Each binary WebSocket message carries whole frames, as on the local socket (one or more). Text messages are
  refused (close 1003).
- On open, the daemon sends the event **`auth.challenge`** `{"nonce", "hostId"}`.
- The device answers with the request **`auth`** `{"deviceId", "signature"}`:
  - the signature is ECDSA P-256 with SHA-256, IEEE P1363 (`r || s`), base64url;
  - it is over the UTF-8 text `arco-auth/1\n<hostId>\n<nonce>\n<deviceId>`;
  - the result is `{"hostId", "deviceId", "label", "scopes"}`.
- **Before signing in:**
  - every other request fails with `unauthorized`, and DATA frames are dropped;
  - three failed `auth` requests close the connection.
- **After signing in:** `hello` and the rest go as on the local socket. No token is ever sent; a device signs each
  connection's own nonce.

### Scopes

- A device has some of `read`, `operate`, `terminal` and `admin`. `arco pair --scope` grants `read`, `operate`
  (`read` + `operate`, the default) or `full` (all four).
- **Every method declares the scope it needs** in `packages/core/src/remote/scopes.ts`. The type requires all of
  them, and a test checks the table against `methods.json`. Some are `none` (`auth`, `hello`) or `local` (`hook`:
  never remote).
- A request beyond the device's scopes fails with `forbidden`.
- **Typing needs `terminal`:** DATA frames into a terminal, `session.attach` with `interactive`, `session.claim`
  and `session.resize` with `claim`. Without it, a device can watch terminals without typing into them or changing
  their size.
- **Shells and raw keys need `terminal` too:**
  - `session.create` of a `shell` session, and `session.send` to one;
  - `session.send` with `raw`, except a few keys (at most 8) to a session that's `waiting`: that answers the prompt
    an agent waits on.
- A revoked device's connections close at once, and it can't sign in again.

### Flow control

- A connection with more than 1 MiB unsent is **behind** until it's under 256 KiB again. While behind:
  - its terminals skip output, and each then gets the screen as it is (the same clear-and-snapshot an attach
    gets);
  - its `session.updated` events wait, only the latest per session kept, and are sent once it catches up.
- Responses and other events always go.

## Changing the protocol

- Additions only, where possible: a new method, a new optional param, a new field in a result or an event. Readers
  ignore what they don't know, and give fields they don't get their default.
- A change an older side can't ignore raises the protocol version, and `hello` lets each side tell.
- Run `bun scripts/spec-vectors.ts` after any change to frames, pipe names or methods. The test in
  `packages/core/test/spec.test.ts` fails until the vectors match the code.
