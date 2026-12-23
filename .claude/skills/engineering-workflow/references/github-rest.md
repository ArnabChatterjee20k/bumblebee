# GitHub without GraphQL

In cloud sessions GitHub's GraphQL API is switched off. Most `gh pr …`, `gh issue …`, `gh label …` and `gh repo view`
commands use it and fail with "GraphQL is not available". `gh api repos/…` works everywhere, so use it.

Set these once per command block. `R` is the repo, `N` the issue or PR number.

```bash
R=repos/ArnabChatterjee20k/bumblebee
```

## Issues

```bash
# The backlog, most important first. Label names contain spaces, so they are URL-encoded.
for p in P0 P1 P2 P3; do
  gh api "$R/issues?state=open&labels=status:%20backlog,$p&per_page=100" --paginate \
    --jq '.[] | select(.pull_request | not) | "#\(.number) [\([.labels[].name] | join(", "))] \(.title)"'
done
gh api "$R/issues/$N" --jq '.title, .state, ([.labels[].name] | join(", ")), .body'
gh api "$R/issues/$N/comments" --paginate --jq '.[] | "\(.user.login) \(.created_at)\n\(.body)\n"'

# Search, closed ones included, before filing anything
gh api -X GET search/issues -f q='repo:ArnabChatterjee20k/bumblebee is:issue resume in:title,body' \
  --jq '.items[] | "#\(.number) \(.state) \(.title)"'

# File one. body.md is a scratch file.
gh api "$R/issues" -f title='Reloading the page loses the chosen files' -F body=@body.md \
  -f 'labels[]=status: backlog' -f 'labels[]=P1' -f 'labels[]=area: web' -f 'labels[]=found-by: verifier' --jq .html_url

# Move a status: remove the old label, add the new one
gh api -X DELETE "$R/issues/$N/labels/status:%20backlog" --silent
gh api "$R/issues/$N/labels" -f 'labels[]=status: in-progress' --silent

gh api "$R/issues/$N/comments" -F body=@body.md --jq .html_url
gh api -X PATCH "$R/issues/$N" -f state=open --silent     # reopen; state=closed closes
```

## Pull requests

```bash
gh api "$R/pulls?state=open&per_page=100" --jq '.[] | "#\(.number) \(.head.sha) \(.head.ref) -> \(.base.ref) draft=\(.draft) \(.title)"'
gh api "$R/pulls" -f title='…' -f head='my-branch' -f base=main -F body=@body.md --jq .html_url
gh api "$R/pulls/$N" --jq '{sha: .head.sha, base: .base.ref, mergeable, mergeable_state}'
gh api -X PATCH "$R/pulls/$N" -F body=@body.md --silent   # or -f base=main
gh api "$R/pulls/$N" -H 'Accept: application/vnd.github.diff'

# CI on a commit
gh api "$R/commits/$SHA/check-runs?per_page=100" --jq '.check_runs[] | "\(.status) \(.conclusion) \(.name) \(.html_url)"'

# Reviews and comments, to look for the markers
gh api "$R/pulls/$N/reviews" --paginate --jq '.[] | "\(.id) \(.body | split("\n")[0])"'
gh api "$R/issues/$N/comments" --paginate --jq '.[] | "\(.id) \(.body | split("\n")[0])"'

# Merge, only if the head is still the reviewed commit
gh api -X PUT "$R/pulls/$N/merge" -f merge_method=merge -f sha="$SHA" --jq .message
```

In cloud sessions, review threads and a few other actions have their own routes:
`GET $R/pulls/N/ccr/review_threads`, `POST $R/pulls/N/ccr/comments/ID/resolve` (or `/unresolve`),
`POST $R/pulls/N/ccr/ready_for_review`. The scripts in `agent-reviewer` fall back to them by themselves.
