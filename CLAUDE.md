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
- Test: `pnpm test` (unit + `pnpm test:tools`; turbo önbelleği yok — BL-204), `pnpm test:int` (gerçek Postgres/Redis — `.env`'deki `DATABASE_URL*`/`REDIS_URL`, docker compose; `orbit_test*` DB'leri drop/create edilir; assert'siz ölçüm testleri yalnızca `ORBIT_MEASURE=1` ile — kanonik kapı
  `it.skipIf(process.env['ORBIT_MEASURE'] !== '1')`, `scripts/test/measure-gate.test.mjs` tarar), `pnpm test:e2e` (playwright)
- Kapı: `bash scripts/gate.sh` (typecheck · lint · format:check · test · test:int · db:check-rls, adım süreleri + özet; `--profile docs` yalnızca diff docs/** ve *.md ise). Elle doğrulama: `bash scripts/verify/<tur>.sh` (`scripts/verify/lib.sh`)
- DB: `pnpm db:generate` (drizzle-kit), `pnpm db:migrate`, `pnpm db:seed` (apps/api, uygulama rolü; dev tenant `acme`), `pnpm db:reset`
- Tenant: `pnpm tenant:create --slug <slug> --name <ad> --admin-email <e-posta>`, `pnpm tenant:provision --slug <slug>` (HTTP'de tenant yaratma yok)
- Tek paket: `pnpm --filter @orbit/<paket> test`

## Mimari kurallar (ihlal etme)
- Her tablo `tenant_id uuid not null` taşır; RLS açık; sorgular `db.tenant(ctx)` client'ı ile yapılır.
- Modüller birbirinin iç dosyasını import etmez; modüller arası yüzey `@orbit/contracts` (tip/DTO/event
  şeması) + port arayüzleri + event'lerdir; bir modülün `src/index.ts`'i yalnızca composition root'tan
  (`apps/*`) import edilir.
  Başka modülün tablosuna doğrudan sorgu YAZMA.
- Yazma: command handler → domain → repository → aynı transaction'da `outbox.publish(event)`.
- Yan etkiler (bildirim, audit, realtime, webhook, arama) SADECE event consumer'larında.
- `issues.version` ile optimistic locking; çakışma → `ConflictError` (409).
- Dış girdi: Zod. İç hata: `AppError` alt sınıfları (`NotFoundError`, `ForbiddenError`,
  `ValidationError`, `ConflictError`). HTTP eşlemesi `apps/api/src/plugins/error-mapper.ts`.
- ID: UUIDv7 (`packages/core/src/ids.ts`). Zaman: UTC timestamptz. Clock inject edilir (test için).
- Migration: `packages/db/migrations/NNNN_<ad>.sql` elle yazılır; commit'lenmiş migration DÜZENLENMEZ
  (düzeltme = yeni migration).

## Kod stili
- TypeScript strict, `any` yasak, named export, `import type` kullan.
- Fonksiyonlar küçük; domain katmanı DB/HTTP bilmez.
- Test: Vitest. Her use-case için unit; her repository için integration (gerçek Postgres).
- Test dosyası kaynağın yanında değil, `test/unit` ve `test/integration` altında. İstisna — araç testleri:
  `scripts/test/*.test.mjs` ve `.claude/hooks/*.test.mjs` (`node --test`, bağımlılıksız; `pnpm test:tools`, `pnpm test`'e
  turbo kök görevi `//#test:tools` olarak dahil).
- Commit mesajı: `feat(issues): ...`, `fix(workflow): ...`, `chore: ...`

## Çalışma şekli
- Büyük iş: önce plan yaz, onay iste, sonra uygula.
- Bir modülü uygularken sıra: migration → domain → repository → application → http → test.
- Bitirmeden `bash scripts/gate.sh` yeşil olmalı (`pnpm dev` kapalıyken; açıksa süreler yanıltıcı).
- Araçlar: dosya okuma/arama Read/Grep/Glob ile; Bash'te `cat`/`sed`/`grep`/`head`/`tail`/`find` yok. Bash yalnızca
  `pnpm`, `docker`, `git`, `node` ve `bash scripts/{gate,verify/*}.sh` / `bash .claude/.claude-check.sh` yürütmek için
  (`.claude/logs/tool-timing.jsonl`'da komutun ilk kelimesi düzeyinde gözlenir).
- Hook'lar (kapılar, dosya/DB kapısı, yönlendirme, lint, oturum başı): [`.claude/hooks/HOOKS.md`](.claude/hooks/HOOKS.md) — tablo,
  tehdit modeli, istisnalar. Engel gerekçesini oku, atlatma yolu arama; kapı dosyalarına yazma kullanıcı onayı ister.
- Emin olmadığın tasarım kararını sorma yerine docs/adr/ oku; yoksa 2-3 seçenek sun, birini öner.
- Yeni domain event eklediysen docs/events.md'yi güncelle.

## CBM (codebase-memory-mcp) — graf önce, Grep sonra
- Sunucu yerel `.mcp.json`'da tanımlı (takipsiz, makineye özel; `command: codebase-memory-mcp`,
  `CBM_ALLOWED_ROOT=.` — `${CLAUDE_PROJECT_DIR}` genişlemez, sunucu bağlanmaz), indeks otomatik
  yenilenir; proje adı makineye özgü → her koşuda `list_projects`'ten al. Sıra: `get_graph_schema` → `query_graph` / `trace_path` /
  `search_code` / `detect_changes` → yetmezse Grep. Protokol ve doğrulanmış Cypher şablonları:
  `.claude/skills/review/references/cbm-graph.md`; architect-reviewer, security-auditor,
  db-specialist ve /review bu yolu kullanır.
- Sıfır sonuç kanıt değildir: pozitif kontrol (aynı sorgu filtresiz > 0) + filtre kontrolü (aynı
  filtre + bilinen literal > 0) geçmeden "temiz" yazılmaz; rapor `0 eşleşme · pozitif N · filtre M`.
- Tuzaklar: `File` düğümünde `file_path` (`path` yok → sessiz null); WHERE'de `NOT … STARTS WITH` sessizce 0
  (olumlu koşul + istemci tarafı süzme); `IMPORTS` = `File → Module`;
  dış paketler (`drizzle-orm`, `ioredis`, `fastify`) ve port üzerinden metot çağrıları (`x.assert(`)
  grafta yok → literal için `search_code`; `@orbit/db` grafta `packages/db/src/index.ts`.
- `manage_adr` kullanılmaz; ADR'ler `docs/adr/`'de yaşar. `index_repository`/`delete_project`
  ajanlardan çağrılmaz.

## Yapma
- İş kuralını route/controller'a koyma.
- ORM relation magic'ine güvenme; açık join yaz.
- `SELECT *` ile büyük tabloları çekme; keyset pagination kullan.
- Test'te gerçek Redis/Postgres yerine mock kullanma (integration testleri compose'daki gerçek
  Postgres+Redis'e, modül harness'ıyla bağlanır; testcontainers yok).
- `pnpm db:reset` ve `rm -rf` komutlarını onaysız çalıştırma.
