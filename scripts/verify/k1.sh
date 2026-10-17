#!/usr/bin/env bash
# scripts/verify/k1.sh — K1 (hook sertleştirme) elle doğrulaması: bash scripts/verify/k1.sh
# Hook'lar gerçek JSON girdileriyle alt süreçte koşar (k1-hooks.mjs); hiçbir şey yazılmaz, DB'ye/Redis'e dokunulmaz.
# Ek olarak settings.json bağları ve SessionStart çıktısı denetlenir. API gerekmez.
. "$(dirname "$0")/lib.sh"
ROOT=$(git rev-parse --show-toplevel)

echo "== Hook kararları (K1-RED engel · izinli komşular · db · dosya · nudge)"
while IFS=$'\t' read -r desc actual expected; do
  check "$desc" "$actual" "$expected"
done < <("$NODE" "$ROOT/scripts/verify/k1-hooks.mjs")

echo "== settings.json bağları (ada göre; mutlak yol, kapılarda || exit 2, M5 alt dizin sondası)"
while IFS=$'\t' read -r desc actual expected; do
  check "$desc" "$actual" "$expected"
done < <("$NODE" "$ROOT/scripts/verify/k1-hooks.mjs" --bindings)

echo "== SessionStart"
start=$(printf '{"hook_event_name":"SessionStart","source":"startup"}' | "$NODE" "$ROOT/.claude/hooks/session-start.mjs")
check_re "oturum başı bağlamı" "${start%%$'\n'*}" '^\[orbit\] oturum \(startup\)'
check "kapı dosyası uyarısı yok" "$([[ "$start" == *"kapı dosyası yok/boş"* ]] && echo var || echo yok)" yok

cat <<'EOF'
== Elle (sayıma girmez; Claude oturumunda, L3 karar sırası)
  1. İzin listesindeki `git status` sorusuz geçer (hook allow JSON döndürmez → izinler aynen).
  2. Write .claude/hooks/x.tmp → onay sorusu çıkar (ask izin kuralını aşar); "Hayır" de.
  3. `git push origin main` → [commit-guard] ENGELLENDİ (deny, izin sorulmaz).
  4. `cd apps/api` yaptıktan SONRA `git push origin main` → yine ENGELLENDİ (M5: mutlak yollu bağ).
EOF
