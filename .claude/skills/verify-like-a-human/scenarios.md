# Scenarios

Numbers don't change: reports and issues refer to them. New ones go at the end.

"Phone" and "PC" are two browser contexts. `files/…` are from `scripts/make-files.sh`. Every transfer ends with comparing
the bytes.

## Phone and PC through the server

**1. A folder from phone to PC.** Start `bumblebee serve`. Open the printed address on the phone, type the PIN, choose the
folder `files/holiday`, send it to this computer.
*Good:* the files are in the folder the terminal named, subfolders intact. Both the phone and the terminal or PC page say it
arrived, and where.

**2. A file from PC to phone, in the web app.** Open the owner link on the PC. Send `files/big.bin` to the phone. On the phone,
download it.
*Good:* the phone notices by itself within a few seconds. It is clear who it is from, how big it is and what to tap.

**3. A folder from the PC, in the terminal.** `bumblebee send files/holiday files/holiday/notes.txt`. On the phone, get one file, then
everything.
*Good:* one file comes as itself, everything comes as one zip that opens, with the folders inside.

**4. Joining with the QR code.** Read the QR code from the terminal and the settings page (decode the screenshot) and open its
address on the phone.
*Good:* no PIN asked. The secret is gone from the address bar. The link inside is one a phone can reach, not `localhost`.

**5. Wrong PIN.** Type a wrong PIN twice, then the right one. On another phone, type a wrong one six times.
*Good:* it says the PIN is wrong and lets you try again. After too many it says how long to wait, and that is true. The first
phone still works.

**6. Changing the PIN.** On the PC, change the PIN, then switch it off. Join with a new phone each time.
*Good:* the old PIN and the old QR code no longer work, the new one does. Paired phones stay paired. With the PIN off, a new
phone gets in without one, and the page or terminal says that anyone on this network can.

**7. Phone to phone through the server.** Two phones and a server. Phone A sends to phone B, then to everyone.
*Good:* B sees both. A third phone sees only the one for everyone, and cannot open the other one by its address.

**8. Coming back tomorrow.** Close all pages. Restart the server. Open the page again on the phone.
*Good:* still paired, no PIN. It shows what is unfinished and what arrived.

## Directly, without a middle server

**9. Phone to PC, direct.** Both open the page. The phone picks the PC under nearby devices, sends `files/holiday`. The PC accepts.
*Good:* the PC is asked before anything is stored, and sees who, what and how much. The check number is the same on both. The
server's folder stays empty: the files did not go through it.

**10. PC to phone, direct.** The same the other way, with `files/big.bin`.
*Good:* the file ends up in the phone's downloads with its name. The page says when both pages have to stay open.

**11. Phone to phone, direct, with a code.** Run `bumblebee introduce`. Two phones, no accounts. One makes a code, the other
types it. Send a photo.
*Good:* they find each other in seconds, and next time without a code. A wrong or used code says so plainly.

**12. Asking for a PIN and saying no.** The receiver sets a PIN for incoming files. The sender types a wrong one, then the right
one. Then a second transfer, which the receiver declines.
*Good:* the sender learns each time what happened, in words. Declining stores nothing.

## Pausing, interruptions, resuming

**13. Reload in the middle, through the server.** Send `files/big.bin`. Around half way, reload the sending page. Choose the
same file again.
*Good:* it says what to do to go on. It continues from about half, not from 0. The result is right.

**14. Reload in the middle, direct.** The same in direct mode, once reloading the sender and once the receiver.
*Good:* as in 13. The receiver does not lose what it had.

**15. Pause and go on.** Pause around a third, wait ten seconds, resume. Both ways; in direct mode once from each side.
*Good:* bytes stop within a second or two, both sides say "paused" and who did it. It goes on where it was.

**16. Lock the phone.** Freeze the phone's page for a minute in the middle, then wake it. Both ways, sending and receiving.
*Good:* it goes on by itself, or says what to tap. No endless spinner.

**17. The server dies.** `kill -9` it in the middle of `files/big.bin`, wait, start it again with the same folder.
*Good:* the phone says the computer can't be reached and goes on by itself when it is back. No damaged file shows up as finished.

**18. Wi-Fi drops.** Phone offline for 20 seconds in the middle, twice.
*Good:* as in 17.

**19. Cancel.** Cancel in the middle, once from each side. Send the same file again.
*Good:* both sides know. No half file lies among the received ones. Sending again works.

**20. The download stops.** While the phone downloads `files/big.bin` from the server, cut the network, then resume the download in
the browser (or ask for the rest with `curl -C -` and the phone's cookie).
*Good:* it continues and the file is right.

**21. The file changed.** Stop half way, change `files/big.bin` on the sending device, choose it again.
*Good:* a new transfer of the new version. Never a mix of both.

## Odd files

**22. Everything in `files/odd`.** By server and direct.
*Good:* all arrive with the same bytes, the empty one too. Names show correctly in the list, and none runs as code. If a name
had to change, it is still recognisable.

**23. Two thousand small files.** `files/many`, by server and direct.
*Good:* the page stays usable, the list doesn't swallow the screen, and it takes seconds, not minutes.

**24. The same folder twice.** Send `files/holiday` again after it arrived. Then change a file that arrived on the PC and send it a third
time.
*Good:* nothing that was there is replaced or lost, and a person can tell the copies apart.

**25. Same name, different file.** Send `files/twins/a/report.txt`, then `files/twins/b/report.txt`. Then both in one go.
*Good:* two files with understandable names, both with the right content.

**26. A folder with empty folders in it, and an empty folder.**
*Good:* the files arrive. For the empty folder the page says there is nothing to send, instead of doing nothing.

**27. A very big file.** 5 GB or more, if there is room on the disk. By server and direct.
*Good:* right bytes, right size on the screen, and the memory of server and page stays flat.

**28. The disk is full.** Give the server a small disk (`mount -t tmpfs -o size=50m`) and send something bigger.
*Good:* it says there is no room on the computer, before or during. After making room it can go on.

## People being people

**29. Impatient.** Tap "Send" and "Accept" twice quickly. Choose files, change your mind, choose others. Start three transfers at
once.
*Good:* one transfer per intention. Nothing sent twice.

**30. First time, no help.** Open the page on a phone, having read nothing. Only follow the screen.
*Good:* it is obvious what this is, what to do first, and where received files go.

**31. Small and large.** Do 1 and 9 on a small phone (360 × 640), sideways, with text at 200 %, in dark mode, and with the keyboard
only on the PC.
*Good:* nothing cut off, buttons big enough for a thumb, focus visible.

**32. Two tabs.** Open the page twice on the same phone and send from one.
*Good:* neither tab breaks the other, and the device doesn't show up as several strangers.

**33. The wrong network.** Open the page of `bumblebee introduce` on two devices that can't reach each other directly (block UDP
between them, or use two network namespaces).
*Good:* it gives up in reasonable time, says they are probably not on the same Wi-Fi, and what to do instead.

**34. The encrypted way.** `bumblebee serve --tls`. Open it on the phone, go past the browser's warning, do scenario 1.
*Good:* it works after the warning, and the terminal told you the warning would come and why.

## Where received files go

A person's first run is only a first run once. Give the program its own home folder (`mkdir "$WORK/home"`, then start it with
`env -u XDG_CONFIG_HOME -u XDG_DATA_HOME HOME="$WORK/home"`), and a real terminal, because it only asks in one: Python's
`pty` module or `tmux` lets you type and read. Text piped in is not a terminal.

**35. First run: where to save.** Fresh home folder, `bumblebee serve` without `--dir`. Press Enter. Stop it, and start it again. Then
send a photo from the phone to this computer.
*Good:* it asks once, in words anyone understands, with `~/Downloads/bumblebee` as the suggestion. The second run doesn't ask; it shows
the folder and how to change it. The phone never asks for a folder, and says where the file went. The file is in that folder.

**36. First run: another folder.** Fresh home folder. Type a folder that can't be written to (as root everything can be written to: use a
file's path, or `/proc/x`), then `~/My photos/from phone`, which doesn't exist yet. Send a file from the phone. Later start with
`--dir` and another folder, then without it.
*Good:* the first answer is explained and asked again, without quitting. The second one is created inside the home folder, not as a
folder called `~`. The file is in it. After `--dir`, the new folder is the remembered one.

**37. Nobody there to answer.** Fresh home folder, no terminal (`bumblebee serve < /dev/null > log 2>&1 &`). Then `bumblebee send` in a
terminal with a fresh home folder.
*Good:* neither asks nor waits. The first one saves in `~/Downloads/bumblebee` and says so in the log.
