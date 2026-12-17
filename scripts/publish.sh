#!/usr/bin/env bash
# Agrega resultados y publica en main solo si cambian los ficheros.
# Ante carrera con otro push (p. ej. PR manual) se descarta el commit local, se actualiza
# a origin/main y se recalcula: evita conflictos de rebase sobre los JSON.
set -eu
TSV=${1:?usage: publish.sh <probe.tsv>}
BRANCH=${PUBLISH_BRANCH:-main}
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
for attempt in 1 2 3 4; do
  node scripts/aggregate.mjs "$TSV"
  git add status
  if git diff --cached --quiet; then echo "no changes"; exit 0; fi
  git commit -q -m "chore(status): update"
  if git push -q origin "HEAD:$BRANCH" 2>/dev/null; then echo "published"; exit 0; fi
  echo "push rejected (attempt $attempt)"
  git fetch -q origin "$BRANCH" 2>/dev/null
  git reset -q --hard "origin/$BRANCH"
  sleep $((attempt * 3))
done
echo "publish failed"
exit 1
