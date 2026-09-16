# Jira / Azure DevOps Benzeri İş Takip Platformu
## Claude Code ile Uçtan Uca Uygulama Planı ve Prompt Kütüphanesi

> Bu doküman, bir Jira/Azure Boards klonunu **Claude Code** ile adım adım inşa etmek için
> hazırlanmış bir yol haritasıdır. Her modül için tasarım kararları, veri modeli, algoritma,
> edge case'ler, test stratejisi ve **kopyala-yapıştır Claude Code prompt zinciri** içerir.

---

## İçindekiler

0. Bu doküman nasıl kullanılır
1. Ürün kapsamı ve MVP tanımı
2. Teknoloji yığını (önerilen) ve alternatifler
3. Repo yapısı (monorepo)
4. Mimari ilkeler (tüm modüllerin uyduğu kurallar)
5. Claude Code kurulumu ve çalışma disiplini
   - 5.1 CLAUDE.md (tam örnek)
   - 5.2 Skills / slash komutları
   - 5.3 Subagent'lar
   - 5.4 Hook'lar
   - 5.5 MCP sunucuları
   - 5.6 Prompt yazma kuralları ve genel şablon
   - 5.7 Oturum/context yönetimi
6. Fazlar ve bağımlılık grafiği
7. Modül detayları
   - M1 Dinamik Şema ve Esnek Veri Modeli
   - M2 İş Akışları ve Durum Yönetimi (FSM)
   - M3 Tahta Sıralaması ve Gerçek Zamanlı Senkronizasyon
   - M4 Arama / Sorgulama Motoru (JQL AST Compiler)
   - M5 Git, CI/CD ve Entegrasyon Katmanı
   - M6 Hiyerarşi, Bağımlılıklar ve İlişki Ağacı
   - M7 Güvenlik, İzinler ve Çoklu Kiracılık
   - M8 Zaman Takibi, Raporlama ve Analitik
   - M9 Denetim İzi ve Değişiklik Günlüğü
   - M10 Bildirim ve Bahsetme Motoru
8. Kesişen konular (outbox, cache, gözlemlenebilirlik, migration)
9. Test stratejisi ve Definition of Done
10. Haftalık zaman çizelgesi
11. Ek: Sık yapılan hatalar ve kurtarma prompt'ları

---

## 0. Bu doküman nasıl kullanılır

1. **Bölüm 5'i önce uygula.** CLAUDE.md, skill'ler ve hook'lar olmadan Claude Code her oturumda
   projeyi yeniden öğrenmek zorunda kalır; kalite düşer, token harcanır.
2. **Fazları sırayla ilerle.** Modüller birbirine bağımlıdır (ör. Audit Trail, JQL'in `WAS`
   operatörü ve raporların cycle-time hesabı için önkoşuldur).
3. **Her modül için prompt zinciri 4 adımdır:**
   - `P1 Keşif/Tasarım` → Claude Code'u *Plan Mode*'da çalıştır, kod yazdırma, tasarım dokümanı ürettir.
   - `P2 Uygulama` → migration → domain → repo → service → API sırasıyla.
   - `P3 Test` → unit + integration + (varsa) e2e.
   - `P4 Review/Hardening` → subagent ile güvenlik/performans incelemesi.
4. **Prompt'lardaki `{...}` alanları** kendi projene göre doldur. Prompt'lar Türkçe yazıldı;
   Claude Code Türkçe prompt'larla sorunsuz çalışır. Teknik terimler bilerek İngilizce bırakıldı.
5. Her modülün sonunda **"Kabul kriterleri"** vardır; bunlar aynı zamanda Claude Code'a
   vereceğin "bitti sayılması için" listesidir.

---

## 1. Ürün kapsamı ve MVP tanımı

### 1.1 Hedef
Çok kiracılı (multi-tenant), proje bazlı, özelleştirilebilir iş takip sistemi. Jira Software +
Azure Boards'un çekirdek yetkinlikleri:

| Yetkinlik | Jira karşılığı | Azure DevOps karşılığı | Bu planda |
|---|---|---|---|
| Özel alanlar | Custom fields, screens | Process templates, WIT fields | M1 |
| İş akışı | Workflow, transitions | States, rules | M2 |
| Kanban/Scrum tahtası | Board, rank | Boards, backlog priority | M3 |
| Sorgu dili | JQL | WIQL | M4 |
| Git entegrasyonu | Dev panel, smart commits | Repos, Pipelines links | M5 |
| Hiyerarşi | Epic > Story > Sub-task | Epic > Feature > PBI > Task | M6 |
| Yetkiler | Permission scheme, issue security | Area path permissions | M7 |
| Raporlar | Burndown, velocity, CFD | Analytics views | M8 |
| Geçmiş | Issue history / changelog | Work item history | M9 |
| Bildirim | Notification scheme, @mention | Follow, @mention | M10 |

### 1.2 MVP (ilk çalışan sürüm) — "dar ama derin"
- Tek tenant, çoklu proje
- Issue tipleri: Epic / Story / Task / Bug / Sub-task; 8-10 sistem alanı + özel alanlar
- 1 varsayılan workflow (To Do → In Progress → In Review → Done) + düzenlenebilir
- Kanban tahtası (sürükle-bırak, rank, realtime)
- JQL alt kümesi: `=, !=, IN, ~, AND, OR, ORDER BY` + `currentUser()`
- Basit RBAC: Admin / Member / Viewer
- Yorum, @mention, in-app bildirim
- Tam changelog

### 1.3 MVP dışı (v2+)
- SAML/SSO, issue security levels, ABAC koşulları
- Scrum sprint raporları, CFD, control chart
- GitHub/GitLab/Azure Repos entegrasyonu, pipeline durumu
- Cross-project link, kritik yol
- E-posta digest, Slack

---

## 2. Teknoloji yığını (önerilen)

Tek dil (TypeScript) uçtan uca seçildi; Claude Code'un tek bir tip sistemi içinde çalışması
hata oranını belirgin düşürür. Aşağıdaki seçimlerin tümü değiştirilebilir; prompt'lar stack'i
değişken olarak alır.

| Katman | Seçim | Neden | Alternatif |
|---|---|---|---|
| Runtime | Node 22 + TypeScript 5 (strict) | Tek dil, ekosistem | .NET 8, Go |
| Monorepo | pnpm workspaces + Turborepo | Hızlı, basit | Nx |
| API | Fastify + Zod (zod-openapi) | Hafif, hızlı, şema-odaklı | NestJS (daha çok yapı, daha çok boilerplate) |
| ORM / SQL | Drizzle ORM + drizzle-kit | SQL'e yakın, JSONB/CTE dostu | Prisma (JSONB/RLS'de zayıf), Kysely |
| Veritabanı | PostgreSQL 16 | JSONB, GIN, RLS, CTE, tsvector, advisory lock | — |
| Cache / PubSub / Queue | Redis 7 + BullMQ | Fan-out, job retry, pub/sub | NATS, RabbitMQ |
| Arama (v2) | OpenSearch | JQL `~` ölçeklenince | Meilisearch, Typesense |
| Realtime | ws + Redis adapter (veya Socket.IO) | Çoklu instance | Ably, Pusher |
| Rich text | TipTap (ProseMirror) JSON | Mention node'ları için ideal | Markdown + custom parser |
| Frontend | Next.js 15 (App Router) + React 19 | SSR + client | Vite + React |
| State / Data | TanStack Query + Zustand | Cache + optimistic UI | Redux Toolkit |
| Drag & drop | dnd-kit | Erişilebilir, esnek | react-beautiful-dnd (bakımsız) |
| Auth | Auth.js (OIDC) + kendi session tablosu | SSO'ya açık | Keycloak, Lucia |
| Test | Vitest + Testcontainers (Postgres/Redis) + Playwright | Gerçek DB ile integration | Jest |
| Gözlem | OpenTelemetry + pino + Prometheus | Standart | Datadog |
| CI | GitHub Actions | Yaygın | GitLab CI |
| Zaman serisi (v2) | TimescaleDB extension | Postgres içinde kalır | ClickHouse |

> **Alternatif stack ile devam edeceksen:** CLAUDE.md'deki "Komutlar" ve "Kod stili" bölümünü
> değiştir; modül prompt'larındaki `Drizzle`/`Fastify` ifadelerini kendi araçlarınla değiştir.
> Mimari kararlar (closure table, lexorank, outbox, RLS) dilden bağımsızdır.

---

## 3. Repo yapısı (monorepo)

```
orbit/                                   # proje adı örnek
├── CLAUDE.md                            # Claude Code'un anayasası (Bölüm 5.1)
├── .claude/
│   ├── settings.json                    # hook'lar, izinler
│   ├── hooks/                           # commit-guard (PreToolUse), format-file, stop-gate + node --test
│   ├── skills/                          # /slash komutları (Bölüm 5.2)
│   │   ├── plan-module/SKILL.md
│   │   ├── implement-module/SKILL.md
│   │   ├── new-migration/SKILL.md
│   │   ├── write-tests/SKILL.md
│   │   ├── test-audit/SKILL.md
│   │   ├── review/SKILL.md              # eski adı review-pr (bkz. docs/adr/README.md yönlendirme)
│   │   ├── commit/SKILL.md
│   │   └── scenario/SKILL.md
│   └── agents/                          # subagent'lar (Bölüm 5.3)
│       ├── architect-reviewer.md
│       ├── security-auditor.md          # eski adı security-reviewer
│       ├── db-specialist.md             # eski db-architect + perf-reviewer
│       ├── test-architect.md            # eski adı test-writer
│       └── commit-crafter.md
├── .mcp.json                            # Postgres, Playwright, GitHub MCP
├── docs/
│   ├── adr/                             # Architecture Decision Records (ADR-0001-...)
│   ├── modules/                         # her modülün spesifikasyonu (M1..M10)
│   ├── events.md                        # domain event kataloğu
│   └── api/openapi.json                 # üretilen
├── apps/
│   ├── api/                             # Fastify uygulaması (composition root)
│   │   └── src/
│   │       ├── server.ts
│   │       ├── plugins/                 # auth, tenant-context, error-mapper, otel
│   │       └── routes/                  # modüllerin router'larını bağlar
│   ├── worker/                          # BullMQ worker'ları (outbox relay, notifications, webhooks)
│   └── web/                             # Next.js
├── packages/
│   ├── core/                            # AppError, Result, ids, clock, event bus arayüzü
│   ├── db/                              # drizzle schema, migrations, tenant-scoped client, RLS
│   ├── modules/
│   │   ├── identity/                    # M7: users, tenants, groups, sessions
│   │   ├── authz/                       # M7: permission schemes, evaluator
│   │   ├── projects/
│   │   ├── fields/                      # M1: field definitions, schema compiler
│   │   ├── issues/                      # M1: issue aggregate, key generator
│   │   ├── workflow/                    # M2
│   │   ├── boards/                      # M3: rank, columns, swimlanes
│   │   ├── realtime/                    # M3: ws gateway
│   │   ├── search/                      # M4: JQL lexer/parser/compiler
│   │   ├── integrations/                # M5: vcs, webhooks
│   │   ├── hierarchy/                   # M6: closure table, links, DAG
│   │   ├── worklog/                     # M8
│   │   ├── reporting/                   # M8
│   │   ├── audit/                       # M9
│   │   └── notifications/               # M10
│   ├── contracts/                       # zod şemaları + tipler (api <-> web paylaşımı)
│   └── ui/                              # ortak React bileşenleri
├── infra/
│   ├── docker-compose.yml               # postgres, redis, opensearch(opsiyonel), mailpit
│   └── k8s/ (v2)
└── turbo.json, pnpm-workspace.yaml, tsconfig.base.json, .github/workflows/ci.yml
```

**Modül iç yapısı (her `packages/modules/<name>` için standart):**
```
<name>/
├── src/
│   ├── index.ts            # PUBLIC API — dışarıya sadece bu açılır
│   ├── domain/             # entity, value object, domain event, saf iş kuralı (DB bilmez)
│   ├── application/        # command/query handler'lar, use-case'ler
│   ├── infrastructure/     # repository (Drizzle), dış servis adaptörleri
│   ├── http/               # Fastify route + zod şemaları
│   └── events/             # bu modülün yayınladığı/dinlediği event handler'lar
├── test/
│   ├── unit/
│   └── integration/        # testcontainers ile gerçek Postgres
└── README.md               # modülün 1 sayfalık özeti
```

---

## 4. Mimari ilkeler (tüm modüller uyar)

Bu kurallar CLAUDE.md'ye de girer; burada gerekçeleriyle yazıldı.

1. **Modüler monolit.** Tek deploy edilebilir API + worker; modüller yalnızca `index.ts`
   (public API) ve **domain event**'ler üzerinden konuşur. Başka modülün tablosuna doğrudan
   SQL yazılmaz. Mikroservise geçiş sonradan modül sınırlarından yapılır.
2. **Her tablo `tenant_id` taşır** ve Postgres **Row Level Security** açıktır. Uygulama her
   transaction başında `SET LOCAL app.tenant_id = '...'` çalıştırır. Kod hatası yapsa bile
   DB sızdırmaz.
3. **Yazma yolu: Command → Domain → Repository → Outbox.** Her state değişikliği aynı
   transaction içinde `outbox_events` tablosuna event yazar. Relay worker bunları Redis
   Streams/BullMQ'ya taşır. Bildirim, audit, realtime, webhook, arama indeksi — hepsi
   bu event'leri tüketir. **Hiçbir modül başka modülün servisini "yan etki" için senkron çağırmaz.**
4. **Okuma yolu ayrı (CQRS-lite).** Liste/rapor sorguları query handler'larda; domain
   nesneleri hydrate edilmez.
5. **Optimistic concurrency.** `issues.version` integer; her update `WHERE version = ?`
   ile yapılır, çakışmada `409 Conflict` döner; realtime event'lerde version taşınır.
6. **Tüm dış girdi Zod ile doğrulanır**; iç tipler `contracts` paketinden türetilir.
7. **ID'ler UUIDv7** (zaman sıralı, index dostu). İnsan okunur anahtarlar (`PROJ-123`)
   ayrı sütunda.
8. **Idempotent consumer'lar.** Her event `event_id` taşır; consumer `processed_events`
   tablosuna yazar; iki kez işlemez.
9. **Migration'lar elle yazılır, ileri-geri çalışır, veri migration'ı ayrı dosyada.**
10. **Soft delete yok, arşiv var.** Issue silinmez, `archived_at` alır; gerçek silme sadece
    tenant silme akışında.
11. **Zaman her yerde UTC `timestamptz`**; kullanıcı zaman dilimi sadece sunumda.
12. **Feature flag** (basit tablo + cache) — büyük modüller kapalı gelir, açılır.

---

## 5. Claude Code kurulumu ve çalışma disiplini

Claude Code'un yapılandırma katmanları ve ne zaman hangisinin kullanılacağı:

| Katman | Ne için | Nerede |
|---|---|---|
| `CLAUDE.md` | Her zaman doğru olan şeyler: komutlar, mimari kurallar, yasaklar | repo kökü (+ alt klasörlerde ek CLAUDE.md) |
| Skills (`/komut`) | Tekrar eden işler: modül uygulama, migration, test yazma | `.claude/skills/<ad>/SKILL.md` |
| Subagents | Ana context'ten izole çalışması gereken işler: review, araştırma | `.claude/agents/<ad>.md` |
| Hooks | Zorunlu kurallar: format, typecheck, test, yasak komutlar | `.claude/settings.json` |
| MCP | Dış araçlar: Postgres'e sorgu, Playwright, GitHub | `.mcp.json` |

Güncel referans: https://docs.claude.com/en/docs/claude-code/overview

### 5.1 CLAUDE.md (tam örnek — repo köküne koy)

```markdown
# Orbit — Jira/Azure Boards benzeri iş takip platformu

## Ne inşa ediyoruz
Çok kiracılı, proje bazlı iş takip sistemi. Modüler monolit (apps/api + apps/worker),
event-driven (outbox → Redis). Frontend Next.js. Detaylı mimari: docs/adr/, modül
spesifikasyonları: docs/modules/.

## Komutlar
- Kurulum: `pnpm install && docker compose -f infra/docker-compose.yml up -d`
- Geliştirme: `pnpm dev` (api :4000, web :3000, worker)
- Tip kontrolü: `pnpm typecheck`
- Lint/format: `pnpm lint` / `pnpm format`
- Test: `pnpm test` (unit), `pnpm test:int` (testcontainers), `pnpm test:e2e` (playwright)
- DB: `pnpm db:generate` (drizzle-kit), `pnpm db:migrate`, `pnpm db:seed`, `pnpm db:reset`
- Tek paket: `pnpm --filter @orbit/<paket> test`

## Mimari kurallar (ihlal etme)
- Her tablo `tenant_id uuid not null` taşır; RLS açık; sorgular `db.tenant(ctx)` client'ı ile yapılır.
- Modüller sadece `packages/modules/<x>/src/index.ts` üzerinden birbirini çağırır.
  Başka modülün tablosuna doğrudan sorgu YAZMA.
- Yazma: command handler → domain → repository → aynı transaction'da `outbox.publish(event)`.
- Yan etkiler (bildirim, audit, realtime, webhook, arama) SADECE event consumer'larında.
- `issues.version` ile optimistic locking; çakışma → `ConflictError` (409).
- Dış girdi: Zod. İç hata: `AppError` alt sınıfları (`NotFoundError`, `ForbiddenError`,
  `ValidationError`, `ConflictError`). HTTP eşlemesi `apps/api/src/plugins/error-mapper.ts`.
- ID: UUIDv7 (`packages/core/ids.ts`). Zaman: UTC timestamptz. Clock inject edilir (test için).
- Migration: `packages/db/migrations/NNNN_<ad>.sql` elle yazılır; mevcut migration DÜZENLENMEZ.

## Kod stili
- TypeScript strict, `any` yasak, named export, `import type` kullan.
- Fonksiyonlar küçük; domain katmanı DB/HTTP bilmez.
- Test: Vitest. Her use-case için unit; her repository için integration (gerçek Postgres).
- Test dosyası kaynağın yanında değil, `test/unit` ve `test/integration` altında.
- Commit mesajı: `feat(issues): ...`, `fix(workflow): ...`, `chore: ...`

## Çalışma şekli
- Büyük iş: önce plan yaz, onay iste, sonra uygula.
- Bir modülü uygularken sıra: migration → domain → repository → application → http → test.
- Bitirmeden `pnpm typecheck && pnpm lint && pnpm test` yeşil olmalı.
- Emin olmadığın tasarım kararını sorma yerine docs/adr/ oku; yoksa 2-3 seçenek sun, birini öner.
- Yeni domain event eklediysen docs/events.md'yi güncelle.

## Yapma
- İş kuralını route/controller'a koyma.
- ORM relation magic'ine güvenme; açık join yaz.
- `SELECT *` ile büyük tabloları çekme; keyset pagination kullan.
- Test'te gerçek Redis yerine mock kullanma (testcontainers var).
- `pnpm db:reset` ve `rm -rf` komutlarını onaysız çalıştırma.
```

**Alt klasör CLAUDE.md'leri** (isteğe bağlı ama faydalı): `packages/db/CLAUDE.md` içine
migration kuralları, `apps/web/CLAUDE.md` içine UI kuralları (Tailwind, bileşen kütüphanesi,
data-fetching pattern'i) koy. Claude Code o klasörde çalışırken otomatik yükler.

### 5.2 Skills / slash komutları

Slash komutları ve skill'ler birleşti; `.claude/skills/<ad>/SKILL.md` dosyası `/ad` komutu
olur. Frontmatter'daki `description` Claude'un otomatik tetiklemesi için kullanılır.

**`.claude/skills/plan-module/SKILL.md`**
```markdown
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
```

**`.claude/skills/implement-module/SKILL.md`**
```markdown
---
name: implement-module
description: Onaylanmış plana göre bir modülü migration→domain→repo→app→http→test sırasıyla uygular
---
Modül: $ARGUMENTS

Önkoşul: docs/modules/$ARGUMENTS.plan.md var ve onaylı. Yoksa dur, /plan-module öner.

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
```

**`.claude/skills/new-migration/SKILL.md`**
```markdown
---
name: new-migration
description: Numaralı, geri alınabilir SQL migration dosyası oluşturur
---
Açıklama: $ARGUMENTS

1. packages/db/migrations/ içindeki son numarayı bul, +1 ver.
2. `NNNN_<slug>.sql` oluştur: `-- up` ve `-- down` bölümleri.
3. Her yeni tabloda: id uuid pk (uuidv7), tenant_id uuid not null, created_at/updated_at timestamptz.
4. RLS: `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` + tenant policy ekle (packages/db/rls.sql şablonu).
5. Gerekli index'leri gerekçesiyle yorum satırında yaz.
6. packages/db/src/schema/ altında Drizzle şemasını güncelle.
7. `pnpm db:migrate` çalıştır, hata varsa düzelt.
```

**`.claude/skills/write-tests/SKILL.md`**
```markdown
---
name: write-tests
description: Verilen dosya/modül için eksik testleri yazar (unit + integration)
---
Hedef: $ARGUMENTS

1. Hedefteki public fonksiyonları ve dallanmaları listele.
2. Mevcut testleri oku; kapsanmayan davranışları çıkar.
3. Unit: domain ve application katmanı; repository'yi in-memory fake ile değiştir.
4. Integration: repository'ler için testcontainers Postgres; her test kendi tenant'ını oluşturur.
5. Edge case'ler: boş girdi, yetkisiz kullanıcı, farklı tenant, concurrent update (version), büyük veri.
6. Çalıştır, hepsi yeşil olana kadar düzelt. Kırmızı bırakma.
```

**`.claude/skills/review-pr/SKILL.md`**
```markdown
---
name: review-pr
description: Mevcut branch'in diff'ini mimari kurallar, güvenlik ve performans açısından inceler
---
1. `git diff main...HEAD` al.
2. security-reviewer ve perf-reviewer subagent'larını paralel çalıştır.
3. CLAUDE.md "Mimari kurallar" listesine göre ihlalleri tek tek işaretle.
4. Bulguları önem sırasına göre (blocker / major / minor) listele; her biri için dosya:satır ve öneri.
5. Düzeltme yapma; sadece rapor ver.
```

### 5.3 Subagent'lar

**`.claude/agents/db-architect.md`**
```markdown
---
name: db-architect
description: PostgreSQL şema tasarımı, index ve sorgu planı uzmanı. Migration ve ağır sorgular için çağır.
tools: Read, Grep, Glob, Bash
---
Sen PostgreSQL 16 uzmanısın. Görev geldiğinde:
- Tablo tasarımını normalizasyon, JSONB kullanımı, index seçimi (btree/GIN/partial), FK ve
  cascade davranışı açısından değerlendir.
- Ağır sorgular için `EXPLAIN (ANALYZE, BUFFERS)` çıktısı iste veya MCP ile çalıştır.
- Multi-tenant: her sorguda tenant_id'nin index'in ilk sütunu olup olmadığını kontrol et.
- Somut DDL ve alternatif öner; her önerinin trade-off'unu yaz.
```

**`.claude/agents/security-reviewer.md`**
```markdown
---
name: security-reviewer
description: Yetki atlama, tenant sızıntısı, injection, secret yönetimi incelemesi yapar
tools: Read, Grep, Glob
---
Diff'i veya verilen dosyaları şu listeye göre incele:
1. Tenant izolasyonu: tenant_id filtresi olmayan sorgu var mı? RLS bypass eden raw SQL var mı?
2. Yetki: her command handler `authz.can()` çağırıyor mu? Obje-seviyesi (issue) kontrol var mı?
3. Injection: JQL compiler string interpolation yapıyor mu? Tüm parametreler bind ediliyor mu?
4. Webhook: HMAC imza doğrulaması timing-safe mi? Replay koruması var mı?
5. Secret: token/secret düz metin loglanıyor mu? Şifreleniyor mu?
6. Mass assignment: zod şeması `strict()` mi?
Bulguları OWASP kategorisiyle, dosya:satır ve düzeltme örneğiyle raporla.
```

**`.claude/agents/test-writer.md`**
```markdown
---
name: test-writer
description: Verilen kod için kapsamlı Vitest testleri yazar; fake/testcontainers kullanır
tools: Read, Write, Edit, Bash, Grep, Glob
---
Hedef kodu oku, davranış listesi çıkar, her davranış için test yaz. Kurallar:
- Test adı davranışı anlatır: "rejects transition when validator fails"
- Arrange/Act/Assert; her testte tek kavram.
- Integration testler kendi tenant'ını yaratır ve temizler.
- Concurrency testleri için Promise.all ile paralel çağrı + version kontrolü.
```

**`.claude/agents/perf-reviewer.md`**
```markdown
---
name: perf-reviewer
description: N+1, eksik index, büyük payload, gereksiz transaction inceler
tools: Read, Grep, Glob, Bash
---
Diff'teki her repository/query için: döngü içinde sorgu var mı, index kullanılıyor mu
(EXPLAIN çalıştır), pagination var mı, JSONB üzerinde filtre index'siz mi? Somut öneri ver.
```

### 5.4 Hook'lar (`.claude/settings.json`)

```json
{
  "permissions": {
    "allow": [
      "Bash(pnpm *)",
      "Bash(git status)", "Bash(git diff *)", "Bash(git log *)", "Bash(git add *)", "Bash(git commit *)",
      "Bash(docker compose *)"
    ],
    "deny": [
      "Bash(rm -rf *)",
      "Bash(git push --force *)",
      "Bash(pnpm db:reset)"
    ]
  },
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          { "type": "command", "command": "pnpm exec prettier --write \"$CLAUDE_FILE_PATH\" 2>/dev/null || true" }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "pnpm typecheck 2>&1 | tail -20" }
        ]
      }
    ]
  }
}
```

> Hook event adları ve `$CLAUDE_FILE_PATH` benzeri değişkenler sürüme göre değişebilir;
> kurmadan önce https://docs.claude.com/en/docs/claude-code/hooks sayfasını kontrol et.
> Amaç: her düzenlemeden sonra format, her turn sonunda typecheck.

### 5.5 MCP sunucuları (`.mcp.json`)

```json
{
  "mcpServers": {
    "postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://orbit:orbit@localhost:5432/orbit_dev"]
    },
    "playwright": {
      "command": "npx",
      "args": ["-y", "@playwright/mcp@latest"]
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" }
    }
  }
}
```

Kullanım: Postgres MCP ile Claude Code `EXPLAIN ANALYZE` çalıştırıp index kararı verir;
Playwright MCP ile tahtayı gerçekten sürükleyip test eder; GitHub MCP ile PR açar.

### 5.6 Prompt yazma kuralları ve genel şablon

**İyi bir Claude Code prompt'u 6 bölümden oluşur:**

```
BAĞLAM: Hangi modül, hangi dosyalar, hangi ADR. (@ ile dosya referansı ver)
GÖREV: Tek cümlede ne istiyorsun.
KISITLAR: Neye dokunma, hangi pattern'i kullan, performans sınırı.
KABUL KRİTERLERİ: Bitti sayılması için maddeler (test yeşil, endpoint çalışıyor, vb.)
ÇIKTI: Dosya listesi mi, PR mı, sadece plan mı.
ÇALIŞMA ŞEKLİ: "Önce plan, onayımdan sonra uygula" / "Doğrudan uygula" / "Sadece araştır"
```

**Kurallar:**
1. **Bir prompt = bir iş birimi.** "Workflow modülünü yap" değil; "workflow_transitions tablosu
   ve transition komutunu yaz" gibi.
2. **Plan Mode kullan** (arayüzde mod değiştirme kısayolu ile). Tasarım gerektiren her işte önce
   plan, sonra kod.
3. **Referansları @ ile ver:** `@docs/modules/M2-workflow.md @packages/modules/issues/src/index.ts`
4. **"Düşün" tetikleyicileri:** karmaşık tasarımda "bu konuda derinlemesine düşün, alternatifleri
   karşılaştır" de.
5. **Kabul kriterini yaz.** Yazmazsan Claude "bitti" der, sen "eksik" dersin.
6. **Test-first iste:** "önce başarısız olan testi yaz, sonra geçir."
7. **Küçük commit iste:** "her mantıksal adımda commit at, mesajı conventional commits."
8. **Kararları dokümante ettir:** "verdiğin tasarım kararlarını docs/adr/ altına ADR olarak yaz."

### 5.7 Oturum ve context yönetimi

- **Her modül için yeni oturum** (`/clear`). Uzun oturumlarda erken talimatlar silikleşir.
- **Paralel modüller için git worktree:** `git worktree add ../orbit-m4 feature/m4-jql` → o klasörde
  ayrı Claude Code oturumu. Bağımsız modüller (M4 ve M6 gibi) paralel ilerler.
- **`docs/modules/<M>.plan.md` dosyaları oturumlar arası hafızadır.** Yeni oturumda
  "@docs/modules/M2-workflow.plan.md'yi oku ve kaldığımız yerden devam et" yeter.
- **Büyük çıktıları dosyaya yazdır**, chat'e değil.
- **Yarıda kalan işi `--resume`** ile aç veya plan dosyasındaki "Durum" bölümünü güncellet.

---

## 6. Fazlar ve bağımlılık grafiği

Sıralama gerekçesi: **kimlik/tenant** olmadan hiçbir şey test edilemez; **audit** erken
gelmeli çünkü JQL `WAS`, raporlardaki cycle-time ve bildirim "ne değişti" bilgisi ona dayanır;
**workflow** tahtadan önce gelmeli çünkü tahta sütunları status'e bağlanır.

```
Faz 0  Temel altyapı ─────┐
Faz 1  M7 Tenant+Identity+RBAC (çekirdek) ──┐
Faz 2  M1 Projeler, alanlar, issue ──────────┼──► Faz 3  M9 Audit trail
                                              │         │
                                              │         ▼
                                              ├──► Faz 4  M2 Workflow FSM
                                              │         │
                                              │         ▼
                                              ├──► Faz 5  M3 Board + Rank + Realtime
                                              │
                                              ├──► Faz 6  M4 JQL  ◄── (M9 WAS/CHANGED için)
                                              │
                                              ├──► Faz 7  M6 Hiyerarşi + DAG
                                              │
                                              ├──► Faz 8  M10 Bildirim + Mention ◄── (M9, M7)
                                              │
                                              ├──► Faz 9  M8 Worklog + Raporlar ◄── (M9, M2)
                                              │
                                              └──► Faz 10 M5 VCS + Webhook ◄── (M2 smart commit)
Faz 11 Hardening: perf, RLS denetimi, yük testi, ABAC, issue security, SSO
```

**Paralel çalıştırılabilir çiftler** (ayrı worktree'de): Faz 6 ‖ Faz 7, Faz 8 ‖ Faz 9,
Faz 10 çoğu şeyden bağımsız.

### Faz 0 — Temel altyapı (Claude Code prompt'ları)

**P0.1 — Monorepo iskeleti**
```
Bölüm 3'teki repo yapısını kur: pnpm workspaces + Turborepo, TypeScript strict base config,
ESLint + Prettier, Vitest, apps/api (Fastify, health endpoint), apps/worker (BullMQ boş
worker), apps/web (Next.js boş sayfa), packages/core (AppError sınıfları, uuidv7, Clock
arayüzü, Result tipi), packages/db (Drizzle + drizzle-kit, docker-compose ile Postgres 16 ve
Redis 7). `pnpm dev`, `pnpm test`, `pnpm typecheck`, `pnpm lint` çalışır olmalı.
GitHub Actions CI: install → typecheck → lint → test. Her adımda commit at.
Kabul: temiz clone'da `pnpm install && pnpm typecheck && pnpm test` yeşil.
```

**P0.2 — Tenant-scoped DB client + RLS altyapısı**
```
@packages/db için: 
1. `db.tenant(tenantId)` fonksiyonu: transaction açar, `SET LOCAL app.tenant_id = $1`
   çalıştırır, callback'e Drizzle tx verir.
2. `packages/db/rls.sql`: her tabloya uygulanacak standart policy şablonu
   (`USING (tenant_id = current_setting('app.tenant_id')::uuid)`).
3. Uygulama DB kullanıcısı `orbit_app` tablo sahibi OLMASIN (RLS bypass'ı engelle);
   migration kullanıcısı ayrı.
4. Integration test: iki tenant oluştur, birinin client'ıyla diğerinin satırını okumayı dene, boş dönmeli.
Önce plan ver, onayımdan sonra uygula.
```

**P0.3 — Outbox + event bus**
```
Event-driven altyapı: `outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type,
payload jsonb, occurred_at, published_at null)`. `outbox.publish(tx, event)` aynı transaction'da
insert eder. apps/worker'da relay: her 200ms `published_at IS NULL` satırları `FOR UPDATE SKIP
LOCKED` ile çek, Redis Streams'e yaz, işaretle. Consumer tarafı: `defineConsumer(eventType,
handler)` yardımcı fonksiyonu; `processed_events (consumer, event_id)` ile idempotency.
docs/events.md'yi oluştur (şimdilik boş katalog). Unit + integration test yaz.
```

---

## 7. Modül detayları

---

### M1 — Dinamik Şema ve Esnek Veri Modeli (Hybrid JSONB & Schema Validation)

#### Problem
Jira'da her issue tipinin farklı alanları var; kullanıcılar runtime'da yeni alan tanımlar.
Her yeni alan için `ALTER TABLE` yapılamaz (multi-tenant, binlerce alan). Ama tamamen şemasız
gidersen filtreleme/sıralama/validasyon çöker.

#### Tasarım kararı: Hybrid
- **Sistem alanları** (summary, status, assignee, priority, created…) → gerçek sütunlar. Hızlı,
  index'li, FK'lı.
- **Özel alanlar** → `issues.custom_fields JSONB` (`{ "<field_id>": value }`). Anahtar olarak
  field **id** kullan, ad değil (ad değişebilir).
- **Sık filtrelenen özel alanlar** → `issue_field_index` tablosu (EAV benzeri, sadece
  "indexable=true" işaretli alanlar için). JSONB'den event ile senkron tutulur.
  Alternatif: Postgres *generated column* + expression index — tenant başına alan sayısı azsa yeterli.
- **Validasyon** → alan tanımlarından derlenmiş Zod şeması (tenant+issue_type başına, cache'li).

**Neden EAV değil (Jira'nın yaptığı gibi)?** EAV okumada N join gerektirir, JSONB tek satırda
tüm alanı verir. Neden sadece JSONB değil? Sıralama/aralık sorguları JSONB'de yavaş ve tip
belirsiz. Hybrid ikisini de alır.

#### Veri modeli
```sql
-- Alan tanımı (tenant genelinde; proje bazlı override ayrı tabloda)
CREATE TABLE field_definitions (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  key           text NOT NULL,            -- makine adı: "story_points", JQL'de kullanılır
  name          text NOT NULL,            -- görünen ad
  type          text NOT NULL,            -- text|textarea|number|date|datetime|select|multiselect|
                                          -- user|multiuser|url|checkbox|labels|cascading_select
  config        jsonb NOT NULL DEFAULT '{}', -- select: {options:[{id,label,color,archived}]}, number:{min,max,decimals}
  is_system     boolean NOT NULL DEFAULT false,
  is_indexable  boolean NOT NULL DEFAULT false,
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key)
);

-- Issue tipi
CREATE TABLE issue_types (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, project_id uuid,  -- null = tenant şablonu
  name text NOT NULL, icon text, hierarchy_level int NOT NULL DEFAULT 0, -- 2=epic,1=story,0=subtask (M6)
  archived_at timestamptz
);

-- "Screen": bir issue tipinde hangi alan, hangi sırada, zorunlu mu, hangi bağlamda
CREATE TABLE issue_type_fields (
  tenant_id uuid NOT NULL, issue_type_id uuid NOT NULL, field_id uuid NOT NULL,
  context text NOT NULL DEFAULT 'edit',   -- create|edit|view|transition:<id>
  position int NOT NULL,
  required boolean NOT NULL DEFAULT false,
  default_value jsonb,
  PRIMARY KEY (tenant_id, issue_type_id, field_id, context)
);

CREATE TABLE projects (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, key text NOT NULL, name text NOT NULL,
  issue_counter bigint NOT NULL DEFAULT 0,   -- PROJ-123 üretimi
  lead_id uuid, archived_at timestamptz,
  UNIQUE (tenant_id, key)
);

CREATE TABLE issues (
  id            uuid PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  project_id    uuid NOT NULL REFERENCES projects(id),
  key           text NOT NULL,                     -- "PROJ-123"
  seq           bigint NOT NULL,                   -- 123 (sıralama için)
  issue_type_id uuid NOT NULL REFERENCES issue_types(id),
  status_id     uuid NOT NULL,                     -- M2
  workflow_version_id uuid NOT NULL,               -- M2
  summary       text NOT NULL,
  description   jsonb,                             -- TipTap JSON
  description_text text,                           -- FTS için düz metin (trigger/app ile)
  priority      text,
  assignee_id   uuid, reporter_id uuid NOT NULL,
  parent_id     uuid REFERENCES issues(id),        -- M6
  rank          text NOT NULL,                     -- M3 lexorank
  labels        text[] NOT NULL DEFAULT '{}',
  custom_fields jsonb NOT NULL DEFAULT '{}',
  version       int NOT NULL DEFAULT 1,            -- optimistic lock
  resolved_at   timestamptz, archived_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  search_vector tsvector GENERATED ALWAYS AS (
     setweight(to_tsvector('simple', coalesce(summary,'')), 'A') ||
     setweight(to_tsvector('simple', coalesce(description_text,'')), 'B')) STORED,
  UNIQUE (tenant_id, project_id, seq)
);
CREATE INDEX issues_tenant_project_status ON issues (tenant_id, project_id, status_id);
CREATE INDEX issues_tenant_assignee ON issues (tenant_id, assignee_id) WHERE archived_at IS NULL;
CREATE INDEX issues_rank ON issues (tenant_id, project_id, rank);
CREATE INDEX issues_custom_gin ON issues USING gin (custom_fields jsonb_path_ops);
CREATE INDEX issues_search ON issues USING gin (search_vector);
CREATE INDEX issues_labels ON issues USING gin (labels);

-- Hybrid: sıralanabilir/filtrelenebilir özel alanlar için tipli index tablosu
CREATE TABLE issue_field_index (
  tenant_id uuid NOT NULL, issue_id uuid NOT NULL, field_id uuid NOT NULL,
  value_text text, value_num numeric, value_date timestamptz, value_ref uuid,
  PRIMARY KEY (tenant_id, field_id, issue_id)
);
CREATE INDEX ifi_num  ON issue_field_index (tenant_id, field_id, value_num);
CREATE INDEX ifi_date ON issue_field_index (tenant_id, field_id, value_date);
CREATE INDEX ifi_text ON issue_field_index (tenant_id, field_id, value_text);
```

#### Algoritmalar
**Şema derleyici (`fields/schema-compiler.ts`)**
```
compileSchema(tenantId, issueTypeId, context) -> ZodObject
  1. cache key = `${tenantId}:${issueTypeId}:${context}:${fieldsVersion}`  (fieldsVersion tenant'ta artan sayaç)
  2. issue_type_fields JOIN field_definitions → alan listesi
  3. her alan için tip→zod eşlemesi:
       number   → z.number().min(cfg.min).max(cfg.max)
       select   → z.enum(option ids)   (archived option'lar edit'te kabul, create'te red)
       user     → z.string().uuid()  + sonradan async: kullanıcı tenant'ta mı?
       date     → z.string().date()
       cascading→ z.object({parent, child}).refine(child parent'ın çocuğu mu)
  4. required && context==='create' → zorunlu, değilse optional().nullable()
  5. .strict()  → tanımsız alan anahtarı reddedilir
```

**Issue key üretimi (yarış koşulsuz)**
```sql
UPDATE projects SET issue_counter = issue_counter + 1
WHERE id = $1 AND tenant_id = $2 RETURNING issue_counter;
-- aynı transaction içinde issue insert; satır kilidi doğal olarak serileştirir
```

**Alan değeri güncelleme akışı**
```
UpdateIssueFields(issueId, patch, expectedVersion)
  1. issue'yu yükle (FOR UPDATE), version kontrol → ConflictError
  2. schema = compileSchema(...'edit'); schema.partial().parse(patch)
  3. before = snapshot(issue) ; merge patch → custom_fields = jsonb || patch
  4. is_indexable alanlar için issue_field_index upsert/delete
  5. version+1, updated_at
  6. outbox.publish('issue.updated', {issueId, changes: diff(before, after), version})  → M9, M10, M3
```

#### Şema evrimi (kritik edge case'ler)
| Durum | Davranış |
|---|---|
| Alan silme | `archived_at` set; veri JSONB'de kalır; screen'den düşer; JQL'de "archived field" uyarısı |
| Tip değiştirme (text→number) | Yasak; yeni alan oluştur + isteğe bağlı "migrate values" job'u (dönüştürülebilenleri taşır, kalanları rapor) |
| Select option silme | `archived: true`; mevcut değerler korunur, yeni seçimde çıkmaz |
| Alan adını değiştirme | Sadece `name`; `key` ve `id` sabit → JQL/JSON bozulmaz |
| Zorunlu yapma | Mevcut issue'lar etkilenmez; sadece create/transition'da zorlanır |
| Proje bazlı override | `issue_type_fields.project_id` (opsiyonel) ile aynı tip farklı projede farklı screen |
| Default değer | create'te schema parse öncesi merge; user tipi için `currentUser` özel token'ı |
| Büyük JSONB | 64KB üstü custom_fields → validasyon hatası; rich text alanları ayrı tabloya (v2) |

#### API yüzeyi
```
GET    /projects/:key/issue-types
GET    /fields                          ?type=&archived=
POST   /fields                          {key,name,type,config,is_indexable}
PATCH  /fields/:id
POST   /fields/:id/archive
PUT    /issue-types/:id/screens/:context   [{field_id, position, required, default_value}]
GET    /issue-types/:id/schema/:context    → JSON Schema (frontend form üretimi için)
POST   /projects/:key/issues               {issue_type_id, summary, fields:{...}}
GET    /issues/:key
PATCH  /issues/:key                        {version, fields:{...}}
POST   /issues/bulk                        {issue_keys[], fields:{...}}  → job
```

#### Test stratejisi
- Unit: schema-compiler için her alan tipi × context (create/edit) matrisi; strict() ihlali;
  cascading select geçersiz child.
- Integration: concurrent create → benzersiz seq (100 paralel insert); custom_fields GIN ile
  `@>` sorgusu; issue_field_index senkronu; version conflict.
- Property test (fast-check): rastgele alan tanımı seti → derlenen şema rastgele geçerli
  değeri kabul, geçersizi red.

#### Kabul kriterleri
- [ ] Tenant admin UI olmadan API ile alan tanımlayıp bir issue'ya değer yazabiliyor
- [ ] `GET /issue-types/:id/schema/create` frontend form üretmeye yeten JSON Schema dönüyor
- [ ] 100 paralel issue create → 100 farklı key, boşluk yok
- [ ] Indexable numeric alan üzerinde `ORDER BY` index kullanıyor (EXPLAIN ile doğrulandı)
- [ ] Şema evrimi tablosundaki 8 senaryonun integration testi var

#### Claude Code prompt zinciri

**M1-P1 (Plan Mode)**
```
@docs/modules/M1-fields.md @docs/adr/ @packages/db/src/schema/

M1 "Dinamik Şema" modülünü tasarla. Hybrid yaklaşım: sistem alanları gerçek sütun, özel
alanlar issues.custom_fields JSONB (anahtar = field id), sık filtrelenen alanlar için
issue_field_index tablosu, Zod şema derleyici (tenant+issue_type+context başına cache'li).

Derinlemesine düşün ve şunları karşılaştır: (a) sadece JSONB + expression index,
(b) JSONB + issue_field_index, (c) tam EAV. Okuma/yazma/filtreleme/şema-evrimi maliyeti
açısından tablo yap, birini öner.

Çıktı: docs/modules/M1-fields.plan.md — tablolar (DDL), Zod derleyici algoritması, şema evrimi
senaryoları (silme, tip değişimi, option arşivleme, zorunlu yapma), command/query listesi,
endpoint listesi, test planı. Kod yazma.
```

**M1-P2 (Uygulama — DB + domain)**
```
@docs/modules/M1-fields.plan.md onaylandı. /implement-module fields

Bu turda sadece: migration (field_definitions, issue_types, issue_type_fields, projects,
issues, issue_field_index + RLS + index'ler), packages/modules/fields/src/domain (FieldType
union, FieldDefinition, Screen), schema-compiler.ts (tüm alan tipleri), ve bunların unit
testleri. Her alan tipi için en az 3 test (geçerli, geçersiz, sınır).
Issue tarafına dokunma. Bitince `pnpm --filter @orbit/fields test` çıktısını göster.
```

**M1-P3 (Uygulama — issues modülü)**
```
@packages/modules/fields/src/index.ts @docs/modules/M1-fields.plan.md

packages/modules/issues modülünü yaz: CreateIssue, UpdateIssueFields (optimistic lock +
partial patch + issue_field_index senkronu), ArchiveIssue command'leri; GetIssueByKey query;
issue key üretimi için projects.issue_counter UPDATE...RETURNING deseni; her yazmada
outbox.publish('issue.created'|'issue.updated', {..., changes}) — changes formatı için
docs/events.md'ye `FieldChange {field_id, from, to}` tipini ekle.

Integration testleri testcontainers ile: 100 paralel create → benzersiz seq; version
conflict → ConflictError; farklı tenant client'ı issue'yu göremez.
HTTP route'larını da ekle (zod-openapi). Önce testleri yaz, sonra geçir.
```

**M1-P4 (Şema evrimi + review)**
```
Şema evrimi senaryolarını uygula: ArchiveField, ArchiveSelectOption, SetFieldRequired,
MigrateFieldValues (text→number denemesi, dönüşemeyenleri raporlayan job). Her biri için
integration test. Sonra /review-pr çalıştır, blocker'ları düzelt, ADR-000X "Hybrid field
storage" dosyasını yaz.
```

---

### M2 — İş Akışları ve Durum Yönetimi (Finite State Machine & Workflow Engine)

#### Problem
Her proje/issue tipi farklı durumlar ve geçişler ister. Geçişlerin koşulu (kim yapabilir),
doğrulayıcısı (hangi alanlar dolu olmalı) ve son işlemleri (assignee'yi değiştir, resolution
set et, webhook at) olmalı. Workflow değişince mevcut issue'lar bozulmamalı.

#### Tasarım kararı
- Workflow **versiyonlanır ve yayınlandıktan sonra immutable**. Issue `workflow_version_id`
  taşır. Yeni versiyon yayınlanınca "status mapping" ile migration job'u çalışır.
- Koşul/validator/post-function'lar **JSON DSL** ile tanımlanır, kodda **registry** ile
  genişletilir (plugin noktası). XState gibi kütüphane yerine kendi hafif motorumuz: durum
  DB'de, kütüphane makine tanımını runtime'da üretemez.
- Status'ler **kategori** taşır (`TODO | IN_PROGRESS | DONE`) → tahta sütunları, raporlar ve
  `resolved_at` bu kategoriye bakar.

#### Veri modeli
```sql
CREATE TABLE statuses (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL,
  name text NOT NULL, category text NOT NULL CHECK (category IN ('TODO','IN_PROGRESS','DONE')),
  color text, archived_at timestamptz,
  UNIQUE (tenant_id, name)
);

CREATE TABLE workflows (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text NOT NULL, description text,
  archived_at timestamptz
);

CREATE TABLE workflow_versions (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, workflow_id uuid NOT NULL REFERENCES workflows(id),
  version int NOT NULL,
  definition jsonb NOT NULL,        -- {statuses:[...ids], initial_status_id, transitions:[...]}
  published_at timestamptz,         -- null = draft (düzenlenebilir)
  created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, version)
);

-- definition.transitions[i] şekli (JSONB içinde):
-- {
--   "id": "t_start", "name": "Start progress",
--   "from": ["s_todo"] | null (null = global transition, her yerden),
--   "to": "s_inprogress",
--   "conditions":    [{"type":"hasPermission","permission":"issue.transition"},
--                     {"type":"isAssignee"} ],            -- hepsi true olmalı (any/all destekli)
--   "validators":    [{"type":"fieldRequired","field":"resolution"},
--                     {"type":"fieldMatches","field":"priority","in":["high","critical"]}],
--   "postFunctions": [{"type":"assignTo","who":"currentUser"},
--                     {"type":"setField","field":"resolution","value":null},
--                     {"type":"emitEvent","name":"custom.qa_requested"}],
--   "screen": "transition:t_start"   -- M1 issue_type_fields.context
-- }

CREATE TABLE workflow_schemes (          -- proje + issue tipi → workflow
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, issue_type_id uuid,  -- null = varsayılan
  workflow_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, project_id, issue_type_id)
);
```

#### Motor algoritması
```
Transition(issueKey, transitionId, actor, input, expectedVersion):
  tx:
    issue   = load FOR UPDATE; check version
    wfv     = load workflow_versions(issue.workflow_version_id)   (cache: immutable → sonsuz TTL)
    t       = wfv.transitions.find(id)  ; yoksa NotFound
    if t.from != null && issue.status_id ∉ t.from → InvalidTransition
    ctx     = {issue, actor, input, project, permissions: authz.effective(actor, project)}
    for c in t.conditions: if !registry.condition[c.type].evaluate(ctx, c) → Forbidden(c)
    schema  = fields.compileSchema(issue_type, t.screen)  ; schema.parse(input.fields)
    for v in t.validators: registry.validator[v.type].validate(ctx, v) → ValidationError list
    if errors → throw (hepsini birden döndür)
    before  = snapshot(issue)
    apply: status_id = t.to ; merge input.fields ; if category(t.to)=='DONE' resolved_at=now
           else if leaving DONE → resolved_at=null
    for pf in t.postFunctions: registry.postFunction[pf.type].apply(ctx, pf)   -- SENKRON olanlar (setField, assign)
    version++ ; save
    outbox.publish('issue.transitioned', {issueId, from, to, transitionId, actor, changes, version})
  -- ASENKRON post function'lar (webhook, emitEvent) event consumer'da çalışır
```

**Registry (genişleme noktası)**
```ts
interface Condition { type: string; evaluate(ctx, cfg): boolean | Promise<boolean> }
registry.register('hasPermission', ...); registry.register('isAssignee', ...);
registry.register('fieldEquals', ...); registry.register('inGroup', ...);
registry.register('subtasksAllDone', ...);   // M6'ya bağımlı, lazy
```

**Available transitions (UI için)**
```
availableTransitions(issue, actor) → koşulları geçen transition listesi (validator çalıştırılmaz;
UI'da buton görünür, tıklayınca validator hatası alır — Jira davranışı)
```

**Workflow versiyon migration'ı**
```
PublishWorkflowVersion(newVersion, statusMapping: {oldStatusId → newStatusId}):
  1. draft → published_at = now
  2. job: ilgili scheme'deki tüm issue'ları chunk'lar halinde (1000) gez:
     status_id = mapping[status] ; workflow_version_id = new ; version++ ;
     outbox 'issue.workflow_migrated' (audit'e "Workflow updated" olarak düşer)
  3. eski versiyon issue kalmayınca archive edilebilir
```

#### Edge case'ler
- Aynı status'e geçiş (self transition): izinli — "re-open comment" gibi post-function için.
- Global transition (`from: null`) + hedef zaten mevcut status → no-op mu hata mı? Config: `allowSelf`.
- Bulk transition: her issue ayrı transaction, sonuç raporu {ok[], failed[{key, reason}]}.
- Sub-task'ın parent'ı DONE olduğunda → policy: engelle / uyar / otomatik taşı (M6 ile).
- Transition sırasında alan validasyonu + workflow validator'ı çakışırsa: önce alan (şema),
  sonra iş kuralı; tüm hatalar tek response'ta.
- Draft workflow'da issue olamaz; scheme sadece published versiyona bağlanır.
- Resolution alanı: DONE kategorisine girince zorunlu, çıkınca temizlenir (post-function ile).
- Yarış: iki kullanıcı aynı anda farklı transition → version ile biri 409 alır.

#### API
```
GET  /statuses | POST /statuses
GET  /workflows | POST /workflows | GET /workflows/:id/versions
POST /workflows/:id/versions            (draft oluştur, önceki versiyondan kopya)
PUT  /workflows/:id/versions/:v          (draft düzenle: definition)
POST /workflows/:id/versions/:v/validate (grafik doğrulama: ulaşılamayan status, initial yok…)
POST /workflows/:id/versions/:v/publish  {statusMapping}
PUT  /projects/:key/workflow-scheme      [{issue_type_id, workflow_id}]
GET  /issues/:key/transitions            → available
POST /issues/:key/transitions/:tid       {version, fields}
POST /issues/bulk-transition
```

#### Test stratejisi
- Unit: motor için tablo-tabanlı testler (from/to/condition/validator kombinasyonları);
  registry her tip için ayrı; graph validator (ulaşılamayan durum, eksik initial).
- Integration: transition + outbox event; concurrent transition → 409; publish + migration job.
- E2E: UI'da transition butonunun görünürlüğü.

#### Kabul kriterleri
- [ ] Varsayılan workflow seed'i (To Do → In Progress → In Review → Done) her yeni projede
- [ ] Koşul/validator/post-function registry'sine yeni tip eklemek tek dosya
- [ ] Workflow yayınlama migration'ı 10k issue'yu 1 dk altında taşıyor
- [ ] `resolved_at` DONE kategorisiyle tutarlı (property test)

#### Claude Code prompt zinciri

**M2-P1 (Plan Mode)**
```
@docs/modules/M2-workflow.md @packages/modules/issues/src/index.ts @docs/events.md

Workflow motorunu tasarla: statuses (kategori), workflows, immutable workflow_versions
(definition JSONB: transitions[from[]|null,to,conditions[],validators[],postFunctions[],screen]),
workflow_schemes. Koşul/validator/post-function için JSON DSL + kod registry'si.
Transition algoritmasını adım adım yaz (FOR UPDATE, version, koşul→şema→validator→apply→
senkron pf→outbox; asenkron pf consumer'da). Versiyon yayınlama + status mapping migration job'u.
Alternatif olarak XState kullanımını değerlendir ve neden kendi motorumuzu yazdığımızı ADR'de
gerekçelendir. Edge case listesi: self transition, global transition, bulk, subtask-parent,
draft'ta issue. Çıktı: docs/modules/M2-workflow.plan.md. Kod yazma.
```

**M2-P2**
```
/implement-module workflow — bu turda migration + domain (WorkflowDefinition parse/validate
zod şeması, graph validator) + registry altyapısı + 6 temel condition/validator/postFunction
(hasPermission, isAssignee, fieldEquals, fieldRequired, assignTo, setField). Unit testler
tablo-tabanlı olsun (vitest `test.each`). Issue transition komutunu HENÜZ yazma.
```

**M2-P3**
```
@packages/modules/workflow/src/index.ts

TransitionIssue command'ini yaz (plan'daki algoritma birebir). availableTransitions query.
Issue create akışına initial_status ve workflow_version_id atamasını ekle (scheme lookup).
Integration testler: başarılı transition + outbox event içeriği; koşul fail → 403; validator
fail → 422 tüm hatalar; 2 paralel transition → biri 409; DONE'a girince resolved_at set,
çıkınca null. HTTP route'ları ekle.
```

**M2-P4**
```
PublishWorkflowVersion + status mapping migration job'unu (BullMQ, 1000'lik chunk, resumable)
yaz; 10k issue'luk seed ile süre ölç. Varsayılan workflow seed'ini projects.create akışına bağla.
BulkTransition endpoint'i. /review-pr çalıştır; db-architect subagent'ına workflow_versions
JSONB boyutu ve cache stratejisini sor.
```

---

### M3 — Tahta Sıralaması ve Senkronizasyon (Lexorank / Fractional Indexing & Real-Time Sync)

#### Problem
Kullanıcı tahtada kartı sürükler; sıra kalıcı olmalı, her sürüklemede tüm kartların
`position` sütununu güncellemek (O(n)) kabul edilemez. Aynı tahtaya bakan 20 kişi
değişikliği anında görmeli; çakışmalar tutarlı çözülmeli.

#### Tasarım kararı
- **Lexorank (string-based fractional indexing).** `rank` sütunu base-62 string. İki kart
  arasına yeni kart eklemek = iki string arasında yeni string üretmek, tek satır güncelleme.
- **Bucket prefix** (`0|`, `1|`, `2|`): Jira'nın yöntemi. String'ler uzayınca (ör. >64 char)
  arka planda "rebalance" job'u kartları bir sonraki bucket'a düzgün aralıklarla yeniden
  yazar; canlı işlemler kilitlenmez.
- **Rank scope = proje** (Jira gibi tek global rank). Board sadece filtre + sütun eşlemesidir;
  aynı issue iki tahtada aynı rank'la görünür.
- **Realtime:** outbox → Redis pub/sub → WebSocket gateway → room (`board:<id>`, `issue:<key>`).
  Client optimistic update yapar, server event'i `version` ile karşılaştırır; stale event'i
  düşürür. Çakışmada server kazanır, UI "güncellendi" toast'ı gösterir.
- Açıklama alanı için **collaborative editing (Yjs)** v2; MVP'de "başkası düzenliyor" kilidi
  (presence) yeterli.

#### Veri modeli
```sql
-- issues.rank text NOT NULL  (M1'de var)  ; index (tenant_id, project_id, rank)

CREATE TABLE boards (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, project_id uuid NOT NULL,
  name text NOT NULL, type text NOT NULL CHECK (type IN ('kanban','scrum')),
  filter_jql text,                         -- M4; null = projedeki hepsi
  swimlane_by text,                        -- 'assignee' | 'epic' | 'priority' | null
  config jsonb NOT NULL DEFAULT '{}'       -- wip limits, card fields
);
CREATE TABLE board_columns (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, board_id uuid NOT NULL,
  name text NOT NULL, position int NOT NULL, wip_min int, wip_max int
);
CREATE TABLE board_column_statuses (      -- bir sütun birden çok status kapsayabilir
  tenant_id uuid NOT NULL, column_id uuid NOT NULL, status_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, column_id, status_id)
);
CREATE TABLE rank_rebalance_jobs (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, bucket int NOT NULL,
  started_at timestamptz, finished_at timestamptz, PRIMARY KEY (tenant_id, project_id)
);
```

#### Lexorank algoritması
```
ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" (base62)
rank formatı: "<bucket>|<string>"   ör. "0|hzzzzz:"
MID = "U"  (alfabenin ortası)

between(prev: string|null, next: string|null) -> string
  prev==null && next==null → "0|" + MID
  prev==null → decrement(next)  : next'ten "biraz küçük" string
  next==null → increment(prev)
  else: karakter karakter yürü; ilk farklı pozisyonda araya sığıyorsa orta karakter,
        sığmıyorsa prev'e karakter ekle (prev + MID). Sonuç prev < r < next (lexicographic) olmalı.

genRankAtEnd(projectId): son rank'ı oku, increment.
genRankAfter(issueId), genRankBefore(issueId), genRankBetween(a,b)

rebalance(projectId):
  advisory lock (tenant, project)
  bucket' = (bucket+1) % 3
  issues ORDER BY rank → i. issue'ya rank = bucket'|base62(i * STEP)  (STEP = 62^3 gibi geniş aralık)
  chunk'lar halinde UPDATE (1000); canlı işlemler yeni bucket'a yazmaya devam edebilir çünkü
  sıralama önce bucket'a bakar → geçiş sırasında karışık bucket sorunu için:
  rebalance süresince yeni rank'lar hedef bucket'ta üretilir (rank_rebalance_jobs kontrolü).
  Tetikleyici: herhangi bir rank uzunluğu > 64 char VEYA haftalık cron.
```

**Move komutu**
```
MoveIssue(issueKey, {columnId?, afterIssueKey?, beforeIssueKey?}, version):
  tx:
    issue FOR UPDATE ; version check
    if columnId && columnId != current:
        targetStatus = board_column_statuses[columnId] → tek status ise o, çok ise input.statusId zorunlu
        workflow.TransitionIssue(... hedef status'e giden transition; bulunamazsa 422 "no transition")
        (WIP limit aşılıyorsa → 422 veya policy 'warn')
    newRank = between(rank(after), rank(before))   -- after/before aynı sütunda olmak zorunda değil, global rank
    issue.rank = newRank ; version++
    outbox 'issue.ranked' {issueId, rank, version, boardId?}
```

#### Realtime mimarisi
```
apps/api  ── ws upgrade ──► RealtimeGateway (ws + Redis adapter)
                                 rooms: board:<id>, issue:<key>, project:<id>, user:<id>
                                 auth: session cookie/JWT; join için authz.can(actor,'project.view')
worker consumer: issue.* event → Redis PUBLISH channel `rt:<tenant>` {room targets, payload}
gateway: subscribe → room'lara yay

Client protokolü (JSON):
  → {t:"join", room:"board:..."}      ← {t:"joined", snapshotVersion}
  ← {t:"issue.updated", key, version, changes}
  ← {t:"issue.ranked",  key, version, rank}
  ← {t:"issue.transitioned", key, version, from, to}
  ← {t:"presence", room, users:[{id, name, editing?:"issue:PROJ-1"}]}
  → {t:"heartbeat"}  (30s)  ; reconnect'te "resync since version" → REST ile tam snapshot

Client reconcile:
  - optimistic: local state güncelle, isteği at
  - event gelince: if event.version <= local.version → drop ; else apply
  - istek 409 dönerse: snapshot çek, toast göster
  - sıralama: rank string'ini client'ta da tut; kart konumunu server rank'ıyla yeniden hesapla
```

#### Edge case'ler
- İki kullanıcı aynı iki kart arasına aynı anda kart bırakır → iki farklı rank üretilir
  (aynı prev/next'ten between deterministik ise AYNI string çıkabilir!). Çözüm: rank
  üretimini aynı transaction'da prev/next'i `FOR SHARE` ile okuyarak yap; eşit rank çıkarsa
  `(rank, id)` ikincil sıralama ile kararlı kalır ve rebalance düzeltir.
- Rebalance sırasında move → yeni bucket'ta üret.
- Filtreli tahta (JQL) → kart komşuları tahtada görünmeyen issue'lar olabilir; `between` yine
  global komşulara göre değil, **tahtadaki görünür komşulara göre** çalışır (Jira davranışı).
- WebSocket instance sayısı > 1 → Redis adapter; sticky session gerekmez.
- 10k kartlık tahta → sanal liste + sütun bazlı sayfalama (`GET /boards/:id/columns/:cid/issues?cursor=`).
- Kullanıcı yetkisi kaldırıldı → room'dan at (`authz.changed` event'i).

#### API
```
GET  /boards/:id                       → sütunlar, swimlane, WIP
GET  /boards/:id/issues                → sütun sütun, rank sıralı, keyset cursor
POST /issues/:key/move                 {version, columnId?, afterKey?, beforeKey?, statusId?}
POST /boards | PUT /boards/:id/columns
WS   /realtime
```

#### Test stratejisi
- Unit: `between` için property test — herhangi prev<next için prev < between < next;
  1000 ardışık "insert at start" sonrası uzunluk sınırı; rebalance sonrası sıra korunur.
- Integration: 50 paralel move → sıra tutarlı, rank çakışması varsa (rank,id) ile deterministik.
- Realtime: iki ws client, biri move eder diğeri event alır (< 200ms); stale version drop.
- E2E (Playwright MCP): sürükle-bırak → yenile → sıra aynı.

#### Kabul kriterleri
- [ ] Sürükleme tek satır UPDATE (SQL log ile doğrulandı)
- [ ] Rebalance canlı trafik altında sıra bozmadan tamamlanıyor
- [ ] 2 tarayıcı arasında < 300ms senkron
- [ ] Sütuna bırakma = workflow transition; transition yoksa kart geri zıplıyor ve hata mesajı

#### Claude Code prompt zinciri

**M3-P1 (Plan Mode)**
```
@docs/modules/M3-board.md @packages/modules/issues @packages/modules/workflow/src/index.ts

Lexorank + board + realtime tasarımı. Base-62 fractional indexing, bucket prefix ile canlı
rebalance, rank scope = proje. between/increment/decrement/rebalance algoritmalarını pseudo-
code ile yaz; iki kullanıcının aynı aralığa eş zamanlı bırakması senaryosunu ve çözümünü
(FOR SHARE + (rank,id) tie-break) açıkla. Board tabloları, MoveIssue komutu (sütun değişimi =
workflow transition). Realtime: outbox→Redis pub/sub→ws gateway; room modeli, client protokolü,
version ile stale event drop, reconnect resync. Yjs'yi v2 olarak not et.
Çıktı: docs/modules/M3-board.plan.md. Kod yazma.
```

**M3-P2**
```
packages/modules/boards/src/domain/lexorank.ts'i yaz: between, before, after, first, last,
needsRebalance. fast-check ile property testleri: sıra korunur, uzunluk artışı sınırlı,
1000 ardışık start-insert'te patlamıyor. Sonra migration (boards, board_columns,
board_column_statuses, rank_rebalance_jobs) ve MoveIssue command'ini (plan'daki gibi FOR SHARE
komşu okuma, transition çağrısı, outbox 'issue.ranked'). Integration: 50 paralel move.
```

**M3-P3**
```
packages/modules/realtime: ws gateway (Redis adapter, room join yetki kontrolü, heartbeat,
presence). apps/worker'a consumer: issue.updated/ranked/transitioned → rt:<tenant> publish.
Client SDK (packages/contracts/realtime.ts): tipli event'ler + reconcile helper (version
karşılaştırma). Integration test: iki ws client, move → event, stale drop.
```

**M3-P4**
```
Rebalance job'unu yaz (advisory lock, bucket rotasyonu, 1000'lik chunk, canlı move'ların
hedef bucket'ta üretilmesi). 20k issue seed'iyle canlı move yaparken rebalance çalıştıran
integration test: sıra bozulmuyor. apps/web'de dnd-kit ile Kanban tahtası (sütun + kart,
optimistic move, ws bağlantısı). Playwright MCP ile sürükle-bırak e2e testi.
/review-pr; perf-reviewer'a board issues sorgusunun EXPLAIN'ini gösterip index doğrulat.
```

---

### M4 — Arama, Sorgulama ve Filtreleme Motoru (JQL/WIQL AST Compiler & Search Engine)

#### Problem
Kullanıcı `project = ORB AND assignee = currentUser() AND "Story Points" > 5 ORDER BY created DESC`
yazar; bu güvenli, parametreli, tenant+yetki filtreli SQL'e dönmeli. Özel alanlar, fonksiyonlar,
tarih aritmetiği, tarihsel operatörler (`WAS`, `CHANGED`) ve autocomplete desteklenmeli.

#### Tasarım kararı
- **Klasik compiler pipeline:** Lexer → Parser (recursive descent / Pratt) → AST → Semantic
  analyzer (alan çözümleme, tip kontrolü, operatör uyumu) → Planner (hangi kaynak: Postgres /
  OpenSearch) → SQL builder (Kysely/Drizzle ile **yalnızca bind parametreleri**).
- **Field registry** tek doğruluk kaynağı: sistem alanları (sütun) + özel alanlar (M1
  `field_definitions`) runtime'da birleşir; her alan `{type, sqlExpr, allowedOps, sortable}` taşır.
- **Her sorguya zorunlu enjeksiyon:** `tenant_id = ?` ve `project_id IN (browse yetkili projeler)`.
  Bu, AST'ye değil, compiler'ın son aşamasına eklenir; kullanıcı atlatamaz.
- MVP'de Postgres yeter (FTS `tsvector` + GIN, JSONB, issue_field_index). OpenSearch v2'de,
  aynı AST'den ikinci backend olarak üretilir (`~` ve büyük tenantlar için).
- `WAS`/`CHANGED` → M9 `issue_history_items` üzerinde `EXISTS` alt sorgusu.

#### Grammar (EBNF)
```
query        := orClause [ orderBy ]
orClause     := andClause { "OR" andClause }
andClause    := notClause { "AND" notClause }
notClause    := "NOT" notClause | primary
primary      := "(" orClause ")" | condition
condition    := field operator value
              | field "IN" "(" valueList ")" | field "NOT IN" "(" valueList ")"
              | field "IS" ["NOT"] "EMPTY"
              | field "WAS" ["NOT"] value [ historyPredicate ]
              | field "WAS IN" "(" valueList ")"
              | field "CHANGED" [ historyPredicate ]
historyPredicate := { "FROM" value | "TO" value | "BY" value | "BEFORE" value | "AFTER" value | "ON" value | "DURING" "(" value "," value ")" }
operator     := "=" | "!=" | "<" | "<=" | ">" | ">=" | "~" | "!~"
field        := IDENT | QUOTED_STRING | "cf[" NUMBER "]"
value        := STRING | NUMBER | QUOTED_STRING | function | EMPTY | NULL
function     := IDENT "(" [ argList ] ")"        -- currentUser(), now(), startOfDay(), startOfWeek(-1w),
                                                   -- membersOf("qa"), openSprints(), issuesWithChildren()...
orderBy      := "ORDER BY" field [ASC|DESC] { "," field [ASC|DESC] }
```

#### AST ve pipeline
```ts
type Expr =
  | { kind: 'and'|'or'; left: Expr; right: Expr }
  | { kind: 'not'; expr: Expr }
  | { kind: 'cmp'; field: FieldRef; op: Op; value: Value }
  | { kind: 'in'; field: FieldRef; values: Value[]; negated: boolean }
  | { kind: 'empty'; field: FieldRef; negated: boolean }
  | { kind: 'was'; field: FieldRef; value: Value; negated: boolean; pred: HistoryPred }
  | { kind: 'changed'; field: FieldRef; pred: HistoryPred };
type FieldRef = { name: string; span: [number, number] };           // span = hata mesajı için
type Value = { kind: 'string'|'number'|'func'; ... span }

Pipeline:
  tokens = lex(input)                     → hata: {message, position}
  ast    = parse(tokens)                  → hata: {message, position, expected[]}
  bound  = analyze(ast, registry(tenant)) → FieldRef'ler ResolvedField'a; tip uyumu; func'lar
                                             evaluated (currentUser → uuid, startOfDay(-1d) → timestamptz)
                                          → uyarılar: arşivlenmiş alan, bilinmeyen değer
  plan   = plan(bound)                    → {backend:'pg'|'os', needsHistoryJoin, needsFieldIndexJoin[], fts}
  sql    = buildSql(plan, ctx)            → Kysely query builder; WHERE (tenant) AND (projeler) AND (<expr>)
                                            ORDER BY <sortExpr>, id  ; keyset pagination
```

**Field registry örneği**
```ts
registry.system('assignee', { type:'user', sql: 'issues.assignee_id', ops:['=','!=','in','empty','was','changed'] });
registry.system('summary',  { type:'text', sql: 'issues.summary',   ops:['~','!~','=','!='], fts:'search_vector' });
registry.system('created',  { type:'datetime', sql:'issues.created_at', ops:['<','<=','>','>=','='] });
registry.system('status',   { type:'status',  sql:'issues.status_id', valueResolver: nameToStatusId });
registry.system('statusCategory', ...); registry.system('parent', ...); registry.system('sprint', ...);
// özel alanlar: M1'den
registry.custom(fd) → indexable ? { sql: 'EXISTS (SELECT 1 FROM issue_field_index ifi WHERE ifi.issue_id=issues.id AND ifi.field_id=$ AND ifi.value_num > $)' }
                                 : { sql: "(issues.custom_fields->>$)::numeric > $" }
```

**Operatör → SQL eşlemesi (özet)**
| JQL | SQL |
|---|---|
| `summary ~ "login bug"` | `search_vector @@ websearch_to_tsquery('simple', $)` |
| `labels IN (a,b)` | `labels && ARRAY[$,$]` |
| `assignee IS EMPTY` | `assignee_id IS NULL` |
| `status WAS "In Review" BY currentUser() AFTER -7d` | `EXISTS (SELECT 1 FROM issue_history_items h JOIN issue_history g ... WHERE h.field='status' AND h.to_value=$ AND g.actor_id=$ AND g.at > $)` |
| `status CHANGED FROM "To Do" TO "Done" DURING (-14d, now())` | history EXISTS + from/to/at şartları |
| `parent = ORB-12` | `parent_id = (SELECT id ... key=$)`; `parent IN childrenOf(...)` M6 closure |
| `ORDER BY "Story Points" DESC` | indexable ise `LEFT JOIN issue_field_index` + `ORDER BY ifi.value_num DESC NULLS LAST, issues.id` |

#### Pagination ve limitler
- Keyset: cursor = base64(`{sortValues[], id}`); `WHERE (sort, id) > (?, ?)` (çok sütunlu ORDER BY
  için `ROW(...) > ROW(...)` veya OR zinciri).
- Maks 1000 sonuç/istek, maks 20 AND/OR terimi, maks 3 history predicate (maliyet koruması);
  `statement_timeout = 5s`.
- Ağır sorgular (history + FTS) için `EXPLAIN` maliyet tahmini > eşik → 422 "query too expensive"
  (v2).

#### Autocomplete API
```
GET /jql/autocomplete?q=<prefix>&cursor=<pos>
  → context'e göre: alan adları | operatörler | değerler (status adları, kullanıcılar, option'lar) | fonksiyonlar
GET /jql/validate?q=...   → {ok, errors:[{position,message}], warnings:[]}
```

#### Kaydedilmiş filtreler
```sql
CREATE TABLE saved_filters (id, tenant_id, owner_id, name, jql, shared_with jsonb, favorite_count);
CREATE TABLE filter_subscriptions (filter_id, user_id, cron, last_run_at);   -- M10 ile e-posta
```

#### Edge case'ler
- Tırnaklı alan adı `"Story Points"` ile `cf[10023]` aynı alana çözülmeli.
- Aynı ada sahip iki özel alan → belirsizlik hatası, `cf[id]` kullan de.
- Status adı büyük/küçük harf: case-insensitive çözümle.
- `assignee = "ahmet"` → kullanıcı adı/e-posta/display name'den çözümle, birden çok eşleşme → hata.
- Tarih `"2026-09-13"` vs `"2026-09-13 14:00"` vs `-1w`: hepsi tenant timezone'unda yorumlanıp UTC'ye çevrilir.
- Kullanıcının görme yetkisi olmayan projede alan → sonuç boş, hata değil (bilgi sızdırma).
- `ORDER BY` JSONB alanında index yoksa → uyarı + `is_indexable` önerisi.
- Boş sorgu → tüm yetkili issue'lar, `ORDER BY created DESC`.

#### Test stratejisi
- Lexer/parser golden testleri: 60+ JQL örneği → beklenen AST (snapshot).
- Compiler golden: JQL → SQL + params (snapshot); değişince bilinçli onay.
- Hata mesajı testleri: pozisyon doğru mu.
- Property: rastgele AST üret → print → parse → eşit AST (round-trip).
- Integration: seed veriyle 30 sorgu → beklenen issue key seti; tenant sızıntısı testi; yetkisiz proje.
- Performans: 200k issue seed'inde tipik 10 sorgu < 100ms (EXPLAIN ile index kullanımı).

#### Kabul kriterleri
- [ ] String interpolation ile SQL üreten satır YOK (grep + security-reviewer)
- [ ] Tenant ve proje yetki filtresi her sorguda (integration test)
- [ ] `WAS`/`CHANGED` M9 ile çalışıyor
- [ ] Autocomplete 3 bağlamda (alan/operatör/değer) doğru öneri
- [ ] 200k issue'da p95 < 100ms (tipik sorgular)

#### Claude Code prompt zinciri

**M4-P1 (Plan Mode)**
```
@docs/modules/M4-jql.md @packages/modules/fields/src/index.ts @packages/modules/audit/src/index.ts

JQL compiler'ı tasarla: EBNF (plan'daki grammar), Lexer (pozisyonlu token), recursive descent
parser, tipli AST, semantic analyzer (field registry: sistem + M1 özel alanlar; fonksiyonlar;
tip kontrolü), planner, Kysely ile SQL builder — SADECE bind parametre. Zorunlu enjeksiyon:
tenant_id ve browse yetkili project_id listesi. Operatör→SQL tablosu; WAS/CHANGED için M9
history EXISTS alt sorguları; keyset pagination (çok sütunlu ORDER BY dahil); limitler.
OpenSearch'ü ikinci backend olarak nasıl ekleyeceğimizi (aynı AST) ADR'de not et.
Karşılaştır: elle yazılmış parser vs Chevrotain/nearley/peggy; bakım ve hata mesajı kalitesi
açısından öner. Çıktı: docs/modules/M4-jql.plan.md. Kod yazma.
```

**M4-P2**
```
packages/modules/search: lexer.ts, parser.ts, ast.ts. 60 JQL örneği içeren golden test seti
(test/fixtures/jql/*.jql → beklenen AST snapshot). Hata mesajları pozisyon içermeli:
`assignee = ` → "Expected value at position 11". fast-check round-trip testi (AST→print→parse).
Bu turda SQL üretme.
```

**M4-P3**
```
@packages/modules/search/src/ast.ts

analyzer.ts (field registry, fonksiyon değerlendirme: currentUser/now/startOfDay/startOfWeek/
membersOf, tip uyumu, arşivlenmiş alan uyarısı) ve sql-builder.ts (Kysely; operatör tablosu;
FTS; JSONB ve issue_field_index yolları; tenant + proje yetki enjeksiyonu; keyset cursor).
Golden test: JQL → {sql, params} snapshot. Integration: seed 500 issue, 30 sorgu → beklenen
key seti; farklı tenant → boş; yetkisiz proje → boş. `GET /issues/search?jql=&cursor=` endpoint'i.
```

**M4-P4**
```
WAS/CHANGED operatörlerini M9 history üzerinden ekle (EXISTS alt sorgu, history predicate'ler).
Autocomplete ve validate endpoint'leri. saved_filters CRUD. 200k issue seed script'i ve 10
tipik sorgu için EXPLAIN ANALYZE — Postgres MCP ile çalıştır, index eksiklerini raporla ve
migration ile ekle. security-reviewer subagent'ına compiler'ı incelet (injection odaklı).
```

---

### M5 — Git, CI/CD ve Entegrasyon Katmanı (Webhook Ingestion & VCS Aggregator)

#### Problem
Issue'da "hangi branch, hangi PR, hangi build" görünmeli (Jira dev panel). Commit mesajındaki
`ORB-123 #done #time 2h` gibi "smart commit"ler işlenmeli. Gelen webhook'lar güvenilir,
idempotent, tekrar oynatılabilir olmalı. Dışa da webhook atabilmeliyiz.

#### Tasarım kararı
- **Ingest → Normalize → Process** üç aşama. Ham payload önce DB'ye yazılır (`webhook_deliveries`),
  sonra job olarak işlenir. HTTP handler 200 dönmek dışında iş yapmaz (sağlayıcı timeout'ları kısa).
- **Provider adapter arayüzü:** GitHub, GitLab, Bitbucket, Azure Repos aynı `NormalizedEvent`
  tipini üretir.
- **Issue key eşleştirme** regex: `\b([A-Z][A-Z0-9]+-\d+)\b` — commit mesajı, branch adı, PR başlığı/gövdesi.
- **Smart commit** komutları: `#comment <text>`, `#time <duration>`, `#<transition-name>`;
  yalnızca commit author'u tenant'ta eşleşen kullanıcıysa çalışır.
- **Giden webhook'lar:** abonelik (event tipi + JQL filtresi + URL + secret), HMAC-SHA256
  imza, exponential backoff, ölü mektup, teslimat günlüğü.

#### Veri modeli
```sql
CREATE TABLE integrations (            -- tenant seviyesinde bağlantı
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('github','gitlab','bitbucket','azure_repos','generic')),
  external_id text,                    -- GitHub App installation id vb.
  credentials_enc bytea,               -- KMS/envelope ile şifreli
  webhook_secret_enc bytea,
  status text NOT NULL DEFAULT 'active', created_at timestamptz
);
CREATE TABLE webhook_deliveries (      -- ham gelen
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, integration_id uuid NOT NULL,
  provider_delivery_id text,           -- X-GitHub-Delivery vb. → idempotency
  event_type text NOT NULL, headers jsonb, payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(), processed_at timestamptz, error text,
  UNIQUE (integration_id, provider_delivery_id)
);
CREATE TABLE vcs_repositories (id, tenant_id, integration_id, external_id, name, url, default_branch);
CREATE TABLE vcs_commits (id, tenant_id, repo_id, sha, message, author_email, author_user_id, url, committed_at, UNIQUE (repo_id, sha));
CREATE TABLE vcs_branches (id, tenant_id, repo_id, name, head_sha, url, deleted_at, UNIQUE (repo_id, name));
CREATE TABLE vcs_pull_requests (id, tenant_id, repo_id, number, title, state, source_branch, target_branch,
                                author_user_id, url, opened_at, merged_at, closed_at, UNIQUE (repo_id, number));
CREATE TABLE ci_pipelines (id, tenant_id, repo_id, external_id, ref, sha, status, url, started_at, finished_at);
CREATE TABLE issue_vcs_links (         -- issue ↔ commit/branch/pr/pipeline
  tenant_id uuid NOT NULL, issue_id uuid NOT NULL, entity_type text NOT NULL, entity_id uuid NOT NULL,
  linked_via text NOT NULL,            -- 'commit_message' | 'branch_name' | 'pr_title' | 'manual'
  PRIMARY KEY (tenant_id, issue_id, entity_type, entity_id)
);
-- Giden
CREATE TABLE webhook_subscriptions (id, tenant_id, name, url, secret_enc, events text[], jql_filter text, active boolean, created_by);
CREATE TABLE webhook_outbound_deliveries (id, tenant_id, subscription_id, event_id, attempt int, status text,
                                          response_code int, response_body text, next_retry_at, created_at);
```

#### Akışlar
```
Gelen webhook:
  POST /integrations/:id/webhooks/:provider
    1. ham body'yi oku (parse ETME), imza doğrula (timing-safe HMAC; GitHub: X-Hub-Signature-256)
    2. provider_delivery_id ile INSERT ... ON CONFLICT DO NOTHING → duplicate ise 200 dön
    3. queue 'webhook.process' {deliveryId}
    4. 200 OK (< 50ms)
  worker webhook.process:
    adapter = adapters[provider]; events = adapter.normalize(delivery)  → NormalizedEvent[]
    for e in events:
      switch e.type:
        push          → upsert commits, branches; her commit için issue key'leri bul → link; smart commit işle
        pull_request  → upsert PR; başlık/gövde/branch'ten key → link; merged → 'vcs.pr_merged' event (workflow post-function tetikleyebilir)
        pipeline      → upsert; sha üzerinden bağlı PR/commit → issue'lara yay
        repository    → upsert repo
    processed_at = now ; hata → error + retry (BullMQ backoff 5 deneme) → DLQ

Smart commit:
  parse(message) → [{issueKey, commands:[{type:'comment',text} | {type:'time',seconds} | {type:'transition',name}]}]
  actor = users by author_email (verified) ; yoksa sadece link, komut yok + audit uyarı
  comment → comments.Create ; time → worklog.Add (M8) ; transition → workflow.TransitionIssue by name

Giden webhook:
  consumer: tüm issue.* event'leri → aktif subscriptions where event in events
    jql_filter varsa → search.matches(issueId, jql) (M4 compiler ile tek issue kontrolü)
    job 'webhook.deliver' {subscriptionId, eventId, payload}
  deliver: POST url, headers X-Orbit-Signature: sha256=HMAC(secret, body), X-Orbit-Event, X-Orbit-Delivery
           timeout 10s; 2xx → ok; değilse backoff 1m,5m,30m,2h,12h → DLQ; UI'da teslimat günlüğü + "redeliver"
```

#### Provider adapter arayüzü
```ts
interface VcsProvider {
  id: 'github'|'gitlab'|'bitbucket'|'azure_repos';
  verifySignature(rawBody: Buffer, headers, secret): boolean;
  deliveryId(headers): string | null;
  normalize(delivery): NormalizedEvent[];
  // outbound (opsiyonel, OAuth gerekli):
  createBranch?(repo, name, fromRef): Promise<void>;
  listPullRequests?(repo, filter): Promise<PR[]>;
}
```

#### Edge case'ler
- Aynı delivery iki kez (provider retry) → UNIQUE ile no-op.
- Force push / branch silme → `deleted_at`; link'ler kalır (tarih).
- Commit mesajında 30 issue key → hepsine link ama smart commit komutları sadece ilk key'e? Jira:
  komutlar tüm key'lere uygulanır. Config ile seç.
- Key başka tenant'a/projeye ait → sessizce yoksay (sızıntı yok).
- Payload > 1MB → 413, işlenmez, log.
- Secret rotasyonu: `webhook_secret_enc` + `previous_secret_enc`, 24 saat ikisi de geçerli.
- Rate limit: tenant başına dakikada N webhook; aşımda 429 (provider retry eder).
- Giden webhook hedefi private IP (SSRF) → DNS çözümle, RFC1918 ise reddet.
- Sıra: aynı PR için "opened" ve "merged" ters gelirse → `updated_at` karşılaştır, eski olanı at.

#### API
```
POST /integrations                       {provider, credentials}
POST /integrations/:id/webhooks/:provider   (ham ingest)
GET  /issues/:key/development            → {branches[], commits[], pullRequests[], pipelines[]}
POST /issues/:key/branches               {repoId, name?}   (outbound)
GET  /integrations/:id/deliveries?status=failed  | POST /integrations/:id/deliveries/:did/replay
CRUD /webhook-subscriptions ; GET /webhook-subscriptions/:id/deliveries ; POST .../redeliver
```

#### Test stratejisi
- Unit: her provider için gerçek payload fixture'ları (GitHub push/PR/workflow_run) → NormalizedEvent
  snapshot; smart commit parser (20 mesaj örneği); imza doğrulama (geçerli/geçersiz/eski secret).
- Integration: ingest → process → issue_vcs_links; duplicate delivery no-op; retry + DLQ.
- Giden: mock HTTP server (msw/nock) ile başarı, 500 → retry, timeout; SSRF reddi.

#### Kabul kriterleri
- [ ] Webhook handler p99 < 100ms (sadece INSERT + enqueue)
- [ ] GitHub push ile `ORB-12 #done` commit'i issue'yu Done'a taşıyor (integration test)
- [ ] Dev panel endpoint'i tek sorguda (N+1 yok)
- [ ] Giden webhook imzası alıcı tarafta doğrulanabiliyor (doküman + örnek kod)

#### Claude Code prompt zinciri

**M5-P1 (Plan Mode)**
```
@docs/modules/M5-integrations.md @docs/events.md @packages/modules/workflow/src/index.ts

VCS/CI entegrasyon katmanını tasarla: ingest→normalize→process; webhook_deliveries ham tablo +
provider_delivery_id idempotency; VcsProvider adapter arayüzü (github/gitlab/bitbucket/azure_repos);
normalized event tipleri; vcs_* tabloları; issue key regex eşleştirme; smart commit grammar'ı
(#comment/#time/#<transition>); giden webhook abonelikleri (HMAC, backoff, DLQ, SSRF koruması);
secret rotasyonu; credential şifreleme (envelope encryption, KMS soyutlaması).
GitHub App vs OAuth App karşılaştır. Çıktı: docs/modules/M5-integrations.plan.md. Kod yazma.
```

**M5-P2**
```
packages/modules/integrations: migration; ingest endpoint (raw body plugin, timing-safe HMAC,
ON CONFLICT DO NOTHING, enqueue, 200); GitHub adapter (push, pull_request, workflow_run,
create/delete) — test/fixtures/github/*.json gerçek payload örnekleriyle snapshot testleri;
webhook.process worker; vcs_* upsert repository'leri; issue key linker. Integration test:
push fixture → commits + links. Smart commit'i HENÜZ yazma.
```

**M5-P3**
```
smart-commit parser + executor (comment/time/transition; author_email→user eşleşmesi, eşleşmezse
sadece link). worklog modülü henüz yoksa `#time` için arayüzü tanımla, M8 gelince bağla
(feature flag). GitLab ve Azure Repos adapter'ları aynı fixture yaklaşımıyla. Dev panel
endpoint'i tek sorgu (lateral join / json_agg). Delivery replay endpoint'i.
```

**M5-P4**
```
Giden webhook alt sistemi: subscriptions CRUD, consumer (event tipi + JQL filtresi ile eşleşme
— search.matchesIssue(issueId, jql) fonksiyonunu M4'e ekle), deliver job (HMAC, timeout,
backoff 5 kademe, DLQ, SSRF: DNS çözümleyip private range reddet), teslimat günlüğü + redeliver.
nock ile integration testleri. security-reviewer'a HMAC/secret/SSRF incelemesi yaptır.
```

---

### M6 — Hiyerarşi, Bağımlılıklar ve İlişki Ağacı (Closure Table & DAG Dependency Engine)

#### Problem
Epic → Story → Sub-task ağacı (Azure'da 4-5 seviye, konfigüre edilebilir); "epic'in tüm
alt işleri" ve "tamamlanma %'si" hızlı hesaplanmalı. Ayrıca `blocks / is blocked by` gibi
bağımlılıklar döngü oluşturmamalı; kritik yol ve "bloklanmış" işaretleri çıkarılmalı.

#### Tasarım kararı
- **Hiyerarşi için Closure Table.** Her (ata, torun, derinlik) çifti saklanır. "Tüm torunlar"
  tek `WHERE ancestor_id = ?`; "yol" tek `WHERE descendant_id = ? ORDER BY depth`. Yazma
  maliyeti O(derinlik × alt ağaç) ama ağaçlar sığ (≤5) → kabul edilebilir.
  Alternatifler: `ltree` (Postgres extension; move işleminde path rewrite, index iyi ama
  UUID path'ler uzun), recursive CTE only (basit ama her okumada gezme), nested sets
  (insert pahalı). Closure + `parent_id` sütunu (M1'de) ikisinin en iyisi.
- **Bağımlılıklar için ayrı `issue_links` + DAG kontrolü.** Sadece "yönlü ve kısıtlı" link
  tipleri (blocks) için döngü kontrolü; `relates to` gibi simetrik tipler serbest.
- **Rollup'lar (story points toplamı, done %'si) event ile materialize edilir**
  (`issue_rollups`), okuma anlık. Küçük tenantlarda CTE ile hesaplamak da yeter — config.

#### Veri modeli
```sql
-- Hiyerarşi seviyeleri tenant başına konfigüre (M1 issue_types.hierarchy_level)
-- issues.parent_id  (M1'de var)

CREATE TABLE issue_hierarchy_closure (
  tenant_id uuid NOT NULL,
  ancestor_id uuid NOT NULL, descendant_id uuid NOT NULL, depth int NOT NULL,   -- depth 0 = kendisi
  PRIMARY KEY (tenant_id, ancestor_id, descendant_id)
);
CREATE INDEX ihc_desc ON issue_hierarchy_closure (tenant_id, descendant_id, depth);

CREATE TABLE issue_link_types (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text NOT NULL,           -- 'Blocks'
  outward text NOT NULL, inward text NOT NULL,                                -- 'blocks' / 'is blocked by'
  directed boolean NOT NULL DEFAULT true, acyclic boolean NOT NULL DEFAULT false,  -- Blocks: true,true ; Relates: false,false
  UNIQUE (tenant_id, name)
);
CREATE TABLE issue_links (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, link_type_id uuid NOT NULL,
  source_id uuid NOT NULL, target_id uuid NOT NULL, created_by uuid, created_at timestamptz,
  UNIQUE (tenant_id, link_type_id, source_id, target_id),
  CHECK (source_id <> target_id)
);
CREATE INDEX il_source ON issue_links (tenant_id, source_id); CREATE INDEX il_target ON issue_links (tenant_id, target_id);

CREATE TABLE issue_rollups (              -- materialize edilmiş alt ağaç özetleri
  tenant_id uuid NOT NULL, issue_id uuid NOT NULL PRIMARY KEY,
  descendant_count int, done_count int, points_total numeric, points_done numeric,
  earliest_start date, latest_due date, updated_at timestamptz
);
```

#### Algoritmalar
**Hiyerarşi**
```
SetParent(child, newParent | null):
  tx (child FOR UPDATE, parent FOR SHARE):
    kurallar:
      - level(child.type) < level(parent.type) olmalı (sub-task story'nin altına; epic story'nin altına olamaz)
      - newParent ∉ descendants(child)  → closure'da (ancestor=child, descendant=newParent) var mı? varsa CycleError
      - aynı proje? (config: cross-project parent izinli mi)
    -- closure güncelleme (standart "move subtree"):
    DELETE FROM closure c
      USING closure sub, closure sup
      WHERE sub.ancestor_id = child AND c.descendant_id = sub.descendant_id      -- alt ağaç
        AND sup.descendant_id = child AND sup.ancestor_id <> child AND c.ancestor_id = sup.ancestor_id;  -- eski atalar
    INSERT INTO closure (ancestor, descendant, depth)
      SELECT sup.ancestor_id, sub.descendant_id, sup.depth + sub.depth + 1
      FROM closure sup, closure sub
      WHERE sup.descendant_id = newParent AND sub.ancestor_id = child;
    issues.parent_id = newParent ; version++
    outbox 'issue.parent_changed' {child, oldParent, newParent}  → rollup consumer (eski ve yeni atalar için yeniden hesap)

Descendants(issue, maxDepth?) : SELECT descendant_id FROM closure WHERE ancestor_id=? AND depth>0 [AND depth<=?]
Ancestors(issue)              : SELECT ancestor_id, depth FROM closure WHERE descendant_id=? AND depth>0 ORDER BY depth
Tree(rootIssue)               : descendants JOIN issues, client'ta parent_id ile ağaç kur (tek sorgu)
```

**Rollup (event consumer)**
```
on issue.updated (points/status değişti) | issue.parent_changed | issue.created | issue.archived:
  affected = ancestors(issue) ∪ {oldParent ancestors}
  for a in affected (depth artan sırayla değil, hepsi bağımsız hesaplanabilir):
    UPSERT issue_rollups SELECT count(*), count(*) FILTER (WHERE category='DONE'), sum(points)...
      FROM closure JOIN issues ON descendant WHERE ancestor_id = a AND depth > 0 AND archived_at IS NULL
  debounce: aynı ata için 500ms içinde gelen event'leri birleştir (BullMQ jobId = 'rollup:'+ancestorId, delay)
```

**Bağımlılık DAG'ı**
```
AddLink(type, source, target):
  if type.directed && type.acyclic:
     -- target'tan source'a yol var mı? (varsa döngü)
     WITH RECURSIVE reach(id) AS (
        SELECT target_id FROM issue_links WHERE source_id = $target AND link_type_id = $type
        UNION
        SELECT l.target_id FROM issue_links l JOIN reach r ON l.source_id = r.id WHERE l.link_type_id = $type)
     SELECT 1 FROM reach WHERE id = $source LIMIT 1;   → varsa CycleError (yolu da döndür: UI için)
     derinlik sınırı 1000 (CYCLE koruması: Postgres 14+ `CYCLE` clause veya path array)
  advisory lock (tenant, type) ile eşzamanlı iki ekleme döngü yaratamaz
  insert ; outbox 'issue.linked'

BlockedStatus(issue): EXISTS link (type=Blocks, target=issue) JOIN source WHERE source.category <> 'DONE'
   → `issues.is_blocked` materialize (consumer: link add/remove, source transition) → tahtada ikon, JQL `blocked = true`

TopologicalOrder(projectOrEpic): Kahn algoritması (in-memory; DAG küçük)  → Gantt/roadmap
CriticalPath(epic): her issue süre = original_estimate ?? default ; en uzun yol (DAG longest path, topolojik sırada DP)
```

#### Edge case'ler
- Parent arşivlenirse çocuklar? Policy: engelle (açık çocuk varken) / birlikte arşivle.
- Proje değiştirme (issue move): closure ve link'ler tenant içinde geçerli; cross-project parent
  config'e göre kırılır veya korunur.
- Bir issue'nun parent'ı silinip (arşiv) tekrar açılması → closure tutarlılığı: arşiv closure'ı silmez.
- Seviye tanımı değişirse (tenant "Feature" seviyesi ekler) → mevcut ağaç doğrulama job'u, ihlaller raporu.
- "Relates" simetrik: (A,B) ve (B,A) aynı → kanonik sıra (küçük id önce) ile UNIQUE.
- Link'i görme yetkisi: kullanıcı diğer ucu göremiyorsa "1 restricted link" gösterilir, key gösterilmez.
- Rollup'ta sub-task puanları story'ye eklenir mi? Jira: hayır (config).

#### API
```
PUT  /issues/:key/parent            {parentKey|null, version}
GET  /issues/:key/children          | GET /issues/:key/tree?depth=
GET  /issues/:key/ancestors
GET  /issues/:key/rollup
POST /issues/:key/links             {linkTypeId, targetKey, direction:'outward'|'inward'}
DELETE /issues/:key/links/:linkId
GET  /issues/:key/links             → gruplu: {outward:[...], inward:[...]} + restricted count
GET  /projects/:key/dependency-graph?rootKey=   → nodes/edges (Gantt/roadmap)
CRUD /issue-link-types
```

#### Test stratejisi
- Unit: closure move-subtree SQL'i için 5 ağaç senaryosu (kök→alt, alt→kök, kardeşe, kendi altına→hata,
  derinlik ihlali); DAG döngü tespiti (uzun zincir, kendine link, 2 düğümlü döngü); Kahn; kritik yol.
- Integration: 1000 düğümlü ağaçta descendants < 10ms; concurrent AddLink döngü yaratamıyor; rollup debounce.
- Property: rastgele ağaç işlemleri sonrası closure == recursive CTE ile hesaplanan (tutarlılık invariant'ı).

#### Kabul kriterleri
- [ ] Closure tablosu her zaman parent_id ile tutarlı (property test + gece cron doğrulama job'u)
- [ ] Döngülü blocks link'i eklenemiyor, hata mesajı yolu gösteriyor
- [ ] Epic ilerleme çubuğu rollup'tan geliyor, tek sorgu
- [ ] JQL: `parent = X`, `childrenOf(X)`, `blocked = true` çalışıyor (M4 ile)

#### Claude Code prompt zinciri

**M6-P1 (Plan Mode)**
```
@docs/modules/M6-hierarchy.md @packages/modules/issues/src/index.ts @packages/db/src/schema/issues.ts

Hiyerarşi + bağımlılık motoru tasarımı. Closure table vs ltree vs recursive-CTE-only vs nested
sets karşılaştırma tablosu (okuma/yazma/move/derinlik/index); closure + parent_id öner.
Move-subtree SQL'ini (DELETE ... USING + INSERT ... SELECT) yaz ve 5 senaryoda elle doğrula.
issue_link_types (directed/acyclic), issue_links, döngü tespiti (recursive CTE + advisory lock),
is_blocked materializasyonu, rollup consumer (debounce), Kahn + kritik yol. Yetki:
görülemeyen link uçları. Çıktı: docs/modules/M6-hierarchy.plan.md. Kod yazma.
```

**M6-P2**
```
packages/modules/hierarchy: migration (closure, link types, links, rollups + seed link tipleri:
Blocks, Relates, Duplicates, Clones); SetParent command (seviye kuralı, döngü kontrolü, move-subtree
SQL, outbox); Descendants/Ancestors/Tree query'leri. Integration testleri: 5 move senaryosu,
1000 düğümlü ağaçta performans. fast-check invariant testi: closure == recursive CTE sonucu.
```

**M6-P3**
```
AddLink/RemoveLink (kanonik sıra simetrik tipler için; acyclic tiplerde recursive CTE döngü
tespiti — Postgres CYCLE clause kullan — + advisory lock; döngü yolunu hata payload'unda döndür).
is_blocked consumer'ı (link değişimi + source transition event'lerinde). GetLinks (yetki filtresi,
restricted count). Concurrency testi: 2 paralel link ekleme döngü yaratamıyor.
```

**M6-P4**
```
Rollup consumer (debounce jobId ile), rollup query, dependency-graph endpoint'i (Kahn ile
topolojik sıra + kritik yol). M4 registry'ye `parent`, `childrenOf()`, `blocked` ekle.
Gece çalışan closure tutarlılık doğrulama job'u (sapma varsa alarm + onarım). /review-pr.
```

---

### M7 — Güvenlik, İzinler ve Çoklu Kiracılık (Hierarchical RBAC/ABAC & Multi-Tenancy)

#### Problem
Bir DB'de yüzlerce müşteri (tenant); birinin verisi diğerine asla sızmamalı. Tenant içinde
proje bazlı roller, grup üyelikleri, "assignee kendi issue'sunu düzenleyebilir" gibi
özne-bağımlı kurallar, issue seviyesinde gizlilik (security level). Yetki kontrolü hem tekil
(`can?`) hem toplu (JQL'de "görebildiği projeler") hızlı olmalı.

#### Tasarım kararı
- **Tenancy: shared DB + shared schema + `tenant_id` + Postgres RLS.** Basit operasyon,
  düşük maliyet, RLS ile derin savunma. Büyük müşteriler için "dedicated DB" yolu
  connection router ile sonradan açılabilir (tenant → DSN eşlemesi).
  Alternatifler: schema-per-tenant (migration ×N, connection pool sorunu), DB-per-tenant
  (en izole, en pahalı).
- **Yetki modeli: Permission Scheme (Jira) + Project Role + koşul (ABAC-lite).**
  Grant = (permission, grantee). Grantee tipleri: `user`, `group`, `project_role`,
  `assignee`, `reporter`, `project_lead`, `anyone_logged_in`. Koşullar issue bağlamında
  değerlendirilir ("assignee" grant'i sadece o issue için geçerli).
- **Etkin izin seti cache'i:** (user, project) → `Set<permission>` (Redis, TTL 5dk +
  event ile invalidation). Issue-bağımlı grant'ler cache'lenmez, runtime'da bakılır.
- **Issue security levels** (v2): `issue_security_schemes`, `security_levels`, `issues.security_level_id`;
  JQL'e ek filtre.
- Authn: OIDC (Auth.js) + kendi `sessions` tablosu; API token (hash'li), service account.
  SAML v2.

#### Veri modeli
```sql
CREATE TABLE tenants (id uuid PRIMARY KEY, slug text UNIQUE, name text, plan text, settings jsonb, created_at);
CREATE TABLE users (id uuid PRIMARY KEY, email citext UNIQUE, name text, avatar_url text, locale text, timezone text, created_at);
CREATE TABLE tenant_members (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL, status text NOT NULL DEFAULT 'active',  -- invited|active|suspended
  is_tenant_admin boolean NOT NULL DEFAULT false, joined_at timestamptz,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE groups (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text, UNIQUE (tenant_id, name));
CREATE TABLE group_members (tenant_id, group_id, user_id, PRIMARY KEY (tenant_id, group_id, user_id));

CREATE TABLE project_roles (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text, UNIQUE (tenant_id, name)); -- Admin, Developer, Viewer, custom
CREATE TABLE project_role_actors (        -- projede rolü kim taşıyor
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, role_id uuid NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user','group')), actor_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, project_id, role_id, actor_type, actor_id)
);

CREATE TABLE permission_schemes (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text, is_default boolean);
CREATE TABLE permission_grants (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, scheme_id uuid NOT NULL,
  permission text NOT NULL,             -- 'project.browse','issue.create','issue.edit','issue.edit_own','issue.transition',
                                        -- 'issue.assign','issue.delete','comment.add','comment.edit_own','worklog.add',
                                        -- 'project.admin','board.manage','sprint.manage','link.manage'...
  grantee_type text NOT NULL CHECK (grantee_type IN ('user','group','project_role','assignee','reporter','project_lead','anyone_logged_in')),
  grantee_id uuid,                      -- user/group/role için
  condition jsonb                       -- ABAC-lite: {"field":"priority","in":["low"]} (opsiyonel)
);
-- projects.permission_scheme_id uuid  (M1 projects'e ekle)

CREATE TABLE sessions (id uuid PRIMARY KEY, user_id uuid, tenant_id uuid, expires_at, ip, user_agent, revoked_at);
CREATE TABLE api_tokens (id uuid PRIMARY KEY, tenant_id, user_id, name, token_hash text UNIQUE, scopes text[], last_used_at, expires_at, revoked_at);
CREATE TABLE audit_security (...);      -- M9 generic audit_log kullanılır

-- RLS (her tablo için şablon)
ALTER TABLE issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE issues FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON issues
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
```

#### Yetki değerlendirme algoritması
```
can(actor, permission, scope: {projectId, issue?}) -> boolean
  1. tenant_members: actor tenant'ta aktif mi? değilse false
  2. is_tenant_admin → true (tüm izinler)
  3. eff = effectivePermissions(actor, projectId)      -- cache
       = ∪ grants where scheme = project.scheme AND permission any AND (
           grantee_type='anyone_logged_in'
        OR (grantee_type='user' AND grantee_id=actor)
        OR (grantee_type='group' AND grantee_id ∈ groupsOf(actor))
        OR (grantee_type='project_role' AND grantee_id ∈ rolesOf(actor, projectId))   -- user veya group üzerinden
        OR (grantee_type='project_lead' AND project.lead_id=actor))
       → Set<permission> (issue-bağımsız kısım)
  4. permission ∈ eff → koşulsuz grant varsa true; koşullu ise issue verilmişse condition eval
  5. issue-bağımlı grant'ler (assignee/reporter): issue verilmişse issue.assignee_id==actor ...
  6. issue.security_level varsa: actor level üyeliğinde mi (v2)
  7. false

browsableProjects(actor) -> uuid[]   -- JQL enjeksiyonu için (cache'li)
  tenant admin → tüm projeler; değilse effectivePermissions'ı 'project.browse' için tüm projelerde hesapla
  (tek SQL: grants JOIN projects JOIN (actor'un group/role üyelikleri))

Invalidation event'leri: group_members.*, project_role_actors.*, permission_grants.*, projects.scheme changed,
  tenant_members.* → 'authz.changed' {userIds?|projectId?|tenant} → cache key sil + realtime room kick (M3)
```

**Request pipeline (Fastify plugin sırası)**
```
1. authenticate    : cookie session | Bearer API token (hash lookup) | service account → actor
2. tenantContext   : subdomain/header/token'dan tenant; actor bu tenant'ın üyesi mi
3. db.tenant(ctx)  : transaction + SET LOCAL app.tenant_id
4. route handler   : authz.assert(actor, 'issue.edit', {projectId, issue}) → ForbiddenError
5. error mapper    : 401/403/404 (yetkisiz kaynaklarda 404 dön — varlık sızdırma; config)
```

#### Güvenlik kontrol listesi (ürün geneli)
- Şifre yok (OIDC) veya argon2id; oturum rotasyonu; CSRF (SameSite=Lax + double-submit token).
- Rate limit: IP + tenant + user (Redis sliding window); login/webhook/search için ayrı.
- Secrets: envelope encryption (data key AES-256-GCM, master key KMS/env); log redaction.
- Dosya ekleri: ayrı bucket, imzalı URL, MIME sniff, boyut sınırı, virus scan hook (v2).
- Header'lar: CSP, HSTS, X-Content-Type-Options; CORS allowlist.
- Bağımlılık taraması CI'da (`pnpm audit`, Trivy).
- Tenant silme: soft (30 gün) → hard (job, tüm tablolar, ekler, arama indeksi).

#### Edge case'ler
- Kullanıcı 2 tenant'ta üye → oturum tenant-scoped; tenant değiştirme = yeni context.
- Grup silinince role actor'lar ve grant'lar cascade; cache invalidation tenant genelinde.
- `issue.edit_own` vs `issue.edit`: edit_own sadece assignee/reporter grant'iyle anlamlı.
- Anonim erişim (public proje) → `anyone` grantee (v2); MVP'de yok.
- RLS + `SECURITY DEFINER` fonksiyonlar → bypass riski; yasak (lint: migration'da grep).
- Connection pool: `SET LOCAL` transaction sonunda sıfırlanır; pooler (PgBouncer) transaction
  modunda güvenli. Session modunda `RESET` zorunlu.
- API token scope'ları (`read:issues`, `write:issues`) → permission'ın üstünde ek daraltma.

#### API
```
POST /auth/oidc/callback | POST /auth/logout | GET /me
CRUD /groups, /groups/:id/members
CRUD /project-roles ; PUT /projects/:key/roles/:roleId/actors
CRUD /permission-schemes, /permission-schemes/:id/grants ; PUT /projects/:key/permission-scheme
GET  /projects/:key/permissions/me      → etkin izin listesi (UI buton gizleme)
POST /api-tokens | DELETE /api-tokens/:id
```

#### Test stratejisi
- **İzin matrisi testi:** (rol × permission × senaryo) tablo-tabanlı; 100+ satır. Her satır bir `can()` çağrısı.
- RLS testleri: her tablo için (migration'a hook ile otomatik) "tenant A client, tenant B satırı → 0 satır".
- Cache invalidation: grup üyeliği değişince 1 saniye içinde etkili.
- Pentest-lite: IDOR (başka tenant'ın issue key'i), token scope aşımı, CSRF.

#### Kabul kriterleri
- [ ] Yeni tablo eklendiğinde RLS policy yoksa CI fail (script: `pg_policies` kontrolü)
- [ ] İzin matrisi testi yeşil; `can()` p99 < 2ms (cache hit)
- [ ] Yetkisiz kaynak 404/403 policy'si dokümante ve tutarlı
- [ ] security-reviewer subagent raporunda blocker yok

#### Claude Code prompt zinciri

**M7-P1 (Plan Mode)**
```
@docs/modules/M7-authz.md @packages/db/rls.sql @apps/api/src/plugins/

Multi-tenancy + kimlik + yetki tasarımı. Tenancy: shared schema + tenant_id + RLS (FORCE);
dedicated DB'ye geçiş için connection router soyutlaması. Kimlik: OIDC, sessions, API token
(hash + scope). Yetki: permission scheme + grants (grantee tipleri: user/group/project_role/
assignee/reporter/project_lead/anyone_logged_in + ABAC-lite condition), project roles/actors,
can() algoritması, effectivePermissions cache (Redis, event invalidation), browsableProjects()
(M4 için). Request pipeline plugin sırası. İzin matrisi test planı. Alternatifleri (Casbin,
CASL, OpenFGA/Zanzibar) değerlendir; neden kendi modelimizi kurduğumuzu ADR'de yaz.
Çıktı: docs/modules/M7-authz.plan.md. Kod yazma.
```

**M7-P2**
```
packages/modules/identity: tenants, users, tenant_members, groups, sessions, api_tokens
migration'ları (RLS dahil; users tablosu global → RLS yok ama tenant_members var); OIDC
(Auth.js) entegrasyonu apps/api'de; authenticate + tenantContext plugin'leri; /me endpoint'i.
Integration testler: session, token hash lookup, yanlış tenant → 403.
```

**M7-P3**
```
packages/modules/authz: project_roles, project_role_actors, permission_schemes/grants
migration + varsayılan scheme seed'i (Admin/Developer/Viewer rolleri, Jira-benzeri grant seti).
can(), assert(), effectivePermissions() (Redis cache), browsableProjects(), 'authz.changed'
invalidation consumer'ı. İzin matrisi testi: test/fixtures/permission-matrix.csv (rol,
permission, issue durumu → beklenen) 100+ satır, test.each ile. p99 ölçümü.
```

**M7-P4**
```
Güvenlik sertleştirme: rate limit plugin (Redis sliding window), CSRF, security header'lar,
envelope encryption helper (packages/core/crypto.ts, KMS arayüzü + local dev implementasyonu),
log redaction. CI script'i: tüm tabloların RLS policy'si var mı (pg_policies) — yoksa fail.
IDOR/CSRF/scope integration testleri. security-reviewer subagent'ıyla tam inceleme; bulguları düzelt.
```

---

### M8 — Zaman Takibi, Raporlama ve Analitik (Time-Series Engine, Burndown & CFD)

#### Problem
Worklog (kim, ne zaman, kaç saat), tahmin (original/remaining), sprint yönetimi ve
zaman bazlı raporlar: burndown (kalan iş vs zaman), velocity, CFD (her gün her durumda kaç iş),
cycle/lead time, control chart. Bu raporlar "o gün ne durumdaydı" bilgisine ihtiyaç duyar —
mevcut durumdan türetilemez.

#### Tasarım kararı
- **Günlük snapshot tablosu** (`issue_daily_snapshots`) + **event-driven artımlı güncelleme.**
  Her issue için her gün bir satır (status, category, points, remaining, sprint). Gece job'u
  eksik günleri doldurur; gün içi event'ler bugünün satırını günceller. CFD/burndown =
  bu tablo üzerinde GROUP BY.
  Alternatif: M9 history'den her seferinde yeniden hesaplamak (doğru ama pahalı) — küçük
  tenantlarda fallback ve snapshot doğrulaması için kullanılır.
- **TimescaleDB** (hypertable + continuous aggregate) v2'de aynı tabloya takılır; şema değişmez.
- **Sprint scope değişikliği** için `sprint_issues` tablosunda `added_at/removed_at` — burndown'da
  "scope change" çizgisi ve velocity'de "committed vs completed" bunu ister.
- Worklog'lar ayrı tablo; `remaining_estimate` otomatik düşer (config: manuel/otomatik).

#### Veri modeli
```sql
CREATE TABLE worklogs (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, issue_id uuid NOT NULL, author_id uuid NOT NULL,
  started_at timestamptz NOT NULL, time_spent_seconds int NOT NULL CHECK (time_spent_seconds > 0),
  comment jsonb, created_at timestamptz, updated_at timestamptz, deleted_at timestamptz
);
CREATE INDEX wl_issue ON worklogs (tenant_id, issue_id); CREATE INDEX wl_author_date ON worklogs (tenant_id, author_id, started_at);

-- issues'a ekle: original_estimate_seconds int, remaining_estimate_seconds int, time_spent_seconds int (denormalize), story_points numeric

CREATE TABLE sprints (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, board_id uuid NOT NULL, name text,
  goal text, state text NOT NULL CHECK (state IN ('future','active','closed')),
  start_at timestamptz, end_at timestamptz, completed_at timestamptz
);
CREATE TABLE sprint_issues (
  tenant_id uuid NOT NULL, sprint_id uuid NOT NULL, issue_id uuid NOT NULL,
  added_at timestamptz NOT NULL, removed_at timestamptz,          -- scope change izi
  PRIMARY KEY (tenant_id, sprint_id, issue_id, added_at)
);

CREATE TABLE issue_daily_snapshots (
  tenant_id uuid NOT NULL, day date NOT NULL, issue_id uuid NOT NULL, project_id uuid NOT NULL,
  status_id uuid NOT NULL, status_category text NOT NULL,
  sprint_id uuid, assignee_id uuid, issue_type_id uuid,
  story_points numeric, remaining_seconds int, time_spent_seconds int,
  is_resolved boolean, PRIMARY KEY (tenant_id, day, issue_id)
);
CREATE INDEX ids_sprint ON issue_daily_snapshots (tenant_id, sprint_id, day);
CREATE INDEX ids_project_day ON issue_daily_snapshots (tenant_id, project_id, day);
-- v2: SELECT create_hypertable('issue_daily_snapshots','day'); + continuous aggregate cfd_daily

CREATE TABLE dashboards (id, tenant_id, owner_id, name, layout jsonb, shared_with jsonb);
CREATE TABLE gadgets (id, tenant_id, dashboard_id, type text, config jsonb);   -- {jql, chartType, groupBy}
```

#### Algoritmalar
**Snapshot bakımı**
```
consumer on issue.created|updated|transitioned|sprint.scope_changed|worklog.*:
  UPSERT issue_daily_snapshots (day = today(tenant tz)) from current issue state
nightly job (tenant tz 00:05):
  INSERT ... SELECT (dün satırını kopyala) FOR issues aktif AND dün satırı yoksa   -- "carry forward"
  backfill(issue): M9 history'den günlük durum türet (ilk kurulumda veya tutarsızlıkta)
```

**Burndown (sprint, birim: points|hours|count)**
```
for day in sprint.start..min(sprint.end, today):
  scope(day)     = Σ unit of issues in sprint_issues where added_at <= day AND (removed_at IS NULL OR removed_at > day)
  remaining(day) = Σ unit of those where snapshot(day).status_category <> 'DONE'   (hours ise remaining_seconds)
  ideal(day)     = scope(start) * (1 - workingDaysElapsed/workingDaysTotal)          -- tenant çalışma günleri
  scopeChange(day) = scope(day) - scope(day-1)
→ series: remaining[], ideal[], scope[], events[{day, type:'added'|'removed', issueKey}]
```

**CFD (proje/board, tarih aralığı)**
```
SELECT day, status_id (veya column via board_column_statuses), count(*) 
FROM issue_daily_snapshots WHERE ... GROUP BY day, status ORDER BY day
→ stacked area; sütun sırası board sırası
```

**Velocity**: son N kapalı sprint: committed = scope(start) ; completed = Σ DONE at sprint close.
**Cycle time**: M9 history: ilk IN_PROGRESS girişi → DONE girişi (son). **Lead time**: created → resolved.
Control chart = cycle time dağılımı + rolling average + std band.
**Time report**: worklogs GROUP BY author/issue/day; CSV export; billable flag (v2).

#### Edge case'ler
- Sprint'e sonradan eklenen issue → burndown'da scope yukarı zıplar (çizgi + tooltip).
- Sprint kapatılırken bitmemiş işler → sonraki sprint'e / backlog'a; `removed_at` set.
- Tenant timezone değişirse → "gün" sınırı değişir; snapshot'lar eski tz ile; rapor notu.
- Sub-task puanları: config (parent'a dahil mi).
- Worklog silme → `time_spent_seconds` yeniden hesaplanır (denormalize alan event ile).
- Çalışma günleri/tatiller (tenant takvimi) → ideal çizgi.
- Geçmişe dönük worklog (started_at geçmiş) → o günün snapshot'ı da güncellenmeli (backfill).
- Büyük tenant (1M snapshot/gün) → partition by day (native partitioning) veya Timescale.

#### API
```
POST /issues/:key/worklogs  | PATCH/DELETE /worklogs/:id  | GET /issues/:key/worklogs
PATCH /issues/:key/estimates  {original, remaining}
CRUD /boards/:id/sprints ; POST /sprints/:id/start ; POST /sprints/:id/complete {moveTo}
POST /sprints/:id/issues {keys[]} | DELETE /sprints/:id/issues/:key
GET  /reports/burndown?sprintId=&unit=
GET  /reports/cfd?boardId=&from=&to=
GET  /reports/velocity?boardId=&sprints=5
GET  /reports/cycle-time?projectKey=&from=&to=
GET  /reports/time?projectKey=&groupBy=author|issue|day&from=&to=  (+ .csv)
CRUD /dashboards, /dashboards/:id/gadgets ; GET /gadgets/:id/data
```

#### Test stratejisi
- Unit: burndown hesaplayıcı saf fonksiyon — bilinen sprint senaryoları (scope ekleme/çıkarma,
  hafta sonu, erken tamamlanma) → beklenen seriler (snapshot testi).
- Integration: event'lerle snapshot güncelleme; nightly carry-forward; backfill == history türetimi.
- Property: rastgele transition dizisi → snapshot'tan hesaplanan CFD toplamı = aktif issue sayısı.

#### Kabul kriterleri
- [ ] Sprint burndown gerçek Jira çıktısıyla aynı mantıkta (scope change çizgili)
- [ ] CFD 1 yıl aralık, 50k issue'da < 500ms
- [ ] Snapshot ↔ history tutarlılık job'u sapma bildiriyor
- [ ] Worklog toplamları denormalize alanla tutarlı (property test)

#### Claude Code prompt zinciri

**M8-P1 (Plan Mode)**
```
@docs/modules/M8-reporting.md @packages/modules/audit/src/index.ts @packages/modules/boards/src/index.ts

Zaman takibi + sprint + raporlama tasarımı. worklogs, estimates, sprints, sprint_issues
(added_at/removed_at ile scope izi), issue_daily_snapshots (event-driven + nightly carry-forward
+ history backfill). Burndown/CFD/velocity/cycle-time/control chart algoritmaları saf fonksiyon
olarak. Tenant timezone ve çalışma günleri. TimescaleDB'ye geçiş yolu (hypertable + continuous
aggregate) ve native partitioning karşılaştırması. Gadget/dashboard modeli.
Çıktı: docs/modules/M8-reporting.plan.md. Kod yazma.
```

**M8-P2**
```
packages/modules/worklog: migration, AddWorklog/UpdateWorklog/DeleteWorklog, estimates,
denormalize time_spent consumer, smart commit `#time` bağlantısı (M5 feature flag'i aç).
packages/modules/reporting: sprints + sprint_issues, StartSprint/CompleteSprint (moveTo),
scope change event'leri. Integration testleri.
```

**M8-P3**
```
issue_daily_snapshots: migration, event consumer (bugünün satırı), nightly carry-forward job
(tenant tz), history backfill (M9'dan). Saf hesaplayıcılar: burndown(points|hours|count),
cfd, velocity, cycleTime — test/fixtures/sprints/*.json senaryoları ile snapshot testleri.
Property test: rastgele transition dizisi → CFD toplamı invariant'ı.
```

**M8-P4**
```
Rapor endpoint'leri + CSV export; dashboards/gadgets CRUD ve gadget data (JQL + chartType).
50k issue × 365 gün seed → CFD ve burndown EXPLAIN ANALYZE (Postgres MCP); gerekirse partition.
Snapshot↔history tutarlılık job'u. apps/web'de burndown ve CFD grafikleri (recharts).
/review-pr; perf-reviewer'a rapor sorgularını incelet.
```

---

### M9 — Denetim İzi ve Değişiklik Günlüğü (Audit Trail & Field-Level Diff Engine)

#### Problem
Her issue değişikliği (kim, ne zaman, hangi alan, eskiden→yeniye) kalıcı olmalı: activity
feed, JQL `WAS/CHANGED`, cycle-time, "kim değiştirdi" soruları. Ayrıca yönetim işlemleri
(izin değişti, kullanıcı silindi) için tenant-seviyesi değiştirilemez audit log.

#### Tasarım kararı
- **İki ayrı kayıt:** `issue_history` (kullanıcıya görünen changelog, Jira modeli:
  group + items) ve `audit_log` (güvenlik/uyum, tüm modüller, append-only, hash zincirli).
- **Diff uygulama katmanında** üretilir (actor, request id, transition bağlamı orada
  bilinir). DB trigger'ı sadece "güvenlik ağı" olarak `issues` tablosunda ham
  before/after JSON'unu yakalar (opsiyonel, ağır tenantlarda kapatılır).
- **Tüm değişiklikler tek yerden:** `issues` modülü her save'de `diff(before, after)` çıkarır,
  `issue.updated` event'ine `changes[]` koyar; audit consumer'ı bunu `issue_history`'ye yazar.
  Böylece history yazımı senkron değil ama aynı outbox garantisiyle **en az bir kez** olur.
  Alternatif: history'yi aynı transaction'da yazmak (daha basit, daha güçlü tutarlılık) —
  MVP'de **aynı transaction** öner; event yine yayınlanır. (Karar: aynı tx — JQL `WAS`
  hemen tutarlı olmalı.)
- **Display değerleri saklanır** (`from_display`, `to_display`): kullanıcı silinse, option
  arşivlense bile geçmiş okunabilir kalır.

#### Veri modeli
```sql
CREATE TABLE issue_history (               -- bir "değişiklik grubu" = tek kullanıcı eylemi
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, issue_id uuid NOT NULL,
  actor_id uuid,                           -- null = sistem/otomasyon
  actor_type text NOT NULL DEFAULT 'user', -- user|system|integration|automation
  at timestamptz NOT NULL DEFAULT now(),
  source text,                             -- 'api'|'ui'|'smart_commit'|'workflow_migration'|'bulk'
  request_id text, transition_id text
);
CREATE INDEX ih_issue_at ON issue_history (tenant_id, issue_id, at DESC);
CREATE INDEX ih_actor_at ON issue_history (tenant_id, actor_id, at DESC);

CREATE TABLE issue_history_items (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, history_id uuid NOT NULL REFERENCES issue_history(id),
  issue_id uuid NOT NULL,                  -- denormalize: JQL WAS sorguları join'siz
  field text NOT NULL,                     -- 'status' | 'assignee' | 'cf:<field_id>' | 'labels' | 'description' | 'parent' | 'link' | 'attachment' | 'sprint' | 'worklog'
  from_value text, to_value text,          -- makine değeri (id, sayı, json)
  from_display text, to_display text,      -- insan okunur
  at timestamptz NOT NULL                  -- denormalize
);
CREATE INDEX ihi_issue_field_at ON issue_history_items (tenant_id, issue_id, field, at);
CREATE INDEX ihi_field_to      ON issue_history_items (tenant_id, field, to_value, at);   -- WAS sorguları
-- Partition: PARTITION BY RANGE (at) aylık (büyük tenantlarda)

CREATE TABLE audit_log (                    -- tenant-seviyesi, append-only
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid, actor_type text, ip inet, user_agent text, request_id text,
  category text NOT NULL,                   -- 'auth'|'permission'|'user_mgmt'|'project_config'|'workflow'|'integration'|'data_export'
  action text NOT NULL,                     -- 'permission_grant.created' ...
  target_type text, target_id uuid,
  details jsonb,                            -- diff veya bağlam
  prev_hash bytea, hash bytea               -- sha256(prev_hash || canonical(row)) → tamper-evident zincir
);
CREATE INDEX al_tenant_at ON audit_log (tenant_id, at DESC);
REVOKE UPDATE, DELETE ON audit_log FROM orbit_app;   -- uygulama kullanıcısı değiştiremez
```

#### Diff motoru
```ts
type FieldChange = { field: string; from: unknown; to: unknown; fromDisplay: string; toDisplay: string };

diff(before: IssueSnapshot, after: IssueSnapshot, registry: FieldRegistry): FieldChange[]
  for each system field in registry: if !equal(before[f], after[f]) → push
  for each key in union(before.custom_fields, after.custom_fields):
     fd = registry.custom(key); compare by type:
       scalar   → !==
       array    → set diff → tek item: from = "a, b" to = "a, c"  (ayrıca details: {added:[], removed:[]})
       user     → id compare, display = name (resolver)
       richtext → JSON deep-equal; display = kısa metin; tam diff talep üzerine (diff-match-patch, M9 endpoint)
       date     → ISO compare, display tenant tz
  labels → array kuralı ; parent → key display ; sprint → name
  display resolver'lar batch çalışır (N+1 yok): önce tüm id'leri topla, tek sorguda çöz
```

**Yazma noktası**
```
issues.save(tx, issue, ctx):
  changes = diff(before, after)
  if changes.length: 
     insert issue_history (actor, source, request_id, transition_id)
     insert issue_history_items (batch)
  outbox 'issue.updated' {issueId, changes, version}
```

**audit_log yazımı**: `audit.record(tx, {category, action, target, details})` — authz, identity,
workflow admin, integrations, export endpoint'lerinde çağrılır. Hash zinciri: tenant başına son
hash Redis'te + DB'de; `verifyChain(tenant, from, to)` job'u.

#### Kullanım noktaları
- Activity feed: `GET /issues/:key/history?cursor=` → gruplar + item'lar; "description" için
  "show diff" (diff-match-patch ile satır/kelime diff'i on-demand).
- JQL `WAS/CHANGED` (M4) ← `issue_history_items`.
- Cycle time (M8) ← `field='status'` item'ları.
- Bildirim (M10) ← `changes[]` (e-postada "Ali status'ü To Do → Done yaptı").
- Admin audit UI: filtre (kategori, aktör, tarih), CSV/JSON export (bu export da audit'e düşer).

#### Edge case'ler
- Toplu işlem (bulk edit 500 issue) → her issue için ayrı group, `source='bulk'`, ortak `request_id`.
- Workflow migration → `actor_type='system'`, `source='workflow_migration'`.
- Değişiklik yok (aynı değer PATCH) → history yok, version artmaz, event yok.
- Description'ı 100 kez düzenleme → 100 item (Jira da öyle); depolama: rich text için
  from/to_value'da JSON değil, sadece hash + ayrı `issue_description_revisions` (v2).
- PII: kullanıcı silinirse `from_display/to_display` anonimleştirme job'u (GDPR).
- Saklama politikası: `issue_history` süresiz; `audit_log` tenant planına göre 1-7 yıl; partition drop.
- Saat: `at` server saati; aynı ms'de iki değişiklik → id (uuidv7) ile deterministik sıra.

#### API
```
GET /issues/:key/history?cursor=&field=
GET /issues/:key/history/:itemId/diff        (rich text)
GET /audit-log?category=&actor=&from=&to=&cursor=      (tenant admin)
GET /audit-log/export?format=csv|json
POST /audit-log/verify                        (zincir doğrulama job'u tetikle)
```

#### Test stratejisi
- Unit: diff motoru — her alan tipi için (scalar, array added/removed, user, richtext, date), no-change,
  display resolver batch (tek sorgu assert'i).
- Integration: transition → history group + 1-3 item; bulk → N group ortak request_id; hash zinciri
  doğrulama; `orbit_app` kullanıcısı audit_log UPDATE → hata.
- Property: rastgele patch dizisi → history'yi baştan replay edince son durum == mevcut issue (replay invariant'ı).

#### Kabul kriterleri
- [ ] Replay invariant'ı property testi yeşil
- [ ] Activity feed 10k item'lı issue'da cursor ile < 50ms
- [ ] audit_log uygulama kullanıcısı tarafından değiştirilemez (DB izni testi)
- [ ] Hash zinciri doğrulama job'u çalışıyor, kırılma simülasyonunda alarm

#### Claude Code prompt zinciri

**M9-P1 (Plan Mode)**
```
@docs/modules/M9-audit.md @packages/modules/issues/src @packages/modules/fields/src/index.ts

Audit tasarımı: issue_history (group) + issue_history_items (denormalize issue_id/at, WAS
index'leri, aylık partition planı) ve tenant-seviyesi append-only audit_log (hash zinciri,
REVOKE UPDATE/DELETE). Diff motoru: alan tipine göre karşılaştırma, batch display resolver,
richtext için on-demand diff. Yazma noktası: aynı transaction'da (issues.save) — event'e
changes[] ekle. Bulk/system/migration kaynakları. GDPR anonimleştirme ve saklama politikası.
"Aynı tx" vs "event consumer" kararını ADR'de gerekçelendir.
Çıktı: docs/modules/M9-audit.plan.md. Kod yazma.
```

**M9-P2**
```
packages/modules/audit: migration (history, items, audit_log + REVOKE), diff motoru (tüm alan
tipleri, batch resolver), issues.save'e entegrasyon (aynı tx), audit.record() helper'ı.
Unit: diff için alan tipi başına ≥3 test; resolver tek sorgu assert'i. Integration: transition →
group+items; no-change → hiçbir şey; bulk → ortak request_id.
```

**M9-P3**
```
Replay invariant property testi (fast-check: rastgele patch dizisi → history replay == final state).
Activity feed endpoint (keyset), richtext diff endpoint (diff-match-patch). Hash zinciri
(prev_hash/hash, Redis'te son hash, verifyChain job'u + kırılma testi). audit.record()
çağrılarını authz/identity/workflow-admin/integrations endpoint'lerine ekle (grep ile eksik
kalmadığını doğrula).
```

**M9-P4**
```
Aylık partition (pg_partman veya elle) + saklama/drop job'u; GDPR anonimleştirme job'u;
admin audit-log endpoint'leri + export (export'un kendisi audit'e düşsün). M4'e WAS/CHANGED
ve M8'e cycle-time bağlantılarının çalıştığını doğrulayan cross-module integration testi. /review-pr.
```

---

### M10 — Bildirim ve Bahsetme Motoru (Mention Parsing & Notification Fan-Out Pipeline)

#### Problem
"Beni assign ettiler", "yorumda @mention edildim", "izlediğim issue Done oldu" → in-app,
e-posta, Slack/Teams, push. Alıcı kümesi dinamik (assignee, reporter, watchers, mention,
proje rolü); kullanıcı tercihleri ve sessiz saatler var; 10 dakikada 30 düzenleme tek e-posta
olmalı (digest/coalesce); alıcı issue'yu göremiyorsa bildirim gitmemeli.

#### Tasarım kararı
- **Rich text = TipTap/ProseMirror JSON; mention = node** (`{type:'mention', attrs:{id, label}}`).
  Parsing düz metin regex'i değil, AST gezisi → yanlış pozitif yok. Markdown girdisi
  (API) için `@[Ad](user:uuid)` sözdizimi → aynı node'a normalize edilir.
- **Notification scheme (Jira):** event tipi → alıcı kuralları (`assignee`, `reporter`,
  `watchers`, `mentioned`, `project_role:X`, `group:Y`, `user:Z`). Tenant varsayılanı + proje
  override.
- **Üç aşamalı pipeline:** `resolve` (alıcıları hesapla, dedupe, actor'ü çıkar, **yetki
  filtresi**) → `deliver` (kanal başına job) → `render/send`. Her aşama BullMQ, idempotency
  key = `notif:<event_id>:<user_id>:<channel>`.
- **Coalescing:** kullanıcı+issue başına 2 dk pencere (BullMQ delayed job, jobId sabit);
  e-posta tek gövdede "3 değişiklik". In-app anlık.
- **Watchers** ayrı tablo; otomatik watch (oluşturan, yorum yapan, mention edilen — tercih).

#### Veri modeli
```sql
CREATE TABLE comments (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, issue_id uuid NOT NULL, author_id uuid NOT NULL,
  body jsonb NOT NULL, body_text text NOT NULL,        -- FTS + e-posta düz metin
  mentions uuid[] NOT NULL DEFAULT '{}',               -- parse sonucu (yeni mention tespiti için)
  created_at, updated_at, deleted_at, version int
);
CREATE TABLE issue_watchers (tenant_id, issue_id, user_id, added_at, PRIMARY KEY (tenant_id, issue_id, user_id));

CREATE TABLE notification_schemes (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, name text, is_default boolean);
CREATE TABLE notification_rules (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, scheme_id uuid NOT NULL,
  event_type text NOT NULL,        -- 'issue.created','issue.assigned','issue.transitioned','comment.created','mention','issue.updated','worklog.added','sprint.started'...
  recipient_type text NOT NULL,    -- 'assignee'|'reporter'|'watchers'|'mentioned'|'project_role'|'group'|'user'|'project_lead'
  recipient_id uuid
);
-- projects.notification_scheme_id

CREATE TABLE notification_preferences (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL,
  channel text NOT NULL,           -- 'in_app'|'email'|'slack'|'push'
  event_type text NOT NULL,        -- '*' = tümü
  enabled boolean NOT NULL DEFAULT true,
  mode text NOT NULL DEFAULT 'instant',   -- 'instant'|'coalesce'|'digest_daily'|'off'
  PRIMARY KEY (tenant_id, user_id, channel, event_type)
);
CREATE TABLE user_notification_settings (tenant_id, user_id, quiet_hours_start time, quiet_hours_end time,
                                         timezone text, auto_watch_on_comment bool, auto_watch_on_mention bool, ...);

CREATE TABLE notifications (               -- in-app kutusu
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, user_id uuid NOT NULL,
  event_id uuid NOT NULL, event_type text NOT NULL,
  issue_id uuid, actor_id uuid, title text, body text, data jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz,
  UNIQUE (tenant_id, user_id, event_id)
);
CREATE INDEX n_user_unread ON notifications (tenant_id, user_id, created_at DESC) WHERE read_at IS NULL;

CREATE TABLE notification_deliveries (      -- kanal teslimat günlüğü
  id uuid PRIMARY KEY, tenant_id, user_id, channel, idempotency_key text UNIQUE,
  event_ids uuid[], status text, attempts int, last_error text, sent_at, provider_message_id text
);
CREATE TABLE channel_connections (tenant_id, user_id, channel, external_id, credentials_enc, PRIMARY KEY (tenant_id,user_id,channel)); -- slack dm id vb.
```

#### Pipeline
```
1) Kaynak event'ler (outbox): issue.created / issue.updated(changes) / issue.transitioned / issue.assigned
   (updated içinden türetilir: changes.field=='assignee') / comment.created / comment.updated (yeni mention)
   / worklog.added / sprint.started ...

2) consumer notifications.resolve (event):
   scheme  = project.notification_scheme ?? tenant default
   rules   = scheme.rules where event_type ∈ derivedEventTypes(event)   -- updated → ['issue.updated'] + assigned + 'mention'
   recips  = ∅
   for r in rules:
     assignee → issue.assignee_id ; reporter → ; watchers → issue_watchers ; mentioned → event.mentions(new only)
     project_role → project_role_actors expand (user + group) ; group → group_members ; user → id
   recips -= {event.actor_id}  (kendi eylemi; tercihle açılabilir)
   recips  = filter(u ∈ recips: authz.can(u,'project.browse',{project, issue}))   -- issue security dahil
   recips  = filter(tenant_members.status='active')
   for u in recips:
     prefs = preferences(u) ; for ch in channels:
        mode = prefs[ch][event_type] ?? prefs[ch]['*']
        if mode=='off' skip
        in_app → INSERT notifications ON CONFLICT DO NOTHING ; realtime push room user:<u> (M3)
        email/slack/push:
          if mode=='instant' → enqueue deliver {u, ch, [event]} (jobId = idem key)
          if mode=='coalesce' → BullMQ jobId=`coalesce:${u}:${issue}:${ch}`, delay 120s; varsa event_ids'e append (job data update)
          if mode=='digest_daily' → INSERT digest_queue ; günlük job
        quiet hours → delay until end (in_app hariç)
   büyük alıcı listesi (>500): chunk'la, her chunk ayrı job

3) deliver (u, ch, events[]):
   idempotency_key kontrol (notification_deliveries) → varsa skip
   render: templates/<ch>/<event_type|coalesced>.mjml|.hbs ; locale=user.locale ; unsubscribe link (imzalı token)
   send: email (provider adapter: SES/Postmark/SMTP), slack (chat.postMessage DM), push (FCM/APNs)
   retry backoff; bounce/complaint webhook'ları → e-posta kanalını kapat

4) Mention parsing (comments/description save):
   mentions = walk(body).filter(node.type=='mention').map(attrs.id) → distinct
   newMentions = mentions − previous.mentions   (edit'te tekrar bildirmeme)
   doğrulama: mention edilen kullanıcı tenant üyesi mi; issue'yu görebiliyor mu → göremiyorsa
     yazara uyarı ("X bu issue'yu göremez; mention bildirimi gitmedi") ve mention node'u düz metne çevrilebilir (config)
   event 'comment.created' {mentions:newMentions} ; auto-watch tercihine göre watcher ekle
```

#### Edge case'ler
- Actor kendini mention ederse → bildirim yok.
- Aynı kullanıcı hem assignee hem watcher hem mention → tek bildirim (dedupe), en spesifik neden ("mentioned you").
- Yorum düzenlenip mention silinirse → geri alma yok (gönderildi).
- Kullanıcı issue'yu göremiyorsa mention bildirimi gitmez; yazar uyarılır (sızıntı önlenir).
- E-posta unsubscribe linki tek tıkla, token imzalı, süresiz; tercih tablosuna yazar.
- Bounce'lu adres → kanal kapatılır, in-app'te uyarı.
- Coalesce penceresinde issue arşivlendi → deliver anında issue'yu yeniden yükle; yoksa iptal.
- Sessiz saatler timezone'a göre; gece 22:00-08:00 gelen 40 bildirim sabah tek e-posta (digest'e katlanır).
- Bildirim payload'ında issue başlığı → gönderim anındaki değil, **event anındaki** (event.data'dan).
- Rate limit: kullanıcı başına saatte N e-posta; aşımda digest'e düşür.
- Silinen kullanıcı → bekleyen job'lar iptal.

#### API
```
GET  /notifications?unread=&cursor=  | POST /notifications/:id/read | POST /notifications/read-all
GET/PUT /me/notification-preferences | GET/PUT /me/notification-settings
POST /issues/:key/watchers/me | DELETE ... | GET /issues/:key/watchers
CRUD /notification-schemes, /notification-schemes/:id/rules ; PUT /projects/:key/notification-scheme
POST /issues/:key/comments {body}  | PATCH /comments/:id | DELETE
GET  /unsubscribe/:token
WS   event: notification.new → badge
```

#### Test stratejisi
- Unit: mention parser (TipTap AST örnekleri: iç içe listeler, kod bloğu içinde @ → yok sayılır,
  markdown normalize); resolve kuralı tablo testi (event × rule × pref → beklenen kanal job'ları);
  coalesce penceresi (fake timers).
- Integration: transition → watcher'a in-app + realtime; mention → yetkisiz kullanıcıya gitmiyor;
  idempotency (event iki kez → tek notification); mailpit ile e-posta gerçekten gidiyor ve
  unsubscribe linki çalışıyor.
- Yük: 1 event × 5000 watcher → chunk'lı fan-out < 5s, hiç duplicate yok.

#### Kabul kriterleri
- [ ] Yetki filtresi olmadan hiçbir alıcıya bildirim gitmiyor (integration test + security review)
- [ ] Coalesce: 2 dk içinde 10 düzenleme → 1 e-posta, "10 changes" gövdesi
- [ ] Idempotency: event replay'inde duplicate yok
- [ ] Unsubscribe tek tık, imza doğrulamalı

#### Claude Code prompt zinciri

**M10-P1 (Plan Mode)**
```
@docs/modules/M10-notifications.md @docs/events.md @packages/modules/authz/src/index.ts @packages/modules/audit/src/index.ts

Bildirim + mention motoru tasarımı. TipTap JSON mention node parse (AST walk, kod bloğu
hariç), markdown normalize. comments, issue_watchers, notification_schemes/rules (Jira
alıcı tipleri), preferences (kanal × event × mode), quiet hours, in-app notifications
(UNIQUE event/user), deliveries (idempotency key). Üç aşamalı BullMQ pipeline: resolve
(dedupe, actor hariç, authz filtresi, chunk) → deliver (instant/coalesce delayed jobId/digest)
→ render/send (adapter: email SES/Postmark/SMTP, slack, push). Unsubscribe imzalı token, bounce
işleme, rate limit → digest'e düşürme. Mention edilen kişi issue'yu göremiyorsa davranış.
Çıktı: docs/modules/M10-notifications.plan.md. Kod yazma.
```

**M10-P2**
```
packages/modules/notifications: migration; comments modülü (CreateComment/Update/Delete, body_text
üretimi, mention parser, newMentions farkı, auto-watch); issue_watchers. Unit: parser için
test/fixtures/tiptap/*.json (10 doküman: nested list, code block içinde @, markdown giriş).
Integration: comment → 'comment.created' event'inde mentions doğru.
```

**M10-P3**
```
resolve consumer'ı: scheme/rules, alıcı genişletme (role→group→user), dedupe + en spesifik neden,
actor hariç, authz.can filtresi, preferences/mode, in-app INSERT ON CONFLICT + realtime user room,
kanal job'ları (instant / coalesce delayed jobId + data append / digest_queue), quiet hours delay,
>500 alıcıda chunk. Tablo testi: event × rule × pref matrisi (fixtures/notification-matrix.csv).
Integration: idempotency (event iki kez), yetkisiz alıcı yok, 5000 watcher fan-out süresi.
```

**M10-P4**
```
deliver + render + send: MJML/handlebars e-posta şablonları (tekil + coalesced + digest, tr/en
locale), email provider adapter (SMTP dev → mailpit; SES/Postmark prod), Slack DM adapter,
push stub; unsubscribe endpoint (imzalı token); bounce webhook; rate limit → digest fallback.
apps/web: bildirim zili + liste + tercih sayfası; TipTap editör mention önerisi (kullanıcı
arama endpoint'i). Mailpit ile e2e: yorum → e-posta → unsubscribe. /review-pr.
```

---

## 8. Kesişen konular

### 8.1 Domain event kataloğu (docs/events.md iskeleti)
| Event | Yayıncı | Payload (özet) | Tüketiciler |
|---|---|---|---|
| `issue.created` | issues | issueId, key, projectId, typeId, statusId, fields, version | audit(tx), notifications, realtime, search-index(v2), hierarchy(rollup), reporting(snapshot) |
| `issue.updated` | issues | issueId, changes[], version | audit(tx), notifications, realtime, hierarchy, reporting, integrations(outbound) |
| `issue.transitioned` | workflow | issueId, from, to, transitionId, changes[] | + hierarchy(is_blocked), reporting |
| `issue.ranked` | boards | issueId, rank, version | realtime |
| `issue.parent_changed` | hierarchy | child, oldParent, newParent | hierarchy(rollup), audit |
| `issue.linked` / `issue.unlinked` | hierarchy | linkId, type, source, target | hierarchy(is_blocked), audit, notifications |
| `comment.created` / `comment.updated` | notifications(comments) | commentId, issueId, mentions[] | notifications, audit, realtime |
| `worklog.added` / `worklog.updated` / `worklog.deleted` | worklog | worklogId, issueId, seconds | issues(denormalize), reporting, notifications |
| `sprint.started` / `sprint.completed` / `sprint.scope_changed` | reporting | sprintId, issueIds | reporting(snapshot), notifications |
| `workflow.published` | workflow | workflowId, version, mapping | workflow(migration job) |
| `authz.changed` | authz/identity | userIds? projectId? | authz(cache), realtime(kick) |
| `vcs.commit_linked` / `vcs.pr_merged` / `vcs.pipeline_finished` | integrations | issueIds, entity | workflow(post-function), notifications, realtime |
| `webhook.received` | integrations | deliveryId | integrations(process) |

Kural: event payload'ları **geriye uyumlu** genişler; alan silinmez; `schemaVersion` alanı taşır.

### 8.2 Cache stratejisi
| Veri | Yer | TTL | Invalidation |
|---|---|---|---|
| Derlenmiş alan şeması (M1) | in-process LRU + Redis | ∞ (versiyon anahtarlı) | fieldsVersion artınca |
| Workflow versiyonu (M2) | in-process LRU | ∞ (immutable) | — |
| Etkin izinler (M7) | Redis | 5 dk | authz.changed |
| Browsable projeler (M7) | Redis | 5 dk | authz.changed |
| Kullanıcı display adları | Redis | 1 saat | user.updated |
| Board sütun konfigürasyonu | Redis | 10 dk | board.updated |
Asla cache'lenmez: issue içeriği (realtime + version yeterli), rapor sonuçları (v2'de kısa TTL).

### 8.3 Gözlemlenebilirlik
- OpenTelemetry: HTTP span → DB span (sorgu metni parametresiz) → queue span (job id ile bağ).
- `request_id` her log satırında, audit'te, outbox event'inde.
- Metrikler: outbox gecikmesi (occurred_at→published_at), consumer lag, ws bağlantı sayısı,
  JQL p95, webhook işleme süresi, bildirim fan-out süresi, rank rebalance sayısı.
- Alarm: outbox gecikmesi > 5s, DLQ boyutu > 0, RLS policy eksik tablo, hash zinciri kırık.

### 8.4 Migration disiplini
- Sadece ileri uyumlu değişiklikler (expand → migrate → contract). Sütun silme 2 release sonra.
- Büyük tablo index'i `CREATE INDEX CONCURRENTLY` (transaction dışında; drizzle-kit'te ayrı script).
- Veri migration'ları job olarak (`packages/db/data-migrations/`), resumable, chunk'lı.
- Her migration'ın down'ı test edilir (CI: up → down → up).

### 8.5 Arama indeksi (v2: OpenSearch)
- `issue.*` event'lerinden indeks güncelleme consumer'ı; tam reindex job'u; M4 planner `~` ve
  büyük tenantlar için OpenSearch backend'i seçer; sonuç id listesi → Postgres'ten hydrate + authz.

---

## 9. Test stratejisi ve Definition of Done

### Test piramidi
| Seviye | Araç | Kapsam | Hedef |
|---|---|---|---|
| Unit | Vitest | domain, application (fake repo), saf algoritmalar (lexorank, JQL, diff, burndown) | her modülde ≥ %85 satır |
| Property | fast-check | invariant'lar: lexorank sırası, closure==CTE, history replay, JQL round-trip, CFD toplamı | modül başına ≥ 1 |
| Integration | Vitest + Testcontainers (Postgres, Redis) | repository, consumer, RLS, concurrency | her repository ve consumer |
| Contract | zod-openapi + snapshot | OpenAPI değişiklikleri bilinçli | CI'da diff |
| E2E | Playwright | kritik akışlar: login, issue oluştur, transition, sürükle, JQL, mention | 15-20 senaryo |
| Yük | k6 | JQL, board, webhook ingest | p95 hedefleri |
| Güvenlik | security-reviewer subagent + `pnpm audit` + RLS policy check | her PR | blocker=0 |

### Definition of Done (her modül / PR)
1. Plan dosyasındaki kabul kriterleri işaretli.
2. `pnpm typecheck && pnpm lint && pnpm test && pnpm test:int` yeşil.
3. Yeni tablolar RLS policy'li; CI check geçti.
4. Yeni event'ler `docs/events.md`'de; yeni endpoint'ler OpenAPI'de.
5. `/review-pr` çıktısında blocker/major yok.
6. Modül README güncel; önemli karar varsa ADR yazıldı.
7. Migration up/down CI'da denendi.

### Claude Code'a DoD'yi uygulatma prompt'u
```
Bu branch'i Definition of Done'a göre kontrol et (@docs/dod.md). Her maddeyi tek tek çalıştır/
doğrula, sonucu tablo olarak ver. Eksikleri tamamla, tamamlayamadıklarını nedenleriyle listele.
Yeşil olmayan hiçbir şeyi "tamam" diye işaretleme.
```

---

## 10. Haftalık zaman çizelgesi (tek geliştirici + Claude Code varsayımıyla)

| Hafta | Faz | Çıktı |
|---|---|---|
| 1 | Faz 0 | Monorepo, CI, tenant-scoped DB, outbox, docker-compose |
| 2-3 | Faz 1 (M7 çekirdek) | OIDC login, tenant/üyelik, roller, permission scheme, `can()`, RLS check |
| 4-5 | Faz 2 (M1) | Projeler, alan tanımları, şema derleyici, issue CRUD, key üretimi |
| 6 | Faz 3 (M9) | Diff motoru, history, audit_log, activity feed |
| 7-8 | Faz 4 (M2) | Workflow motoru, registry, versiyonlama, migration job |
| 9-10 | Faz 5 (M3) | Lexorank, board, realtime gateway, Kanban UI |
| 11-12 | Faz 6 (M4) | JQL lexer/parser/compiler, search endpoint, autocomplete, saved filters |
| 11-12 ‖ | Faz 7 (M6) | Closure table, links/DAG, rollup (paralel worktree) |
| 13-14 | Faz 8 (M10) | Yorumlar, mention, notification pipeline, e-posta |
| 13-14 ‖ | Faz 9 (M8) | Worklog, sprint, snapshot, burndown/CFD |
| 15-16 | Faz 10 (M5) | GitHub adapter, smart commit, dev panel, giden webhook |
| 17-18 | Faz 11 | Yük testi, index tuning, ABAC koşulları, issue security, SSO, OpenSearch (opsiyonel) |

**MVP demo noktası: 10. hafta sonu** (login → proje → issue → workflow → tahta → realtime).

---

## 11. Ek: Sık yapılan hatalar ve kurtarma prompt'ları

### Claude Code ile çalışırken sık hatalar
| Hata | Belirti | Çözüm |
|---|---|---|
| Çok büyük prompt ("tüm modülü yap") | Yarım kalan dosyalar, tutarsız isimler | P1-P4 zincirine böl; her turda tek katman |
| Plan'sız kod | Tasarım kararları kod içinde dağınık | Plan Mode + `.plan.md` dosyası; onaydan sonra kod |
| Test'i sona bırakma | "Bitti" ama kırmızı | "Önce testi yaz" + Stop hook'unda typecheck |
| Context şişmesi | Erken kuralları unutuyor | Modül başına `/clear`; CLAUDE.md kısa ve net |
| Mevcut migration'ı düzenleme | Prod'da kırılma | CLAUDE.md "Yapma" + new-migration skill'i |
| Başka modülün tablosuna sorgu | Modül sınırı ihlali | review-pr skill'i + ESLint import kuralı (`no-restricted-imports`) |
| Tenant filtresiz sorgu | Sızıntı | RLS (FORCE) + integration test + security-reviewer |
| String interpolation SQL | Injection | JQL'de Kysely; grep ile CI check |

### Kurtarma prompt'ları
**Yarım kalan modül**
```
@docs/modules/M3-board.plan.md @packages/modules/boards

Bu modül yarım kaldı. Plan ile mevcut kodu karşılaştır; tamamlanan/eksik/bozuk maddeleri tablo
yap. Eksikleri plan sırasıyla tamamla; her adımda typecheck + ilgili testler. Bozuk olanı
yeniden yazma, düzelt. Sonunda plan dosyasının "Durum" bölümünü güncelle.
```

**Tutarsız isimlendirme / yapı**
```
packages/modules altındaki tüm modüllerin klasör yapısını ve export edilen tipleri
@docs/modules/README.md standardıyla karşılaştır. Sapmaları listele; sadece dosya taşıma ve
yeniden adlandırma yap (mantık değiştirme); testler yeşil kalsın; tek commit.
```

**Performans sorunu**
```
@packages/modules/search/src/sql-builder.ts

Postgres MCP ile şu 5 JQL için EXPLAIN (ANALYZE, BUFFERS) çalıştır: [...]. Seq scan veya
yüksek maliyetli düğümleri bul; index veya sorgu yeniden yazımı öner; her öneriyi uygulayıp
öncesi/sonrası maliyeti tablo olarak ver. db-architect subagent'ını kullan.
```

**Flaky test**
```
`pnpm test:int` içinde son 5 çalıştırmada kararsız olan testleri bul (CI loglarından veya 5
kez çalıştırarak). Her biri için kök neden (zaman bağımlılığı, paylaşılan tenant, sıra
bağımlılığı, gerçek saat) ve düzeltme. Clock inject ve tenant izolasyonu kurallarını uygula.
```

**Modül sınırı ihlali**
```
ESLint `no-restricted-imports` ile packages/modules/* arasında yalnızca `@orbit/<mod>` (index.ts)
import'una izin veren kural ekle; mevcut ihlalleri listele ve public API üzerinden geçecek
şekilde düzelt. Gerekirse eksik public fonksiyonları index.ts'e ekle.
```

### Başlangıç için tek komut
Repo boşken ilk oturumda tek seferde şunu ver:
```
Bu repo boş. @docs/plan.md (bu doküman) içindeki Bölüm 3 (repo yapısı), Bölüm 4 (mimari
ilkeler) ve Bölüm 5 (CLAUDE.md, skills, agents, hooks, .mcp.json) dosyalarını birebir oluştur.
docs/modules/ altına M1..M10 için birer boş spesifikasyon dosyası aç (başlık + bu dokümandaki
ilgili "Problem" ve "Tasarım kararı" bölümlerini kopyala). docs/adr/0001-modular-monolith.md,
0002-multi-tenancy-rls.md, 0003-outbox-events.md yaz. Sonra Faz 0 P0.1'i uygula.
Her adımda commit at. Bitince yapılanların listesini ve `pnpm test` çıktısını göster.
```

---

*Bu doküman yaşayan bir plandır: her modül tamamlandığında ilgili `.plan.md` dosyasındaki
"Durum" bölümünü güncelle ve buradaki kabul kriterlerini işaretle.*
