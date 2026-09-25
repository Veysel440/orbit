#!/usr/bin/env bash
# A3 ölçümü — tek komut. Kullanım: bash tools/measure/a3/run.sh [etiket]   (ör. once | sonra; varsayılan once)
# Ön koşul: docker compose -f infra/docker-compose.yml up -d (orbit-postgres + orbit-redis), repo kökünde .env.
# Çıktı: $A3_OUT (varsayılan tools/measure/a3/results/, git'te izlenmez) altında
#   results-<etiket>-<zaman>.json, stdout-<etiket>.json, log-<etiket>.txt; sonunda tablo stdout'a basılır.
set -euo pipefail

# Git Bash'te `pwd -W` Windows yolu verir (C:/...) — node.exe'ye POSIX yolu (/c/...) geçmesin.
abs() { (cd "$1" && { pwd -W 2>/dev/null || pwd; }); }

HERE="$(abs "$(dirname "$0")")"
REPO="${A3_REPO:-$(abs "$HERE/../../..")}"
export A3_REPO="$REPO"
export A3_LABEL="${1:-${A3_LABEL:-once}}"
mkdir -p "${A3_OUT:-$HERE/results}"
A3_OUT="$(abs "${A3_OUT:-$HERE/results}")"
export A3_OUT

cd "$REPO/apps/api"
./node_modules/.bin/tsx "$HERE/measure.mts" > "$A3_OUT/stdout-$A3_LABEL.json" \
  2> >(tee "$A3_OUT/log-$A3_LABEL.txt" >&2)
node "$HERE/table.mjs" "$A3_LABEL"
