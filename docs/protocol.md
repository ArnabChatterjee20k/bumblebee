# Protocol

The contract between the Rust binary (`crates/cli`) and the web app (`web`). Change both sides and
this file together.

## Modes

One binary, one web app:

| Command                  | `mode` in `/api/info` | What it does                                                                        |
| ------------------------ | --------------------- | ----------------------------------------------------------------------------------- |
| `bumblebee serve`        | `server`              | Stores and forwards files. Also introduces devices for direct mode.                 |
| `bumblebee send <paths>` | `server`              | The same, and offers the given files to every device.                               |
| `bumblebee introduce`    | `introducer`          | Only serves the web app and introduces devices. Stores nothing; for public hosting. |

## Conventions

- JSON fields are camelCase. Times are milliseconds since 1970.
- Errors: a 4xx/5xx status with `{"code": "...", "message": "..."}`. `message` can be shown as is.
  Codes: `unauthorized` 401, `wrong_pin` 403, `forbidden` 403, `not_found` 404, `too_many_attempts` 429
  (with `Retry-After`), `invalid` 400, `checksum_mismatch` 422, `disk_full` 507, `internal` 500,
  `too_slow` 503. After a 5xx other than 507, trying again can help.
- The session is an `HttpOnly; SameSite=Strict; Path=/; Max-Age=1 year` cookie, `bumblebee_session_<id of the save folder>`:
  browsers share cookies between ports, and one computer can run several servers. With `--tls` it is
  `bumblebee_secure_session_<id>` and `Secure`; browsers don't let a page on http replace such a cookie.
- A connection is closed when it takes longer than 15 seconds to send the start of a request, or is idle for that long between
  requests. When the body of a request pauses for a minute, the answer is `too_slow`, and the page sends that part again. How long a
  whole upload or download takes does not matter, and a download may pause.
- Requests that change something are refused (403 `forbidden`) when an `Origin` header is present and
  its host differs from `Host`. In server mode, `Host` must be an IP address, `localhost`,
  `*.local`, `*.localhost` or this computer's host name.

## HTTP, both modes

- `GET /api/info` → `{"mode": "server"|"introducer", "name": "my-laptop", "version": "0.1.0", "pinRequired": bool}`. No session needed.
- `GET /*` → the web app (embedded). Unknown paths outside `/api` give `index.html`.

## HTTP, server mode

`Device` = `{"id", "name", "owner": bool, "online": bool}`. Online: seen in the last 10 seconds.
`Recipient` = `{"kind": "computer"}` | `{"kind": "everyone"}` | `{"kind": "device", "id": "..."}`.
`Transfer` = `{"id", "sender": deviceId|null, "recipient", "label", "files", "size", "received", "complete": bool, "created"}`.
`sender: null` means this computer offered it.

- `POST /api/pair` `{"name", "pin"?, "join"?, "owner"?}` → `{"device": Device}` and the cookie.
  Accepts any one of: the PIN, the join token (in the QR code), the owner token (in the link printed on
  this computer), or nothing when the PIN is off. With a valid session already, a correct owner
  token upgrades that device; otherwise the existing device is returned.
  At most 5 wrong PINs a minute per address and 30 in total, then `too_many_attempts`. The join and owner tokens are 128
  random bits, new on every start, and keep working meanwhile.
- `GET /api/state` → `{"me": Device, "computer": "my-laptop", "devices": [Device], "transfers": [Transfer], "nearby": [{"name", "url"}]}`.
  Poll it every 1.5 s. `transfers` holds what this device may see: it sent it, it is the recipient, it is
  for everyone, or it is for the computer and this device is an owner.
- `PUT /api/me` `{"name"}` → `Device`. Renames this device; the name is cleaned as when pairing.
- `POST /api/transfers` `{"recipient", "files": [{"path", "size", "modified"}]}` →
  `{"transfer": Transfer, "chunkSize": 8388608, "missing": [[fileIndex, [chunk, …]], …]}`.
  **Beginning is also resuming:** the same files from the same device to the same recipient give back the
  unfinished transfer with only what is still missing. A list may have at most 200,000 files and 8 TiB in total, otherwise `invalid`.
- `GET /api/transfers/{id}` → `{"transfer", "missing"}`. The sender uses it after a lost connection.
  A file in `missing` without chunks has arrived but could not be saved under its name; beginning again retries that.
- `POST /api/transfers/{id}/chunks`, body = one or more frames, at most 9 MiB → 204. Repeats are harmless.
  Only the sender may do this.
- `GET /api/transfers/{id}/files` → `[{"index", "path", "size", "complete"}]`.
- `GET /api/transfers/{id}/files/{index}` → the file as an attachment, with `Range`, `If-Range` and a strong `ETag`.
  Files sent to the computer can only be downloaded by an owner.
- `GET /api/transfers/{id}/zip` → every file as one uncompressed zip, with `Content-Length`, `Range` and `ETag`.
  `invalid` while files are still arriving.
- `DELETE /api/transfers/{id}` → 204. The sender, the one device it is for, or an owner.

Owner only:

- `GET /api/settings` → `{"pin": "123456"|null, "saveDir": "...", "urls": ["http://192.168.1.5:7878/#join=…"], "qr": "<svg …>"}`. `qr` is for `urls[0]`.
- `PUT /api/settings` `{"pin": "4–12 characters"|null}` → the same as GET. Also replaces the join token. Paired devices stay paired.
- `DELETE /api/devices/{id}` → 204.

The web app reads `#join=`, `#owner=` and `#pair=` from the address, then clears the address bar.

## Frame

Used in the body of `POST …/chunks` and over WebRTC. Little-endian:

```
file: u32 | chunk: u32 | length: u32 | blake3 of data: 32 bytes | data
```

Files are cut every 8 MiB (`CHUNK_SIZE`). An empty file has no chunks. Many small files go in one
request: fill it up to 8 MiB of data.

## Introductions: `GET /api/introduce` (WebSocket), both modes

JSON text messages, at most 64 KiB. In server mode it needs a session.

Client → server:

- `{"type": "hello", "name", "rooms": ["secret", …]}` first, and again whenever rooms or the name change. At most 32 rooms, each 16–128 characters.
- `{"type": "createCode"}` → server answers `{"type": "code", "code": "482913", "room": "<new room>"}`. Valid for 5 minutes, one use.
- `{"type": "useCode", "code"}` → `{"type": "codeAccepted", "room"}` or `{"type": "error", "code": "wrong_code"|"too_many_attempts", "message"}`.
- `{"type": "signal", "to": peerId, "data": any}`: delivered only when both share a room.

Server → client:

- `{"type": "welcome", "id": "<peer id for this connection>", "address": "<how the server sees you>"}`
- `{"type": "peers", "peers": [{"id", "name", "rooms": ["…"], "nearby": bool, "address": string|null}]}` whenever it changes. `rooms` lists only the
  rooms both are in. `nearby` means the server put them together: in server mode everyone, in introducer mode peers with the same
  public address (IPv6: same /64). `address` is only given in server mode and only when it is a private, non-loopback address.
- `{"type": "signal", "from": peerId, "data"}`

A code and the QR link `#pair=<room>` do the same: they put two devices in a room. Both remember the room, and so find each other next time.

Because Chrome hides local addresses behind `.local` names that some routers do not pass on, the receiver of an ICE candidate also adds a
copy of it with the peer's `address`, when given.

## Direct mode, over WebRTC

One ordered, reliable data channel `control` (JSON text) and one `data` (binary). The sending device makes the offer. No STUN or TURN: files never leave the local network.

`data` messages are pieces of a stream: frames as above, cut into messages of at most 64 KiB (or the negotiated maximum if smaller) and joined again by the receiver.

`control` messages:

| From     | Message                                                                                                                                               | Meaning                                                                                      |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| sender   | `{"type": "offer", "transfer", "label", "files": [{"path", "size", "modified"}]}`, split as `{"type": "part", "id", "last": bool, "text"}` when large | `transfer` is the blake3 hex of the file list, so the same files resume                      |
| receiver | `{"type": "pinNeeded", "wrong": bool}`                                                                                                                | Sender answers `{"type": "pin", "pin"}`. After 5 wrong tries the receiver declines.          |
| receiver | `{"type": "accept", "missing": [[file, [chunk, …]], …]}`                                                                                              | Send these                                                                                   |
| receiver | `{"type": "decline"}`                                                                                                                                 |                                                                                              |
| receiver | `{"type": "stored", "bytes"}`                                                                                                                         | Total data bytes safely stored in this session. The sender keeps at most 64 MiB unconfirmed. |
| receiver | `{"type": "resend", "file", "chunk"}`                                                                                                                 | The checksum did not match                                                                   |
| receiver | `{"type": "done"}`                                                                                                                                    | Every file is whole, and saved or handed to the browser's downloads                          |
| both     | `{"type": "pause"}`, `{"type": "resume"}`, `{"type": "cancel"}`                                                                                       |                                                                                              |

Both sides of a transfer know a key, `{"tag", "secret"}`, each part 32 random hex digits. With it a lost connection comes back without another Accept, and a later try at the same files goes on from what is there.

- The sender makes a new key for every try and sends it in its first offer, as `"reconnect"`. `accept` repeats it, as `"reconnect"`. Both sides remember it: the sender until everything has arrived, at most 7 days.
- After a loss the sender signals `{"looking": tag}` to every device it sees. The one that knows the tag answers `{"here": tag}`, and the sender connects to it. Before a new try, the sender asks the chosen device in the same way about the keys of earlier tries.
- An offer has `"proof"` when the sender knows a key from before: blake3 hex of `secret:sender:<both DTLS fingerprints>`. `accept` has a `"proof"` with `receiver` in place of `sender`. The proof is of no use on another connection.
- When nobody answers within 20 seconds and the sender never heard an `accept`, it gives up.

What the receiver does with an offer:

| `reconnect` | `proof`       |                                                                                                                                                            |
| ----------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| no          | right         | The connection is back. An accepted transfer goes on, a cancelled one is answered with `cancel`                                                            |
| yes         | right         | A new try by the same device. A running transfer goes on with the new key. Otherwise the person is asked, and what has arrived counts                      |
| yes         | none or wrong | Could be anyone, because the device id and the list of files are no secret. It is a transfer of its own: it neither ends another nor uses what has arrived |

A page of an earlier version sends no `reconnect` in its offer. Then the receiver makes the key, and the sender takes it from `accept`.

A sender that cancels an accepted transfer can't know whether `cancel` arrived. So it looks for the receiver once more, for up to an hour, and sends its offer with the `proof` followed by `cancel`. A receiver that knew already answers with `cancel`.

`cancel` from the receiver has `"reason": "full"` when that device has no space left. A page of an earlier version doesn't send it and ignores it.

Both sides show the same 6-digit check number, so people can see that nobody sits in between:

1. The sender picks 32 random hex digits, its part, and puts `"commitment"` in the offer: blake3 hex of `part:<both DTLS fingerprints>`.
2. The receiver answers at once with a part of its own: `{"type": "random", "part"}`.
3. Only then the sender tells its part in the same way, once per connection. The receiver ends the connection when it doesn't fit the commitment.
4. The number is made of blake3 of `<sender's part>:<receiver's part>:<both DTLS fingerprints>`: the first 12 hex digits, modulo 1,000,000.

Because the sender's part is fixed before it sees the other one, someone in between has one guess, and can't try keys or parts until the numbers match. With a page of an earlier version, which has no commitment, no number is shown.

The receiver keeps every verified chunk in IndexedDB. The keys present there are the record of what arrived, so data and progress cannot disagree.
Only the newest try at a transfer, on any tab, may delete them.
