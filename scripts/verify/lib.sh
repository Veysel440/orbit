#!/usr/bin/env bash
# scripts/verify/lib.sh — tur elle doğrulama betiklerinin ortak kütüphanesi (scripts/verify/<tur>.sh).
#
#   #!/usr/bin/env bash
#   . "$(dirname "$0")/lib.sh"
#   login alice@acme.test
#   req GET /me;                          check "GET /me 200" "$STATUS" 200
#   check "e-posta" "$(js .user.email)" alice@acme.test
#   reqb POST /groups '{"name":"h1-x"}';  gid=$(js .id)
#   check "grup id" "$(uuid_ok "$gid")" yes && cleanup_req DELETE "/groups/$gid" 204
#   check "üye sayısı" "$(PG "SELECT count(*) FROM tenant_members WHERE tenant_id = '$TENANT_ID'")" 7
#
# Yardımcılar (AYRILMIŞ adlar — betikte aynı adla fonksiyon tanımlama: req reqb js uuid_ok login as PG PGA PGW
# check check_re cleanup cleanup_req):
#   req METHOD YOL [curl arg…]          gövdesiz istek → $STATUS, $BODY (çerez + x-csrf-token otomatik)
#   reqb METHOD YOL JSON [curl arg…]    gövdeli istek (gövde UTF-8 dosyadan, --data-binary — Windows kod sayfası sorunu yok)
#   js '<ifade>' [json]                 $BODY'den (ya da 2. argümandan) eval'siz yol çıkarma — sözdizimi: json.mjs başlığı
#   uuid_ok <değer>                     yes | no
#   login <e-posta> [tenant=acme]       POST /auth/dev/login; oturumu etkin yapar ($USER_ID, $TENANT_ID, $CSRF)
#   as <e-posta>                        önce login olmuş oturuma geç
#   PG "<sql>"                          orbit_dev, orbit_migrator (RLS'siz "gerçek durum"), SALT OKUMA — kaza koruması:
#                                       oturum ayarı, güvenlik sınırı değil (SQL betik yazarının)
#   PGA <tenant-uuid> "<sql>"           orbit_dev, orbit_app + app.tenant_id (kullanıcının RLS altında gördüğü), salt okuma
#   PGW "<sql>" "<temizlik sql>"        yazma (orbit_migrator): temizlik ZORUNLU ve önce kaydedilir; ikisi de ekrana
#                                       yazılır. Cache'li tablolara (authz) PGW ile yazma — gen token artmaz; durumu API'den kur
#   check "<açıklama>" "<gerçek>" "<beklenen>"    ✅ / ❌ + gerçek değer
#   check_re "<açıklama>" "<gerçek>" "<regex>"
#   cleanup "<komut>"                   EXIT'te ters sırayla koşar (hata/ctrl-c dahil); başarı = komutun çıkış kodu.
#                                       Komut eval edilir → içine yalnızca betik yazarının metni girer; API'den gelen
#                                       değerle temizlik için cleanup_req kullan
#   cleanup_req METHOD YOL <durum>      güvenli API temizliği (argümanlar %q ile kaçar): req METHOD YOL && STATUS = durum
# cleanup / cleanup_req / PGW alt kabukta (`$(…)`) çağrılamaz — kayıt kaybolurdu → betik durur.
# Sır basma: check gerçek değeri yazar — token/çerez taşıyan gövdeyi check'e verme, alanı js ile çıkar.
# SQL'e API değeri: PG/PGA/PGW metnine yanıttan gelen değeri koymadan önce `uuid_ok` ile doğrula ($USER_ID/$TENANT_ID
# login'de doğrulanır). Yalnızca betik olarak koşar (etkileşimli kabuğa source edilmez — trap'ler kabuğu kapatırdı).
# Sonda "N ✅ · M ❌"; çıkış kodu: ❌ ya da başarısız temizlik varsa 1, korumalar 2.
# Korumalar: BASE yalnızca http://localhost|127.0.0.1[:port]; DB yalnızca orbit_dev; container yalnızca yerel
# orbit-postgres (DOCKER_HOST tanımsız); curl proxy ve .curlrc'den yalıtılır (-q --noproxy '*').
# PG zaman aşımları: lock_timeout 2 s, statement_timeout 10 s (kilitte bekleyen betik asılmaz).
set -u

if [[ $- == *i* ]]; then
  echo "verify: lib.sh etkileşimli kabuğa source edilmez — bir betikten kullan (bash scripts/verify/<tur>.sh)" >&2
  return 2
fi

VERIFY_LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
BASE="${BASE:-http://localhost:4000}"
VERIFY_DB="${VERIFY_DB:-orbit_dev}"
VERIFY_PG_CONTAINER="${VERIFY_PG_CONTAINER:-orbit-postgres}"

if ! [[ "$BASE" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]{1,5})?/?$ ]]; then
  echo "verify: BASE yalnızca http://localhost ya da http://127.0.0.1 olabilir (verilen: $BASE) — çalışma reddedildi" >&2
  exit 2
fi
BASE="${BASE%/}"
if [ "$VERIFY_DB" != orbit_dev ]; then
  echo "verify: DB yalnızca orbit_dev olabilir (verilen: $VERIFY_DB) — çalışma reddedildi" >&2
  exit 2
fi
if [ "$VERIFY_PG_CONTAINER" != orbit-postgres ] || [ -n "${DOCKER_HOST:-}" ]; then
  echo "verify: yalnızca yerel orbit-postgres (container: $VERIFY_PG_CONTAINER, DOCKER_HOST: ${DOCKER_HOST:-—}) — çalışma reddedildi" >&2
  exit 2
fi

if command -v node.exe >/dev/null 2>&1; then NODE=node.exe; else NODE=node; fi
VERIFY_TMP=$(mktemp -d "${TMPDIR:-/tmp}/orbit-verify.XXXXXX") || { echo "verify: mktemp başarısız" >&2; exit 2; }

_verify_pass=0
_verify_fail=0
_verify_cleanups=()
declare -A _verify_csrf=() _verify_user=() _verify_tenant=()
STATUS=""
BODY=""
CSRF=""
USER_ID=""
TENANT_ID=""
_verify_jar="$VERIFY_TMP/anon.cookies"

_verify_no_subshell() {
  if [ "${BASH_SUBSHELL:-0}" -ne 0 ]; then
    echo "verify: $1 alt kabukta (\$(…)) çağrılamaz — temizlik kaydı kaybolurdu; çalışma durduruldu" >&2
    kill -s TERM "$$"
    exit 2
  fi
}

cleanup() {
  _verify_no_subshell cleanup
  _verify_cleanups+=("$1")
}

cleanup_req() {
  _verify_no_subshell cleanup_req
  local quoted
  printf -v quoted 'req %q %q && [ "$STATUS" = %q ]' "$1" "$2" "$3"
  _verify_cleanups+=("$quoted")
}

_verify_cleanup_def=$(declare -f cleanup)

_verify_on_exit() {
  local rc=$? i cmd cleanup_failed=0
  set +e
  if [ "$(declare -f cleanup)" != "$_verify_cleanup_def" ]; then
    echo "❌ lib.sh: 'cleanup' betikte yeniden tanımlanmış — kayıtlı temizlikler güvenilmez (ayrılmış adlar: lib.sh başlığı)"
    _verify_fail=$((_verify_fail + 1))
  fi
  for ((i = ${#_verify_cleanups[@]} - 1; i >= 0; i--)); do
    cmd="${_verify_cleanups[$i]}"
    if eval "$cmd" >/dev/null 2>&1; then echo "  temizlik ✓ $cmd"; else echo "  temizlik ✗ $cmd"; cleanup_failed=1; fi
  done
  case "$VERIFY_TMP" in "${TMPDIR:-/tmp}"/orbit-verify.??????) rm -rf "$VERIFY_TMP" ;; esac
  echo
  echo "$_verify_pass ✅ · $_verify_fail ❌$([ "$cleanup_failed" = 1 ] && echo ' · temizlik HATALI')"
  if [ "$rc" -ne 0 ]; then exit "$rc"; fi
  if [ "$_verify_fail" -gt 0 ] || [ "$cleanup_failed" = 1 ]; then exit 1; fi
  exit 0
}
trap _verify_on_exit EXIT
trap 'exit 130' INT TERM

check() {
  local desc="$1" actual="$2" expected="$3"
  if [ "$actual" = "$expected" ]; then
    _verify_pass=$((_verify_pass + 1)); echo "✅ $desc — $actual"
  else
    _verify_fail=$((_verify_fail + 1)); echo "❌ $desc — gerçek: $actual · beklenen: $expected"
    return 1
  fi
}

check_re() {
  local desc="$1" actual="$2" re="$3"
  if [[ "$actual" =~ $re ]]; then
    _verify_pass=$((_verify_pass + 1)); echo "✅ $desc — $actual"
  else
    _verify_fail=$((_verify_fail + 1)); echo "❌ $desc — gerçek: $actual · beklenen /$re/"
    return 1
  fi
}

uuid_ok() {
  if [[ "${1:-}" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then echo yes; else echo no; fi
}

js() {
  local expr="$1" src="${2-$BODY}"
  printf '%s' "$src" | "$NODE" "$VERIFY_LIB_DIR/json.mjs" "$expr"
}

_verify_curl() { # METHOD YOL [curl arg…] → $STATUS, $BODY
  local method="$1" path="$2"
  shift 2
  local -a hdr=()
  [ -n "$CSRF" ] && hdr=(-H "x-csrf-token: $CSRF")
  # -q ilk argüman: ~/.curlrc okunmaz; --noproxy '*': http_proxy/ALL_PROXY yok sayılır (çerez/CSRF başka hosta gitmez)
  STATUS=$(curl -q --noproxy '*' -sS -o "$VERIFY_TMP/body" -w '%{http_code}' -X "$method" \
    -b "$_verify_jar" -c "$_verify_jar" "${hdr[@]}" "$@" "$BASE$path") || STATUS="000"
  BODY=""
  [ -f "$VERIFY_TMP/body" ] && BODY=$(<"$VERIFY_TMP/body")
  rm -f "$VERIFY_TMP/body"
}

req() { _verify_curl "$1" "$2" "${@:3}"; }

reqb() {
  local method="$1" path="$2" json="$3"
  printf '%s' "$json" > "$VERIFY_TMP/req.json"
  _verify_curl "$method" "$path" -H 'content-type: application/json' --data-binary "@$VERIFY_TMP/req.json" "${@:4}"
}

_verify_key() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }

login() {
  local email="$1" tenant="${2:-acme}" key
  if ! [[ "$email" =~ ^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$ && "$tenant" =~ ^[a-z0-9-]+$ ]]; then
    echo "verify: login e-posta/tenant biçimi geçersiz: $email / $tenant" >&2
    return 1
  fi
  key=$(_verify_key "$email")
  _verify_jar="$VERIFY_TMP/$key.cookies"
  CSRF=""
  reqb POST /auth/dev/login "{\"tenant\":\"$tenant\",\"email\":\"$email\"}"
  if [ "$STATUS" != 200 ]; then
    echo "verify: login $email başarısız ($STATUS)" >&2
    return 1
  fi
  CSRF=$(js .csrfToken)
  USER_ID=$(js .userId)
  TENANT_ID=$(js .tenantId)
  # yanıttaki id'ler SQL'e (PG/PGA) girer → uuid değilse oturum açılmaz
  if [ "$(uuid_ok "$USER_ID")" != yes ] || [ "$(uuid_ok "$TENANT_ID")" != yes ]; then
    echo "verify: login yanıtı beklenmeyen biçimde (userId/tenantId uuid değil)" >&2
    CSRF=""; USER_ID=""; TENANT_ID=""
    return 1
  fi
  _verify_csrf[$key]="$CSRF"; _verify_user[$key]="$USER_ID"; _verify_tenant[$key]="$TENANT_ID"
}

as() {
  local key
  key=$(_verify_key "$1")
  [ -n "${_verify_csrf[$key]:-}" ] || { echo "verify: $1 için oturum yok (önce login)" >&2; return 1; }
  _verify_jar="$VERIFY_TMP/$key.cookies"
  CSRF="${_verify_csrf[$key]}"; USER_ID="${_verify_user[$key]}"; TENANT_ID="${_verify_tenant[$key]}"
}

_verify_psql() { # <rol> <read_only on|off> <sql>
  docker exec -e "PGOPTIONS=-c default_transaction_read_only=$2 -c lock_timeout=2s -c statement_timeout=10s" \
    "$VERIFY_PG_CONTAINER" psql -U "$1" -d "$VERIFY_DB" -AtX -q -v ON_ERROR_STOP=1 -c "$3"
}

PG() { _verify_psql orbit_migrator on "$1"; }

PGA() {
  if [ "$(uuid_ok "${1:-}")" != yes ]; then
    echo "verify: PGA tenant uuid ister: PGA <tenant-uuid> \"<sql>\"" >&2
    return 2
  fi
  _verify_psql orbit_app on "SET app.tenant_id = '$1'; $2"
}

PGW() {
  _verify_no_subshell PGW
  local sql="${1:-}" undo="${2:-}"
  if [ -z "$sql" ] || [ -z "$undo" ]; then
    echo "verify: PGW yazma SQL'i ve temizlik SQL'i ister: PGW \"<sql>\" \"<temizlik sql>\" — çalışma durduruldu" >&2
    exit 2
  fi
  echo "  PGW yazma ($VERIFY_DB): $sql"
  echo "  PGW temizlik (kayıtlı): $undo"
  local quoted
  printf -v quoted '_verify_psql orbit_migrator off %q' "$undo"
  _verify_cleanups+=("$quoted")
  _verify_psql orbit_migrator off "$sql"
}
