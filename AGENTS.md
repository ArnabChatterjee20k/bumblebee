# Working in this repo

Bumblebee sends files and folders between your own devices over your own network: through a small server on one of them, or
directly from browser to browser. People use it on a phone and a PC, not on two PCs with developer tools.

## Layout

```
crates/core    files cut into chunks, stored and resumed (no network)     library bumblebee_core
crates/cli     the server and the `bumblebee` command; embeds web/dist    package bumblebee-share, library bumblebee_server
web            the page: Preact and TypeScript
web/src/direct browser-to-browser transfer over WebRTC
e2e            Playwright tests against the real binary
docs           protocol.md is the contract between the two sides; architecture.md says why it is built this way
```

## Commands

```bash
npm ci                                         # once
npm run build                                  # the page; build it before the binary
cargo build --release                          # target/release/bumblebee
cargo run -- serve                             # try it

cargo fmt --all && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
npm run check                                  # Biome and TypeScript (npm run format fixes the layout)
npm test                                       # web unit tests
npm run e2e                                    # needs both builds and `npx playwright install chromium`
npm run e2e:android                            # Chrome on an Android emulator that is already running; empties it first
# separate browsers on a simulated Wi-Fi; needs Linux and root
sudo env "PATH=$PATH" "PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright" npm run e2e:wifi
cargo test --release -p bumblebee-share --test throughput -- --ignored --nocapture   # speed
```

Run the narrowest one that answers your question; CI runs them all. For work on the page alone: `npm run dev -w web` next to
a running server on port 7878.

## Rules

1. **The protocol has two sides and a document.** A change to messages, endpoints, frames or chunk size changes the
   server, the web app and `docs/protocol.md` together. Interrupted transfers from the version before must still continue,
   or start again cleanly.
2. **Never lose or replace a file.** Received files never overwrite one that is there; they get a new name. A file appears
   under its final name only when all of it has arrived and been checked.
3. **The page must work on plain http.** A phone opens `http://192.168.…`, where the browser has no service worker, clipboard,
   wake lock, `crypto.subtle`, `crypto.randomUUID` or folder picker. Check that a feature exists, and have another way.
   `localhost` hides this mistake: test with the network address.
4. **Beginning is resuming.** The same files to the same recipient continue what was unfinished. No separate resume step.
5. **No middle server sees the files in direct mode.** No STUN, no TURN, no analytics, nothing loaded from elsewhere.

### What other devices send is not to be trusted

- **Names and paths** in manifests: only relative paths, no `..`, no drive letters or absolute paths, no control characters, no
  names the system reserves, limited length. Never follow a symlink out of the folder. All of this goes through the one
  function in `crates/core/src/paths.rs`, never a second version of it.
- **Manifests:** cap the number of files and the size of the request. Sizes are claims: use checked arithmetic, and don't
  reserve memory because of a claimed size.
- **Frames:** check file, chunk and length against the manifest before writing, and the checksum before counting it as received.
- **Signals, rooms and codes:** cap size and count, pass on only between devices in the same room, limit how often a code
  or PIN may be tried.
- **The page** shows names as text. No `innerHTML` with anything that came from another device.
- **Zip entries and download headers:** encode names; a name must not be able to add a header or leave the folder.

### Secrets

PIN, session, join and owner tokens, and room names never appear in logs, errors, test output, screenshots or issues. Only the
startup message shows the PIN and the link, and in a terminal, never in piped output, the message after they were changed.
Compare secrets in constant time.

### Speed

- Never hold a whole file in memory, on either side. Chunks are reused or dropped.
- Disk work and hashing stay off the async threads and off the page's main thread where that is possible.
- No request per small file: many go in one.
- The slow part must be the Wi-Fi. When you touch the transfer path, put the numbers before and after in the PR.
- The list on the page stays quick with 10,000 files.

## How work happens

Every feature and every fix is its own pull request, and nothing is pushed straight to `main`. Fixes that build on each other
are a stack: each PR is based on the one below. Two issues share a PR only when their code can't be separated.

The coordinator merges a PR into `main` as soon as CI, the review and the verification pass, without asking the owner. Only PRs
from forks and `needs-owner` issues wait for the owner. A stack is merged from the bottom: when the one below is in, point the next
at `main`, then close and reopen it, because changing the base alone does not start CI. No checks on a PR means not tested.

GitHub Issues is the task board. One issue, one branch, one PR, with tests. `.claude/skills/engineering-workflow` has the whole
process, `.claude/skills/bumblebee-coordinator` runs it unattended.

Every change is **reviewed** by one agent that reads the code and **verified** by another that uses the app the way a person
would. Neither of them wrote it.

- `gh pr` and `gh issue` fail in cloud sessions; use the REST commands in
  `.claude/skills/engineering-workflow/references/github-rest.md`.
- Several agents may share a machine: own worktree, own port, stop only what you started, never `git stash`, never force-push.

## Writing

Plain words, for people. On the page: say what happened and what to do next, never "chunk", "peer" or an error number. In code:
clear names first, then short comments that say why.
