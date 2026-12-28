# Changelog

## Unreleased

### New

- You can try direct transfers without installing anything: <https://arnabchatterjee20k.github.io/bumblebee/>. Two devices connect with two QR codes.
- When two devices don't connect, "Details for a problem report" shows on both how far each try got, to copy or photograph. It has no names, codes
  or whole addresses, and is sent to nobody.
- When two devices hear nothing of each other, the page says what to check: the Wi-Fi, whether the browser blocks
  this page from the local network, Android's permission **Nearby devices**, which newer phones may need for the browser, and the setting
  **Local Network** of macOS.

### Changed

- **Settings** says which version it is. The page on GitHub Pages also has it in the details for a problem report, and offers **Reload** when a newer
  one is there and nothing would be lost.
- The page starts with **Send** and **Receive**. Choose files or a folder, then tap who gets them. If no other device is there yet, a code shows at
  once, and the files are offered as soon as the other device has scanned it. **Receive** says what to do on the other device, or opens the camera
  where the page may use it, or shows the files that wait already. "Add device" is gone.
- The page no longer keeps a chosen device. It asks who gets the files each time, and only remembers **Directly**. When the computer is the only
  other device, the page names it, and files go there without a question.
- With devices that were connected by two codes, the check number is behind "Check that it's them". The scanned codes already say who it is.

### Fixed

- A device can send files directly also when the browser stores nothing more for the page. Before, one that had never sent anything could not, and
  the message was about receiving.
- A folder that is too big for what the browser lets the page store no longer blocks later files without a word. If the browser says so before,
  nothing is sent, and the receiving device shows how much it needs and how much fits. Otherwise both show it when the space runs out. The
  message there has buttons that delete what is in the way and say how much that frees. Cancelling or declining on the receiving device deletes
  what arrived, after a question.
- After something was deleted on the receiving device, its space is free within seconds, also when the page had been open for long. While that
  device still waits for it, the sending one says so instead of "Waiting for … to accept".
- When an unfinished file is replaced by a changed one, or by one without a date, the old one leaves the list at once. Before, it could come
  back for a moment next to the new one, with "not found".
- An old tab with an unfinished transfer no longer takes every later code. After five minutes a new tab connects by itself, and before that its
  button **Connect here** is easy to find. There, too, only what is missing is sent.
- With unfinished transfers in two tabs, "Connect again?" says in each tab which transfer it is about, and goes away when the other tab connects.
- Devices connected by codes can send again after one of them was away, for example while a folder was chosen or its screen was off. Before,
  the page still said "To …", tried for 20 seconds, blamed the Wi-Fi, and did the same for every next try. Now it notices within 5 seconds
  that the other device doesn't answer, shows a new code, and sends the chosen files as soon as the devices are connected again.
  Until then it says what it waits for. A phone that is only busy for a moment stays connected.
- Files chosen while a new code opens by itself no longer replace the ones that the code was for. The same device gets both.
- "The connection to … ended" goes away with **Got it**, as long as no transfer needs that device to go on.
- With two devices of the same name connected by codes, the cards under "Transfers" say with the mark which one they are for or from. Files that one
  of them didn't get are only offered to a device that came after it was gone, not to the other one that was there all the time.
- Two devices of the same name that are connected by codes have different marks in the list of who gets the files. Before, both had "#HAND". Each
  of them also shows its own.
- A device that comes back in a new tab, as after scanning with the camera app, is still the same one, and gets the files that were kept for it.
  When that can't be proven, those files say that a device of that name is connected, and one tap sends them.
- When every device in the list of who gets the files has left, a code shows by itself. Before, the list stayed with rows that did nothing.
- When the other device gets lost while files are on their way to it, for example because the hotspot was off for a moment, a new code shows
  at once. Before, the page went on trying for up to 20 seconds.
- When nobody answers an offer for a while, the sender hears what to do: the other page may be out of sight.
- When two devices are connected but no files come, the one that waits says so, and what to do.
- Making a code, or connecting, no longer fails now and then with a technical message of the browser.
- Two phones connect when the hotspot was turned on while the page was already open. Chrome on Android did not hear of it, so the code had the
  wrong addresses until the page was reloaded. Also with "Desktop site" switched on.
- Two phones connect when one is on the hotspot of the other, also without mobile data. Browsers hide a device's address until the page may
  use the camera, behind a name that other devices can't look up on every network. When neither device could use the name of the other, they did
  not connect. Now the page asks for the camera before it makes a code, and one device that allows it is enough. The same happens with a
  bumblebee server on the internet when a first try fails.
- After two devices are connected again with the camera app, nothing stays in front of the transfer that goes on.
- When two devices can't connect, both say so and what to try. Before, the second one went on waiting for ever.
- When two devices are not connected yet, the page says first that there is still time, and what to try is above the code, where it is seen.
- When `bumblebee send` stops, it names everyone who did not get all of a file or zip, for example because the download was cancelled.
  It no longer says then that all transfers are finished.
- When the phone closes the page while files or a folder are chosen, to free memory, the page says so afterwards and offers to choose again.
  Before, it came back as if nothing had happened.
- A tab that waits for a code from another tab also finds it when the browser didn't tell it.
- Files whose date the browser doesn't know can be sent directly. Before, the other device dropped them without a word.
  When a device can't take what is offered, both now say so. A file that got longer while it was sent is no longer cut off without a word.
- After the last offer is removed, `bumblebee send` says so when a download it waits for has not moved for two minutes. It doesn't stop the
  download, which may only be paused. Ctrl-C stops bumblebee.
- When the camera has not read a code for a while, the page says to move closer or back, or to wipe the lens, and offers the details for a problem report.
- **Forget** also stops what the device is downloading. Before, a running download went on to its end.
- When a device sent the same files again from the beginning, the card of the earlier try on the receiver no longer asks to connect again. It says that the
  same files have arrived, and that the earlier try can be cancelled if it isn't needed.

## 1.0.0

24 December 2026

The first release. bumblebee sends files and folders between your phone, your PC and other phones, over your own Wi-Fi, from
the browser.

### What it does

- **Through a computer:** `bumblebee serve` shows a QR code. Scan it with the phone and send files in both directions, or from phone to
  phone. The other device doesn't have to be there at the same time.
- **From the terminal:** `bumblebee send holiday/` offers files and folders to your other devices.
- **Directly:** two browsers send to each other, encrypted. The computer only introduces them. `bumblebee introduce` does that and nothing
  else, for a server on the internet. Both devices show a number: compare it before you accept, and decline when the two differ.
- Whole folders with their structure, and files of any size.
- Pause and resume. After a lost connection, sending goes on by itself. After a reload, choose the same files again, and only what is
  missing is sent.
- Every piece is checked when it arrives, and a file that is already there is never overwritten. The page says in which
  folder it was saved, and under which name if a single file or folder got a new one.
- Whoever sends through the computer sees when everything has arrived at the other device.
- What is sent to Everyone can also be downloaded by devices that connect later, until the sender removes it.
- When a transfer through the computer stands still, the other device sees why: it was paused, or the sender is not there.
- When the computer's disk is full or the drive with the save folder is gone, the sending device, the computer's page and its terminal say so.
  With the drive back, sending goes on by itself. With space free again, tap Try again.
- When the disk of a phone or PC is so full that its browser deletes what the page had stored, the page says so, and what to set up again: the
  PIN for direct transfers, or devices connected with a code.
- After a reload, the page shows what it still holds of direct transfers: what has arrived of an unfinished one, and the copy of a finished
  download. You can delete both there. The page does it by itself when it is opened after 7 days, or after an hour for a copy.
- "Remove from list" on the phone leaves the computer's list alone, and the other way round. Saved files stay.
- The PIN and the connected devices stay the same when you choose another save folder. A device that connected while no PIN was needed has
  to enter it once there is one.

### What doesn't work, or not well

- **iPhones, iPads and Safari have not been tested.** The page was tested in Chromium and Firefox on Linux, and in Chrome on an emulated
  Android phone. On Windows and macOS only the program was tested, not the page in a browser.
- **A phone stops sending when you lock it or open another app.** Android cuts the browser off after a few seconds. It
  goes on when you come back to the page. In Chrome on Android the screen doesn't turn off by itself while something is sent or received on the
  page. A download from the computer goes on without the page.
- **On Android, a file that is still being saved can arrive cut short, and the page still says "Saved".** Android tells the browser a size
  that is too small, and the page can't notice. Wait until a video or download is finished before you choose it. If the size on the page
  looks too small, the file is not complete.
- **A download from the computer may stop when the Wi-Fi is gone for longer.** Open the browser's list of downloads and tap Resume, and
  only the rest is loaded. Download on the page starts from the beginning.
- **Without `--tls`, what goes through the computer is not encrypted.** Others on the same Wi-Fi could read it, the PIN included.
- **Direct transfers are slower than a fast network.** For big files on fast Wi-Fi, send through the computer.
- **Thousands of small files sent directly take long to save into a folder you choose.** 10,000 files took 3 to 6 minutes on a busy computer,
  and the page shows no progress. Keep it open while it says "Putting the files together…", or send them through the computer.
- **`bumblebee send` can say that all transfers are finished although a download was cancelled.** This happens when you have removed the offer
  on the page. A download that is complete has its own line, such as "Maria downloaded film.mkv".
- **`bumblebee send` can wait for minutes without a word** when a phone disappears during a download and you have removed the offer. Press
  Ctrl-C to stop it.
- For a direct transfer both devices have to be in the same network, with the page open. Many guest networks keep devices apart.
- Empty folders are not sent.
- The program is not signed, so macOS and Windows may warn about it. The
  [README](https://github.com/ArnabChatterjee20k/bumblebee#install) says how to go on.

### If you used a version before this one

- A direct transfer that was interrupted before the update starts again from the beginning, once. What had arrived of it is deleted
  after 7 days.
- Transfers through the computer go on where they stopped.
- Devices stay connected, also those that came in while you used `--no-pin`: the version before didn't note which ones these were. If you did
  that among people you don't know, remove their devices in the settings.
