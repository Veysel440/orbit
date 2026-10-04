# ADR-0002: Çoklu kiracılık — shared schema + `tenant_id` + Postgres Row Level Security

- **Durum:** Kabul edildi (2026-09-13)
- **Kapsam:** `packages/db` (tenant-scoped client, RLS şablonu), tüm migration'lar, `apps/api` request pipeline
- **İlgili:** [Mimari ilkeler #2](../architecture-principles.md), [M7 spesifikasyonu](../modules/M7-authz.md), Faz 0 P0.2

## Bağlam

Tek Postgres kümesinde yüzlerce tenant barındırılacak. Gereksinimler:

- **Sıfır sızıntı:** uygulama kodunda unutulmuş bir `WHERE tenant_id = ?` başka müşterinin
  verisini göstermemeli. Claude Code ile üretilen kodda bu tür hata ihtimali insan kodundan
  düşük değil; savunma DB katmanında olmalı.
- **Operasyonel basitlik:** tek migration seti, tek connection pool, tek yedek.
- **Maliyet:** küçük tenant'lar (10 kullanıcı) ile büyük tenant'lar (10k issue/gün) aynı
  altyapıda; büyükler için sonradan izole yol açılabilmeli.
- **Test edilebilirlik:** integration testlerde her test kendi tenant'ını yaratıp paralel
  çalışabilmeli.

## Karar

1. **Shared database, shared schema.** Her tablo `tenant_id uuid NOT NULL` taşır (global
   tablolar hariç: `users`, `tenants`; bunlar tenant üyeliği üzerinden erişilir).
2. **Row Level Security her tabloda açık ve zorunlu:**
   ```sql
   ALTER TABLE <t> ENABLE ROW LEVEL SECURITY;
   ALTER TABLE <t> FORCE ROW LEVEL SECURITY;      -- tablo sahibi bile bypass edemez
   CREATE POLICY tenant_isolation ON <t>
     USING      (tenant_id = current_setting('app.tenant_id', true)::uuid)
     WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
   ```
   Şablon `packages/db/rls.sql`'de; `/new-migration` skill'i her yeni tabloya uygular.
3. **Tenant bağlamı transaction başında set edilir:** `db.tenant(tenantId, fn)` bir
   transaction açar, `SET LOCAL app.tenant_id = $1` çalıştırır, callback'e Drizzle `tx` verir.
   `SET LOCAL` transaction sonunda otomatik sıfırlanır → connection pool'da sızıntı yok.
   `current_setting(..., true)` ayar yoksa NULL döner → policy hiçbir satırı geçirmez
   ("tenant set edilmemişse boş küme", hata değil sessiz güvenlik).
4. **İki DB rolü:** `orbit_migrator` (tablo sahibi, migration çalıştırır, RLS'e tabi değil)
   ve `orbit_app` (uygulama; tablo sahibi DEĞİL, `FORCE RLS` ile birlikte bypass imkânı yok).
   `audit_log` üzerinde `orbit_app`'e UPDATE/DELETE verilmez (M9) — zorlama `APPEND_ONLY_TABLES` (`packages/db/src/rls.ts`,
   A7a / BL-18): `audit_log` oraya eklenir, `db:check-rls` hakkın geri gelmesini ihlal sayar.
5. **Her index'in ilk sütunu `tenant_id`** (composite PK/index'ler dahil) — RLS filtresi ile
   index'in örtüşmesi için; db-architect subagent'ı bunu denetler.
6. **Dedicated DB yolu (v2):** `tenants.database_dsn` + connection router; `db.tenant()`
   arayüzü değişmez, sadece hangi pool'un kullanıldığı değişir. Bugün kod yazmıyoruz, sadece
   arayüzü bu genişlemeye kapatmıyoruz.
7. **CI kontrolü:** `pg_policies` sorgusu ile RLS policy'si olmayan tablo varsa pipeline fail
   (M7 kabul kriteri). Migration'larda `SECURITY DEFINER` fonksiyon yasak (grep ile).

## Alternatifler

| Seçenek | Değerlendirme |
|---|---|
| **Schema-per-tenant** (`tenant_123.issues`) | İzolasyon iyi, ama migration ×N tenant (1000 tenant → 1000 kez ALTER), `search_path` yönetimi, connection pool'da schema başına prepared statement şişmesi, cross-tenant raporlama (admin) zor. Reddedildi. |
| **Database-per-tenant** | En güçlü izolasyon; en pahalı (N pool, N yedek, N migration). Büyük/regülasyonlu müşteriler için v2'de "dedicated" seçeneği olarak router ile eklenecek; varsayılan değil. |
| **Sadece uygulama katmanı filtresi** (RLS yok) | Tek unutulan `WHERE` = veri sızıntısı. Kabul edilemez; RLS'in maliyeti (her sorguda ek predicate, index ile ~sıfır) buna değer. |
| **RLS'i `SET ROLE tenant_x`** ile yapmak | Tenant başına DB rolü → rol yönetimi migration'a döner; `SET LOCAL` GUC yaklaşımı daha hafif ve pooler dostu. |

## Sonuçlar

**Olumlu**
- Uygulama kodundaki tenant hatası veri sızdırmaz; integration testte "tenant A client'ı ile
  tenant B satırını oku → 0 satır" her tablo için otomatik doğrulanır.
- Tek migration seti, tek pool; her integration testi kendi tenant id'leriyle paralel koşar.
- Admin/cross-tenant işlemler (faturalama, destek) ayrı `orbit_migrator`/`orbit_admin` rolüyle
  ve ayrı, denetlenen kod yolundan yapılır.

**Olumsuz / kabul edilen riskler**
- Her sorguda `current_setting()` çağrısı + ek predicate: planner `tenant_id` index'iyle
  örtüştürür. **Ölçüm (M7-P4 kapanış, 2026-09-18, PG 16, 50k satırlık tenant):** predicate `tenant_id` ile
  başlayan index'lerde `Index Cond` olarak iner ve tarama başına bir kez değerlendirilir (nokta arama 0,07 ms /
  4 buffer, keyset sayfa 0,1 ms / 9 buffer — ek maliyet gürültü altında). Seq Scan'e düşen **tam-tenant**
  taramalarında ise `current_setting()::uuid` satır başına çalışır (50k satır `count(*)`: 29–43 ms; WHERE'e
  açık `tenant_id = $1` eklenince 8–14 ms, ≈ 0,5 µs/satır — planner RLS kalıntısını One-Time Filter'a indirger).
  "Sorgu başına bir kez" yalnızca index yolu için doğrudur → repository kuralı (M1+ liste/arama/count/dışa
  aktarma): tam-tenant tarama sorguları WHERE'e ctx'ten `tenant_id = $1` ekler (RLS savunma derinliği kalır).
- **Connection pooler:** PgBouncer *transaction* modunda `SET LOCAL` güvenlidir; *session*
  modunda `RESET ALL` zorunlu. Karar: transaction mode; `db.tenant()` dışında raw bağlantı
  kullanımı yasak. **Not (M7-P4 E6):** transaction modu startup parametrelerini (`statement_timeout`,
  `idle_in_transaction_session_timeout` — bugün `createDb` startup GUC'ları) korumaz; pooler geldiğinde
  `withTenant`'ın `set_config` ifadesine `set_config('statement_timeout', …, true)` eklenir (+0 RTT, tx-local),
  `assertSessionTimeouts` boot doğrulaması kaymayı yakalar (ADR-0005 uygulama notları E6).
- RLS `WITH CHECK` nedeniyle `INSERT` sırasında `tenant_id` set'teki değerle eşleşmeli; repository
  katmanı `tenant_id`'yi ctx'ten alır, dışarıdan parametre olarak kabul etmez.
- Global tablolar (`users`) tenant'a bağlı değil → erişim `tenant_members` join'i ile ve
  identity modülünün public API'si üzerinden; başka modül `users`'a doğrudan sorgu atmaz.
- Büyük tenant'lar "noisy neighbour" olabilir → v2'de dedicated DB yolu; MVP'de rate limit
  (tenant bazlı) ve `statement_timeout` ile sınırlandırılır.

## Doğrulama

- P0.2 integration testi: iki tenant, çapraz okuma boş; `SET LOCAL` olmadan sorgu boş.
- M7 CI script'i: RLS policy'siz tablo → fail; `SECURITY DEFINER` → fail.
- security-reviewer subagent'ı her PR'da "tenant_id filtresi olmayan sorgu / RLS bypass eden
  raw SQL" maddesini kontrol eder.

## Uygulama notları (P0.2, 2026-09-13)

| Konu | Uygulama |
|---|---|
| Roller | `infra/postgres/init/01-roles.sql`: **`orbit_migrator`** LOGIN CREATEDB **BYPASSRLS** NOSUPERUSER — DB ve tabloların sahibi; **`orbit_app`** LOGIN NOBYPASSRLS NOCREATEDB — sahip değil. Superuser (`orbit`) yalnızca docker init. |
| Neden migrator `BYPASSRLS`? | Seed, veri migration'ı, tenant silme gibi çapraz-tenant işler için DB tarafından denetlenen **tek** kapı (rol niteliği yalnızca superuser tarafından verilebilir). Policy'ye GUC tabanlı kaçış (`app.bypass`) **reddedildi**: GUC'u her rol set edebilirdi. `FORCE` yine de kalır. |
| Tenant bağlamı | `db.tenant(tenantId \| {tenantId}, fn)` → `db.transaction` + `set_config('app.tenant_id', $1, true)`. `SET LOCAL` bind parametresi almadığı için `set_config(..., is_local=true)` kullanılır; anlamı aynıdır (transaction sonunda sıfırlanır). |
| Policy | `packages/db/rls.sql`: `ENABLE` + `FORCE` + `tenant_isolation` `USING/WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)` + `GRANT SELECT, INSERT, UPDATE, DELETE TO orbit_app`. Ayar yok/boş → sessizce boş küme. |
| Haklar | `ALTER DEFAULT PRIVILEGES` **kullanılmaz** (veritabanı bazlı; test DB'lerinde geçersiz) — her tablo migration'ında açık GRANT. |
| Çalışma zamanı koruması | `db.tenant()` bağlantı rolünü `pg_roles` üzerinden bir kez denetler; superuser/BYPASSRLS ise `RlsBypassRoleError`. `apps/api` ve `apps/worker` env şemalarında migrator DSN alanı **yoktur**; `DATABASE_URL` kullanıcı adı `migrator`/`postgres` ise boot'ta reddedilir; kaynak taraması testi `apps/*/src` altında `orbit_migrator`/`DATABASE_URL_MIGRATOR` geçmesini engeller. |
| Migrator DSN'inin kullanıldığı tek yerler | `packages/db/src/cli/*` (`db:migrate`, `db:seed`, `db:reset`) ve `packages/db/test/integration/*` (globalSetup + "gerçek durum" doğrulaması). Postgres MCP (`.mcp.json`, read-only server) de migrator'ı kullanır. |
| Kapsama denetimi | `checkRlsCoverage()` / `pnpm db:check-rls` (uygulama rolüyle, katalog okuması): `tenant_id` sütunu, ENABLE, FORCE, policy, sahip ≠ `orbit_app`, SELECT hakkı. İzin listesi: `schema_migrations`, `outbox_events` (ADR-0003) ve **M7-P2 ile global tablolar** `tenants`, `users`, `user_identities` — gerekçe: tenant'a ait değiller (bir kullanıcı birden çok tenant'ta üye; `(issuer, subject)` → kullanıcı bağlantısı yalnızca global tabloda tekil), login öncesi (tenant bağlamı yokken) okunurlar; telafi: `orbit_app`'e DELETE hakkı yok, yalnızca `@orbit/identity` infrastructure'ı dokunur (kaynak taraması testi `packages/db/test/unit/module-table-ownership.test.ts` + security-reviewer), `sessions`/`api_tokens` ise kimlik bilgisi tenant id taşıdığı için **standart RLS'li** kalır ([ADR-0005](./0005-authentication.md), [M7-identity.plan.md](../modules/M7-identity.plan.md) §5.1). Hak kuralları (izinli tablolara da uygulanır; A7a): **yalnızca-ekleme defterleri** (`APPEND_ONLY_TABLES`) — `orbit_app`'te tablo/sütun UPDATE, DELETE, TRIGGER ya da satırı silen/değiştiren cascade FK → ihlal; bugün `processed_events` (0007, BL-18), M9'da `audit_log` (#4); **yalnızca-migrator tabloları** (`MIGRATOR_ONLY_TABLES`) — `orbit_app`'in herhangi bir hakkı → ihlal; bugün `schema_migrations` (BL-177 checksum defteri). Rol üyeliği (`SET ROLE`) `has_*_privilege`'te görünmez → `orbit_app`'in üyeliği olmadığı test ile pinli. CI'da `db:migrate` sonrası çalışır. |
| Integration test DB'si | `.env`'deki `DATABASE_URL*` (host **5433**) alınır, DB adı `orbit_test`'e çevrilir (ad `_test` içermek zorunda); globalSetup drop/create + migration + `rls.sql` ile kurulmuş probe tablosu. CI'da GitHub `services: postgres` + roller `psql` ile. Testcontainers bu adımda kullanılmadı (istek: `.env` DB'si); DB yoksa fallback olarak eklenebilir. |
