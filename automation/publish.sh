#!/usr/bin/env bash
# Publishes manual edits: automation/publish.sh "what changed"
# Commits, takes the newest version from GitHub, rebuilds the pages, checks them and only then pushes to main and gh-pages.
# The automation commits every few minutes. If it has touched the same lines, nothing is published and the edit has to be repeated.
# Run it as a file: inside "a && b" chains bash ignores set -e.
set -euo pipefail
cd "$(dirname "$0")/.."
REMOTE="${REMOTE:-github}"
MSG="${1:?what changed?}"
stop() { echo "NOT PUBLISHED: $*" >&2; exit 1; }
if [ -d .git/rebase-merge ] || [ -d .git/rebase-apply ]; then stop "a rebase is in progress, finish or abort it first"; fi
for f in automation/*.js automation/pages/*.js automation/server/*.js; do node --check "$f" || stop "syntax error in $f"; done
git add -A
git diff --cached --quiet || git commit -q -m "$MSG"
if ! git pull -q --rebase "$REMOTE" main; then
  git rebase --abort || true
  stop "the automation changed the same lines meanwhile. Your edit is in the commit $(git rev-parse --short HEAD); repeat it on the version from $REMOTE/main"
fi
node automation/pages.js || stop "the pages were not built"
node automation/check.js || stop "see the problems above"
git add -A
git diff --cached --quiet || git commit -q -m "$MSG (страницы)"
git push -q "$REMOTE" HEAD:main || stop "GitHub got a newer version in between, run it again"
git push -q -f "$REMOTE" HEAD:gh-pages
echo "published $(git rev-parse --short HEAD)"
