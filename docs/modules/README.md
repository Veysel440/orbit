# Modül spesifikasyonları

Her modülün spesifikasyonu bu klasörde `M<N>-<ad>.md` olarak durur; `/plan-module <ad>`
komutu bu dosyadan `M<N>-<ad>.plan.md` üretir. Plan dosyaları oturumlar arası hafızadır
(bkz. [plan.md](../plan.md) Bölüm 5.7).

| Modül | Dosya | Paket(ler) | Faz |
|---|---|---|---|
| M1 Dinamik Şema ve Esnek Veri Modeli | [M1-fields.md](./M1-fields.md) | `fields`, `issues`, `projects` | 2 |
| M2 İş Akışları ve Durum Yönetimi (FSM) | [M2-workflow.md](./M2-workflow.md) | `workflow` | 4 |
| M3 Tahta Sıralaması ve Gerçek Zamanlı Senkronizasyon | [M3-board.md](./M3-board.md) | `boards`, `realtime` | 5 |
| M4 Arama / Sorgulama Motoru (JQL AST Compiler) | [M4-jql.md](./M4-jql.md) | `search` | 6 |
| M5 Git, CI/CD ve Entegrasyon Katmanı | [M5-integrations.md](./M5-integrations.md) | `integrations` | 10 |
| M6 Hiyerarşi, Bağımlılıklar ve İlişki Ağacı | [M6-hierarchy.md](./M6-hierarchy.md) | `hierarchy` | 7 |
| M7 Güvenlik, İzinler ve Çoklu Kiracılık | [M7-authz.md](./M7-authz.md) | `identity`, `authz` | 1 |
| M8 Zaman Takibi, Raporlama ve Analitik | [M8-reporting.md](./M8-reporting.md) | `worklog`, `reporting` | 9 |
| M9 Denetim İzi ve Değişiklik Günlüğü | [M9-audit.md](./M9-audit.md) | `audit` | 3 |
| M10 Bildirim ve Bahsetme Motoru | [M10-notifications.md](./M10-notifications.md) | `notifications` | 8 |

## Modül iç yapısı (her `packages/modules/<name>` için standart)

```
<name>/
├── src/
│   ├── index.ts            # PUBLIC API — dışarıya sadece bu açılır; üretim adaptörlerini bağlar
│   ├── module.ts           # İÇ: options + adaptörler → deps → API (index ve testing ortak kullanır)
│   ├── domain/             # entity, value object, domain event, saf iş kuralı (DB bilmez)
│   ├── application/        # command/query handler'lar, use-case'ler, port arayüzleri
│   ├── infrastructure/     # repository (Drizzle), dış servis adaptörleri
│   ├── http/               # Fastify route + zod şemaları
│   ├── events/             # bu modülün yayınladığı/dinlediği event handler'lar
│   └── testing/            # @orbit/<name>/testing: test fabrikası + in-memory fake'ler (yalnızca testler)
├── test/
│   ├── contract/           # repository sözleşme senaryoları (fake ↔ Drizzle ortak)
│   ├── unit/               # I/O yok; sözleşme in-memory koşusu dahil
│   └── integration/        # compose'daki gerçek Postgres+Redis; sözleşme PG koşusu + postgres-only
└── README.md               # modülün 1 sayfalık özeti
```

Kurallar:
- Paket adı `@orbit/<name>`; diğer modüller yalnızca `@orbit/<name>` (yani `src/index.ts`)
  üzerinden import eder. `@orbit/<name>/src/...` import'u ESLint ile yasaklıdır.
- `domain/` katmanı DB/HTTP/altyapı bilmez: yalnızca `@orbit/core` ve `@orbit/contracts` (paylaşılan sabit, şema,
  tip) import eder.
- Yan etkiler yalnızca `events/` altındaki consumer'larda (bkz. [ADR-0003](../adr/0003-outbox-events.md)).

## Yeni modül kalıbı

M1 (`projects`, `fields`, `issues`) ve sonraki modüller identity/authz'nin A2 turunda sabitlenen üç kalıbını
kopyalar. Bağlayıcı karar [ADR-0001 "Modül fabrikası kalıbı"](../adr/0001-modular-monolith.md#modül-fabrikası-kalıbı-2026-09-24-a2);
kalıplar kaynak taramasıyla (`packages/db/test/unit/module-surface.test.ts`) ve modülün
`test/unit/public-surface.test.ts` tip kilidiyle korunur. Emsal: `packages/modules/authz/` — `src/`, `testing/`,
`events/` ve testler için (`events/` payload'ı parse eder ve application'a devreder — komut; tx dışı yan etki için
application port'u, ör. cache-invalidator'ın `AuthzCacheStore`'u; repository/outbox görmez, adaptörler `module.ts`'te
bağlanır — kaynak taraması `test/unit/events/events-layer-scan.test.ts`; BL-91, A6b).

### 1. OutboxPort — tek tanım core'da, yayıncı db'de

- Port: `packages/core/src/events.ts` → `OutboxPort<TTx>`. Modül kendi `OutboxPort`'unu, adaptörünü ya da
  in-memory kopyasını **tanımlamaz**, `publishToOutbox`'ı import etmez.
- Üretim: `createOutboxPublisher({ clock })` (`@orbit/db`) — yalnızca modülün `src/index.ts`'i çağırır.
- Test: `createInMemoryOutbox({ clock })` (`@orbit/db/testing`) → `.port`, `.events`, `.ofType(type)`.
- **Fake de sözleşme testine tabidir:** `packages/db/test/contract/outbox.contract.ts` aynı senaryoları (event tipi/
  aggregate tipi/UUID/payload/schemaVersion doğrulaması, `occurredAt = clock.now()`, zarf alanları) hem fake'e
  (`test/unit/outbox.contract.test.ts`) hem `createOutboxPublisher`'a (`test/integration/outbox.contract.test.ts`)
  karşı koşar. Unit testte yeşil geçen geçersiz event üretimde de reddedilir.

```ts
// application/context.ts (ya da ports.ts) — `XDeps` modülün iç torbası; dışa açılmaz
import type { OutboxPort } from '@orbit/core';
import type { TenantTx } from '@orbit/db';
export interface ProjectsDeps { clock: Clock; repo: ProjectsRepository; outbox: OutboxPort<TenantTx> }

// application/create-project.ts — iş yazımıyla AYNI tx, tam 1 event
await deps.repo.projects.insert(ctx.tx, project);
await deps.outbox.publish(ctx.tx, eventFrom(ctx, { aggregateType: 'project', aggregateId: project.id,
  eventType: 'project.created', payload: { projectId: project.id } }));
```

### 2. `deps` yüzeyi — torba dışa açılmaz

| Dosya | Görev |
|---|---|
| `src/module.ts` (iç) | `CreateXOptions`, `XAdapters { repo, outbox }`, `buildXDeps(options, adapters)`, `buildXModule(deps)` (dönüşte `deps`/`repo`/`outbox` YOK), `type XModule`; zamanlanmış iş varsa `buildXJobs(deps)` |
| `src/index.ts` (public) | `createX(options)` = `buildXModule(buildXDeps(options, { repo: createDrizzleXRepository(), outbox: createOutboxPublisher({ clock }) }))`; worker işi varsa `createXJobs({ clock, log })`; `*Deps`, `*Repository`, `OutboxPort` export edilmez; seçeneklerde `repo?`/`outbox?` yok |
| `src/testing/factory.ts` | `createTestX(options & { repo?, outbox? })` → `{ x, repo, outbox, jobs?, … }` (açık alanlar; ayar = kurulum seçeneği, çalışma anında mutasyon yok). Üretim kaynağı `testing/`'i hiçbir yoldan import etmez (`@orbit/x/testing` ya da göreli `../testing/…`) |
| `src/http/routes.ts` | `registerXRoutes(app, { db, x, … })` — modülün iç torbasına uzanmaz; route kaydını değiştiren bayrak (ör. dev-login) composition root'tan açıkça gelir. Saat/URL gibi modülün zaten bildiği değerleri tekrar isteme; use-case sonucu taşısın (identity'deki `clock`/`webUrl` tekrarı izci kalemi) |

```ts
// src/index.ts
export function createProjects(options: CreateProjectsOptions): ProjectsModule {
  const adapters = { repo: createDrizzleProjectsRepository(), outbox: createOutboxPublisher({ clock: options.clock }) };
  return buildProjectsModule(buildProjectsDeps(options, adapters));
}

// test/unit/helpers.ts
const outbox = createInMemoryOutbox({ clock });
const h = createTestProjects({ ...options, clock, repo: createInMemoryProjectsRepository(store), outbox: outbox.port });
await h.projects.create(ctx, input); // repo'ya doğrudan erişim gerekiyorsa h.repo — modül nesnesinde `deps` yok
```

Kurallar (tarama): modül torbasına `x.deps` ile hiçbir yerden erişilmez — torba açılmadığı için composition root
dahil; taramanın `apps/*/src/**` muafiyeti yalnızca `apps/api/src/app.ts`'in KENDİ `options.deps` seçeneği içindir.
`createOutboxPublisher(` / `createDrizzle*Repository(` çağrısı yalnızca `src/index.ts` ve `src/testing/**` içinde.

### 3. Repository sözleşme testi — fake ↔ Drizzle tek takım

- Altyapı: `@orbit/db/testing/contract` → `defineRepositoryContract`, `runRepositoryContract`,
  `describePostgresOnly`, `ContractEnvBase`, `ContractRunner` (`packages/db/src/testing/contract.ts`; vitest'e bağlı
  olduğu için `@orbit/db/testing`'ten ayrı alt yol).
- Senaryolar bir kez yazılır, tohumlama repository'nin kendi yazma metotlarıyla yapılır (implementasyona özgü seed yok).
  Bir implementasyonda kırmızıysa fark sözleşme farkıdır: **fake Drizzle'a hizalanır**, test gevşetilmez.
- Yalnızca Postgres'in verdiği garantiler (CASCADE, `FOR UPDATE` / partial-unique yarışı, RLS çapraz tenant)
  `describePostgresOnly` bloğunda; fake bunları taklit etmez. Aynı `runner` kullanılır: her test taze ortam, ek
  tenant `another()`, teardown hatası asıl hatayı gizlemez.
- Paralellik: senaryolar dosya içinde sırasız; integration config'i `fileParallelism: false` (tenantlar arası
  işler başka dosyanın satırlarına dokunabilir).

| Dosya | İçerik |
|---|---|
| `test/contract/<repo>.contract.ts` | `defineRepositoryContract<Env>('projects repository', { … })` |
| `test/unit/<repo>.contract.test.ts` | `runRepositoryContract(contract, { impl: 'in-memory', setup })` |
| `test/integration/<repo>.contract.test.ts` | `runRepositoryContract(contract, runner)` + `describePostgresOnly('projects repository', runner, (itEnv) => …)` |

```ts
// test/contract/projects-repository.contract.ts
export type ProjectsContractEnv = ContractEnvBase<ProjectsRepository>; // + seed yardımcıları gerekiyorsa
export const projectsRepositoryContract = defineRepositoryContract<ProjectsContractEnv>('projects repository', {
  'duplicate key → ConflictError': async (env) => {
    await env.inTenant((tx) => env.repo.projects.insert(tx, project(env.tenantId, { key: 'ORB' })));
    await expect(env.inTenant((tx) => env.repo.projects.insert(tx, project(env.tenantId, { key: 'ORB' }))))
      .rejects.toBeInstanceOf(ConflictError);
  },
});

// test/integration/projects-repository.contract.test.ts
describePostgresOnly('projects repository', runner, (itEnv) => {
  itEnv("tenant B's handle cannot delete tenant A's project", async (env, another) => {
    const b = await another();
    // … A'da yaz, B tutamağıyla sil → false; migrator ile satır duruyor
  });
});
```

Emsal uygulamalar: `packages/modules/identity/test/{contract,unit,integration}/identity-repository.contract*.ts`,
`packages/modules/authz/test/{contract,unit,integration}/authz-repository.contract*.ts`,
`packages/db/test/{contract,unit,integration}/outbox.contract*.ts`.
