---
name: plan-module
description: docs/modules/<ad>.md spesifikasyonundan uygulama planı çıkarır, kod yazmaz
---
Modül: $ARGUMENTS

1. docs/modules/$ARGUMENTS.md, docs/adr/*.md ve docs/events.md dosyalarını oku.
2. İlgili mevcut kodu tara: packages/modules/$ARGUMENTS (varsa) ve bağımlı modüllerin index.ts'i.
3. Şunları içeren bir plan yaz (docs/modules/$ARGUMENTS.plan.md):
   - Tablo/migration listesi (sütun tipleri, index'ler, FK'lar)
   - Domain nesneleri ve invariant'lar
   - Command/Query listesi (girdi/çıktı zod şemaları)
   - Yayınlanan ve dinlenen event'ler
   - HTTP endpoint listesi
   - Test planı (unit / integration / e2e)
   - Riskler ve açık sorular
4. Kod YAZMA. Planı sun ve onay iste.
