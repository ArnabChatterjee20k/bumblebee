# bumblebee

Send files and folders between your phone, your PC and other phones, over your own Wi-Fi. No account, no cloud, no app on
the phone: it uses the browser.

- Any kind of file, any size, whole folders with their structure.
- Pause, resume, and pick up where it stopped after a reload, a locked phone or a lost connection.
- Every piece is checked when it arrives. Files that are already there are never overwritten.

## Try it without installing

Open <https://arnabchatterjee20k.github.io/bumblebee/> on two devices on the same Wi-Fi, or with one on the hotspot
of the other: tap **Choose files** under **Send** on one, and **Receive** on the other. Hold the camera of the second one in front of the code on the first, then the other way round. The
files are offered at once, and **Accept** gets them. While both pages stay open, either can send more without new codes. Everything goes directly and
encrypted. No server sees the files or introduces the devices, so you connect them again after a reload. Allow the
camera when the browser asks: besides scanning, it lets the page know the address of the device, without which phones on a hotspot may not find
each other. To save into a folder on your PC, or to send to
a device that isn't there right now, install it.

## Install

You need it on one computer. It is a single program for Linux, macOS and Windows.

### Linux

In a terminal:

```bash
curl -fL https://github.com/ArnabChatterjee20k/bumblebee/releases/latest/download/bumblebee-linux-$(uname -m).tar.gz | tar -xz
sudo install bumblebee/bumblebee /usr/local/bin/
bumblebee serve
```

You can delete the folder `bumblebee` that this leaves behind. The program needs nothing else and runs on any
Linux, old or new, with an x86-64 or 64-bit ARM processor, such as a Raspberry Pi with a 64-bit system.

### macOS

macOS 11 or newer, with an Apple or Intel processor. In the Terminal app:

```bash
curl -fL https://github.com/ArnabChatterjee20k/bumblebee/releases/latest/download/bumblebee-macos-$(uname -m).tar.gz | tar -xz
sudo mkdir -p /usr/local/bin && sudo install bumblebee/bumblebee /usr/local/bin/
bumblebee serve
```

You can delete the folder `bumblebee` that this leaves behind.

bumblebee is not signed by Apple. That only matters if you download it with a browser: macOS then says that it could not
verify "bumblebee". Click **Done**, not "Move to Trash". Open System Settings, Privacy & Security, scroll down to the message about bumblebee and
click **Open Anyway**. Or take the mark off in the Terminal: `xattr -d com.apple.quarantine bumblebee/bumblebee`.

If macOS asks whether bumblebee may accept incoming connections, allow it. Otherwise the phone can't reach it.

### Windows

Windows 10 or 11. In PowerShell:

```powershell
curl.exe -fLO https://github.com/ArnabChatterjee20k/bumblebee/releases/latest/download/bumblebee-windows-x86_64.zip
tar -xf bumblebee-windows-x86_64.zip
Move-Item -Force bumblebee\bumblebee.exe $env:LOCALAPPDATA\Microsoft\WindowsApps
bumblebee serve
```

The last folder is one where Windows looks for programs, so `bumblebee` works in every new terminal. You can delete the zip and the
folder `bumblebee` that this leaves behind.

bumblebee is not signed. If you download it with a browser and Windows says "Windows protected your PC", click **More info**, then
**Run anyway**. Start it from a terminal, not with a double click.

When the Windows firewall asks, **allow it for private networks**. Otherwise the phone can't reach it. If it still can't, Windows may
think your Wi-Fi is a public network: change that in the settings of the Wi-Fi.

### By hand, or from source

All files are on the [releases page](https://github.com/ArnabChatterjee20k/bumblebee/releases), with their checksums in `SHA256SUMS`. To
update, stop bumblebee and install it again the same way. [CHANGELOG.md](CHANGELOG.md) says what is new.

From source, with Rust 1.89+, a C compiler and Node 22+:

```bash
git clone https://github.com/ArnabChatterjee20k/bumblebee
cd bumblebee
npm ci && npm run build
cargo install --path crates/cli
```

Build the page (`npm run build`) first: it becomes part of the program. For the same reason `cargo install --git` gives you a server
without its page.

## Three ways to use it

### 1. Phone and PC, through the PC

```bash
bumblebee serve
```

The first time, it asks where received files should be saved:

```
Where should received files be saved?
Press Enter to use ~/Downloads/bumblebee, or type another folder:
```

It remembers your answer and shows it on every later start; `bumblebee serve --dir <folder>`
changes it. The phone is never asked: what it sends to the computer goes into this folder.

Scan the QR code with the phone, or open the address and type the PIN; both are in the terminal. On the phone, tap
**Choose files** or **Choose folder**. What you choose is sent to the computer right away. When other devices are connected too, tap who gets it. If the QR code is missing, the window is too
small for it.

For the PC's own browser, open the link that the terminal shows after **On this computer**. There you see what arrived. To send to the phone, choose
the files, then tap the phone. Without a phone in the list the code shows by itself, and the first phone that connects with it gets the files. The phone shows them with a **Download** button. The PIN and the connected devices are in
the settings: the button with two sliders at the top right.

When everything is saved, the phone shows the name of the folder. If there was already a file with the same name, it also shows the new
name; when you send several files at once, it doesn't say which of them got one.

What you send to another device through the PC shows when all of it has arrived there, until bumblebee is restarted. What you send to
**Everyone** can also be downloaded by devices that connect later, until you remove it.

While it runs, the terminal says in one line each who connected, what they sent and what they downloaded. Direct transfers don't
pass through it, so it can't show those.

To send something from the terminal:

```bash
bumblebee send holiday/ report.pdf
```

Open the address on the phone. **Download all (.zip)** gives you everything, **Show … files** below it lists single files.
The files are offered until you press Ctrl-C; the terminal says when someone has downloaded them. It also ends when you tap **Stop offering** on
the PC's page and confirm, once running transfers are finished.
It says so when a download it waits for has not moved for two minutes.

If bumblebee is already running, just run `send` in a second terminal: the running one offers the files too, at the same address
and with the same PIN, and devices that are already connected see them right away. That is the case when both use the same folder
for received files; with another `--dir`, `send` starts a second bumblebee next to the first.

Other phones can join too, and send to each other through the PC.

### 2. Phone and PC, directly

Run `bumblebee serve` and open the page on both. Choose the files, tap **Directly** below the list, then the other device. On the
phone, the PC is the row with its name. The other side is asked first and taps **Accept**, then the files go straight from browser to browser,
encrypted. The server only introduces the two.

They arrive in the browser's downloads, not in bumblebee's save folder, and a folder arrives as a zip. Some browsers, such as Chrome on the PC
itself, also have **Accept into folder…**, where you choose the folder.

The page keeps to **Directly**, also after a reload, until you tap **Through a computer**.

### 3. Phone to phone, directly

The same, between two phones. If no computer is around, use a page that somebody hosts. There everything goes directly, so there is no
**Directly** to tap:

```bash
bumblebee introduce
```

This only serves the page and introduces devices. It never sees files, so it can run on a small public server; see
[docs/hosting.md](docs/hosting.md). At home, scan its QR code with one phone and choose the files there. The other phone
scans the QR code that appears, or opens the page, taps **Receive** and types the number. On a public server, phones on the same Wi-Fi find each other.

### Which one?

|                                    | Through the PC                  | Directly                            |
| ---------------------------------- | ------------------------------- | ----------------------------------- |
| Both devices open at the same time | not needed                      | needed                              |
| Very large files to a phone        | best: a normal browser download | needs free space twice for a moment |
| Encrypted                          | only with `--tls`               | always                              |
| Works without a computer           | no                              | yes, with a hosted page             |

## Options

```
bumblebee serve [--dir <folder>] [--port 7878] [--pin <pin> | --no-pin] [--name <name>]
                [--tls] [--no-discovery] [--no-qr]
bumblebee send <paths…> [the same options as serve]
bumblebee introduce [--port <port>] [--bind <address>] [--trust-proxy]
```

- `--dir`: where received files go. It is remembered for next time. Without it you get the remembered folder, or the question on
  the first run. The PIN and the connected devices stay the same with another folder. A script or a service is never asked: it gets
  the remembered folder, or `Downloads/bumblebee` in your home folder.
- `--pin`, `--no-pin`: your own PIN, or none, for this run. Without a PIN, anyone on your network can send, and see what is for
  everyone. The usual PIN is made up for you and stays the same; change it in the settings on the PC.
  A device that connected stays connected on later starts, also with another folder, until you tap **Forget** in the settings and confirm. One that
  connected without a PIN has to enter it once as soon as you use one again.
- `--name`: how this computer appears on other devices.
- `--tls`: encrypt, with a certificate made on this computer.
- `--no-discovery`: don't announce this computer on the network.
- `--no-qr`: don't print the QR code.

When `send` uses a bumblebee that is already running, that one keeps its own port, PIN and name. `--tls` then only works if it was
started with `--tls` too.

`bumblebee help serve` has the rest.

If the phone can't open the page, the computer's firewall is the usual reason: allow incoming connections on port 7878. Guest
Wi-Fi often keeps devices apart; use your normal network.

If two devices don't connect directly and one has Android 17 or newer, look there at Settings > Apps > Chrome (or your browser) >
Permissions > **Nearby devices**. Choose Allow, reload the page and try again.

On a Mac with macOS 15 or newer, look at System Settings > Privacy & Security > **Local Network** and turn on your browser. Then
quit the browser, open it again and try once more. Safari doesn't need this.

## Pausing and resuming

Tap **Pause**, and later **Resume**. After a reload or a closed browser, open the page again and tap **Choose the same files** on
what is not finished, or do what it says there: only what is missing is sent. The page has to ask
because browsers forget chosen files when they are closed.

When the server was stopped, start it again with the same folder. Waiting devices go on.

When something sent through the PC stands still, the device it is for says why: the sender paused it, or is not there right now. If
the drive with the save folder is gone, connect it again and sending goes on by itself. If the disk is full, free some space and tap
**Try again**. The PC's page and the terminal say both, too.

Once everything is saved on the PC, **Remove from list** tidies only the list of the device you tap it on. Saved files stay. **Cancel**
stops a transfer that is not finished, for both. **Remove** on something that waits for another device deletes the PC's copy, so
nobody can download it any more. Both ask once more before they do it.

## How safe is it?

- **Through the PC, plain http.** That is the default, because it works on every phone without warnings. Others on the same Wi-Fi
  who know how can read what is sent, **including the PIN**. Fine at home; not in a café.
- **With `--tls`** it is encrypted. The browser shows a warning about the certificate, because your computer made it itself. You
  have to accept it once on each device.
- **Directly** it is always encrypted. Before any file is sent, both devices show the same six-digit number. If you compare them
  before you accept, you notice others in between: then the numbers differ, and you decline. The sender is not asked, so a device
  in between that accepts at once still gets the files.
- **The computer whose page you open has to be one you trust**, and away from home use https: whoever can change the page can also
  change the number it shows. The computer that introduces two devices sees their names, their addresses and who sends to whom,
  but not the files.
- The PIN limits who can join. Wrong tries are limited too. Change it, or tap **Forget** to remove a device, in the settings on the PC.
  Then its running downloads and uploads stop too. What it has already saved stays there.
- Direct transfers use no outside servers. Nothing is sent to us or anyone else.

## Limits

- Empty folders are skipped.
- A phone stops sending when you lock it or open another app, and goes on when you come back to the page. In Chrome on Android the
  screen doesn't turn off by itself while something is sent or received on the page. A download from the computer goes on without the page.
- On Android, wait until a video or download is completely saved before you choose it. Otherwise only its beginning may be sent, and the
  page can't notice.
- For direct transfers, both pages have to stay open. They are slower than a fast network: for big files, send through the computer. Thousands
  of small files take minutes to save into a folder you choose, and the page shows no progress meanwhile.
- Both devices need to be on the same network and able to reach each other.
- If a download from the computer stops because the Wi-Fi was gone, open the browser's list of downloads and tap Resume.
- The page was tested in Chromium and Firefox on Linux, and in Chrome on an emulated Android phone. On Windows and macOS only the program
  was tested, not the page in a browser. iPhones and Safari have not been tested.

## Development

```bash
npm ci && npm run build
cargo run -- serve
```

[AGENTS.md](AGENTS.md) has the layout, commands and rules, [CONTRIBUTING.md](CONTRIBUTING.md) how to take part.
[docs/protocol.md](docs/protocol.md) is the protocol, [docs/architecture.md](docs/architecture.md) explains the choices. After changes that
matter for phones, go through [docs/phone-checklist.md](docs/phone-checklist.md).

[MIT licence](LICENSE). The libraries that are built in have their own licences: they are in `THIRD-PARTY-LICENCES.txt`, next to the program
in every download and in `/usr/share/doc/bumblebee` in the Docker image.
