---
name: verify-like-a-human
description: Check that bumblebee works for a person, by building the real app and using it through a real browser as a phone and a PC - written scenarios, clumsy behaviour, byte-for-byte comparison, screenshots - then report PASS or FAIL per scenario and file a GitHub issue for each problem. Use after every change people can notice, to re-test fixed issues, and for full runs on main. Not a code review.
---

# Verify like a human

Someone has a phone in one hand and a laptop in front of them, and wants their files on the other one. They have not read
the code. Find out whether they manage.

The end-to-end tests in `e2e/` already check what the authors thought of. Don't just run them and report that: use the app
yourself.

## 1. Set up

```bash
SKILL=.claude/skills/verify-like-a-human
WORK=$(mktemp -d)                              # everything you make goes here
git rev-parse HEAD                             # the SHA in your report
npm ci && npm run build                        # the page is built into the binary
cargo build --release
bash $SKILL/scripts/make-files.sh "$WORK/files"
mkdir "$WORK/received"
./target/release/bumblebee serve --port 7979 --dir "$WORK/received"   # in the background, keep its output
```

`--dir` skips the question about the folder that a person gets on their first run. Scenarios 35 to 37 are about that question.

Read what it prints, as a person would: is it clear what to do next? Use the address, PIN or link it shows; don't look them
up in the code or the database.

If the working tree has changes that are not in the commit you were given, work in your own worktree of that commit.

## 2. Two people, two browsers

Two separate browser contexts are two devices: they share no cookies and no storage. Give the phone a phone's screen and
touch. Run scripts from the repo's root, from a file in `$WORK`:

```js
import { createRequire } from "node:module";
const { chromium, devices } = createRequire(`${process.cwd()}/package.json`)("@playwright/test");

const browser = await chromium.launch();
const pc = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
const phone = await browser.newContext({ ...devices["Pixel 7"], acceptDownloads: true });

const phonePage = await phone.newPage();
await phonePage.goto("http://192.168.1.5:7979"); // the address it printed, not localhost
await phonePage.screenshot({ path: `${process.argv[2]}/01-phone-first-screen.png`, fullPage: true });
```

- **Use the network address, not `localhost`.** Browsers switch on extra features for `localhost`, and a phone never has them.
- Find things the way a person does: by the words on the button (`getByRole`, `getByText`), not by class or test id. If the
  only way to find it is a test id, a person can't find it either.
- `tap()` on the phone, `click()` on the PC.
- Choose files through the page's file chooser (`page.waitForEvent("filechooser")`), and folders with a folder path.
- **Take a screenshot at every step and open it.** Something can be in the page and still be cut off, covered or unreadable.
- Note page errors (`page.on("pageerror")`, `page.on("console")`), but judge by what is on the screen.

How to fake real life:

| In real life | Here |
| --- | --- |
| Phone gets locked or the app goes to the back | `Page.setWebLifecycleState` with `frozen`, then `active`, in a CDP session. Not the same as a real phone: say so |
| Wi-Fi drops (server way) | `context.setOffline(true)` |
| Wi-Fi drops (direct way) | `setOffline` does not touch WebRTC. Close the page, or freeze it for a minute |
| Browser is closed by the phone | `page.close()`, then a new page in the same context |
| Phone browser clears everything | A new context |
| PC goes to sleep, or the terminal is closed | `kill -STOP` and `kill -CONT` your server; or `kill -9` it and start it again with the same folder |
| Slow Wi-Fi | `Network.emulateNetworkConditions` in a CDP session (server way only) |

## 3. Do the scenarios

[scenarios.md](scenarios.md) has them all, numbered. For a pull request: every scenario the change could touch, the issues it
says it fixes, and always 1, 2, 9 and 13, which are why the app exists. For a full run on `main`: all of them.

After each scenario, before going on, do at least one thing its text does not say: tap twice, press Back, reload, turn the
phone sideways, start a second transfer, do it in the wrong order. People do.

**Compare the bytes** every time, whatever the screen says:

```bash
hashes() { (cd "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum); }
diff <(hashes "$WORK/files/holiday") <(hashes "$WORK/received/holiday")
```

When names were changed on purpose (a character the system can't store, a second file with the same name), compare the
hashes alone (`cut -d' ' -f1 | sort`), and check that the new name makes sense to a person. For a zip, unpack it into a new
folder first.

## 4. Judge

**PASS**: a person gets there without help, the bytes are the same, and at every moment the screen says what is happening
and what to do.

**FAIL**: any of
- a file is missing, damaged, or replaced one that was there;
- the person gets stuck, or has to know something the screen doesn't say;
- the screen says something untrue: "done" when it isn't, a bar that stands still without a reason, a wrong size;
- an error without a next step, or in developer words ("chunk", "WebSocket", "403");
- something important is cut off, covered, too small to tap, or only visible on a wide screen;
- it needed a trick from you.

**NOT TRIED**: with the reason. Real phones, real Wi-Fi speed and iPhones can't be checked here; those are in
`docs/phone-checklist.md`.

Something that failed once and then worked is a FAIL with "1 of 5" next to it. Try it five times.

## 5. File what you found

One GitHub issue per problem, bugs and confusing things alike. Commands: `.claude/skills/engineering-workflow/references/github-rest.md`.

1. Search first, closed issues too. Open already: comment what you saw and on which commit. Closed and back: reopen it.
2. Title: what the person sees, not the cause. "Phone shows 100% but the file is missing on the PC".
3. Body:
   ```markdown
   Scenario 13, commit <SHA>, Chromium as Pixel 7.

   **Steps** 1. … 2. … 3. …
   **Expected** …
   **Happened** … (every time | 2 of 5)
   **Evidence** the text on the screen, the hash difference, the server's output, what the screenshot shows
   ```
   Leave out PINs, links with tokens, and home folder names.
4. Labels: `status: backlog`, `found-by: verifier`, one `area: …`, one priority:
   `P0` files lost or damaged, or a main way doesn't work at all; `P1` people get stuck in normal use;
   `P2` confusing, or fails in a less usual case; `P3` polish.

A guess about the cause goes at the end, marked as a guess. Don't fix anything.

**Re-testing.** For each issue the change says it fixes, do its steps again on this commit, before the merge, and comment on
the issue: `Re-tested on <SHA>: fixed` or `still happens`, with what you saw. If a closed issue still happens, reopen it.

## 6. Report

```markdown
<!-- bumblebee-verification head=<full commit SHA> result=<pass|fail> -->
**Verification: PASS | FAIL** on <short SHA>, server and direct way, Chromium as phone and PC

| # | Scenario | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Folder from phone to PC | PASS | 4 files, hashes the same, 32 MB in 0.9 s |
| 13 | Reload in the middle | FAIL | asks for the PIN again and forgets the transfer, #41 |

**Would a person understand it?** Two or three honest sentences about the screens.
**Clumsy things tried:** …
**Filed or reopened:** #41, #42. **Re-tested:** #17 fixed.
**Not tried:** …
```

`result=fail` when a scenario fails because of this change, a P0 or P1 problem is there at all, or an issue the PR closes
still happens. Older P2 and P3 problems get an issue and don't fail the PR.

GitHub's API can't take screenshots in a comment: describe them in words and give their file paths to whoever started you.

At the end stop your server and browsers, and delete `$WORK` unless someone needs the screenshots.
