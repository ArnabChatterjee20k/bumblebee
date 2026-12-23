#!/usr/bin/env bash
# Acts on existing review threads (ids and comment ids come from fetch-pr.sh's threads.md).
#
#   thread.sh reply   <owner/repo> <pr-number> <comment-id> <body-file>   reply in that comment's thread
#   thread.sh resolve <thread-id>                                          mark a thread resolved
#   thread.sh reopen  <thread-id>                                          unresolve a thread
#   thread.sh resolve|reopen <owner/repo> <pr-number> <comment-id>         the same in a cloud session, without GraphQL
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

cmd="${1:-}"; shift || true
case "$cmd" in
  reply)
    [ $# -eq 4 ] || { echo "usage: thread.sh reply <owner/repo> <pr> <comment-id> <body-file>" >&2; exit 2; }
    bash "$here/preflight.sh" "$1"
    gh api -X POST "repos/$1/pulls/$2/comments/$3/replies" -F body=@"$4" --jq '"replied: " + .html_url' ;;
  resolve|reopen)
    if [ $# -eq 3 ]; then
      bash "$here/preflight.sh" "$1"
      action=$([ "$cmd" = resolve ] && echo resolve || echo unresolve)
      gh api -X POST "repos/$1/pulls/$2/ccr/comments/$3/$action" --silent
      echo "$cmd: comment $3"
      exit 0
    fi
    [ $# -eq 1 ] || { echo "usage: thread.sh $cmd <thread-id> | <owner/repo> <pr> <comment-id>" >&2; exit 2; }
    bash "$here/preflight.sh"
    m=$([ "$cmd" = resolve ] && echo resolveReviewThread || echo unresolveReviewThread)
    gh api graphql -F id="$1" -f query="mutation(\$id: ID!) { $m(input: {threadId: \$id}) { thread { id isResolved } } }" \
      --jq '.data[].thread | "\(.id) resolved=\(.isResolved)"' ;;
  *)
    echo "usage: thread.sh reply|resolve|reopen ..." >&2; exit 2 ;;
esac
