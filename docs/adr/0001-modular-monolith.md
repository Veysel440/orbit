# ADR-0001: Modüler monolit

- **Durum:** Kabul edildi (2026-09-13)
- **Kapsam:** Tüm backend (apps/api, apps/worker, packages/modules/*)
- **İlgili:** [Mimari ilkeler #1, #3, #4](../architecture-principles.md), [ADR-0003](./0003-outbox-events.md)

## Bağlam

Ürün 10 işlevsel modülden oluşuyor (M1..M10) ve modüller arasında yoğun bağımlılık var:
issue yazımı workflow'a, workflow yetkiye, tahta hem workflow'a hem issue'ya, JQL history'ye
bağlı. Tek geliştirici + Claude Code ile 18 haftada MVP hedefleniyor. Aynı anda şu ihtiyaçlar var:

- Modül sınırlarının **kodda zorlanabilir** olması (Claude Code'un bir modülü uygularken
  diğerinin tablosuna sorgu yazmasını engellemek).
- Tek transaction içinde birden fazla aggregate'e dokunabilmek (issue + history + outbox).
- Operasyonel basitlik: tek DB, tek deploy, tek log akışı, testcontainers ile tek komutta
  integration test.
- İleride büyüyen modülleri (search, notifications, integrations) ayrı servise çıkarabilme.

## Karar

**Modüler monolit** kuruyoruz:

1. **İki deploy birimi:** `apps/api` (Fastify, HTTP + WebSocket) ve `apps/worker` (BullMQ
   consumer'ları, outbox relay, zamanlanmış job'lar). İkisi de aynı `packages/modules/*`
   kodunu kullanır; fark sadece composition root'tur.
2. **Her modül bir workspace paketi** (`@orbit/<name>`), standart iç yapı ile
   (`domain/ application/ infrastructure/ http/ events/`, bkz. [docs/modules/README.md](../modules/README.md)).
3. **Modüller yalnızca iki kanaldan konuşur:**
   - Senkron: diğer modülün `src/index.ts` public API'si (tipli fonksiyonlar; *sorgu* ve
     *aynı transaction'da zorunlu iş kuralı* için — ör. `workflow.transition()` içinde
     `authz.can()`, `fields.compileSchema()`).
   - Asenkron: domain event'ler (outbox → Redis). *Yan etkiler* (bildirim, audit, realtime,
     webhook, arama indeksi, rollup) yalnızca bu kanaldan.
4. **Yasaklar (lint + review ile zorlanır):**
   - Başka modülün tablosuna doğrudan SQL/Drizzle sorgusu yok.
   - `@orbit/<mod>/src/...` derin import yok (`no-restricted-imports`).
   - Bir modül başka modülün servisini yan etki için senkron çağırmaz.
5. **Veri sahipliği:** her tablonun tek sahibi modül vardır; şema değişikliği yalnızca sahibi
   modülün migration'ında yapılır. Paylaşılan okuma ihtiyacı public API'de *query* fonksiyonu
   olarak açılır.

## Alternatifler

| Seçenek | Neden reddedildi |
|---|---|
| **Mikroservisler** (modül başına servis) | Dağıtık transaction (issue + history + outbox), servisler arası authz çağrısı gecikmesi, N tane deploy/CI/observability; tek geliştirici için bakım maliyeti orantısız. Modül sınırları zaten korunduğu için sonradan ayrılabilir. |
| **Katmanlı düz monolit** (`controllers/ services/ repositories/`) | Modül sınırı yok; Claude Code uzun oturumlarda cross-module sorgular yazar, "büyük çamur topu"na gider. JQL/notification gibi ağır parçalar sonradan ayrılamaz. |
| **Nx/NestJS modül sistemi** | Fastify + kendi paket sınırlarımız daha az boilerplate; pnpm workspace + Turborepo paket sınırını zaten doğal olarak verir. |

## Sonuçlar

**Olumlu**
- Tek `pnpm test:int` ile uçtan uca gerçek DB testi; tek transaction garantisi.
- Modül sınırı ihlali derleme/lint aşamasında yakalanır; review-pr skill'i ve
  security-reviewer bunu kontrol eder.
- Bir modül ayrı servise çıkarılacaksa: public API bir HTTP/gRPC istemcisine, event'ler
  zaten bus'ta → kod değişikliği modül dışına taşmaz.

**Olumsuz / kabul edilen riskler**
- Tek process'te bir modülün bug'ı (ör. sonsuz döngü) tüm API'yi etkiler → worker ayrı
  process, ağır işler (rebalance, webhook, fan-out) worker'da.
- Public API disiplini insan/Claude disiplinine dayanır → ESLint kuralı + CI'da grep
  (`packages/modules/*/src/infrastructure` içinden başka modülün tablosuna referans).
- Paylaşılan DB şeması: bir modülün migration'ı diğerini kırabilir → migration'lar elle
  yazılır, up/down CI'da denenir (ilke #9).

## Uygulama notları

- Composition root: `apps/api/src/{server,app}.ts` + `apps/api/src/<modül>.ts` (`wireIdentity`, `wireAuthz`) ve
  `apps/worker/src/main.ts`; modüllerin public fabrikalarını (`createX(options)`, `registerXRoutes`,
  `createXConsumers`) çağırır — modül iç torbasına uzanmaz (bkz. "Modül fabrikası kalıbı"). Araç girişleri de
  kendi composition root'larıdır: `apps/api/src/cli/*` (tenant/seed; uygulama rolü) ve `packages/db/src/cli/*`
  (migrate/reset/check-rls; migrator rolü) — A5a'dan beri `db:reset` Redis istemcisini de burada kurar (`ioredis`
  `@orbit/db` için yalnızca devDependency; paketin kütüphane barrel'ı `cli/`'yi dışa açmaz).
- Bağımlılık enjeksiyonu: DI container yok; her modülün `create<Module>(options)` fabrikası
  var. İçeride `deps` tipli bir obje (clock, repo, outbox, port'lar…) kurulur ve use-case'lere
  bağlanır. **2026-09-24 (A2 turu, BL-45 / K-26) itibarıyla bu notun bağlayıcı hâli aşağıdaki
  "Modül fabrikası kalıbı" alt bölümüdür.** Önceki "testte fake ile değiştirilir" ifadesi, fabrikanın `repo`/`outbox` seçeneği
  alması demek DEĞİLDİR.
- Modüller arası tip paylaşımı `packages/contracts` (zod şemaları) üzerinden; domain
  tipleri dışarı sızmaz.

### Modül fabrikası kalıbı (2026-09-24, A2)

- `src/module.ts` (iç): `CreateXOptions`, `XAdapters { repo, outbox }`, `buildXDeps(options, adapters)`,
  `buildXModule(deps)` → yalnızca use-case/API yüzeyi; dönüşte `deps`, `repo`, `outbox` yoktur.
- `src/index.ts` (public): `createX(options)` üretim adaptörlerini (Drizzle repository +
  `createOutboxPublisher({ clock })`) YALNIZCA burada bağlar. `*Deps`, `*Repository`, `OutboxPort` export
  edilmez; `Create*Options` `repo?` / `outbox?` taşımaz.
- `src/testing/factory.ts` → `@orbit/x/testing`: `createTestX(options & { repo?, outbox? })` fake enjeksiyonunun
  tek yolu; `{ x, repo, outbox, … }` açık alanlarla döner. Çalışma anı ayarı yok, ayar = kurulum seçeneği.
- Outbox: port `OutboxPort<TTx>` tek tanım `@orbit/core`; yayıncı `createOutboxPublisher` ve in-memory fake
  `createInMemoryOutbox({ clock })` `@orbit/db` / `@orbit/db/testing` — ikisi aynı sözleşme testine tabi.
- HTTP adaptörü modülün iç torbasına uzanmaz; ihtiyaç duyduğu ayarı composition root açıkça verir.
- Bağlayıcı kaynak: `packages/db/test/unit/module-surface.test.ts` (kaynak tarama) ve
  `packages/modules/*/test/unit/public-surface.test.ts` (tip kilidi). Ayrıntı ve örnek:
  [docs/modules/README.md — Yeni modül kalıbı](../modules/README.md#yeni-modül-kalıbı).
