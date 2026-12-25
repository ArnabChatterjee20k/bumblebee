# Half an hour with real phones

Most of it is tested without you. For every change to the app, an emulated phone with the real Chrome opens the page over the network,
chooses files and a folder in Android's own picker, finds what it receives in Downloads, and leaves the page for 20 seconds in the
middle of a transfer. What it can't show is on this list: a camera, a real Wi-Fi with its speed, how hard a real phone saves its battery, and
browsers other than Chrome. It takes about half an hour.

**You need** an Android phone with Chrome (two are better), a PC with bumblebee, all on the same Wi-Fi, and on the phone a folder
with some photos and a video of about 500 MB.

Write down phone, Android and Chrome version. For anything that goes wrong or is confusing, open an issue with the number.

## Through the PC

Start `bumblebee serve` on the PC. The first time it asks where to save files: press Enter.

- [ ] **1.** Scan the QR code with the phone's camera. The page opens, without asking for a PIN.
- [ ] **2.** Send the photo folder to the PC. The photos are there, in their subfolders, and open. Chrome asks twice whether the page may have
      them; write down anything that made you hesitate.
- [ ] **3.** Unplug the phone from its charger. Send the 500 MB video. Half way, lock the phone for five minutes. Unlock it: it goes on, or says
      what to tap. Write down the speed: ______ MB/s
- [ ] **4.** Send another large video. Half way, close the browser completely. Open the page, tap **Choose the same files** and choose the same
      video: it goes on from about where it was.
- [ ] **5.** On the PC's page, choose the video, then tap the phone. Tap **Download** on the phone. It plays from the phone's Downloads.
      Speed: ______ MB/s

## Directly

With two phones, open the page on both. With one, use the phone and the PC's browser.

- [ ] **6.** Choose a file on each: the other one is in the list.
- [ ] **7.** Choose the video, tap **Directly**, then the other one. Before the other one accepts, both show the same six-digit
      number. The video plays to the end.
      Speed: ______ MB/s
      The page keeps to **Directly**. Before you repeat a step from above, tap **Through a computer** again.
- [ ] **7a.** Without a Wi-Fi: turn on the hotspot of one phone and connect the other one to it. Open <https://arnabchatterjee20k.github.io/bumblebee/>
      on both. Choose a photo on one, tap **Receive** on the other, allow the camera on both and scan the two codes. Then send one back, which
      needs no code. Turn mobile data off, start again with the other phone, and see that it works too.
      If they don't connect, look at **Nearby devices** as the page says. If that doesn't help, open **Details for a problem report** on both and add a photo of each to the issue.
- [ ] **8.** Half way, turn the sender's Wi-Fi off for 15 seconds. It goes on, or says what to do.
- [ ] **9.** Half way, lock the receiver for a minute. Unlock it: it goes on, or says what to do.

With an iPhone or another browser than Chrome, do 2, 3, 5 and 7 there too: no automatic test covers those.

If the two phones don't see each other, stop `bumblebee serve` with Ctrl-C and run `bumblebee introduce` on the PC, or use a hosted one (see
[hosting.md](hosting.md)). Choose a file on one, and scan the code that shows with the other.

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
