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
  (with `Retry-After`), `invalid` 400, `checksum_mismatch` 422, `disk_full` 507, `save_folder_missing` 503,
  `save_folder_locked` 503 (bumblebee may not write to it), `too_slow` 503, `internal` 500. After a 5xx other than 507, trying again can
  help: the two about the save folder pass when its owner fixes it. `not_found` only means that the transfer, file or device does not exist.
- The session is an `HttpOnly; SameSite=Strict; Path=/; Max-Age=1 year` cookie, `bumblebee_session_<id of the computer>`. Browsers share
  cookies between ports, and all servers of one computer accept the same session. With `--tls` it is `bumblebee_secure_session_<id>` and
  `Secure`; browsers don't let a page on http replace such a cookie. Earlier versions used the id of the save folder; every cookie of
  that kind is tried, the one for this folder first.
- A connection is closed when it takes longer than 15 seconds to send the start of a request, or is idle for that long between
  requests. When the body of a request pauses for a minute, the answer is `too_slow`, and the page sends that part again. How long a
  whole upload or download takes does not matter, and a download may pause.
- Requests that change something are refused (403 `forbidden`) when an `Origin` header is present and
  its host differs from `Host`. In server mode, `Host` must be an IP address, `localhost`,
  `*.local`, `*.localhost` or this computer's host name.

## HTTP, both modes

- `GET /api/info` → `{"mode": "server"|"introducer", "name": "my-laptop", "version": "0.1.0", "pinRequired": bool, "knownAs": string|null}`. No session needed.
  `knownAs` is the name of this device when it has a session but first has to enter the PIN, see `POST /api/pair`.
- `GET /*` → the web app (embedded). Unknown paths outside `/api` give `index.html`.

## HTTP, server mode

`Device` = `{"id", "name", "owner": bool, "online": bool}`. Online: seen in the last 10 seconds.
`Recipient` = `{"kind": "computer"}` | `{"kind": "everyone"}` | `{"kind": "device", "id": "..."}`.
`Transfer` = `{"id", "sender": deviceId|null, "recipient", "label", "files", "size", "received", "complete": bool, "problems", "savedAs": string|null, "created"}`.
`savedAs` is the name in the save folder of the one file or folder sent to the computer, once it is there: "holiday (1)" when that name
was taken. Null when several files or folders were sent at once; then see the list of files.
`sender: null` means this computer offered it.
`complete` means there is nothing more to send. `problems` counts the files that arrived but could not be saved in the save folder;
`GET …/files` says which and why. The other files are saved.
The server tries those again by itself, and when it worked they no longer count. Asking for the transfer, or beginning with the
same files, tries at once; nothing is sent again. A page must not call a transfer with `problems` saved.

- `POST /api/pair` `{"name", "pin"?, "join"?, "owner"?}` → `{"device": Device}` and the cookie.
  Accepts any one of: the PIN, the join token (in the QR code), the owner token (in the link printed on
  this computer), or nothing when the PIN is off. With a valid session already, a correct owner
  token upgrades that device; otherwise the existing device is returned.
  A device that connected while no PIN was asked for, by link or not, and is not an owner, only counts as long as that is so. While a
  PIN is required, its session gets `unauthorized`. When it pairs again with that session, it is the same device as before, with the
  same transfers, and counts from then on. With two servers on one computer, it counts only at the one without a PIN.
  At most 5 wrong PINs a minute per address and 30 in total, then `too_many_attempts`. The join and owner tokens are 128
  random bits, new on every start, and keep working meanwhile.
- `GET /api/state` → `{"me": Device, "computer": "my-laptop", "saveFolder": "Photos", "devices": [Device], "transfers": [Transfer], "nearby": [{"name", "url"}], "saveProblem": string|null}`.
  Poll it every 1.5 s. `transfers` holds what this device may see: it sent it, it is the recipient, it is
  for everyone, or it is for the computer and this device is an owner. `saveFolder` is only the
  name of the save folder; its path is in the settings, for the owner. `saveProblem` is a sentence for the owner, null for
  others, while the save folder is missing or locked, or its disk is full.
- `PUT /api/me` `{"name"}` → `Device`. Renames this device; the name is cleaned as when pairing.
- `POST /api/transfers` `{"recipient", "files": [{"path", "size", "modified"}]}` →
  `{"transfer": Transfer, "chunkSize": 8388608, "missing": [[fileIndex, [chunk, …]], …]}`.
  **Beginning is also resuming:** the same files from the same device to the same recipient give back the
  unfinished transfer with only what is still missing. A list may have at most 200,000 files and 8 TiB in total, otherwise `invalid`.
- `GET /api/transfers/{id}` → `{"transfer", "missing"}`. The sender uses it after a lost connection.
  A file in `missing` without chunks has arrived and is still being saved. Asking tries again to save what could not be saved
  because the disk was full or the save folder missing or locked.
- `POST /api/transfers/{id}/chunks`, body = one or more frames, at most 9 MiB → 204. Repeats are harmless.
  Only the sender may do this.
- `GET /api/transfers/{id}/files` → `[{"index", "path", "size", "complete", "problem"?, "savedAs"?}]`. `savedAs` is the path in the save folder when it is another than `path`. `problem` is a sentence that can be
  shown, and only there when the file could not be saved.
- `GET /api/transfers/{id}/files/{index}` → the file as an attachment, with `Range`, `If-Range` and a strong `ETag`.
  Files sent to the computer can only be downloaded by an owner.
- `GET /api/transfers/{id}/zip` → every file as one uncompressed zip, with `Content-Length`, `Range` and `ETag`.
  `invalid` while files are still arriving.
- `DELETE /api/transfers/{id}` → 204. The sender, the one device it is for, or an owner. When everything was saved on the computer, it only
  leaves the list of the side that asked: the sender, or the owners. Otherwise it stops, and its data is deleted, for everyone.

Owner only:

- `GET /api/settings` → `{"pin": "123456"|null, "saveDir": "...", "urls": ["http://192.168.1.5:7878/#join=…"], "qr": "<svg …>"}`. `qr` is for `urls[0]`.
- `PUT /api/settings` `{"pin": "4–12 characters"|null}` → the same as GET. Also replaces the join token. Paired devices stay paired. The PIN is the same for all servers of the
  computer, except one started with its own.
- `DELETE /api/devices/{id}` → 204. Also ends its session with other servers of the computer. Its transfers there go within 10 seconds, or at their
  next start.

The web app reads `#join=`, `#owner=` and `#pair=` from the address, then clears the address bar.

## Frame

Used in the body of `POST …/chunks` and over WebRTC. Little-endian:

```
file: u32 | chunk: u32 | length: u32 | blake3 of data: 32 bytes | data
```

Files are cut every 8 MiB (`CHUNK_SIZE`). An empty file has no chunks. Many small files go in one
request: fill it up to 8 MiB of data.

## Introductions: `GET /api/introduce` (WebSocket), both modes

JSON text messages, at most 64 KiB. In server mode it needs a session, and one device may have 16 connections. One more is refused with 429, as is
the 65th from one address; the page tries again by itself.

Client → server:

- `{"type": "hello", "name", "rooms": ["secret", …]}` first, and again whenever rooms or the name change. At most 32 rooms, each 16–128 characters.
- `{"type": "createCode"}` → server answers `{"type": "code", "code": "482913", "room": "<new room>"}`. Valid for 5 minutes, one use.
- `{"type": "useCode", "code"}` → `{"type": "codeAccepted", "room"}` or `{"type": "error", "code": "wrong_code"|"too_many_attempts", "message"}`.
- `{"type": "signal", "to": peerId, "data": any}`: delivered only when both share a room.

Server → client:

- `{"type": "welcome", "id": "<peer id for this connection>", "address": "<how the server sees you>"}`
- `{"type": "peers", "peers": [{"id", "name", "device": deviceId|null, "rooms": ["…"], "nearby": bool, "address": string|null}]}` whenever it changes. Every open
  tab is a peer. In server mode, those with the same `device` are one device to people, and the one that said `hello` last comes first; use that one.
  In introducer mode `device` is null. `rooms` lists only the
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

Both sides show the same 6-digit check number, made from both DTLS fingerprints, so people can see nobody sits in between.

The receiver keeps every verified chunk in IndexedDB. The keys present there are the record of what arrived, so data and progress cannot disagree.
Only the newest try at a transfer, on any tab, may delete them.
