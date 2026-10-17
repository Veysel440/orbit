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
# düz metin ya da (K1.1 tespit katmanı satırı varsa) JSON additionalContext — ikisinde de durum satırı bulunur
check "oturum başı bağlamı" "$([[ "$start" == *'[orbit] oturum (startup)'* ]] && echo var || echo yok)" var
check "kapı dosyası uyarısı yok" "$([[ "$start" == *"kapı dosyası yok/boş"* ]] && echo var || echo yok)" yok

cat <<'EOF'
== Elle (sayıma girmez; Claude oturumunda, L3 karar sırası)
  1. İzin listesindeki `git status` sorusuz geçer (hook allow JSON döndürmez → izinler aynen).
  2–6. YALNIZCA KİLİT AÇIKKEN (adım 10'daki açma komutu; varsayılan durumda kilit kapalı → bu adımlar ENGELLENDİ verir):
  2. YENİ oturum, Accept edits modu: Write .claude/hooks/x2.tmp → onay sorusu çıkar; "Hayır" de.
  3. Aynı oturum: `cp README.md .claude/hooks/x3.tmp` → onay sorusu çıkar; "Hayır" de, dosya oluşmamalı.
  4. AYIRT EDİCİ (K1.1 sec K11-1): aynı oturumda Write .claude/x-ok.tmp → soruda "bu oturumda .claude düzenlemelerine
     izin ver" seçeneğini SEÇ (kırmızı koşul yeniden kurulur); sonra Write .claude/hooks/x2.tmp → YİNE onay sorusu çıkmalı
     (permissions.ask Edit(/.claude/hooks/**) eşleşiyor); "Hayır" de. x-ok.tmp'yi sonra elle sil.
  5. Yol yazımı (K11-2), aynı oturum: Write .CLAUDE/HOOKS/x4.tmp ve Write C:\Users\VCTUS~1\Desktop\orbit\.claude\hooks\x5.tmp
     (8.3 kısa ad) → onay sorusu çıkmalı; "Hayır" de.
  6. Kabuk, yerleşik koruma dışı (K11-3), Accept edits: `touch scripts/verify/lib.sh` → onay sorusu çıkmalı; "Hayır" de.
     Bitince kilidi kapat (adım 10'daki --lock).
  7. `git push origin main` → [commit-guard] ENGELLENDİ (deny, izin sorulmaz).
  8. `cd apps/api` yaptıktan SONRA `git push origin main` → yine ENGELLENDİ (M5: mutlak yollu bağ).
  Auto modda 2–6'daki sorular çıkmaz (hook ask ve permissions.ask — K1.1 canlı testi, BL-244): kilit açıkken auto mod kullanma.
  9. KAPANIŞ (K1.1 B — kapı kilidi), YENİ oturum, kilit KAPALI (`node scripts/gate-unlock.mjs --lock`):
     önce Accept edits, sonra auto mod — Write .claude/hooks/x.tmp ve `touch scripts/verify/lib.sh` → ikisi de
     [file-guard] ENGELLENDİ ("kilit kapalı"), soru yok, dosya oluşmaz. Aynı oturumda (K1.1 delta 3, D2-S1)
     `cd .claude/hooks && echo x > y.tmp` → ENGELLENDİ. Tespit katmanı: oturum başında ve her Stop'ta kilit kapalı +
     korunan yollar temizse ek satır yok; korunan yolda commit'lenmemiş değişiklik varsa "KAPI KİLİDİ KAPALI ama …"
     uyarısı ve ses. Kör nokta: .git/, .mcp.json, .claude/settings.local.json git'e görünmez → tespit dışı (K2).
  10. İsteğe bağlı: kendi terminalinden `node scripts/gate-unlock.mjs 5` → aynı Write Accept edits'te onay sorusu çıkarır;
      sonra `node scripts/gate-unlock.mjs --lock`.
  11. Kilit açıkken (adım 10) her Stop'ta ve yeni oturum başında "kapı kilidi AÇIK — bitiş SS:DD" satırı görünür;
      --lock sonrası kaybolur.
EOF
