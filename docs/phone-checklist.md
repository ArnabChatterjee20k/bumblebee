# Ten minutes with real phones

The automatic tests use a browser that pretends to be a phone. They can't check a real lock screen, real Wi-Fi or Android's
downloads. This list does. It takes about ten minutes.

**You need** an Android phone with Chrome (two are better), a PC with bumblebee, all on the same Wi-Fi, and on the phone a folder
with some photos and a video of about 500 MB.

Write down phone, Android and Chrome version. For anything that goes wrong or is confusing, open an issue with the number.

## Through the PC (5 minutes)

Start `bumblebee serve` on the PC. The first time it asks where to save files: press Enter.

- [ ] **1.** Scan the QR code with the phone's camera. The page opens, without asking for a PIN.
- [ ] **2.** Send the photo folder to the PC. The photos are there, in their subfolders, and open.
- [ ] **3.** Send the 500 MB video. Half way, lock the phone for 30 seconds. Unlock it: it goes on, or says what to tap.
      Write down the speed: ______ MB/s
- [ ] **4.** Send it again under another name. Half way, close the browser completely. Open the page, choose the same video: it goes on from
      about where it was.
- [ ] **5.** From the PC's page, send the video to the phone. It appears in the phone's Downloads and plays.
      Speed: ______ MB/s
- [ ] **6.** Press Ctrl+C on the PC during a transfer, start it again. The phone goes on.

## Directly (5 minutes)

With two phones, open the page on both. With one, use the phone and the PC's browser.

- [ ] **7.** Each sees the other under nearby devices.
- [ ] **8.** Send the video directly. The other one accepts. Both show the same six-digit number.
      Speed: ______ MB/s
- [ ] **9.** Pause on one side, resume on the other.
- [ ] **10.** Half way, turn the sender's Wi-Fi off for 15 seconds. It goes on, or says what to do.
- [ ] **11.** Half way, reload the receiver's page. Send the same video again: it goes on from about where it was.
- [ ] **12.** The video is in Downloads and plays to the end.

If the two phones don't see each other, run `bumblebee introduce` on the PC, or use a hosted one (see [hosting.md](hosting.md)), and
connect them with the code.

## What speed to expect

Measure with the phone near the router and nothing else going on. Take the second of two runs.

|                                    | Usual                                             |
| ---------------------------------- | ------------------------------------------------- |
| Wi-Fi 5 or 6, 5 GHz, PC on a cable | 30–80 MB/s                                        |
| Both on Wi-Fi                      | about half: everything goes through the air twice |
| 2.4 GHz                            | 3–10 MB/s                                         |

These are rough values for Wi-Fi in general, not measurements of bumblebee. To know whether bumblebee or the Wi-Fi is the
limit, compare with a plain download of the same video on the same phone:

```bash
python3 -m http.server 9000     # in the folder with the video, then open http://<PC address>:9000 on the phone
```

Through the server, bumblebee should come close to that. Direct mode is usually slower, because the browser encrypts everything. If
it is less than half as fast as the plain download, please open an issue with both numbers.
