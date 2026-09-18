# Orbit algoritma kataloğu — karar, alternatif, yerleşim, test

Her madde: **Problem → Karar → Neden bu, neden diğeri değil → Yerleşim → Veri/şema → Kenarlar → Test → Ölçüm**. "Karar" satırı bir ADR'ye taşınana kadar geçici; `/algorithm <ad>` bunu ADR'ye çevirir. Kaynaklar sonda.

Genel ilkeler (hepsi için):
- **Saf çekirdek**: algoritma `packages/core/src/algo/<ad>.ts` (modülden bağımsızsa) ya da modülün `domain/`'inde; I/O yok, `Clock`/`IdGen` port'la. Adaptörler (Redis Lua, SQL) `infrastructure/`.
- **Property testi zorunlu** (fast-check): invariant her rastgele girdide.
- **Yarış testi zorunlu** (birden çok yazar varsa): `Promise.allSettled`.
- **Ölçüm**: ölçek seed'i ile p50/p95/p99, db-specialist raporu; eşik ölçümden sonra.
- **Tenant her anahtarın ilk parçası**: DB index'i, Redis anahtarı, cursor.

---

## A1 · Board/backlog sıralama (rank)

**Problem**: sürükle-bırak ile sonsuz "araya ekle"; toplu UPDATE olmadan, çok kullanıcılı, milyonlarca satır.
**Karar**: **Fractional indexing** (Greenspan / Rocicorp algoritması: base62, değişken uzunluk, `generateKeyBetween(a, b)`), `rank text` sütunu, byte sıralı collation.
**Neden**: her taşıma O(1) tek satır UPDATE; iki anahtar arasında her zaman yeni anahtar üretilebilir; bucket/rebalance karmaşıklığı yok. LexoRank (Jira) aynı fikrin bucket'lı, sabit uzunluklu hâli — bucket geçişi ve periyodik rebalance ek makine gerektirir; fractional indexing'de uzunluk büyür ama rebalance seyrek bir bakım işidir, zorunlu değil.
**Yerleşim**: `packages/core/src/algo/rank.ts` (saf: `keyBetween`, `nKeysBetween`, `isValidKey`, `normalize`), kullanan modül: board/backlog (M3+).
**Şema**: `rank text NOT NULL COLLATE "C"` (byte sıralı; ICU/locale collation harf büyüklüğünü karıştırır ve sıralamayı bozar). Index `(tenant_id, column_id, rank)`. UNIQUE `(tenant_id, column_id, rank)` — çakışma yakalanır, uygulama yeni anahtar üretip tekrar dener.
**Kenarlar**: aynı boşluğa iki kullanıcı aynı anda → UNIQUE ihlali → retry (jitter: son basamağa rastgele ofset, çakışmayı azaltır). Anahtar uzunluğu > 64 olduğunda arka plan `rebalance(columnId)` job'ı (tüm satırları eşit aralıkla yeniden yazar; nadir, tek tx, `FOR UPDATE`). Başa/sona ekleme ucuz olmalı (prepend/append optimizasyonu). İstemci ve sunucu **aynı** karşılaştırmayı kullanmalı (byte).
**Test**: property — rastgele a<b için `a < keyBetween(a,b) < b`, sondaki `0` yok, 10 000 ardışık araya ekleme büyümeyi ölç; yarış — 20 paralel aynı boşluğa ekleme → 20 farklı rank; rebalance sonrası göreli sıra korunur.
**Ölçüm**: 100k satırlı sütunda taşıma p99 (tek UPDATE + index), rebalance süresi.

## A2 · Issue anahtarı (`ORB-1042`)

**Problem**: proje başına artan, **boşluksuz** (kullanıcıya görünür, tahmin edilebilir), yarışta çift üretmeyen numara.
**Karar**: `project_counters(tenant_id, project_id, next_number)` satırı; issue-create tx'i içinde `UPDATE … SET next_number = next_number + 1 WHERE … RETURNING next_number`. Satır kilidi mikro-saniyeler, tx rollback olursa numara geri gelir → boşluksuz.
**Neden**: PostgreSQL `SEQUENCE` proje başına ölçeklenmez (binlerce sequence nesnesi) ve **rollback'te boşluk bırakır** — doküman açıkça "gapless için tablo + kilit" der. GitLab'ın `internal_ids` çözümü aynı kalıp. Redis INCR: DB tx'iyle atomik değil, crash'te numara kayar.
**Yerleşim**: issue modülü `infrastructure/` (SQL) + `domain/issueKey.ts` (`formatKey(projectKey, n)`, `parseKey`).
**Şema**: `project_counters` PK `(tenant_id, project_id)`, `next_number bigint NOT NULL DEFAULT 1`; issues `UNIQUE (tenant_id, project_id, number)`. Proje anahtarı değişirse eski anahtarlar alias tablosunda (`project_key_aliases`) — Jira davranışı; ilk sürümde anahtar değişmez (karar).
**Kenarlar**: numarayı tx'in **sonunda** al (kilit süresi kısa); numara alındıktan sonra ağ çağrısı yok; toplu import için `next_number + N` tek UPDATE ile blok. Numara asla yeniden kullanılmaz (silinen issue'nun numarası boş kalır — bu kabul edilen tek "boşluk").
**Test**: yarış — 50 paralel create → 1..50 tam, boşluksuz, çiftsiz; rollback testi — patlayan tx'ten sonra sıradaki numara aynı; property — `parseKey(formatKey(k, n)) = {k, n}`.
**Ölçüm**: 200 paralel create'te satır kilidi bekleme (pg_stat_activity `wait_event`), p99.

## A3 · Workflow durum makinesi

**Problem**: tenant'ın tanımladığı durumlar/geçişler; koşullar (rol, alan dolu), doğrulayıcılar, post-fonksiyonlar (alan ata, event yayınla); tanım hatalarını erken yakalamak.
**Karar**: **Veri odaklı tanım + saf yorumlayıcı**. `WorkflowDefinition { statuses[], initial, transitions[{ id, from: 'ANY'|statusId[], to, conditions[], validators[], postFunctions[] }] }`; `canTransition(def, state, ctx) → Result<Transition, Reason>`; `applyTransition` yeni durum + event listesi döner. Koşul/doğrulayıcı/post-fonksiyon **kapalı bir kümeden** seçilir (`{ kind: "hasPermission", permission }`, `{ kind: "fieldRequired", field }`, `{ kind: "setField", field, value }`), kod değil.
**Neden**: XState gibi genel kütüphane gereksiz; tenant tanımı JSON'da yaşamalı, kod dağıtılmadan değişmeli; saf fonksiyon → tam matris unit testi. Koşullar kapalı küme olduğu için injection/keyfi kod yok, authz ile doğrudan bağlanır.
**Yerleşim**: workflow modülü `domain/` (`definition.ts`, `validate.ts`, `transition.ts`); tanım `workflows` tablosunda JSONB + **sürüm** (`version`); issue `workflow_id + workflow_version` taşır.
**Doğrulama (kayıtta)**: `initial` var; her durum initial'dan erişilebilir (BFS); geçiş hedefi tanımlı; aynı `(from, to, ad)` çift yok; en az bir terminal durum (uyarı); post-fonksiyon döngüsü yok (setField → kendini tetikleyen geçiş yasak, geçişler yalnızca kullanıcı/otomasyon tetikler).
**Kenarlar**: tanım düzenlenince mevcut issue'lar eski sürümde kalır; **göç** komutu (`migrateIssues(fromVersion, toVersion, statusMap)`) eski durumları eşler — Jira'nın en çok kırılan yeri, ayrı use-case. `ANY` kaynaklı geçişler (global) matriste her durumdan test edilir.
**Test**: matrisin tamamı (geçerli × geçersiz), terminalden geri geçişler; property — rastgele tanımlar için `validate` ile geçen her tanımda `canTransition` asla throw etmez ve yalnızca tanımlı hedeflere gider; göç: statusMap eksik durum içeriyorsa reddedilir.
**Ölçüm**: 50 durum/300 geçişli tanımda `canTransition` < 0.1 ms (saf).

## A4 · Issue link grafiği (blocks / depends on)

**Problem**: yönlü linkler; döngü ("A blocks B blocks A") engellenmeli; kritik yol / topolojik sıra; yarışta iki kullanıcının birlikte döngü oluşturması.
**Karar**: `issue_links(tenant_id, from_id, to_id, type)`; **yönlü tiplerde** eklemeden önce `WITH RECURSIVE` ile `to_id`'den `from_id`'ye yol var mı (derinlik sınırı 1000, PG14+ `CYCLE` yan tümcesi); yarış için tenant+proje bazlı `pg_advisory_xact_lock(hashtext(...))` link ekleme tx'inde. Kritik yol saf TS: Kahn topolojik sıra + DAG'da en uzun yol (tahmin/süre ağırlığı).
**Neden**: döngü kontrolü DB'de yapılınca RLS altında ve tutarlı; uygulama tarafı DFS ise eşzamanlı eklemede kaçırır (iki tx birbirini görmez) — advisory lock ile serileştirmek en ucuz doğru çözüm; SERIALIZABLE izolasyon alternatif ama retry maliyeti yüksek.
**Yerleşim**: issue modülü `domain/graph.ts` (saf: `wouldCreateCycle(edges, newEdge)`, `topoSort`, `longestPath`), `infrastructure/` recursive CTE.
**Kenarlar**: tip başına yönlülük (`relates` yönsüz, `blocks` yönlü); proje-arası link (aynı tenant); silinen issue → link CASCADE; büyük grafikte kritik yol istek anında değil, işaretli hesap (cache invalidation `issue.linked/unlinked/estimate.changed`).
**Test**: property — rastgele DAG + bir geri kenar → döngü tespiti; yarış — iki tx aynı anda A→B ve B→A → biri reddedilir; recursive CTE derinlik sınırı; topoSort deterministik (id ile tie-break).
**Ölçüm**: 10k düğüm/30k kenar grafikte döngü kontrolü p99, CTE planı.

## A5 · JQL benzeri sorgu dili

**Problem**: `project = ORB AND status IN (Open, "In Progress") AND assignee = currentUser() ORDER BY updated DESC` — kullanıcı yazar, güvenli SQL üretilmeli; injection sıfır; alan/operatör tip güvenli; hata mesajları konumlu.
**Karar**: **Chevrotain** ile lexer + parser (CST) → **tipli AST** → **doğrulayıcı** (alan allowlist, alan tipine göre operatör kümesi, değer zorlama, fonksiyon çözümü) → **derleyici**: Drizzle/`sql` parametreli ifade; hiçbir kullanıcı metni SQL'e string olarak girmez; `ORDER BY` alanları allowlist. Fonksiyonlar (`currentUser()`, `now()`, `startOfDay(-7d)`) sunucuda değere çözülür.
**Neden**: Chevrotain TS'te olgun, kod üretimi yok (build adımı gerekmez), hata kurtarma ve konum bilgisi iyi; peggy/nearley grammar dosyası + üretilen kod ister. El yazımı recursive-descent de olur ama operatör önceliği/`NOT`/parantez/`IN`/`IS EMPTY` büyüdükçe grammar aracı ödeşir. Kritik olan parser değil, **derleyici disiplini**: AST → parametre, asla metin.
**Yerleşim**: `packages/modules/search` (ya da issue) `domain/jql/` (`lexer.ts`, `parser.ts`, `ast.ts`, `validate.ts` saf), `infrastructure/jql-compiler.ts` (Drizzle). Alan kataloğu `contracts`'ta (`JQL_FIELDS: { status: { type: "enum", column, operators } }`); özel alanlar (M-?) katalogdan dinamik.
**Sınırlar**: en fazla 64 yaprak koşul, iç içe derinlik 8, `IN` listesi 200, metin 2 KB; aşımı 422. Yalnızca bilinen alanlar; `text ~ "..."` için `tsquery` parametreli. Sonuç her zaman `tenant_id` filtreli (RLS + açık filtre).
**Test**: parser property — AST → `print` → parse round-trip eşit; hata konumu; injection korpusu (`'; DROP`, `--`, unicode) → parse hatası ya da parametreye kapanır, asla SQL'e girmez; derleyici — AST → `{ sql, params }` snapshot (yalnızca burada snapshot); yetki — `assignee = currentUser()` başka kullanıcı için çalışmaz.
**Ölçüm**: parse+validate p99 < 1 ms/2 KB; derlenen sorgunun EXPLAIN'i (alan index'leri).

## A6 · Rate limit (P4)

**Problem**: tenant/aktör/uç bazlı limit; burst tolere; kesin `Retry-After`; birden çok API instance; Redis düşünce davranış.
**Karar**: **GCRA** Redis'te Lua ile (tek anahtar, tek round-trip, atomik): `rl:{tenantId}:{actorId}:{routeGroup}` → TAT saklar; `allowed, retryAfterMs, remaining` döner. Redis 7 (compose) native GCRA komutunu içermez (Redis 8.8+), Lua şart. Redis erişilemezse: genel uçlar **fail-open** (in-memory instance-yerel token bucket, düşük limit + WARN), kimlik uçları (`/auth/*`, token üretimi) **fail-closed** (429).
**Neden**: GCRA token bucket'la aynı "sürdürülebilir hız + burst" davranışını tek timestamp ile verir, pencere sınırı spike'ı yok, `Retry-After` tam (`TAT − τ − t`). Sabit pencere 2× spike; kayan log pahalı; token bucket iki alan + refill saati.
**Yerleşim**: `packages/core/src/algo/gcra.ts` (saf: `decide(tat, now, period, burst) → { allowed, newTat, retryAfter }` — unit test edilebilir), `infrastructure/redis-rate-limiter.ts` (Lua, `EVALSHA`), api plugin `rate-limit` (`request.ctx` sonrası; 429 gövdesi `error.code = "rate_limited"`, `Retry-After` ve `RateLimit-*` başlıkları).
**Politika**: gruplar `auth` (5/dk, burst 5), `read` (600/dk, burst 100), `write` (120/dk, burst 30), `admin` (60/dk); tenant seviyesinde ayrıca toplam; API token'lar kendi scope'una göre. Değerler config'de, tenant başına override M10+.
**Test**: saf `decide` property — hiçbir ardışık çağrı dizisinde izin verilen sayı `burst + rate·t`'yi aşmaz; `retryAfter` sonrası ilk çağrı geçer; Lua — 100 paralel çağrı tam `burst` kadar geçer (gerçek Redis); Redis kapalı — read 200 (WARN), `/auth/dev/login` 429.
**Ölçüm**: karar p99 (Redis RTT ~0.3 ms yerel), Lua CPU.

## A7 · Cursor (keyset) pagination

**Problem**: `OFFSET` büyük sayfalarda O(n); ekleme/silme sırasında kayma/çift; opak, kurcalanamaz cursor.
**Karar**: keyset: sıralama anahtarı `(sortCol, id)` tuple karşılaştırması (`(created_at, id) < ($1, $2)`), index `(tenant_id, sortCol DESC, id DESC)`; cursor = `base64url(JSON { v: 1, s: "created_at:desc", k: [iso, uuid] })` + **HMAC** (AUTH_SECRET türevi) — kurcalama 400. `limit` 1–200, varsayılan 50; `hasMore` için `limit+1` çekilir.
**Neden**: keyset stabil ve O(log n); rank sıralı listelerde (`rank`) aynı kalıp `(rank, id)`; HMAC olmadan istemci başka sıralama/anahtar enjekte edebilir (RLS koruduğu için tenant sızmaz ama hata/tutarsızlık üretir).
**Yerleşim**: `packages/core/src/algo/cursor.ts` (encode/decode/verify, `Result`), her liste sorgusunda `infrastructure/`'da tuple `where`.
**Kenarlar**: sıralama değişince cursor geçersiz (`s` alanı uyuşmaz → 400); `NULLS LAST` sütunlarda keyset zor → nullable sütunla sıralama yok (katalogta yasak); toplam sayı ayrı uç/tahmin.
**Test**: property — rastgele veri + rastgele ekleme/silme sırasında sayfaları birleştirince kayıp/çift yok; kurcalanmış cursor 400; `limit` sınırları.
**Ölçüm**: 1M satırda 1000. sayfa p99 (offset ile karşılaştırma raporu).
**Uygulandı**: ADR-0007 (M7-P4 Adım 2, 2026-09-16) — `packages/core/src/algo/cursor.ts` (`createCursorCodec`, v1), `@orbit/contracts` `pagination.ts`, identity dört liste; kurcalama **422** `CURSOR_INVALID` (repo hata modeli; katalogdaki 400 yerine), cursor ≤ 1024 karakter, `s` liste-nitelikli; ölçüm ADR notlarında.

## A8 · Sprint metrikleri (burndown, velocity)

**Problem**: burndown geçmişe dönük doğru olmalı (bugün hesaplanan dünkü değer değişmemeli); velocity; basit tahmin.
**Karar**: **event'ten türet, günlük materyalize et**: issue status/estimate/sprint değişiklikleri zaten outbox event'i; `sprint_daily_snapshots(tenant_id, sprint_id, day, remaining_points, remaining_count, scope_points)` worker job'ı (günlük 00:05 tenant saatiyle + sprint kapanışı) event'lerden hesaplar; canlı gün istek anında event'lerden. Velocity = son N (3) kapanan sprint'in tamamlanan puan ortalaması (medyan seçeneği). Tahmin: kalan iş / velocity (aralık: min/max N'den).
**Neden**: anlık tablodan hesap geçmişi yeniden yazamaz; snapshot yoksa "dün ne kadardı" bilinemez. Tam event sourcing (her istek event replay) pahalı; günlük snapshot yeterli granülarite.
**Yerleşim**: sprint modülü `domain/metrics.ts` (saf: `burndown(events, sprint, clock)`, `velocity(sprints)`), worker job `sprint.snapshot`.
**Kenarlar**: kapsam değişimi (scope creep) ayrı seri; sprint'e sonradan eklenen issue "başlangıç kapsamı"na girmez; tahmin puanı olmayan issue sayıya girer puana girmez; tenant saat dilimi.
**Test**: verilen event listesi → beklenen seri (tablo-odaklı); property — event sırası karıştırılsa da sonuç aynı (event zaman damgasına göre sıralanır); snapshot job idempotent.
**Ölçüm**: 500 issue/60 günlük sprint için hesap süresi.

## A9 · Bildirim dedup ve digest

**Problem**: aynı issue'da 10 yorum → 10 e-posta değil 1; kullanıcı kendi eylemi için bildirim almaz; gecikmeli birleştirme; kanal tercihleri.
**Karar**: iki katman. (1) **İdempotans anahtarı** `notif:{tenant}:{recipient}:{eventKind}:{aggregateId}:{window}` Redis `SET NX EX` (window 5 dk) — aynı pencerede ikinci event bastırılır. (2) **Coalesce kuyruğu**: bastırılmayan ilk event bir `pending` kaydı açar (`notifications_pending`, `deliver_at = now + delay`), pencere içindeki sonraki event'ler kayda eklenir (`items jsonb`), worker `deliver_at` gelince tek bildirim üretir. Kullanıcı tercihleri (anlık/digest/saatlik) `delay`'i belirler.
**Neden**: yalnızca dedup (1) "10'da 1" verir ama içeriği kaybeder; yalnızca kuyruk (2) Redis'siz de çalışır ama her event DB yazısı; ikisi birlikte ucuz ve doğru. Redis düşünce (1) atlanır, (2) DB unique `(tenant, recipient, kind, aggregate, window_start)` ile aynı garantiyi verir (fail-safe).
**Yerleşim**: notification modülü `domain/coalesce.ts` (saf: `windowKey`, `merge(items)`), consumer `notification.collector`, job `notification.deliver`.
**Kenarlar**: aktör = alıcı → bastır; `@mention` anlık (digest'i atlar); pencere tenant saatine göre değil UTC; teslim başarısız → retry → DLQ.
**Test**: N aynı event → 1 kayıt, items N; farklı pencereler → 2; property — merge birleşmeli ve sıra bağımsız; yarış — 20 paralel event → tek pending satırı (unique + `ON CONFLICT … DO UPDATE`).
**Ölçüm**: 10k event/dk'da collector gecikmesi.

---

## Uygulama sırası (öneri)

| Sıra | Algoritma | Neden şimdi |
|---|---|---|
| 1 | A6 rate limit + A7 cursor | P4'ün parçası; bağımsız, saf çekirdek küçük |
| 2 | A2 issue anahtarı | M1/M2 issue modülünün ilk günü lazım |
| 3 | A3 workflow | issue durumu olmadan issue yok |
| 4 | A1 rank | board/backlog (M3) |
| 5 | A4 link grafiği | issue links (M4) |
| 6 | A5 JQL | search (M5); alan kataloğu olgunlaşınca |
| 7 | A8 sprint metrikleri | sprint (M6) |
| 8 | A9 bildirim | notification (M9/M10) |

## Kaynaklar (araştırma, 2026-09)

- Fractional indexing: Greenspan "Implementing Fractional Indexing", Rocicorp `fractional-indexing` (referans impl.), Figma multiplayer yazısı; LexoRank karşılaştırmaları (bucket/rebalance vs değişken uzunluk; byte-sıralı collation uyarısı).
- Gapless per-project numara: PostgreSQL `CREATE SEQUENCE` dokümanı ("gapless için tablo + kilit"), GitLab `internal_ids` MR (FOR UPDATE, satır kilidi), Cybertec "gaps in sequences".
- Rate limiting: Redis rate limiting tutorial (Lua, tek slot), Arcjet karşılaştırması (sabit pencere 2× spike), Redisson GCRA notu (TAT, Retry-After kesinliği; native komut Redis 8.8+).
- JQL/parser: Chevrotain (TS, CST→AST→SQL kalıbı), peggy/nearley alternatifleri.
- Keyset pagination, recursive CTE `CYCLE`, advisory lock: PostgreSQL dokümantasyonu.
