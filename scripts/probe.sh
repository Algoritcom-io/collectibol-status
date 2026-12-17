#!/usr/bin/env bash
# Sondas HTTP. Uso: probe.sh <salida.tsv>
# Las URLs llegan SOLO por entorno (secrets). Salida TSV: id<TAB>estado<TAB>ms
# Estados: ok | degraded | down | unknown (URL no configurada)
# Privacidad: curl en silencio, stderr descartado, nunca se imprime URL, cuerpo ni errores de red.
set -u
OUT=${1:?usage: probe.sh <out.tsv>}
TIMEOUT=${PROBE_TIMEOUT:-10}
PAUSE=${PROBE_PAUSE:-2}
UA="status-probe/1.0"
: > "$OUT"

probe() {
  local id=$1 url=$2 kind=$3 n res code t ms state="down" sep args
  if [ -z "$url" ]; then
    echo "$id: unset"
    printf '%s\tunknown\t0\n' "$id" >> "$OUT"
    return
  fi
  if [ "$kind" = cdn ]; then
    sep='?'
    case $url in *\?*) sep='&' ;; esac
    url="${url}${sep}cb=${RANDOM}${RANDOM}"
  fi
  code=000; ms=0
  for n in 1 2 3; do
    args=(-s -o /dev/null -w '%{http_code} %{time_total}' --max-time "$TIMEOUT" -A "$UA")
    case $kind in
      cdn) args+=(-I) ;;
      web) args+=(-L --max-redirs 3) ;;
    esac
    res=$(curl "${args[@]}" --url "$url" 2>/dev/null) || true
    code=${res%% *}; t=${res##* }
    [ -n "$code" ] || code=000
    ms=$(awk -v t="${t:-0}" 'BEGIN{printf "%d", t*1000}')
    state=down
    case $kind in
      health)
        if [ "$code" = 200 ]; then state=ok; elif [ "$code" = 503 ]; then state=degraded; fi ;;
      *)
        case $code in 2??) state=ok ;; esac ;;
    esac
    [ "$state" = down ] || break
    [ "$n" -lt 3 ] && sleep "$PAUSE"
  done
  if [ "$state" = down ]; then ms=0; fi
  if [ "$code" = 000 ]; then echo "$id: FAIL"; else echo "$id: $code · $ms ms"; fi
  printf '%s\t%s\t%s\n' "$id" "$state" "$ms" >> "$OUT"
}

probe api      "${API_HEALTH_URL:-}" health &
probe realtime "${WS_HEALTH_URL:-}"  health &
probe cdn      "${CDN_PROBE_URL:-}"  cdn &
probe web      "${WEB_URL:-}"        web &
wait
