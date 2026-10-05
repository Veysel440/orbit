#!/usr/bin/env bash
# scripts/test/verify-lib.smoke.sh — scripts/verify/lib.sh duman testi (sunucusuz, DB'siz). Koşturan: verify-lib.test.mjs
# Her vaka lib.sh'i source eden küçük bir betiği alt süreçte koşar; çıktı + çıkış kodu denetlenir.
set -u
LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")/../verify" && pwd)/lib.sh"
work=$(mktemp -d "${TMPDIR:-/tmp}/verify-smoke.XXXXXX") || exit 2
trap 'case "$work" in "${TMPDIR:-/tmp}"/verify-smoke.??????) rm -rf "$work" ;; esac' EXIT
pass=0
fail=0

# vaka <ad> <beklenen çıkış> <çıktıda olması gereken regex|-> <betik gövdesi> [ortam atamaları…]
vaka() {
  local name="$1" want_rc="$2" want_out="$3" body="$4" out rc
  shift 4
  printf '. "%s"\n%s\n' "$LIB" "$body" > "$work/case.sh"
  out=$(env BASE=http://127.0.0.1:1 WORK="$work" "$@" bash "$work/case.sh" 2>&1)
  rc=$?
  if [ "$rc" != "$want_rc" ]; then
    echo "not ok $name — exit $rc (beklenen $want_rc)"; printf '%s\n' "$out" | sed 's/^/    /'; fail=$((fail + 1)); return
  fi
  if [ "$want_out" != - ] && ! printf '%s' "$out" | tr '\n' ' ' | grep -qE -- "$want_out"; then
    echo "not ok $name — çıktıda /$want_out/ yok"; printf '%s\n' "$out" | sed 's/^/    /'; fail=$((fail + 1)); return
  fi
  echo "ok $name"; pass=$((pass + 1))
}

# --- check / sayaç / çıkış kodu
vaka "check: hepsi geçer → 0" 0 "2 ✅ · 0 ❌" 'check a 1 1; check b x x'
vaka "check: biri kalır → 1, gerçek ve beklenen yazılır" 1 "❌ b — gerçek: x · beklenen: y" 'check a 1 1; check b x y'
vaka "check: özet N ✅ · M ❌" 1 "1 ✅ · 1 ❌" 'check a 1 1; check b x y'
vaka "check_re" 0 "1 ✅ · 0 ❌" 'check_re r "abc-123" "^abc-[0-9]+$"'

# --- trap EXIT: temizlik ters sırayla, hata ve erken çıkışta da
vaka "temizlik ters sıra" 0 "temizlik ✓ echo 2.*temizlik ✓ echo 1" 'cleanup "echo 1"; cleanup "echo 2"'
vaka "betik hatayla çıkınca temizlik + özet koşar, çıkış kodu korunur" 5 "temizlik ✓ true.*1 ✅" 'cleanup true; check a 1 1; exit 5'
vaka "başarısız temizlik → 1" 1 "temizlik HATALI" 'cleanup false; check a 1 1'
vaka "cleanup betikte ezilirse ❌" 1 "yeniden tanımlanmış" 'cleanup() { :; }; check a 1 1'
vaka "cleanup_req metakarakter çalıştırmaz" 0 "1 ✅ · 0 ❌" \
  'cleanup_req DELETE "/x/\$(touch $WORK/pwn1)\`touch $WORK/pwn2\`;touch $WORK/pwn3" 204
   check "kayıt kaçışlı" "${_verify_cleanups[0]}" "${_verify_cleanups[0]}"
   _verify_on_exit_test() { for c in "${_verify_cleanups[@]}"; do eval "$c" >/dev/null 2>&1; done; }
   _verify_on_exit_test; _verify_cleanups=()
   if [ -e "$WORK/pwn1" ] || [ -e "$WORK/pwn2" ] || [ -e "$WORK/pwn3" ]; then check "enjeksiyon" var yok; fi'
vaka "alt kabukta cleanup → durur (130), kayıt kaybolmaz" 130 "alt kabukta" 'x=$(cleanup "echo 1"); check sonra 1 1'
vaka "alt kabukta PGW → durur, docker'a gidilmez" 130 "alt kabukta" 'x=$(PGW "SELECT 1" "SELECT 1"); check sonra 1 1'

# --- korumalar
vaka "BASE uzak host → 2" 2 "reddedildi" 'check a 1 1' BASE=https://example.com
vaka "BASE localhost önekli uzak host → 2" 2 "reddedildi" 'check a 1 1' BASE=http://localhost.evil.test:4000
vaka "BASE kullanıcı@ ile uzak host → 2" 2 "reddedildi" 'check a 1 1' BASE=http://localhost@evil.test
vaka "BASE yol taşıyan → 2" 2 "reddedildi" 'check a 1 1' BASE=http://localhost:4000/x
vaka "DB orbit_dev değil → 2" 2 "orbit_dev" 'check a 1 1' VERIFY_DB=orbit_test
vaka "container başka → 2" 2 "yerel orbit-postgres" 'check a 1 1' VERIFY_PG_CONTAINER=prod-pg
vaka "DOCKER_HOST tanımlı → 2" 2 "yerel orbit-postgres" 'check a 1 1' DOCKER_HOST=tcp://10.0.0.5:2375
vaka "BASE 127.0.0.1:port/ kabul" 0 "1 ✅" 'check a 1 1' BASE=http://127.0.0.1:4000/

# --- PGW / PGA giriş denetimi (docker'a hiç gidilmez)
vaka "PGW temizliksiz → 2, durur" 2 "temizlik SQL'i ister" 'PGW "UPDATE x SET y = 1"; check sonra 1 1'
vaka "PGA tenant uuid değil → 2 döner" 0 "1 ✅" 'PGA "x; DROP" "SELECT 1" 2>/dev/null; check rc $? 2'

# --- uuid_ok
vaka "uuid_ok" 0 "3 ✅ · 0 ❌" 'check u1 "$(uuid_ok 0192e3a0-1b2c-7d3e-8f40-123456789abc)" yes
check u2 "$(uuid_ok 0192E3A0-1B2C-7D3E-8F40-123456789ABC)" no
check u3 "$(uuid_ok x)" no'

# --- js: alan, indeks, alana göre bulma, filtre sayısı, dizide içerme, eksik, hata (dil ayrıntısı: json.test.mjs)
J='{"items":[{"id":"a1","name":"dev","status":"active","user":{"email":"bob@acme.test"}},{"id":"a2","name":"ops","status":"invited","user":{"email":"erin@acme.test"}},{"id":"a3","name":"qa","status":"active","user":{"email":"carol@acme.test"}}],"error":{"code":"NOT_FOUND"},"n":0}'
vaka "js desenleri" 0 "11 ✅ · 0 ❌" "BODY='$J'
check alan \"\$(js .error.code)\" NOT_FOUND
check sıfır \"\$(js .n)\" 0
check indeks \"\$(js .items[1].id)\" a2
check bul \"\$(js .items[name=qa].id)\" a3
check 'bul (noktalı alan)' \"\$(js .items[user.email=erin@acme.test].status)\" invited
check 'filtre sayısı' \"\$(js '.items[?status=active]|len')\" 2
check 'içerme var' \"\$(js '.items[*].user.email|has:carol@acme.test')\" true
check 'içerme yok' \"\$(js '.items[*].id|has:a9')\" false
check 'eksik yolda içerme kanıt değil' \"\$(js '.memberIds|has:a1')\" '<yok>'
check eksik \"\$(js .items[name=yok].id)\" '<yok>'
check '2. argüman' \"\$(js .a '{\"a\":\"b\"}')\" b"
vaka "js bozuk ifade → hata kodu" 0 "1 ✅" "BODY='{}'; js '.a[' >/dev/null 2>&1; check rc \$? 2"

# --- curl: sunucu yokken STATUS 000; proxy / .curlrc yalıtımı (argümanları yazan sahte curl)
vaka "req sunucusuz → 000" 0 "1 ✅" 'req GET /health; check durum "$STATUS" 000'
mkdir -p "$work/bin"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@" > "$WORK/curl.args"\nprintf 200\n' > "$work/bin/curl"
chmod +x "$work/bin/curl"
vaka "curl -q ilk argüman, --noproxy '*'" 0 "2 ✅ · 0 ❌" \
  'req GET /health; check "ilk argüman" "$(head -1 "$WORK/curl.args")" -q
   check "noproxy" "$(grep -A1 -x -- --noproxy "$WORK/curl.args" | tail -1)" "*"' \
  PATH="$work/bin:$PATH"

# --- login: sunucu yanıtındaki id'ler uuid değilse oturum açılmaz (SQL'e girmesinler — sahte curl -o dosyasına yazar)
printf '%s\n' '#!/usr/bin/env bash' \
  'out=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done' \
  "printf '%s' '{\"userId\":\"x'\\'';COMMIT\",\"tenantId\":\"0192e3a0-1b2c-7d3e-8f40-123456789abc\",\"csrfToken\":\"t\"}' > \"\$out\"" \
  'printf 200' > "$work/bin/curl"
vaka "login: uuid olmayan userId → 1, kimlikler boş" 0 "2 ✅ · 0 ❌" \
  'login alice@acme.test 2>/dev/null; check rc $? 1; check boş "$USER_ID$TENANT_ID$CSRF" ""' \
  PATH="$work/bin:$PATH"

echo "# pass $pass"
echo "# fail $fail"
[ "$fail" = 0 ]
