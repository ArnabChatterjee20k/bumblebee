# Why it is built this way

[protocol.md](protocol.md) says exactly how the two sides talk. This page says why.

```
 server way                                  direct way

 phone ──http──▶ bumblebee ──http──▶ PC      phone ◀──────WebRTC──────▶ phone
 (page)          (keeps files)       (page)     \                        /
                                                 ──▶ bumblebee introduces ──▶ then steps aside
```

**One binary that contains the page.** Nothing to install on the phone, no second process, no setup. The page and the server
always have the same version, so they can't disagree about the protocol.

**The released Linux program has its own memory allocator.** It is built with musl, so that it runs on every Linux, but musl's
allocator is slow with pieces of 8 MiB: downloads ran at about half the speed. With mimalloc they are as fast as in a build from source. It
costs memory, about 150 MB instead of 45 at most. Its settings that save memory lose the speed again.

**Two ways, because each does what the other can't.** Through the server, sender and receiver don't have to be there at the
same time, big files go straight to disk, and the phone can use its normal downloads. Directly, no computer has to hold the
files, and two phones are enough. Browsers can't find each other by themselves, so someone has to introduce them. That
is a few small messages, and a server that only does that (`bumblebee introduce`) is easy to host and never sees a file.

**Files are cut into 8 MiB pieces with a checksum.** Each piece can be sent, checked, stored and repeated by itself. That
gives resuming, pausing and several connections at once with one mechanism. 8 MiB is large enough that the overhead doesn't
matter on fast Wi-Fi, and small enough to lose little when the connection drops. Small files share a request, so a thousand
photos don't become a thousand requests.

**Beginning is resuming.** The sender says what it wants to send, and the answer lists the pieces that are missing. For a new
transfer that is all of them. There is no separate resume to forget or get wrong: reload, choose the same files again, and it
goes on. The page has to ask for the files again because a browser forgets them when it is reloaded.

**A download that stands still is not cut.** Chrome keeps the connection of a paused download open and reads nothing from it. After
7 minutes, it went on over the same connection. To the server, that looks the same as a phone that is gone. Linux can be told to
give up sooner (`TCP_USER_TIMEOUT`), but then it also cut a paused connection. So `send` says what it waits for after two minutes
and leaves the end to the system: about 18 minutes on Linux when the phone doesn't answer any more.

**What runs for a removed device ends.** Each request of a device holds a receiver that is closed when the device is removed, and
the connection waits for that next to its work. So a piece of a file costs nothing extra, and a paused download ends too, although
nothing is sent there. What the system still holds ready, up to a few megabytes, is thrown away with a reset of the connection.

**The server keeps its records in SQLite, next to the data.** Which pieces have arrived has to survive a crash together with the
pieces themselves. A file gets its final name only when it is complete.

**The PIN and the connected devices belong to the computer, not to the save folder.** They are in `computer.db` in the settings
folder of the person who runs it (`BUMBLEBEE_CONFIG_DIR` changes it), readable only for them. So choosing another folder
disconnects nobody, and two bumblebees side by side share one PIN. Each of them asks that file again every time, because the
other may have changed it. Only transfers are in the save folder. A removed device leaves its id in `computer.db`, so that a bumblebee that
was not running, or runs next to it, can clean up. Earlier versions kept all of it in each save folder; it moves the first time
such a folder is used, and the first one decides the PIN. When the settings folder can't be used, say for a service that may
only write to its save folder, it stays there.

**Written down first, then done.** Data is on the disk before the records say it arrived, and the name a file will get is in the
records before the file takes it. So a crash or a power cut at any moment leaves something the next start can finish, and one
function finishes files in every case: when they arrive, when a sender comes back, and at the start. A file that can't be
saved, say because another file has the name of its folder, is marked with the reason, the rest goes on, and it is
tried again from time to time. A folder is made when the first file in it is saved, so a cancelled transfer leaves none
behind.

Waiting for the disk costs time. All files of one request are written, then synced together, then recorded together. On Linux with
an SSD, saving to the computer became no slower, because fewer steps in the database make up for it. Files for another device
used to be reported as stored while they were only in memory. Now a large file is as fast as the disk, and many small ones
take up to twice as long, which is still faster than Wi-Fi. The cost is higher for many small files on a hard disk, or on
Windows, which waits for each file. We accept that, because people delete their copy once they are told
that a file has arrived.

**Removing works on a full disk.** Even forgetting a transfer has to be written to the records. If there is no room for that,
its unfinished data is deleted first. For transfers without any, the server keeps 1 MiB in a file that it can give up.

**A drive can come back.** When the save folder is on a drive that was unplugged, the server still has the files of the old
connection open, and could go on writing its records there without noticing. So before each request it tries to lock the
lock file in the folder. That works only if it is not the one it holds, which means that the drive was plugged in again,
and then it opens the records there. A thread of its own looks every 3 seconds
whether the folder is there, so that the owner hears it while nobody sends. It only looks and writes nothing, to let a disk sleep.

**The receiving browser keeps pieces in IndexedDB.** In direct mode there is no server that could remember them. IndexedDB was
chosen over the newer private file system because it works on plain http, which is what a phone uses to open
`http://192.168.…`. The stored pieces are themselves the record of what arrived, so data and progress can't disagree. The
cost: for a moment, a received file needs space twice, in the browser and in the downloads.

**The page asks for space first, but can't rely on the answer.** Browsers limit what one page may store, in private windows to little. So
the page compares before anyone accepts. But Chrome never tells more than 10 GiB, also where a normal window may take 160 GB. Version 159 says
the same in a private window that takes 1.6 GB, and 153 says 3 GiB in one that takes 0.9. So a smaller number is good for a no, while 10 GiB
or more counts as no answer, like plain http, where there is none. Then the transfer just starts. When the space runs out anyway, what arrived
stays, because the same files can go on from it, and the message has a button that deletes it. So has the message of any later transfer that
doesn't fit. What the receiving person cancels or declines is deleted after a question, and the copy of a finished download after an hour.
Files for a chosen folder need space here only until each is whole.

**Sending needs no space.** The page only wants to note two things: a random id of this browser, and the key of the transfer. With both, the same
files go on after a reload. When the browser takes no more, or can't be read, the files are sent anyway, and the card says that they would start
from the beginning. The next send tries to keep the id again.

**Deleted pieces take space for a while.** In a normal window, Chrome 159 frees them only when the page has let go of every Blob that it read
of them, and when that is, the browser decides: up to 50 seconds in a quiet page that read them long ago. So while the page waits, it takes
and drops 32 MB of memory twice a second, for at most 30 seconds. That makes the browser clean up, and the space is free after 1 to 4 seconds.
The page also counts what it holds from the sizes it noted, and doesn't read the pieces for that. A finished download has been read, so there it
waits: a write that finds no space within 30 seconds after a deletion is tried again, and the page says "can send again now" only when the
browser's own count has gone down. When that isn't seen within three minutes, or within 15 seconds on plain http, where the browser gives no
number, it says only that the other device can try again. For less than 1 MB it doesn't wait: the notes about the deletion can take more than was
freed.

**A mark in a cookie says what was stored.** When the disk is full, Chrome deletes the page's database, and with it the PIN for direct
transfers, without a word. So the page notes in localStorage and in a cookie that there was a PIN or a connected device, never which, and
says so when it is gone. Both, because Chrome also empties localStorage when it starts on a full disk, and Safari keeps such cookies for
a week. The server gets this cookie too and has no use for it.

**No STUN and no TURN.** These servers help devices in different networks connect. We don't want files to leave the local
network, so there are none, and no outside company learns that you are sending something. The cost: if the two devices
can't reach each other, as in guest Wi-Fi that separates its users, direct mode doesn't work.

**Direct mode is slower than a fast network.** At 100 Mbit/s it uses almost all of the link, at 400 Mbit/s about a third (15 to 16
of 48 MB/s, on GitHub's runner with 4 processors). Most of that is the browser: the same two WebRTC connections with nothing else, no
files, hashing or storage, reached 18 to 20 MB/s there, with the processors almost fully busy. For big files on fast Wi-Fi, sending
through a computer is the faster way, with 37 to 39 MB/s.

**A PIN, a link and a cookie.** On plain http there is no real secrecy on the network, so the PIN keeps out people who just
happen to be there, and tries are limited. A device that connected while there was no PIN is out as soon
as there is one, until it has entered it, so that one evening without a PIN among strangers doesn't leave the door open. Direct mode
is always encrypted by the browser. Both people can compare a six-digit number and so notice others in between. It can't protect
from the computer that delivers the page, or on plain http from someone who controls the network: a changed page can show any
number. So that computer has to be one they trust.

## Where things are

- `crates/core`: pieces, paths, storage and resuming. Knows nothing about the network, so it can be tested hard on its own.
- `crates/cli`: the server, finding other servers, and the command line.
- `web`: the page. `web/src/direct` is direct mode; the rest of the page uses only its `index.ts`.
- `e2e`: browsers against the real binary. `e2e/android` does the same with Chrome on an Android emulator; CI starts one for it.
