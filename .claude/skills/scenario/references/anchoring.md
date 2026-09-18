# Kaynak haritası — senaryo yazmadan önce nereye bakılır

Bu dosya repo'daki "gerçeğin" nerede olduğunu söyler. Yollar kesin değilse `Glob`/`Grep` ile doğrula; repo büyüdükçe yerler değişebilir. Bulamadığın bir kaynağı uydurma, kullanıcıya sor.

## Plan ve kararlar

| Ne | Nerede | Ne için |
|---|---|---|
| Modül spesifikasyonları | `docs/modules/M<N>-<modül>.md` (tablo: `docs/modules/README.md`) | Problem, tasarım kararı, kabul kriterleri |
| Modül planları | `docs/modules/M<N>-<modül>.plan.md` (ör. `M7-authz.plan.md`) | Karar listeleri, "Ek" bölümleri (grant matrisi, izin kataloğu), Durum |
| Faz 0 planları | `docs/plans/P0.*.plan.md` | outbox/RLS/tenant client kararları |
| ADR'ler | `docs/adr/000N-<slug>.md` (metinde "ADR-000N" diye anılır) | Mimari sınırlar. Önemli olanlar: 0002 (Postgres rolleri, RLS), 0003 (event bus, outbox, relay, DLQ), 0004 (authz modeli), 0005 (identity, session, OIDC, ertelenenler) |
| Event sözlüğü | `docs/events.md` | Event adları, payload şemaları, hangi consumer dinler |
| API uçları | `docs/api/README.md` | Uç listesi, same-site kısıtı, hata biçimi |
| Modül README'leri | `packages/modules/<modül>/README.md` | Portlar, kararlar, test yardımcıları |

## Kod — sembol adları buradan alınır

| Ne | Nerede |
|---|---|
| İzin kataloğu (`PERMISSIONS`), `Decision`, `GranteeType`, `GrantCondition`, `AuthzScope` | `packages/contracts/src/authz.ts` |
| Identity DTO'ları, `Actor`, `RequestContext`, `TokenScope`, `IDENTITY_EVENTS` | `packages/contracts/src/identity.ts` |
| `AUTHZ_EVENTS`, `AuthzChangedPayloadSchema` | `packages/contracts/src/authz.ts` |
| Tablolar, FK, unique, RLS politikaları | `packages/db/migrations/0002_identity.sql`, `0003_authz.sql`, sonrakiler |
| RLS allowlist, tablo sahipliği | `packages/db/src/rls.ts`, `packages/db/test/unit/roles-and-rls.test.ts`, `module-table-ownership.test.ts` |
| Yerleşik roller, Default scheme, grant seti (Ek B) | `packages/modules/authz/src/application/provisioning.ts` |
| Karar sırası (üyelik → token scope → tenant admin → own → grant) | `packages/modules/authz/src/domain/effective.ts` (+ `permissions.ts`, `condition.ts`) |
| Fail-safe davranışı (Redis düşünce DB fallback) | `packages/modules/authz/src/application/effective-loader.ts` |
| Session TTL/idle, çerez adı, dev login | `apps/api/src/config.ts`, `packages/modules/identity/src/application/` |
| Consumer'lar | `apps/worker/src/main.ts`, `packages/modules/*/src/events/` |
| CLI komutları (`tenant:create`, `tenant:provision`, `db:seed`) | `apps/api/src/cli/` |

## Mevcut testler — "zaten kapsanıyor mu" kontrolü

| Ne | Nerede |
|---|---|
| Authz tam matris (167 satır × 2 katman) | `packages/modules/authz/test/**/*.csv` ve onu okuyan `*.test.ts` |
| Identity integration (gerçek openid-client, mock IdP) | `packages/modules/identity/test/integration/` |
| API HTTP testleri (`app.inject`) | `apps/api/test/` |
| Worker "≤ 1 s invalidation", relay, consumer | `apps/worker/test/integration/` |
| Property testleri (fast-check) | ilgili paketin `test/unit/` altında |

Bir senaryoyu `EKSİK TEST` diye işaretlemeden önce bu dosyalarda `Grep` yap. Matris CSV'nin sütun başlıklarını oku; `test` modunda ürettiğin CSV aynı sütunları kullanmalı ki mevcut test runner'a doğrudan eklenebilsin.

## Bilinçli ertelenenler (sonraki milestone)

Bilinçli ertelenenler tek yerde: ilgili ADR'nin "Ertelenen" satırı (`docs/adr/0004-authz-model.md`, `docs/adr/0005-authentication.md` §Uygulama notları) ve plan dosyalarının "Eksik / ertelenen" listeleri (ör. envelope encryption M5, zod-openapi, tenant silme). M7-P4 sertleştirmesi (rate limit, CSRF token, CORS, header'lar, redaction, Redis AUTH, cursor, DB zaman aşımı) **uygulandı** — artık senaryo konusudur, erteleme değil. Listeyi buraya kopyalama; oradan oku. Ertelenenler senaryoda `ERTELENDİ` etiketiyle geçer, `GAP` değil.

## Henüz olmayan modüller

M1 (projects) ve sonrası (issue, board, sprint) henüz yazılmadıysa `PERMISSIONS` kataloğunda izinleri var ama tablo/uç yok. Bu modüller için senaryo yazılabilir; her senaryo `PLANLANAN` etiketi taşır, kod yolu referansı verilmez, sadece plan/ADR/katalog referansı verilir. `ProjectsReadPort` stub'ının boş liste döndüğünü unutma: M1 gelmeden "bob projeyi görür" senaryosu gerçekleşemez.
