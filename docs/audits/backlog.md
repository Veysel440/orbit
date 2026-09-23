# Denetim backlog'u — LOW / hijyen (BL satırı açılmaz)

`/fix` turlarının review'larından çıkan **Düşük/LOW/MINOR** yeni bulgular buraya yazılır; **Orta ve üstü** yeni
bulgu ise taban denetimi durum tablosunda yeni `BL-` satırı olur ([protokol](../../.claude/skills/fix/SKILL.md)).
Backlog kalemleri **izci kuralıyla** kapanır: ilgili dosyaya bir tur ya da M1+ işi dokunduğunda aynı değişikliğe
eklenir; kapanınca `durum` = `kapatıldı (tarih, tur, hash)`. Satır silinmez.

| # | tarih | kaynak | konu | dosya / alan | izci tetikleyicisi | durum |
|---|---|---|---|---|---|---|
| BG-01 | 2026-09-19 | taban özeti, tema 4 (K-27) | `effective-loader.ts` içindeki L1 önbellek `application/l1-cache.ts`'e taşınır (port değil) | `packages/modules/authz/src/application/effective-loader.ts` | K-19/K-20 (A turu) bu dosyaya dokunduğunda | açık |
| BG-02 | 2026-09-19 | taban özeti, yöntem notları | `cbm-graph.md` §3: `search_code` literal eşleşmeyi sembol gruplamasında listelemeyebilir, `file_pattern='*/src/*'` bilinen literal için 0 → literal denetimde graf + Grep çift kontrol; sayı ≠ liste ise Grep | `.claude/skills/review/references/cbm-graph.md` | sonraki `.claude/` değişikliği | açık |
| BG-03 | 2026-09-20 | G1-a notları (db-specialist) | `serializeError` params'lı derin zincirde O(n²) (`scrubParamsText`; 64 halka 1,7 ms); istenirse `paramTexts` tekilleştirme — bütçe raporu 2 param ≤ 10 µs · 500 param ≤ 100 µs · 8 halka ≤ 50 µs | `packages/logging/src/index.ts` | K-47 (BL-165) dilimi | açık |
| BG-04 | 2026-09-19 | taban özeti, ERTELENDİ (ADR-0005 E3) | `apps/web` `poweredByHeader: false` "hemen yapılabilir" (header'ların geri kalanı Faz 5) | `apps/web/next.config.ts` | ilk `apps/web` değişikliği | açık |
