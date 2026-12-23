---
name: engineering-workflow
description: How to do engineering work end to end in the bumblebee repo - pick and claim tasks from GitHub Issues, hand them to subagents, open small tested PRs with plain descriptions, follow CI, review and verification until the PR is clean, and debug with evidence (reproduce first, red then green). Use for any coding, bug-fixing, auditing or PR work in this repo, and when coordinating subagents.
---

# Engineering workflow

The goal is not to open a PR. The goal is to do the thing correctly. More code is not better code.

`gh pr` and `gh issue` don't work in cloud sessions. The REST commands that do are in
[references/github-rest.md](references/github-rest.md).

## 1. The task board: GitHub Issues

- All work is an issue in this repo. If you need to do it or remember it, file it. The owner may waive this for a task.
- One issue is one unit of work: one PR, one finding or one problem, with what is wrong and what done looks like.
- Split big tasks. Each part names its parent (`Parent: #N`), and anything it has to wait for (`Depends on: #N`).
- Search before filing, closed issues included. Add to an open one instead of filing it twice. If a closed one came
  back, reopen it and say on which commit.

Labels:

| Label | Meaning |
| --- | --- |
| `status: backlog` | Free to take, once what it depends on is closed |
| `status: in-progress` | Someone is on it. The last claim comment says who and on which branch |
| `status: in-review` | The PR is open; review and verification are running |
| `P0` … `P3` | Broken for everyone, needed for the release, should be done, nice to have |
| `area: …` | `core`, `server`, `web`, `direct`, `e2e`, `repo`, `docs` |
| `found-by: verifier` / `found-by: reviewer` | Who found it |
| `needs-owner` | Only the owner can decide or do it. Agents leave it alone |

An issue has exactly one status, one priority and at least one area. `scripts/labels.sh` creates the labels.

An issue without a status came in from outside and has not been read by the coordinator. Don't take it.

### Taking an issue

The coordinator assigns issues, so two builders don't reach for the same one. A builder without an assignment takes the
highest-priority `status: backlog` issue whose dependencies are closed and that isn't `needs-owner`. Either way, before
any work:

1. Read the issue again. If it is no longer `status: backlog`, or has a claim comment newer than its last return to the
   backlog, take another.
2. Change the label to `status: in-progress`.
3. Comment `Claimed: <who>, branch <name>.`
4. Read the comments once more. If two claims crossed, the earlier one keeps it and the later one takes another issue.

Giving it up? Back to `status: backlog`, with a comment on how far you got. When the PR is open, change to
`status: in-review`. `Closes #N` in the PR body closes the issue on merge.

### Filing what you find

Reviewer and verifier file problems themselves; nobody has to pass them on. An issue for a problem has: steps, what you
expected, what happened, evidence (commit, screenshot, output), one priority, an area, `status: backlog` and the
`found-by:` label. A problem **inside** the PR being checked is a finding on that PR, and also an issue when the verifier
found it. A security problem in a released version goes to the owner privately first (section 6).

### Subagent brief

Every brief has: the issue link and the goal; what is already ruled out; the branch and worktree; the definition of done
(section 5) and the disclosure rules (section 6); "no force-push, no `git stash`, never write a review or verification
marker"; the co-author line; and the hand-back format (section 11). Most stalled agents had a brief that left one out.

## 2. Design: the smallest change that solves it

- Look for a simpler approach before you settle on one.
- Before pushing, list every new type, dependency, endpoint, protocol message, database change, command line flag and
  file in the diff, and justify each in a line. Remove what the issue didn't need.
- Protocol changes, storage changes, new dependencies and new flags are design changes: put them at the top of the PR.
- Prefer a private function in the module that uses it over a new type or module.
- Know where the code runs: server on Linux, macOS and Windows; page on a phone, often over plain http, where many browser
  features don't exist.

## 3. Naming

1. Describe the thing in one plain sentence: what it is, not how it works. Name it from that. If the sentence is hard to
   write, the design is the problem.
2. Reuse the word the repo already has: device, recipient, transfer, chunk, frame, room, introduce (`docs/protocol.md`).
3. No mechanism or history in names (`Atomic`, `Map`, `new`, `legacy`, `v2`), no `Helper`, `Utils`, `Manager`, `Data`,
   `Info`, and no negated booleans.
4. Read it where it is used. If it needs a comment to explain, rename it.

A rename covers every use, doc, test name and the PR description.

## 4. Testing

- Every change ships with tests. Every bug fix ships with the test that failed before it.
- While working, run the narrowest command that answers the question. Let CI run everything.
- If CI can't run a regression test, run it locally and put its real failing and passing output in the PR.
- Never paste approximate output. Say plainly what you could not reproduce.
- Tests show that the code does what you meant. The verifier shows that a person can use it. Both are needed.

## 5. Branches, commits, PRs, review and verification

### Branches and commits

- Work on a new branch, never straight on `main`.
- Small, focused commits, with the co-author line from the session's instructions. Never force-push a pushed branch.
- One worktree per agent. Never `checkout`, `pull`, `merge` or `reset` in a worktree another agent uses; read it with
  `git show` or `git grep`. Never `git stash`: all worktrees share one stash list.
- After pushing, check that the PR's head is your commit before you say "pushed".

### PR description

For a reviewer who has not read the code. `.github/pull_request_template.md` has the sections; skip those that don't apply:

- **What and why**, with `Closes #N`.
- **Solution**: what changed and why this way.
- **What people will notice**: the change on screen or in the terminal, with a screenshot. The verifier starts here.
- **Interfaces**: protocol, public functions, flags and stored data. Say what happens with an older page or database.
- **Known open points**, each with its issue.
- **Tests**: what covers it, with the red run for a bug.
- **Speed**: numbers before and after, only when the transfer path changed.

Keep it true to the current head. Long explanations go here, not in code comments.

### Definition of done

All of these, on the current head:

- **CI is green**, or each failure is proven to be the infrastructure and has been re-run.
- **An independent review is tier S**: a `reviewer` that didn't write the change, using `agent-reviewer`, with only
  info-level findings open. Its first line is `<!-- bumblebee-independent-review head=<SHA> tier=<tier> -->`.
- **An independent verification passed**: a `verifier` that didn't read the diff first, using `verify-like-a-human`.
  Its first line is `<!-- bumblebee-verification head=<SHA> result=<pass|fail> -->`. Not needed when nothing a person
  can notice could have changed (docs, comments, CI, tests only); the PR says so in one line.
- **The verifier re-tested each issue the PR closes**, on this head, and commented the result there.
- Every finding is fixed or answered with evidence. Everything out of scope has an issue, linked in the PR.
- The issue is `status: in-review` and the PR body says `Closes #N`.

A new push makes both markers old. Builders may review their own work, but never write either marker.

A builder hands back when CI is green and its own review pass is clean; the coordinator then starts the reviewer and the
verifier. "CI still running, check on your side" is not a hand-back.

### Answering findings

For every finding, from a person, a bot, the reviewer or the verifier: check whether it is right. If so, fix it, push, and
say what changed. If not, explain why with evidence you checked. If you turn out to be wrong later, post a correction.

"It works as designed" doesn't answer a verifier who got stuck. Change the app or the words on the screen.

## 6. Disclosure: security work in public

This repo is public.

- PRs, commits, comments and branch names say neutrally what was wrong and what changed. No attack story.
- Impact, how to reproduce it and details go only in a private note to the owner, or a private security advisory.

## 7. Debugging

- **Reproduce first.** No fix before the bug has been seen.
- **Red, then green.** The test fails because of the bug, then passes because of the fix, and stays.
- **Evidence before conclusions.** Logs, a failing test, or a timeline. Keep going until the cause is proven.
- Explain it in plain words.

## 8. Disagreements

Judge on correctness and evidence, not on who said it. A behaviour change that comes out of one gets a test.

## 9. Decide, don't ask

The owner does not want to be waited on. Decide naming, structure, error codes, tests, defaults, wording and valid fixes
yourself; write the decision and the reason in the PR and go on. The coordinator merges by itself when the definition of
done is met.

The few things that wait for the owner are listed under "Leave for the owner" in the `bumblebee-coordinator` skill. For
those: file or label an issue `needs-owner` with one recommendation, and carry on with everything that doesn't depend on it.

## 10. Repo rules

Follow `AGENTS.md`.

## 11. Reporting

- Report when something changes: PR opened, CI finished, a finding, a merge. Not in between.
- Hand-back: PR URL, SHA, what changed, red and green evidence, CI result, findings still open with the reason, decisions
  made on your own.
