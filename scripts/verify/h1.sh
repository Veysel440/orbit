#!/usr/bin/env bash
# scripts/verify/h1.sh — H1 (süreç ve kapı turu) elle doğrulaması: bash scripts/verify/h1.sh
# API bölümü `pnpm dev` açıkken koşar (kapalıysa atlanır ve söylenir); orbit_dev'e SQL ile yazmaz (grup API'den
# oluşturulur, EXIT'te API'den silinir). Hook günlükleri hook'ları yükleyen bir Claude Code oturumundan sonra oluşur.
. "$(dirname "$0")/lib.sh"
ROOT=$(git rev-parse --show-toplevel)

echo "== BL-204: test görevleri turbo önbelleğinde değil"
dry=$(cd "$ROOT" && "$NODE" node_modules/turbo/bin/turbo run test test:int test:tools --dry=json 2>/dev/null)
check "unit test görevi sayısı ≥ 8" "$([ "$(js '.tasks[?task=test]|len' "$dry")" -ge 8 ] && echo yes)" yes
check "kök //#test:tools görevi var" "$(js '.tasks[taskId=//#test:tools].resolvedTaskDefinition.cache' "$dry")" false
check "pozitif kontrol: cache alanı okunuyor (false içeriyor)" \
  "$(js '.tasks[*].resolvedTaskDefinition.cache|has:false' "$dry")" true
check "hiçbir görevde cache: true yok" "$(js '.tasks[*].resolvedTaskDefinition.cache|has:true' "$dry")" false
check "test:int ORBIT_MEASURE'ı geçirir (BL-113)" \
  "$(js '.tasks[task=test:int].resolvedTaskDefinition.env|has:ORBIT_MEASURE' "$dry")" true

echo "== gate.sh"
check "full profil adımları" "$(bash "$ROOT/scripts/gate.sh" --list | tr '\n' ' ')" "typecheck lint format test int rls "
code_change=$(cd "$ROOT" && bash scripts/gate.sh --changed-paths | bash scripts/gate.sh --classify)
if [[ "$code_change" == kod:* ]]; then
  out=$(cd "$ROOT" && bash scripts/gate.sh --profile docs 2>&1); rc=$?
  check "docs profili kod içeren diff'i reddeder (exit 2)" "$rc" 2
  check_re "red gerekçesi aykırı yolu yazar" "$out" "yalnızca docs/\*\* ve \*\.md değil"
else
  echo "  (çalışma ağacında kod değişikliği yok — docs reddi vakası atlandı)"
fi

echo "== Hook günlükleri (.claude/logs, git dışı)"
log="$ROOT/.claude/logs/tool-timing.jsonl"
if [ -f "$log" ]; then
  check "tool-timing.jsonl satır sayısı > 0" "$([ -s "$log" ] && echo yes)" yes
  check "env ataması / bağlantı dizesi yok" "$(grep -cE '=|postgres://|redis://' "$log")" 0
  last=$(tail -1 "$log")
  check_re "son satır: ms tamsayı" "$(js .ms "$last")" '^[0-9]+$'
  check_re "son satır: araç adı" "$(js .tool "$last")" '^(Bash|PowerShell|Agent|Task)$'
  check_re "son satır: cmd0 tek güvenli kelime" "$(js .cmd0 "$last")" '^[A-Za-z0-9._?-]{1,40}$'
else
  echo "  tool-timing.jsonl henüz yok — Claude Code oturumunu yeniden başlatınca hook yüklenir"
fi
check "git check-ignore .claude/logs" "$(cd "$ROOT" && git check-ignore -q .claude/logs/x && echo yes)" yes
if [ -f "$ROOT/.claude/logs/notify.log" ]; then
  check_re "notify.log biçimi" "$(tail -1 "$ROOT/.claude/logs/notify.log")" '^[0-9T:.-]+Z (permission_prompt|idle_prompt)$'
fi

echo "== PG salt okuma + zaman aşımı"
check "PG rolü superuser değil" "$(PG "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")" f
check "PG oturumu salt okuma" "$(PG "SELECT current_setting('transaction_read_only')")" on
check "PG lock_timeout" "$(PG "SELECT current_setting('lock_timeout')")" 2s
check "PG statement_timeout (PGOPTIONS'ın son -c'si)" "$(PG "SELECT current_setting('statement_timeout')")" 10s
check_re "PG yazmayı reddeder" "$(PG "UPDATE tenants SET name = name WHERE false" 2>&1)" "read-only transaction"

echo "== API (lib.sh uçtan uca)"
req GET /health
if [ "$STATUS" = 000 ]; then
  echo "  API kapalı ($BASE) — pnpm dev açıkken yeniden koş"
else
  check "GET /health" "$STATUS" 200
  login alice@acme.test
  check "dev login → kullanıcı id uuid" "$(uuid_ok "$USER_ID")" yes
  req GET /me
  check "GET /me" "$STATUS" 200
  check "/me e-posta" "$(js .user.email)" alice@acme.test
  # PGA'nın RLS'i gerçekten uyguladığı (orbit_dev tek kiracılı olabilir → eşitlik tek başına ayırt etmez)
  check "PGA rolü RLS'i atlamaz" "$(PGA "$TENANT_ID" "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user")" f
  check "PGA salt okuma" "$(PGA "$TENANT_ID" "SELECT current_setting('transaction_read_only')")" on
  check "PGA yabancı tenant → 0 satır" "$(PGA 00000000-0000-7000-8000-000000000000 "SELECT count(*) FROM tenant_members")" 0
  members=$(PG "SELECT count(*) FROM tenant_members WHERE tenant_id = '$TENANT_ID'")
  check_re "pozitif kontrol: tenant'ta üye > 0" "$members" '^[1-9][0-9]*$'
  check "PGA (RLS altında) üye sayısı = PG (tenant süzgeçli)" "$(PGA "$TENANT_ID" "SELECT count(*) FROM tenant_members")" "$members"
  name="h1-verify-$(date +%s)"
  reqb POST /groups "{\"name\":\"$name\"}"
  check "POST /groups (CSRF başlığıyla)" "$STATUS" 201
  gid=$(js .id)
  check "grup id uuid" "$(uuid_ok "$gid")" yes && cleanup_req DELETE "/groups/$gid" 204
  req GET /groups
  check "listede alana göre bulma" "$(js ".items[name=$name].id")" "$gid"
  good_csrf="$CSRF"; CSRF=yanlis
  reqb POST /groups '{"name":"h1-csrf-x"}'
  CSRF="$good_csrf"
  check "yanlış CSRF → 403" "$STATUS" 403
fi
