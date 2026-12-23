# Changelog

## 1.0.0

The first release. bumblebee sends files and folders between your phone, your PC and other phones, over your own Wi-Fi, from
the browser.

### What it does

- **Through a computer:** `bumblebee serve` shows a QR code. Scan it with the phone and send files in both directions, or from phone to
  phone. The other device doesn't have to be there at the same time.
- **From the terminal:** `bumblebee send holiday/` offers files and folders to your other devices.
- **Directly:** two browsers send to each other, encrypted. The computer only introduces them. `bumblebee introduce` does that and nothing
  else, for a server on the internet.
- Whole folders with their structure, and files of any size.
- Pause and resume. After a lost connection, sending goes on by itself. After a reload, choose the same files again, and only what is
  missing is sent.
- Every piece is checked when it arrives, and a file that is already there is never overwritten.

### What doesn't work, or not well

- **iPhones, iPads and Safari have not been tested.** The page was tested in Chromium and Firefox on Linux, and in Chrome on an emulated
  Android phone. On Windows and macOS only the program was tested, not the page in a browser.
- **A phone stops sending when its screen is off or another app is open.** Android cuts the browser off after a few seconds. It
  goes on when you come back to the page. A download from the computer goes on without the page.
- **A download from the computer may stop when the Wi-Fi is gone for longer.** Open the browser's list of downloads and tap Resume, and
  only the rest is loaded. Download on the page starts from the beginning.
- **Without `--tls`, what goes through the computer is not encrypted.** Others on the same Wi-Fi could read it, the PIN included.
- **Direct transfers are slower than a fast network.** For big files on fast Wi-Fi, send through the computer.
- For a direct transfer both devices have to be in the same network, with the page open. Many guest networks keep devices apart.
- Empty folders are not sent.
- The program is not signed, so macOS and Windows may warn about it. The
  [README](https://github.com/ArnabChatterjee20k/bumblebee#install) says how to go on.

### If you used a version before this one

- A direct transfer that was interrupted before the update starts again from the beginning, once. What had arrived of it is deleted
  after 7 days.
- Transfers through the computer go on where they stopped.
