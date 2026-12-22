#!/bin/sh
# Publishes main to the public repository without planning/, requirements/, system-design/ and
# .claude/, and with the author email replaced by the GitHub noreply address of the gh login.
# A scratch clone is filtered and pushed; the local history is never rewritten. Re-running gives
# the same commit ids (names and dates are kept), so each publish fast-forwards the last one.
#   sh scripts/publish-public.sh --dry-run          filter and check, scan for secrets, push nothing
#   sh scripts/publish-public.sh [--replace] [url]  publish (default: the `origin` remote)
# --replace force-pushes over the published main: only after changing what is filtered out, which
# changes every published commit id. PUBLIC_EMAIL, if set, is used instead of asking gh.
set -eu
cd "$(dirname "$0")/.."

mode=push
case "${1:-}" in
  --dry-run) mode=dry; shift ;;
  --replace) mode=replace; shift ;;
esac
private='planning requirements system-design .claude'
PRIVATE_EMAIL="$(git config --get decoyline.allowedEmail || true)"
if [ -z "$PRIVATE_EMAIL" ]; then
  echo "publish: git config decoyline.allowedEmail is not set" >&2
  exit 1
fi
if [ -z "${PUBLIC_EMAIL:-}" ]; then
  PUBLIC_EMAIL="$(gh api user --jq '"\(.id)+\(.login)@users.noreply.github.com"')"
fi
export PRIVATE_EMAIL PUBLIC_EMAIL
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --no-local --single-branch --branch main . "$work/repo"
cd "$work/repo"
# origin/main would keep the unfiltered history in this clone.
git remote remove origin
FILTER_BRANCH_SQUELCH_WARNING=1 git filter-branch --prune-empty \
  --env-filter '
    [ "$GIT_AUTHOR_EMAIL" = "$PRIVATE_EMAIL" ] && GIT_AUTHOR_EMAIL="$PUBLIC_EMAIL"
    [ "$GIT_COMMITTER_EMAIL" = "$PRIVATE_EMAIL" ] && GIT_COMMITTER_EMAIL="$PUBLIC_EMAIL"
    export GIT_AUTHOR_EMAIL GIT_COMMITTER_EMAIL' \
  --index-filter "git rm -r --cached --quiet --ignore-unmatch $private" \
  -- main >/dev/null
# filter-branch keeps the unfiltered history under refs/original: drop it, so the checks and the
# scan below see exactly what would be published.
git for-each-ref --format='%(refname)' refs/original | while read -r ref; do git update-ref -d "$ref"; done
git reflog expire --expire=now --all
git gc --quiet --prune=now

# shellcheck disable=SC2086 # the folder list is meant to split into arguments
if [ -n "$(git log --format=%H -- $private)" ]; then
  echo "publish: a commit still contains one of: $private" >&2
  exit 1
fi
if git log --format='%ae %ce %B' main | grep -qiF "$PRIVATE_EMAIL" ||
  git rev-list main | while read -r commit; do git grep -qiIF "$PRIVATE_EMAIL" "$commit" && echo x; done | grep -q x; then
  echo "publish: the private email is still in a commit" >&2
  exit 1
fi
echo "publish: $(git rev-list --count main) commits, head $(git rev-parse --short main)"

if [ "$mode" = dry ]; then
  # The same scan public CI runs, on what would be published.
  docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/repo:ro" -w /repo \
    zricethezav/gitleaks:v8.30.1 git /repo --redact --no-banner --exit-code 1
  echo "publish: dry run, nothing pushed"
  exit 0
fi

remote="${1:-$(cd - >/dev/null && git remote get-url origin)}"
# The gh login supplies the credentials; nothing is stored in the git config.
gh_git() { git -c credential.helper= -c 'credential.helper=!gh auth git-credential' "$@"; }
if [ "$mode" = replace ]; then
  # Replace exactly the main read here: refuses if someone pushed in between.
  published="$(gh_git ls-remote "$remote" refs/heads/main | cut -f1)"
  gh_git push --force-with-lease="main:$published" "$remote" main:main
else
  gh_git push "$remote" main:main
fi
