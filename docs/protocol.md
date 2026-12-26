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

`bumblebee send` for a save folder that a running server already uses hands the files to that server instead of starting
another; see [below](#handing-files-to-a-running-server).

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
  whole upload or download takes does not matter, and a download may pause. An answer with a
  file or zip ends its connection, and counts as downloaded when the browser has closed it.
- A request may have a body of 16 KiB, the list of files 64 MiB and the pieces of files 9 MiB. More is `invalid`.
- Requests that change something are refused (403 `forbidden`) when an `Origin` header is present and
  its host differs from `Host`. In server mode, `Host` must be an IP address, `localhost`,
  `*.local`, `*.localhost` or this computer's host name.

## HTTP, both modes

- `GET /api/info` → `{"mode": "server"|"introducer", "name": "my-laptop", "version": "1.0.0", "pinRequired": bool, "knownAs": string|null}`. No session needed.
  `knownAs` is the name of this device when it has a session but first has to enter the PIN, see `POST /api/pair`.
- `GET /*` → the web app (embedded). Unknown paths outside `/api` give `index.html`.

## HTTP, server mode

`Device` = `{"id", "name", "owner": bool, "online": bool}`. Online: seen in the last 10 seconds, or sending something.
`Recipient` = `{"kind": "computer"}` | `{"kind": "everyone"}` | `{"kind": "device", "id": "..."}`.
`Transfer` = `{"id", "sender": deviceId|null, "recipient", "label", "files", "size", "received", "complete": bool, "problems", "savedAs": string|null, "created", "sending": bool, "downloadedBy"?: [deviceId]}`.
`savedAs` is the name in the save folder of the one file or folder sent to the computer, once it is there: "holiday (1)" when that name
was taken. Null when several files or folders were sent at once; then see the list of files.
`sending`: something of it arrived in the last 5 seconds. Otherwise an unfinished transfer is paused, or its sender is gone.
`downloadedBy`: the other devices whose browser has received all files, in the zip or one by one. Whether it kept them can't be
known. Only the sender gets it. The server keeps this in memory, so after a restart the list is empty again; a page must not read
an empty list as "nobody has it".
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
  random bits, new on every start, and keep working meanwhile. The join token is made of digits, which keeps the QR code small.
- `GET /api/state` → `{"me": Device, "computer": "my-laptop", "saveFolder": "Photos", "devices": [Device], "transfers": [Transfer], "nearby": [{"name", "url"}], "saveProblem": string|null}`.
  Poll it every 1.5 s. `transfers` holds what this device may see: it sent it, it is the recipient, it is
  for everyone, or it is for the computer and this device is an owner. `saveFolder` is only the
  name of the save folder; its path is in the settings, for the owner. `saveProblem` is a sentence for the owner, null for
  others, while the save folder is missing or locked, or its disk is full.
- `POST /api/reachable` `{"address": "http://192.168.1.5:7878"}` → `{"answers": bool}`: whether bumblebee runs there in server mode.
  The server asks that address for `/api/info`, follows no redirects, and says nothing else about it; every no takes 3 seconds.
  `invalid` for anything but http and a private IPv4 address, so for names and https the page can't know. At most 10 questions a
  minute per address and 30 in total, then `too_many_attempts`.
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
- `PUT /api/settings` `{"pin": "4–12 characters"|null}` → the same as GET. Also replaces the join tokens of all servers of the computer. Paired devices stay paired. The PIN is the same for all servers of the
  computer, except one started with its own.
- `DELETE /api/devices/{id}` → 204. Also ends its session with other servers of the computer. What runs for the device ends at once, and within
  2 seconds at the other servers: the connections of its downloads and introductions are cut, and a request that it is still sending is
  answered with `unauthorized`. Its transfers go too, at the other servers within 10 seconds or at their next start.

The web app reads `#join=`, `#owner=`, `#pair=` and `#name=` from the address, then clears the address bar. `#name=` is what this device is called on the
computer it came from; the page suggests that name and never takes it over by itself.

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

- `{"type": "hello", "name", "rooms": ["secret", …]}` first, and again whenever rooms or the name change. At most 32 rooms, each 16–128 bytes
  without control characters.
- `{"type": "createCode"}` → server answers `{"type": "code", "code": "482913", "room": "<new room>"}`. Valid for 5 minutes, one use.
- `{"type": "useCode", "code"}` → `{"type": "codeAccepted", "room"}` or `{"type": "error", "code": "wrong_code"|"too_many_attempts", "message"}`.
- `{"type": "signal", "to": peerId, "data": any}`: delivered only when both share a room.

Server → client:

- `{"type": "welcome", "id": "<peer id for this connection>", "address": "<how the server sees you>"|null}`. `null` when a proxy did not say.
- `{"type": "peers", "peers": [{"id", "name", "device": deviceId|null, "rooms": ["…"], "nearby": bool, "address": string|null}]}` whenever it changes; a
  device that reads slowly gets only the latest. Every open tab is a peer. In server mode, those with the same `device` are one device to
  people, and the one that said `hello` last comes first; use that one. In introducer mode `device` is null. `rooms` lists only the
  rooms both are in. `nearby` means the server put them together: in server mode everyone, in introducer mode peers with the same
  public address (IPv6: same /64); a device whose address is unknown is nearby to nobody. `address` is only given in server mode and only when it is a private, non-loopback address.
- `{"type": "signal", "from": peerId, "data"}`

A code and the QR link `#pair=<room>` do the same: they put two devices in a room. Both remember the room, and so find each other next time.

Every browser is also in a room that only its own tabs know. A peer in there is another tab of the same browser.

Because Chrome hides local addresses behind `.local` names that some routers do not pass on, the receiver of an ICE candidate also adds a
copy of it with the peer's `address`, when given.

## Introductions by hand

The page on GitHub Pages (`web/src/pages`, built with `npm run build:pages`) has no server to introduce devices. A small WebRTC connection between two
pages does it instead, and people make that one with two codes:

1. The first device shows its code, an offer, as a QR code of the link `<page>#c=<code>`.
2. The second device opens the link and asks the person. Only after a tap on Receive does it use the addresses in the code, and show a code of its
   own, the answer. A code that was scanned or pasted in the page itself needs no question.
3. The first device reads that with its camera, from pasted text, or from another tab of the same browser that was opened with the link. That tab
   leaves it in `localStorage` for at most 2 minutes, with the time; older ones are refused.

A code is base64url without padding of these bytes. Both sides wait until the browser knows its addresses; nothing is added later.

Without permission for the camera, browsers tell a page only the address towards the internet, as a `.local` name, and none at all without a way to the
internet. On a phone that makes a hotspot that is the wrong one. So the first device asks for the camera before it makes its code. The second one asks only when
the code it read has no open address, because one device that tells its address is enough: the other one starts the connection to it. The connection also
shows each side the address of the other one, which direct mode then uses as `address`, see above.

| Bytes | Content                                                                                                                                         |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Version (1) in the upper 4 bits. Below it 0 for an offer, 1 for an answer                                                                       |
| 6     | Random, from the offer. The answer repeats it                                                                                                   |
| 1 + n | ICE user: number of characters (4–63), then 6 bits for each, filled up with zeros                                                               |
| 1 + n | ICE password: the same, 22–63 characters                                                                                                        |
| 32    | SHA-256 fingerprint of the DTLS certificate                                                                                                     |
| 1     | Number of addresses, 0–5                                                                                                                        |
| each  | Kind and address: 4 and an IPv4 address, 6 and an IPv6 address, or 1 and the 16 bytes of a `<uuid>.local` name. Then the port (u16, big-endian) |

A code comes from outside, so a page refuses every other length, version, character and value, and addresses that are loopback, link-local or multicast.
It builds the session description itself from these fields. In it the first device is the DTLS client (`a=setup:active` in the offer, `passive` in the
answer): it starts once it knows whose code it read. Otherwise every page that opened the first code would start at once, and spoil the
connection for the others, or run out of tries while people take their time. The code works for one connection and is taken out of the address.

The connection has one negotiated data channel, id 0, with JSON text messages of at most 65,536 characters:

- `{"type": "hello", "name", "computer": bool, "proofs": ["<64 hex digits>", …]}` first, and again when the name changes, then without proofs.
  `"answers": true` says that the page answers a hello with `"asks": true` at once with one of its own. A page asks before it sends files and when it
  comes back into view, and closes the connection when nothing at all comes within 5 seconds: phones stop pages that are out of sight, and their
  connections can look alive for long. Pages that don't say `answers` are not asked.
  `"mark": "#<4 hex digits>"` tells a device what is shown behind its name when another device that is or was connected to this page has the same name. The page
  makes it up, different for each device, and sends a hello when it changes. Without one there is no mark. Pages that don't know it ignore it.
- `{"type": "ticket", "ticket": "<32 random hex digits>"}`: the answer to a device that proved nothing. It is a new one, and this is only for it.
- `{"type": "signal", "data": any}`: the signals of direct mode, below.

A camera app opens a first code in a new tab. When another tab of the browser has a transfer, which it says with the web lock
`bumblebee.transfer`, the new tab leaves the code for it in `localStorage` in the same way as a second code, because only there the transfer
goes on by itself. When several tabs have one, all of them ask, each with the name of its transfer. The first one where the person agrees takes the code
away and notes when it was left there, as `bumblebee.code-used`, and the others stop asking. A tab with a transfer notes the time in
`localStorage` every minute while a transfer is connected. When that is older than 5 minutes, a new tab ignores the lock and connects by itself.

Each page gives every device a ticket of its own. Both keep a secret made of it: blake3 hex of `<ticket>:returns:<fingerprint of the offer>:<of the answer>`, the
fingerprints of that connection as decimal bytes with commas. So a ticket that a device passes on to another one makes a different secret there. A device
that is connected again proves that it has the secret, and only then counts as the same one: it keeps its place, stays chosen, and replaces its earlier
connection. A proof is made in the same way, of the secret and the new connection. A hello has one for every secret that the device has, at most the 32 newest, because it doesn't know yet who is at the other
end. They work on this connection only, and the secret itself is never sent. Later hellos can change the name, not who it is. Of the proofs that are right,
the first one counts.

A page keeps its secrets in `localStorage` for a day, and deletes older ones when it starts, because a camera app opens each code in a new tab, and that is still the same device. The new tab
proves them too, after its own. It doesn't while another tab of the browser has a transfer (see above), or it would push that tab out of its place. The
page that gave the ticket remembers it only until it is reloaded. A private tab, or another browser of the same phone, is a new device.

Rooms are not used and not told. When this connection ends, the devices have to be connected again; transfers then go on as after any other loss.

## Direct mode, over WebRTC

One ordered, reliable data channel `control` (JSON text) and one `data` (binary). The sending device makes the offer. No STUN or TURN: files never leave the local network.

A link is two WebRTC connections, lane 0 and lane 1. Each has its own `data` channel; `control` is on lane 0. All channels are negotiated: on lane 0 `control` is id 0 and `data` is id 1, on lane 1 `data` is id 0.

Signals for it are `{"connection": "<random id>", "lane": 0|1, "confirms": true, "description"|"candidate"}`.

`data` messages are pieces of a stream: frames as above, cut into messages of at most 64 KiB (or the negotiated maximum if smaller) and joined again by the receiver. Every message starts with its place in the stream (u32, little-endian), counted over both lanes.

The receiver answers on the same `data` channel with text: the number of bytes of all messages that arrived on it, after every 128 KiB. The sender keeps at most 512 KiB per lane unconfirmed, because browsers drop their own packets when given more. A number that is lower than the one before, higher than what was sent, or not a number ends the connection. Both do so only when the other side's signals say `confirms`; pages of an earlier version don't, and work without it.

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
- After a loss the sender signals `{"looking": tag}` to every device it sees. The one that knows the tag answers `{"here": tag}`, and the sender connects to it. Anyone can say that, so both prove it first, see below. Before a new try, the sender asks the chosen device in the same way about the keys of earlier tries.
- On a connection that came back both sides first send `{"type": "known", "proof"}`, the sender before the receiver. The proof is blake3 hex of `secret:sender:<both DTLS fingerprints>`, or with `receiver` in place of `sender`, so it is of no use on another connection. Only then comes the offer. A device without the right proof, or that says nothing for 10 seconds, is told nothing about the files, nothing it says counts, and the search goes on. For a minute, others that answer go before it.
- The first offer of a new try has the sender's `"proof"` too, when the chosen device knows a key from an earlier try.
- When nobody answers within 20 seconds and the sender never heard an `accept`, it gives up.

What the receiver does with an offer:

| `reconnect` | proof                 |                                                                                                                                                            |
| ----------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| no          | right, before `offer` | The connection is back. An accepted transfer goes on, a cancelled one is answered with `cancel`                                                            |
| yes         | right                 | A new try by the same device. A running transfer goes on with the new key. Otherwise the person is asked, and what has arrived counts                      |
| yes         | none or wrong         | Could be anyone, because the device id and the list of files are no secret. It is a transfer of its own: it neither ends another nor uses what has arrived |

A page of an earlier version sends no `reconnect` in its offer. Then the receiver makes the key, and the sender takes it from `accept`. It doesn't know `known` either: after a loss it sends its proof in the offer, which the receiver still takes. As the receiver it can't answer, so the sender keeps looking and says that the page there should be reloaded. What has arrived still counts then.

A sender that cancels an accepted transfer can't know whether `cancel` arrived. So it looks for the receiver once more, for up to an hour, and after the proofs sends its offer followed by `cancel`. A receiver that knew already answers with `cancel`.

`cancel` from the receiver has `"reason": "full"` when that device has no space left, `"storage"` when its browser can't store anything and doesn't say why (Chrome does this too when the disk is full), `"tries"`, see the check number below, or `"unclear"` when the offer can't be right: `transfer` doesn't fit the files, or a path, size or time is not allowed. Then both pages tell people, the receiver's at most once in 10 minutes. A page of an earlier version doesn't send it and ignores it.

`"full"` can come before the person has answered: when the browser says that the files don't fit in what this page may store, and no folder can be chosen instead, there is nothing to ask. Such an offer counts as one that came to nothing. After an `accept`, `"full"` also has `"needed"` and `"space"`, in bytes, when they are known: the size of the transfer, and how much of it the browser could keep, rounded down to 100 kB. Before an `accept` they are never sent, because how much space a device has is nobody's business. Both are only for showing. An earlier version sends neither and ignores them.

After the person has accepted, the receiver may have to wait until its browser has freed what was deleted there. When that takes more than 2 seconds it sends `stored` with
`"waits": "space"`, also before `accept` and then with 0 bytes, and the sender's page says so. The next `stored` without it, or `accept`, ends that. It is only for showing. An earlier version of the page ignores it.

Both sides show the same 6-digit check number, so people notice others in between. It protects only while both run the real page: whoever delivers the page, or can change it on plain http, can show any number.

How it is made:

1. The sender picks 32 random hex digits, its part, and puts `"commitment"` in the offer: blake3 hex of `part:<both DTLS fingerprints>`.
2. The receiver answers at once with a part of its own: `{"type": "random", "part"}`.
3. Only then the sender tells its part in the same way, once per connection. The receiver ends the connection when it doesn't fit the commitment.
4. The number is made of blake3 of `<sender's part>:<receiver's part>:<both DTLS fingerprints>`: the first 12 hex digits, modulo 1,000,000.

Because the sender's part is fixed before it sees the other one, someone in between has one guess, and can't try keys or parts until the numbers match. With a page of an earlier version, which has no commitment, there is no number.

- Hanging up and trying again must not give more guesses. An offer has one number: on a connection that came back both sides prove the secret that was told on the first one, so that number still holds. There the offer has no `commitment`, and both pages keep showing the first number.
- For new offers the receiver counts those that were gone before the person answered, from all devices together, because ids are easily made up. After 5 within 10 minutes its page warns. After 20, with those that are waiting, it answers new offers with `cancel` and `"reason": "tries"`, and its page says so. New tries at an accepted transfer are counted on that transfer alone, with the same limit of 20, so nobody else can keep it from going on.
- Both pages show the number while the receiver is asked, before any file is sent (names and sizes are in the offer), and say when to compare it and what to do when they differ. It protects only people who do, and in time. The sender is not asked: a device in between that accepts at once gets the files.
- Without a number, both pages say so where it would be. The sender's page does when `accept` comes first, or after 3 seconds.

Sizes in an offer are claims. Showing it needs no memory for them, and a transfer has at most 1,000,000 chunks, about 8 TB, so that the list in `accept` stays small. Neither side starts a bigger one.

For a file without a date Chrome says "now", at every look. So the sender looks at each file only once. When such files are chosen again they count as other ones, and are sent from the beginning, because their content may have changed.

The receiver keeps every verified chunk in IndexedDB. The keys present there are the record of what arrived, so data and progress cannot disagree.
Only the newest try at a transfer, on any tab, may delete them.
After a reload the page lists what is left, and the person can delete it. When a page is opened, it deletes
what was last accepted 7 days ago, or handed to the downloads an hour ago.

## Handing files to a running server

Between two runs of the binary on one computer; the web app has no part in it. While it runs, a server also listens on a free
port of `127.0.0.1` and keeps `{"address": "127.0.0.1:…", "secret"}` in `running/<hash of the save folder's path>` in the settings folder of
its user, where others can't read it. It is removed at the end; one that a killed server left behind is recognised because nobody holds `.bumblebee/lock`.

`bumblebee send` connects and writes the secret as a line. The server answers with the line `bumblebee`; without that within 3 seconds,
the port belongs to another program now. Then `send` writes `{"paths": ["/absolute/path", …], "tls": bool}`. `tls` means that the
files must not travel unencrypted. The server answers with one line, `{"refused": "<message>"}` or
`{"offered": [{"owner_link", "join_link", "pin"}, {"id", "label", "files", "skipped"}]}`, and offers the files until the connection closes. A
wrong secret gets no answer. After that the server sends a line for each thing worth telling: `{"line": "<text>"}` when a device has
downloaded the files, `{"invitationChanged": {…}}` with the new PIN and links, and `{"removed": "<text>"}`, the last one, when someone
removed the files on the page. Both sides are the same program, so this may change with any version; a `send` that gets no answer
it understands says that bumblebee is already running.
