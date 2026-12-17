#!/usr/bin/env bash
# Agrega resultados y publica los datos en la rama de datos (def. status-data), nunca en main.
# main solo lleva código (llega por PR con review); el bot escribe únicamente en la rama de datos.
#
# Frecuencia: la pasada corre cada 5 min pero solo se commitea ante cambio material o, como
# mínimo, cada ~15 min (decide aggregate.mjs). Las pasadas sin commit conservan rachas y
# muestras en CACHE_DIR (actions/cache), que se actualiza solo tras terminar bien.
#
# Rama de datos inexistente: se crea huérfana, sembrada por el agregador (status.json,
# history.json, incidents.json, overrides.json y estado interno) en el primer commit.
# Ante carrera con otro push (p. ej. PR manual de incidente) se descarta el commit local, se
# actualiza a origin/<rama> y se recalcula: evita conflictos de rebase sobre los JSON.
set -eu
TSV=${1:?usage: publish.sh <probe.tsv>}
BRANCH=${DATA_BRANCH:-status-data}
DATA=${DATA_DIR:-.status-data}
CACHE=${CACHE_DIR:-.status-cache}
HERE=$(cd "$(dirname "$0")" && pwd)
case $DATA in /*) ;; *) DATA="$PWD/$DATA" ;; esac
case $CACHE in /*) ;; *) CACHE="$PWD/$CACHE" ;; esac
TSV=$(cd "$(dirname "$TSV")" && pwd)/$(basename "$TSV")

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

BOOT=0
sync_data() {
  git worktree remove --force "$DATA" 2>/dev/null || true
  rm -rf "$DATA"
  git worktree prune
  git branch -D "$BRANCH" >/dev/null 2>&1 || true
  local rc=0
  git ls-remote --exit-code --heads origin "refs/heads/$BRANCH" >/dev/null 2>&1 || rc=$?
  case $rc in
    0)
      git fetch -q origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH"
      git worktree add -q --detach "$DATA" "refs/remotes/origin/$BRANCH"
      BOOT=0 ;;
    2)
      git worktree add -q --detach "$DATA" HEAD
      git -C "$DATA" checkout -q --orphan "$BRANCH"
      git -C "$DATA" rm -rfq --ignore-unmatch .
      BOOT=1 ;;
    *)
      echo "cannot reach remote"
      return 1 ;;
  esac
}

save_cache() {
  rm -rf "$CACHE"
  mkdir -p "$CACHE/internal" "$CACHE/v1"
  cp "$DATA/status/internal/state.json" "$CACHE/internal/state.json"
  cp "$DATA/status/v1/history.json" "$CACHE/v1/history.json"
}

DEC=$(mktemp)
for attempt in 1 2 3 4; do
  sync_data
  STATUS_ROOT="$DATA/status" STATUS_CACHE_DIR="$CACHE" STATUS_DECISION_FILE="$DEC" \
    node "$HERE/aggregate.mjs" "$TSV"
  decision=$(cat "$DEC")
  case $decision in
    commit*) ;;
    *) save_cache; echo "no commit (waiting for change or 15 min)"; exit 0 ;;
  esac
  git -C "$DATA" add -A
  if git -C "$DATA" diff --cached --quiet; then save_cache; echo "no changes"; exit 0; fi
  if [ "$BOOT" = 1 ]; then msg="chore(status): bootstrap data branch"; else msg="chore(status): update"; fi
  git -C "$DATA" commit -q -m "$msg"
  if git -C "$DATA" push -q origin "HEAD:refs/heads/$BRANCH" 2>/dev/null; then
    save_cache
    echo "published ($decision)"
    exit 0
  fi
  echo "push rejected (attempt $attempt)"
  sleep $((attempt * ${PUBLISH_BACKOFF:-3}))
done
echo "publish failed"
exit 1
