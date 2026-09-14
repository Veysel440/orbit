---
name: plan-module
description: docs/modules/<ad>.md spesifikasyonundan uygulama planı çıkarır, kod yazmaz
---
Modül: $ARGUMENTS

1. Spesifikasyonu oku: `docs/modules/M<N>-$ARGUMENTS.md` (tablo: docs/modules/README.md; ör. authz → `M7-authz.md`),
   docs/adr/*.md ve docs/events.md.
2. İlgili mevcut kodu tara: packages/modules/$ARGUMENTS (varsa) ve bağımlı modüllerin index.ts'i.
3. Şunları içeren bir plan yaz (`docs/modules/M<N>-$ARGUMENTS.plan.md`, spec ile aynı önek):
   - Tablo/migration listesi (sütun tipleri, index'ler, FK'lar)
   - Domain nesneleri ve invariant'lar
   - Command/Query listesi (girdi/çıktı zod şemaları)
   - Yayınlanan ve dinlenen event'ler
   - HTTP endpoint listesi
   - Test planı (unit / integration / e2e)
   - Riskler ve açık sorular
4. Kod YAZMA. Planı sun ve onay iste.
