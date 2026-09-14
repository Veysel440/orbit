---
name: implement-module
description: Onaylanmış plana göre bir modülü migration→domain→repo→app→http→test sırasıyla uygular
---
Modül: $ARGUMENTS

Önkoşul: plan dosyası var ve onaylı — `docs/modules/M<N>-$ARGUMENTS.plan.md` (spec adlandırması,
ör. `M7-authz.plan.md`; tablo: docs/modules/README.md) ya da `docs/modules/$ARGUMENTS.plan.md`.
Yoksa dur, /plan-module öner. Plan "Durum" bölümünde onay işaretli değilse dur.

Sıra (her adımdan sonra `pnpm typecheck` çalıştır):
1. Migration'ı yaz, `pnpm db:migrate` ile uygula, geri alma SQL'ini de yaz.
2. domain/ — entity, value object, event tipleri. Saf TS, bağımlılık yok.
3. infrastructure/ — repository; tenant-scoped client kullan.
4. application/ — command/query handler'lar; outbox publish et.
5. http/ — route'lar, zod şemaları, OpenAPI tag'i.
6. test/ — önce unit, sonra integration. `pnpm --filter @orbit/$ARGUMENTS test` yeşil olmalı.
7. docs/events.md ve modül README'sini güncelle.
8. Kısa özet: ne yapıldı, ne eksik, hangi kararları verdin.

Sorun çıkarsa çözümü dene; 2 denemede çözemezsen dur ve bana sor.
