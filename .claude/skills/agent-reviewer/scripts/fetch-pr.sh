#!/usr/bin/env bash
# Pulls everything a review needs from GitHub, fresh, every time it runs:
# PR metadata, the diff, checks, earlier reviews, every inline review thread with its replies,
# and the conversation comments. Run it at the start of every review and before every follow-up.
#
# Usage: fetch-pr.sh <pr-url | owner/repo#n | number> [out-dir]
#   With a bare number, the repo is the one of the current directory's `origin`.
# Uses REST only. Whether a thread is resolved is only known to GraphQL (or, in a cloud session, to the
# session's own review_threads route); when both fail, threads.md says "state unknown".
# Writes to out-dir (default: $TMPDIR/agent-review/<owner>-<repo>-<n>) and prints a summary.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

[ $# -ge 1 ] || { echo "usage: fetch-pr.sh <pr-url | owner/repo#n | number> [out-dir]" >&2; exit 2; }
ref="$1"

case "$ref" in
  https://github.com/*/pull/*)
    repo=$(echo "$ref" | sed -E 's#https://github.com/([^/]+/[^/]+)/pull/.*#\1#')
    num=$(echo "$ref" | sed -E 's#.*/pull/([0-9]+).*#\1#') ;;
  */*#*)
    repo="${ref%#*}"; num="${ref##*#}" ;;
  *)
    repo=$(git remote get-url origin | sed -E 's#\.git/?$##; s#^.*[/:]([^/:]+/[^/]+)$#\1#'); num="$ref" ;;
esac
owner="${repo%/*}"; name="${repo#*/}"

bash "$here/preflight.sh" "$repo"
me=$(gh api user --jq .login)

out="${2:-${TMPDIR:-/tmp}/agent-review/${owner}-${name}-${num}}"
mkdir -p "$out"

pull="repos/$repo/pulls/$num"
gh api "$pull/files?per_page=100" --paginate \
  --jq '.[] | {path: .filename, status, additions, deletions, previousPath: .previous_filename}' > "$out/files.jsonl"
gh api "$pull" --jq '{number, url: .html_url, title, body, author: .user.login, state, isDraft: .draft,
  baseRefName: .base.ref, baseRefOid: .base.sha, headRefName: .head.ref, headRefOid: .head.sha}' > "$out/pr.json"
gh api "$pull" -H "Accept: application/vnd.github.diff" > "$out/diff.patch"

head=$(gh api "$pull" --jq .head.sha)
author=$(gh api "$pull" --jq .user.login)
title=$(gh api "$pull" --jq .title)
gh api "repos/$repo/commits/$head/check-runs?per_page=100" --paginate \
  --jq '.check_runs[] | "\(.conclusion // .status)\t\(.name)\t\(.html_url)"' > "$out/checks.txt" 2>&1 || true

# Earlier reviews (all reviewers), oldest first.
gh api "$pull/reviews" --paginate \
  --jq '.[] | {id, user: .user.login, state, commit_id, submitted_at, body}' > "$out/reviews.jsonl"

# Conversation (non-inline) comments.
gh api "repos/$repo/issues/$num/comments" --paginate \
  --jq '.[] | {id, user: .user.login, author_association, created_at, body}' > "$out/issue-comments.jsonl"

# Inline review threads. Threads opened by agent-reviewer carry its marker.
query='
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { databaseId author { login } authorAssociation body } }
        }
      }
    }
  }
}'
if gh api graphql -F owner="$owner" -F name="$name" -F number="$num" -f query="$query" > "$out/threads.json" 2>/dev/null; then
  gh api graphql -F owner="$owner" -F name="$name" -F number="$num" -f query="$query" \
    --jq '.data.repository.pullRequest.reviewThreads.nodes[] |
  "## thread \(.id)  [\(if .isResolved then "resolved" else "OPEN" end)\(if .isOutdated then ", outdated" else "" end)]  \(.path):\(.line // "?")" +
  (if (.comments.nodes[0].body | contains("<!-- agent-reviewer:finding -->")) then "  (agent-reviewer finding)" else "" end) + "\n" +
  ([.comments.nodes[] | "- comment \(.databaseId) by \(.author.login // "ghost") (\(.authorAssociation)):\n" +
     (.body | gsub("<!--[^>]*-->"; "") | split("\n") | map("    " + .) | join("\n"))] | join("\n")) + "\n"' \
    > "$out/threads.md"
else
  # Without GraphQL: the comments from REST, and the resolution state, if this session offers it, in threads.json.
  state="state unknown"
  if gh api "$pull/ccr/review_threads" > "$out/threads.json" 2>/dev/null; then
    state="state in threads.json"
  else
    echo '[]' > "$out/threads.json"
  fi
  # --slurp puts all pages in one list, so replies on a later page still find their thread.
  gh api "$pull/comments?per_page=100" --paginate --slurp > "$out/review-comments.json"
  jq -r --arg state "$state" 'add // [] | . as $all | .[] | select(.in_reply_to_id == null) | . as $first |
  "## thread of comment \(.id)  [\($state)]  \(.path):\(.line // "outdated")" +
  (if (.body | contains("<!-- agent-reviewer:finding -->")) then "  (agent-reviewer finding)" else "" end) + "\n" +
  ([$all[] | select(.id == $first.id or .in_reply_to_id == $first.id) |
     "- comment \(.id) by \(.user.login // "ghost") (\(.author_association)):\n" +
     (.body | gsub("<!--[^>]*-->"; "") | split("\n") | map("    " + .) | join("\n"))] | join("\n")) + "\n"' \
    "$out/review-comments.json" > "$out/threads.md"
fi

last_sha=$(gh api "$pull/reviews" --paginate \
  --jq '[.[] | select(.body | contains("<!-- agent-reviewer:review -->"))] | last | .commit_id // empty' | tail -n1)
[ -n "$last_sha" ] && echo "$last_sha" > "$out/last-reviewed-sha" || rm -f "$out/last-reviewed-sha"

ours=$(grep -v '\[resolved' "$out/threads.md" | grep -c '^## thread.*(agent-reviewer finding)' || true)
total=$(grep -c '^## thread' "$out/threads.md" || true)

cat <<EOF
repo:            $repo
pr:              #$num  ($title)
author:          $author$([ "$author" = "$me" ] && echo "  (you: GitHub will not let you approve or request changes)")
head:            $head
last reviewed:   ${last_sha:-never (first review)}$([ -n "$last_sha" ] && [ "$last_sha" = "$head" ] && echo "  (no new commits)")
threads:         $total total, $ours from agent-reviewer not known to be resolved
files written:   $out/{pr.json,files.jsonl,diff.patch,checks.txt,reviews.jsonl,threads.json,threads.md,issue-comments.jsonl}
EOF
