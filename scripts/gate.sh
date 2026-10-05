#!/usr/bin/env bash
# scripts/gate.sh — tek komutla kapı (ana ajan, commit-crafter ve kullanıcı aynı betiği kullanır).
#
#   bash scripts/gate.sh                 # full: typecheck · lint · format:check · test (önbelleksiz + araç testleri) · test:int · db:check-rls
#   bash scripts/gate.sh --profile docs  # yalnızca diff (çalışma ağacı + stage + izlenmeyen, rename'in iki yolu) tamamen
#                                        # docs/** ve *.md ise: typecheck · lint · format:check · test
#   bash scripts/gate.sh --list          # profilin adımlarını yazar, koşmaz
#
# Ön kontroller: 4000 dinleniyorsa "pnpm dev açık" uyarısı (süreler yanıltıcı); aynı yolda stage ≠ çalışma ağacıysa
# uyarı (kapı çalışma ağacını sınar, commit index'i alır); orbit_dev'de bekleyen migration varsa DUR ("elle doğrulamadan
# önce pnpm db:migrate"). Worktree'de (git-dir ≠ common-dir) orbit_dev denetimleri (bekleyen migration, db:check-rls)
# ATLANDI — gerekçe özette. test:int adımı KAPILAR ARASINDA kilitli (`<common-dir>/orbit-gate-int.lock`): worktree ve ana
# ağaçtaki iki kapı aynı `orbit_test_*` DB'lerini drop/create etmesin diye seri koşar. Kapı DIŞINDAN koşulan
# `pnpm test:int` / `pnpm --filter … test:int` kilidi tanımaz (BG-89) → worktree'de int yalnızca bu betikle koşulur.
# İlk kırmızı adımda durur; kalanlar "atlandı".
# Adım günlükleri: .claude/logs/gate/<zaman>/<adım>.log (git dışı; son 20 koşu tutulur).
# Çıkış: 0 yeşil · 1 kırmızı adım · 2 kullanım / ön koşul (profil reddi, .env yok, migrate status okunamadı, kilit
# zaman aşımı) · 3 orbit_dev'de bekleyen migration.
# Test kancaları (scripts/test/gate.test.mjs): --classify (stdin yol listesi → docs | kod: <yol> | boş),
# --pending-from-status (stdin `pnpm db:migrate status` çıktısı → bekleyen sayısı | ?), --count-tests (stdin adım
# günlüğü → "N test · M skip"), --changed-paths (docs profilinin gördüğü yol listesi), --lock-probe ($GATE_LOCK_DIR).
# Yalnızca Git Bash'ten koşar (kilit MSYS pid'i kullanır; WSL / başka MSYS kurulumuyla karıştırma).
set -u

profile=full
list=0
hook=""
while [ $# -gt 0 ]; do
  case "$1" in
    --profile)
      [ $# -ge 2 ] || { echo "gate: --profile değer ister (full | docs)" >&2; exit 2; }
      profile="$2"; shift 2 ;;
    --profile=*) profile="${1#--profile=}"; shift ;;
    --list) list=1; shift ;;
    --classify|--pending-from-status|--count-tests|--changed-paths|--lock-probe) hook="$1"; shift ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "gate: bilinmeyen argüman: $1" >&2; exit 2 ;;
  esac
done

# docs profili yalnızca docs/** ve *.md değişikliklerine izin verir; ilk aykırı yolu yazar
classify_paths() {
  local p first="" n=0
  while IFS= read -r p; do
    [ -z "$p" ] && continue
    n=$((n + 1))
    case "$p" in
      docs/*|*.md) ;;
      *) [ -z "$first" ] && first="$p" ;;
    esac
  done
  if [ "$n" = 0 ]; then echo "boş"; elif [ -n "$first" ]; then echo "kod: $first"; else echo "docs"; fi
}

# `pnpm db:migrate status` çıktısı (`[db] N applied, M pending`, packages/db/src/cli/migrate-core.ts renderStatus) → M
pending_from_status() {
  local m
  m=$(sed -nE 's/^(\[db\] )?[0-9]+ applied, ([0-9]+) pending\r?$/\2/p' | tail -1)
  echo "${m:-?}"
}

# değişen yollar: çalışma ağacı + stage (HEAD'e göre) + izlenmeyen; --no-renames → rename'in eski yolu da listede
changed_paths() {
  { git diff --name-only --no-renames HEAD
    git diff --name-only --no-renames --cached HEAD
    git ls-files --others --exclude-standard; } | sort -u
}

# test sayıları (stdin adım günlüğü): vitest "Tests  N passed [| M skipped]" + node --test TAP "# pass N"
count_tests() {
  # turbo satır öneki (`@orbit/db:test: `, `//:test:tools: `) ve ANSI renkleri sıyrılır
  sed -E 's/\x1b\[[0-9;]*m//g; s/^[^ ]+:[a-z:]+: //' | awk '
    /^ *Tests +[0-9]+ passed/ {
      for (i = 1; i <= NF; i++) { if ($i == "passed") n += $(i - 1); if ($i == "skipped") s += $(i - 1) }
    }
    /^# pass [0-9]+/ { n += $3 }
    END { if (n) printf "%d test%s", n, (s ? " · " s " skip" : "") }'
}

# test:int kilidi (yalnızca Git Bash — `kill -0` MSYS pid alanında geçerli). Ölü sahipli (pid yanıt vermiyor) ya da 60 s'den
# eski pid'siz kilit devralınır; devralma `<kilit>.reap` mutex'iyle ve pid YENİDEN okunarak yapılır (iki bekleyen kapı
# aynı ölü pid'i görse de yalnızca biri siler, taze kilit silinmez). En çok 15 dk beklenir.
lock_init() { lock="$1"; lock_wait_max="${2:-900}"; }
mtime_age() { local m; m=$(stat -c %Y "$1" 2>/dev/null) || { echo 0; return; }; echo $(( $(date +%s) - m )); }
# Kilit biçiminde mi: dizinde yalnızca `pid` / `where` var (başka bir dizin asla silinmez).
lock_shaped() {
  local entry
  while IFS= read -r entry; do
    case "$entry" in pid|where) ;; *) return 1 ;; esac
  done < <(ls -A "$lock" 2>/dev/null) # -A: gizli adlar (`..x` dahil)
  return 0
}
lock_reap() { # $1 = gözlenen sahip ("" = pid'siz)
  if ! mkdir "$lock.reap" 2>/dev/null; then
    [ "$(mtime_age "$lock.reap")" -gt 60 ] && rmdir "$lock.reap" 2>/dev/null
    return
  fi
  # mutex içinde yeniden doğrula: aynı sahip; pid'sizse hâlâ 60 s'den eski (taze kilidin pid yazılmadan önceki anı değil)
  if [ "$(cat "$lock/pid" 2>/dev/null)" = "$1" ] && { [ -n "$1" ] || [ "$(mtime_age "$lock")" -gt 60 ]; } &&
    lock_shaped; then
    rm -rf -- "$lock"
  fi
  rmdir "$lock.reap"
}
lock_acquire() {
  local waited=0 owner
  until mkdir "$lock" 2>/dev/null; do
    owner=$(cat "$lock/pid" 2>/dev/null)
    if { [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; } || { [ -z "$owner" ] && [ "$(mtime_age "$lock")" -gt 60 ]; }; then
      lock_reap "$owner"; sleep 1; waited=$((waited + 1))
    else
      [ "$waited" = 0 ] && echo "  test:int kilidi başka bir kapıda (pid ${owner:-?}, $(cat "$lock/where" 2>/dev/null)) — bekleniyor"
      sleep 2; waited=$((waited + 2))
    fi
    if [ "$waited" -ge "$lock_wait_max" ]; then
      echo "gate: test:int kilidi $((lock_wait_max / 60)) dk'da alınamadı — sahip yoksa elle: rm -rf \"$lock\"" >&2
      exit 2
    fi
  done
  echo $$ > "$lock/pid"; echo "$top" > "$lock/where"
}
lock_release() { [ -n "${lock:-}" ] && [ "$(cat "$lock/pid" 2>/dev/null)" = "$$" ] && rm -rf -- "$lock"; }

case "$hook" in
  --classify) classify_paths; exit 0 ;;
  --pending-from-status) pending_from_status; exit 0 ;;
  --count-tests) count_tests; echo; exit 0 ;;
  --changed-paths) cd "$(git rev-parse --show-toplevel)" && changed_paths; exit 0 ;;
  --lock-probe) # test kancası: $GATE_LOCK_DIR'de kilidi al → "alındı" → bırak; yalnızca test dizini biçimi
    case "${GATE_LOCK_DIR:-}" in
      */gate-lock-*/*.lock) ;;
      *) echo "gate: --lock-probe yalnızca …/gate-lock-*/<ad>.lock (verilen: ${GATE_LOCK_DIR:-—})" >&2; exit 2 ;;
    esac
    wait_max="${GATE_LOCK_WAIT_MAX:-900}"
    [[ "$wait_max" =~ ^[0-9]+$ ]] || { echo "gate: GATE_LOCK_WAIT_MAX sayı olmalı" >&2; exit 2; }
    top=$(pwd); lock_init "$GATE_LOCK_DIR" "$wait_max"; lock_acquire; echo alındı; lock_release; exit 0 ;;
esac

case "$profile" in
  full) steps=(typecheck lint format test int rls) ;;
  docs) steps=(typecheck lint format test) ;;
  *) echo "gate: bilinmeyen profil: $profile (full | docs)" >&2; exit 2 ;;
esac
if [ "$list" = 1 ]; then printf '%s\n' "${steps[@]}"; exit 0; fi

top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "gate: git deposu değil" >&2; exit 2; }
cd "$top" || exit 2

if [ "$profile" = docs ]; then
  verdict=$(changed_paths | classify_paths)
  case "$verdict" in
    docs) ;;
    boş) echo "gate: --profile docs reddedildi — değişiklik yok" >&2; exit 2 ;;
    *) echo "gate: --profile docs reddedildi — diff yalnızca docs/** ve *.md değil (${verdict#kod: }); tam kapı: bash scripts/gate.sh" >&2; exit 2 ;;
  esac
fi

now_ms() { date +%s%3N; }
fmt_s() { awk -v ms="$1" 'BEGIN { printf "%.1fs", ms / 1000 }'; }

git_dir=$(git rev-parse --path-format=absolute --git-dir)
common_dir=$(git rev-parse --path-format=absolute --git-common-dir)
worktree=0
[ "$git_dir" != "$common_dir" ] && worktree=1

declare -A cmd=(
  [typecheck]="pnpm typecheck"
  [lint]="pnpm lint"
  [format]="pnpm format:check"
  [test]="pnpm test"          # turbo test + //#test:tools, önbelleksiz (BL-204)
  [int]="pnpm test:int"
  [rls]="pnpm db:check-rls"
)
declare -A status note dur
for s in "${steps[@]}"; do status[$s]="—"; note[$s]=""; dur[$s]=""; done
skip_dev_reason=""
if [ "$worktree" = 1 ]; then
  skip_dev_reason="worktree: orbit_dev denetimleri (bekleyen migration, db:check-rls) ana ağaçta koşar"
  [ "$profile" = full ] && { status[rls]="ATLANDI"; note[rls]="$skip_dev_reason"; }
fi

echo "Kapı · profil: $profile · HEAD $(git rev-parse --short HEAD) · $(date -u +%FT%TZ)$([ "$worktree" = 1 ] && echo ' · worktree')"
if (exec 3<>/dev/tcp/127.0.0.1/4000) 2>/dev/null; then
  echo "UYARI: 4000 dinleniyor — pnpm dev açık, süreler yanıltıcı (ölçüm/rapor için kapat)"
fi
split=$(comm -12 <(git diff --name-only --no-renames | sort) <(git diff --cached --name-only --no-renames | sort) | head -1)
if [ -n "$split" ]; then
  echo "UYARI: stage ile çalışma ağacı aynı yolda farklı ($split) — kapı çalışma ağacını sınar, commit index'i alır"
fi

# worktree'de .env kopyalanmaz: ana ağacın .env'inden YALNIZCA test:int anahtarları (turbo.json test:int.env) okunur,
# dışa verilir, basılmaz; kabukta source edilmez (dosya içeriği kod olarak çalışmaz)
if [ "$profile" = full ] && [ "$worktree" = 1 ] && [ ! -f "$top/.env" ] && [ -z "${DATABASE_URL:-}" ]; then
  main_env="$(dirname "$common_dir")/.env"
  if [ -f "$main_env" ]; then
    while IFS='=' read -r key value || [ -n "$key" ]; do # yeni satırsız son satır da okunur
      key="${key#export }"; key="${key//[[:space:]]/}"
      case "$key" in
        DATABASE_URL|DATABASE_URL_MIGRATOR|REDIS_URL)
          value="${value%$'\r'}"; value="${value#[\"\']}"; value="${value%[\"\']}"
          export "$key=$value" ;;
      esac
    done < "$main_env"
    echo "  worktree: test:int ortamı ana ağacın .env'inden (yalnızca DATABASE_URL, DATABASE_URL_MIGRATOR, REDIS_URL)"
    for k in DATABASE_URL DATABASE_URL_MIGRATOR REDIS_URL; do
      [ -n "${!k:-}" ] || echo "  UYARI: worktree: $k ana .env'den okunamadı"
    done
  fi
fi
if [ "$profile" = full ] && [ ! -f "$top/.env" ] && [ -z "${DATABASE_URL:-}" ]; then
  echo "gate: .env yok ve DATABASE_URL tanımlı değil — test:int koşamaz" >&2
  exit 2
fi

logroot="$top/.claude/logs/gate"
logdir="$logroot/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$logdir"
# eski koşu günlüklerini buda (son 20) — `find -type d` symlink izlemez; symlink'e ayrıca dokunulmaz
find "$logroot" -mindepth 1 -maxdepth 1 -type d -name '2*' -print 2>/dev/null | sort | head -n -20 |
  while IFS= read -r old; do
    case "$old" in "$logroot"/2*) [ -L "$old" ] || rm -rf -- "$old" ;; esac
  done

if [ "$profile" = full ] && [ "$worktree" = 0 ]; then
  if ! pnpm -s db:migrate status > "$logdir/migrate-status.log" 2>&1; then
    echo "gate: pnpm db:migrate status başarısız — Docker kapalı ya da uygulanmış migration değişmiş (checksum farkı:" \
      "packages/db/migrations/README.md 'Checksum' — düzenlemeyi geri al, gerekirse down → düzenle → up). $logdir/migrate-status.log" >&2
    tail -5 "$logdir/migrate-status.log" >&2
    exit 2
  fi
  pending=$(pending_from_status < "$logdir/migrate-status.log")
  if [ "$pending" = "?" ]; then
    echo "gate: migrate status çıktısı çözümlenemedi (renderStatus biçimi değişti mi?) — $logdir/migrate-status.log" >&2
    exit 2
  fi
  if [ "$pending" != 0 ]; then
    echo "DUR: orbit_dev'de $pending bekleyen migration — elle doğrulamadan önce pnpm db:migrate" >&2
    sed -nE 's/^(\[db\] )?pending  /  bekleyen: /p' "$logdir/migrate-status.log" >&2
    exit 3
  fi
fi

lock_init "$common_dir/orbit-gate-int.lock"
trap lock_release EXIT

red=""
t_all=$(now_ms)
for s in "${steps[@]}"; do
  [ "${status[$s]}" = "ATLANDI" ] && continue
  if [ -n "$red" ]; then status[$s]="atlandı"; note[$s]="önceki adım kırmızı"; continue; fi
  printf '→ %-10s %s\n' "$s" "${cmd[$s]}"
  [ "$s" = int ] && lock_acquire
  t0=$(now_ms)
  ${cmd[$s]} > "$logdir/$s.log" 2>&1
  rc=$?
  [ "$s" = int ] && lock_release
  dur[$s]=$(fmt_s $(( $(now_ms) - t0 )))
  if [ "$rc" = 0 ]; then
    status[$s]="✓"
    case "$s" in test|int) note[$s]=$(count_tests < "$logdir/$s.log") ;; esac
  else
    status[$s]="✗"; note[$s]="exit $rc — $logdir/$s.log"; red="$s"
    echo "---- $s (son 30 satır) ----"; tail -30 "$logdir/$s.log"; echo "----"
  fi
done
total=$(fmt_s $(( $(now_ms) - t_all )))

echo
echo "Kapı özeti (profil: $profile)"
printf '  %-10s %-8s %-8s %s\n' adım durum süre not
for s in "${steps[@]}"; do printf '  %-10s %-8s %-8s %s\n' "$s" "${status[$s]}" "${dur[$s]:--}" "${note[$s]}"; done
if [ "$profile" = docs ]; then echo "  (docs profili: test:int ve db:check-rls ATLANDI — diff yalnızca docs/** ve *.md)"; fi
if [ -n "$skip_dev_reason" ]; then echo "  (bekleyen migration denetimi ATLANDI — $skip_dev_reason)"; fi
if [ -n "$red" ]; then echo "Toplam $total · sonuç: KIRMIZI ($red)"; exit 1; fi
echo "Toplam $total · sonuç: YEŞİL"
