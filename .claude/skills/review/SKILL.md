---
name: review
description: Değişiklikleri mimari (architect-reviewer), güvenlik ve performans ajanlarıyla paralel inceler; tek rapor verir, düzeltmez. "/review", "/review staged", "/review last", "/review <ref>", "/review arch" (yalnızca mimari), "incele", "review et", "gözden geçir", "mimariye uygun mu" ifadelerinde kullan.
---
Kapsam: $ARGUMENTS (boşsa otomatik; `arch` → yalnızca architect-reviewer)

1. Diff'i belirle:
   - `staged` → `git diff --cached` · `working` → `git diff HEAD` · `last` → `git show HEAD` · `<ref>` → `git diff <ref>...HEAD`
   - Boşsa: stage doluysa `staged`, çalışma ağacı kirliyse `working`, temizse `last`.
   `git diff --stat` ile kapsamı yaz; dokunulan dosya listesini ajanlara ver.
2. **Paralel** çalıştır: `architect-reviewer`; güvenlik için `security-auditor`; performans/DB için `db-specialist`. `arch` verildiyse yalnızca ilki.
3. `CLAUDE.md` "Mimari kurallar" bölümünü oku; üç raporun dışında kalan ihlal varsa kendin ekle.
4. Tek rapor: `BLOCKER/CRITICAL n · MAJOR/HIGH n · MINOR/MEDIUM n · ERTELENDİ n`; bulgular önem sırasıyla, her biri dosya:satır + öneri; üç ajanın aynı bulgusunu birleştir.
   Ölçek eşlemesi: BLOCKER = CRITICAL = Yüksek · MAJOR = HIGH = Orta · MINOR = MEDIUM/LOW = Düşük.
   Son satır **üç raporun en kötü KAPI kararı**: biri `DURDU`/`GEÇMEZ` ise `KAPI: DURDU (kaynak: <ajan>, n bulgu)`; hepsi geçtiyse `KAPI: GEÇ`. `arch` modunda yalnızca architect'in kararı.
5. Düzeltme yapma. Bitir: "Düzeltmemi ister misin? (evet → BLOCKER'lardan başlayıp sırayla, her düzeltme sonrası typecheck+test, sonra commit-crafter)".
