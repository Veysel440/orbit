# Taban denetimi — karar tablosu (2026-09-23)

Taban denetiminin `[karar gerekli]` kalemleri tek tabloda. Özette "43" diye sayılan liste = 44 etiketli satır
+ `effective-loader` kalemi (BL'siz), BL-54/94 ile BL-65/126 tek karar sayılınca → **43 karar** (K-01…K-41;
K-15/K-16 G2-a'da verilip kapandı). Düzeltme turlarının review'larından gelen 8 karar kalemi ayrıca: K-42…K-49.

- **kaynak** `kullanıcı` = kullanıcının önceki önerisi uygulandı; `öneri → kabul` = ana ajan önerisi, kullanıcı
  2026-09-23'te kabul etti (K-46 ve K-32 kullanıcı düzeltmesiyle).
- **onay** sütunu: `✓` onaylı · `☐` onay bekliyor. `/fix` onaysız (`☐`) bir kalemi tura almaz. 2026-09-23 itibarıyla
  **tüm kalemler onaylı**; yeni karar kalemi `☐` ile eklenir.
- **etki**: kararın kilidini açtığı ya da aynı dilime çektiği bulgular. **M1 · kademe**: bulgunun durum
  tablosundaki değeri ([kurallar](../2026-09-baseline.md#m1-kesme-çizgisi)).
- Onaylanan `ertele` kararları durum tablosunda `ertelendi`, `kabul + ADR notu` kararları Kademe B belge işi olur.

## Tema 1 — Güven sınırı ve izolasyon

| K | BL | karar | kaynak | öneri / seçilen | etki (kilidini açtığı) | M1 · kademe | onay |
|---|---|---|---|---|---|---|---|
| K-01 | BL-09 + BL-102 | `parseOrThrow` sınırı nerede? | kullanıcı | **Tek sınır application** (`input: unknown`); http'de `parseOrThrow` ve `request.body as never` ×9 kalkar; domain'de `parseOrThrow` yasak (kaynak-tarama). Kural ADR-0001'e not | BL-102 aynı dilimde kapanır · BL-101 (K-31) aynı yön · G1-a BL-44 sapması (application tek nokta) kural olur · M1 modülleri sınırı baştan doğru kurar | hayır · B (izci; kural M1'de baştan) | ✓ |
| K-02 | BL-11 | `TenantTx` opak brand mı, konvansiyon mu? | kullanıcı | **Düzelt:** kaynak-tarama (`tx.(select\|insert\|update\|delete\|execute\|transaction)(` yalnızca infrastructure) + `TenantTx` opak brand (`tenantId` taşır) | **BL-54/94'ün önkoşulu** (WHERE'deki `tenantId` brand'den) · BL-10 kaynak-taramasıyla aynı test ailesi | evet (önkoşul) · A | ✓ uygulandı (A1) |
| K-03 | BL-54 + BL-94 | Repository'de açık `tenant_id` WHERE (iki hat) mı, yalnızca RLS mi? | kullanıcı | **İki hat:** identity + authz repository'lerinde `and(eq(t.tenantId, ctx))`; kaynak-tarama "infrastructure `where(` içinde tenantId" (global tablolar allowlist) | BL-08 ile tenant izolasyonu iki bağımsız hat · ADR-0002 §Olumsuz "repository kuralı" M1 öncesi retrofit → M1 repository'leri kuralı baştan uygular | evet · A | ✓ uygulandı (A1) |
| K-04 | BL-08 | `db:check-rls` policy gövdesini doğrulasın mı? | kullanıcı | **Düzelt:** `pg_get_expr(polqual)`, `pg_get_expr(polwithcheck)`, `polcmd='*' AND polpermissive`; kanonik ifade karşılaştırması + `USING (true)` negatif testi | K-03'ün RLS hattı · M1'in yeni tabloları (`issues` …) için CI kapısı | evet · A | ✓ uygulandı (A1) |

## Tema 2 — Kimlik / oturum / CLI politikası

| K | BL | karar | kaynak | öneri / seçilen | etki (kilidini açtığı) | M1 · kademe | onay |
|---|---|---|---|---|---|---|---|
| K-05 | BL-55 | Davet başka tenant'ın profilini sızdırıyor | kullanıcı | **Düzelt:** `invited` satırında profil placeholder (ad = e-posta yerel kısmı, avatar `null`); gerçek profil yalnızca `active` sonrası | BL-84 (`members` testleri) aynı dosya → izci | evet · A | ✓ uygulandı (A4 — görüntüleyene göre: admin yerel kısım, diğerleri `INVITED_MEMBER_DISPLAY_NAME`; `q` davetlinin adını aramaz; `PATCH /members` davetliyi aktifleştirmez; `users.getDisplayMany` de aynı kural, BG-44). **Ek not (A4, 2026-09-27, kullanıcı kararı):** global `user.id` yan kanalı kabul edilen kalıntı — UUIDv7 hesabın oluşturma zamanını da sızdırır (id `invitedAt`'ten eskiyse global hesap daha önce yaratılmış — başka tenant, önceki davet ya da çıkarılmış üyelik — + açılış tarihi), tenant'lar arası korelasyon; aktif sorgulama (keyfi e-posta daveti) yalnızca tenant admin, pasif okuma (id → zaman, korelasyon) her aktif üye (`GET /members`, `/groups/:id/members`, read Bearer dahil) — kapsam A4 security delta'sıyla düzeltildi, yeniden onay istendi; ADR-0005 "kabul edilen riskler" ERTELENDİ (BG-47), v2 tenant başına takma kimlik) |
| K-06 | BL-69 | `PATCH /me`, `GET /me/sessions` yalnızca oturum mu? | kullanıcı | **Sıkılaştır:** `requireSession(requireAuth(request))` (plan §9.2 ile hizalı); Bearer token → 403; hardening scope testi | BL-88 HTTP tablosunun `me/sessions` satırları | evet · A | ✓ uygulandı (A4 — Bearer → 403 `SESSION_REQUIRED`. **Genişletme (2026-09-27, kullanıcı kararı, BG-45):** token üretimi `POST /me/api-tokens` + `POST /service-accounts/:userId/api-tokens` route düzeyinde yalnızca oturum, gövdeden önce; `GET`/`DELETE /me/api-tokens` Bearer'a açık) |
| K-07 | BL-70 | Servis hesabı token uçları hedef `kind`'ını doğrulasın mı? | kullanıcı | **Düzelt:** `kind !== 'service'` → 404; iptalde `token.userId !== :userId` → 404 | BL-88 `service-accounts` satırları | evet · A | ✓ uygulandı (A4 — `serviceAccounts.tokens.*` + `DELETE /service-accounts/:userId`; token yolu tekleşti BL-192) |
| K-08 | BL-73 | Flow çerezi `__Host-` | kullanıcı | **Ertele:** ADR-0005 karar 3'e risk-kabul notu (`Path=/auth`, login CSRF kardeş alt alan varsayımı); "flow çerezi tek kullanımlık değil" ERTELENDİ kalemiyle birlikte yeniden açılır | — | ertelendi | ✓ |
| K-09 | BL-19 | `published_at → NULL` yalnızca migrator | kullanıcı | **Ertele:** ADR-0003 v2 retention/replay tasarımıyla tek migration; BL-18 (REVOKE) bundan bağımsız, şimdi | — | ertelendi | ✓ |
| K-10 | BL-22 | `db:reset` DB adı zorunluluğu | kullanıcı | **Düzelt:** saf `assertResetAllowed(env, dbName)` (`_dev\|_test` son eki, `resolveTestDbUrls` kalıbı) + USAGE yalnızca `orbit_app`; unit | BL-139 ile tek guard ailesi · BL-154 (CLI 0 test) kısmen | evet · A | ✓ uygulandı (A5a — desen `^orbit_(dev\|test)(_[a-z0-9]+)?$` kullanıcı onaylı; hedef bağlantının `pg_catalog.current_database()`'inden, DDL ile aynı tx'te; NODE_ENV yalnızca development/test; onay yalnızca kabuk ortamından; USAGE yalnız `orbit_app`; Redis temizliği yalnızca yerel Redis — BG-42) |
| K-11 | BL-139 | `db:seed` prod guard | kullanıcı | **Düzelt:** `createCliContext(…, { devOnly: true })` prod'da throw (`ORBIT_CONFIRM_SEED=yes` istisnası); K-10 ile aynı guard | BL-154 CLI satırı | evet · A | ✓ uygulandı (A5a — `createCliContext({ devOnly })` bağlanmadan ret, BG-14 seçenek nesnesi; onay yalnızca kabuk ortamından; prod'da `--with-token` onaylı seed'de de ret) |
| K-12 | BL-108 | `initProject` aktör üyeliği | kullanıcı | **M1 kabul kriteri:** project modülü planına "creator/lead tenant üyesi değilse 422/404" kabul kriteri + unit; `initProject` çağıranı zaten M1'de (ADR-0004 Ertelenen) | — | M1 içinde | ✓ |

## Tema 3 — DB / cache / event akışı

| K | BL | karar | kaynak | öneri / seçilen | etki (kilidini açtığı) | M1 · kademe | onay |
|---|---|---|---|---|---|---|---|
| K-13 | BL-06 | Prepared statement / sürücü | kullanıcı | **Ertele:** M1 hot path ölçümünden sonra sürücü kararı (node-postgres / PgBouncer `max_prepared_statements`); `client.ts` yanıltıcı yorumu izci | ERTELENDİ "pooler `set_config`" kalemi aynı kararla | ertelendi | ✓ |
| K-14 | BL-27 | Partial index ↔ CASCADE | öneri → kabul → **değişti (A7c), ölçüm: [a7.md](a7.md) A7b** — iki tam FK index'i (`sessions_by_member`, `api_tokens_by_member`), M1 öncesi: evet (kullanıcı onayı 2026-10-04) | ~~**Kabul + ADR-0005 notu:** RI eşdeğeri ölçüldü (13,6 ms @200k, admin işi); G2-a'dan beri purge iptal satırlarını da siliyor → tablo sınırlı; index eklenmez~~ (2M oturumda tx 310–545 ms → yeniden karar) | Migration gerekmez → M1 dışı; BL-173 (purge tek koşu notu) aynı ADR paragrafı | hayır · B (belge) | ✓ |
| K-15 | BL-48 | `listForUser` süzgeci | — | G2-a'da karar verildi: yalnızca aktif token (BL-170 ile) — **kapatıldı** | — | — | ✓ |
| K-16 | BL-49 | Purge `OR` dalı | — | G2-a'da karar verildi: iki DELETE + `sessions_by_revoked` — **kapatıldı** | — | — | ✓ |
| K-17 | BL-53 | `groups.list` `memberCount` alt sorgusu | öneri → kabul | **Liste DTO'sundan çıkar**, detayda `count(*)` (alternatifler: denormalize sayaç — CASCADE drift; kabul + not) | BL-51 (`memberCount`/`isMember` repo metotları) tek dilim · BL-83 `memberCount` davranış kilidi testi · liste yanıt şekli değişir | evet · A | ✓ uygulandı (A7a) |
| K-18 | BL-76 | `secret_hash` hex text → bytea | öneri → kabul | **Kabul + ADR-0005 notu:** eşik (ör. `sessions` > 1M satır) aşılınca expand/contract; şimdi eylem yok | — | hayır · B (belge) | ✓ |
| K-19 | BL-93 + BL-106 | Gen TTL / bilinmeyen proje | kullanıcı | **Düzelt:** `load()` projeyi port'tan önce çözer (varlık kontrolü), bilinmiyorsa gen/L2 yazmaz; `DEFAULT_GEN_TTL_SEC` 30 gün → **24 saat** (K7 `genTtl ≥ l2Ttl` = 300 s korunur); atamasız proje WARN'ı seyreltilir | BL-106 aynı değişiklikte kapanır · ERTELENDİ "L1 byte bütçesi (BL-93 vektörü)" riskini düşürür · BL-149 Redis dolum riskini daraltır | evet · A | ✓ uygulandı (A3 — stub "atamalıysa bilinir", kullanıcı seçimi) |
| K-20 | BL-124 + BL-144 | L2 I/O tx içinde / L1 hit'te boş tx | kullanıcı | **Tx dışı:** `writeL2` + `ensureGens` "üret" dalı post-commit; L1 hit tx'siz (tembel tx). Plan §9 "her handler kendi tx'ini açar" kuralına istisna notu (ADR-0004) | BL-144 aynı değişiklikte · ERTELENDİ "gen üretimi pipeline `SET NX GET`" aynı dosyada izci | evet · A | ✓ uygulandı (A3 — tembel `AuthzReadCtx` + in-tx L1, kullanıcı seçimi; ADR-0004 A3 ek kararı) |
| K-21 | BL-145 | Relay batch 400 | kullanıcı | **Ertele:** Linux hedefte aynı ölçüm tekrarlanınca | — | ertelendi | ✓ |
| K-22 | BL-147 | Toplu XACK | kullanıcı | **Ertele:** ADR-0003 "başarı → XACK" korunur | — | ertelendi | ✓ |
| K-23 | BL-149 | DLQ `MAXLEN` | kullanıcı | **Ertele:** ADR-0003 v2 DLQ/retention ile | K-19 ve K-49 paylaşımlı Redis dolum riskini ayrıca daraltır | ertelendi | ✓ |
| K-24 | BL-112 | Event payload boyutu | öneri → kabul | **Ertele → M9 kabul kriteri:** "outbox payload ≤ 256 KB, aşımda özet (sayı + id listesi)"; `grants.replaced` tarafı K-49 (scheme bütçesi) ile dolaylı sınırlanır | — | ertelendi | ✓ |
| K-25 | BL-114 | Ölçek seed'i | öneri → kabul | **Ertele → ADR-0004 Perf (M10 öncesi) PR'ı:** `ORBIT_MEASURE` gate'li `seedScale` o PR'da | BL-95 (K-28) ile aynı PR | ertelendi | ✓ |

## Tema 4 — Mimari / yerleşim

| K | BL | karar | kaynak | öneri / seçilen | etki (kilidini açtığı) | M1 · kademe | onay |
|---|---|---|---|---|---|---|---|
| K-26 | BL-65 + BL-126 | Modül fabrikası varsayılan adaptörü | kullanıcı | **(a) ADR-0001 notu:** "deps fabrikası varsayılanı modül index'inde (plan §10); `SecretGen` port'u yok". BL-126: identity `disabledOidcPort()`/`disabledFlowCookieCodec()` yardımcıları → CLI stub'ları tek yerde | M1 modülleri aynı kalıbı notla kopyalar | hayır · B | ✓ (a) ADR notu uygulandı (A2 — ADR-0001 "Modül fabrikası kalıbı"; BL-126 yardımcıları B'de) |
| K-27 | — (BL yok) | `effective-loader.ts` içindeki L1 önbellek | kullanıcı | **`application/l1-cache.ts`'e taşı, port değil.** BL satırı yok → [`../backlog.md`](../backlog.md) | BL-100 (K-30) ve BL-103 (K-32) aynı dosya grubu | hayır · B (backlog) | ✓ uygulandı (A3 izci — BG-01) |
| K-28 | BL-95 | `users-with-permission` domain karşılığı | öneri → kabul | **Ertele → ADR-0004 Perf M10 toplu-port refactor'ü** (bulgu önerisinde zaten "aynı PR") | K-25 ile | ertelendi | ✓ |
| K-29 | BL-97 | authz repository bölme + ownership allowlist | öneri → kabul | **Böl (izci):** `infrastructure/drizzle/{…}.ts` + birleştirici, allowlist dizin bazlı; M1'de authz repository'ye dokunulunca | BL-57 (identity) aynı karar · BL-98 ölü kod aynı dosyada | hayır · B | ✓ |
| K-30 | BL-100 | Test kancaları üretim barrel'ında | öneri → kabul | **`src/testing/memory-cache-store.ts` + `@orbit/authz/testing`** | K-32 ile tek dilim | hayır · B | ✓ |
| K-31 | BL-101 | `resolveProjectId` http'de | öneri → kabul | **Application'a** (yetki sonrası çözüm; ADR-0004 L1 "önce yetki, sonra anahtar" korunur) | K-01 yönü · http'de yetki çağrısı 0 → kaynak-tarama kuralı yazılabilir | hayır · B | ✓ |
| K-32 | BL-103 | authz barrel genişliği | öneri → kullanıcı düzeltmesi | **Daralt:** karar API + port tipleri + provisioning + consumer fabrikaları + routes; `deps`/`loader`/domain içleri yalnızca `/testing`. **Kullanıcı: M1 öncesine çekildi** (M1 authz'yi tüketmeden bağlanma riski sıfırlansın) | K-30 · K-27 (aynı dosya grubu, izci) | evet (kullanıcı) · B | ✓ |
| K-33 | BL-127 | Config parçalarının evi | öneri → kabul | **Kısmi:** `LOG_LEVELS` → `@orbit/logging`; worker `REDIS_URL` varsayılanı kalkar (sapma); ortak zod paketi **şimdi değil** (üçüncü app gelince) | — | hayır · B | ✓ |
| K-34 | BL-136 | 4xx kod kataloğu | öneri → kabul | **error-mapper'da** `413 → PAYLOAD_TOO_LARGE`, `415 → UNSUPPORTED_MEDIA_TYPE`, `406`, `400` JSON parse; kod adları contracts `http.ts`'te | BL-140 (`bodyLimit` 256 KiB) 413'ü görünür kılar | hayır · B | ✓ kısmen uygulandı (A5b — yalnız 413 → `PAYLOAD_TOO_LARGE` + `details.limitBytes`, `PayloadTooLargeDetails` contracts'ta; 415/406/400 ve `ErrorResponseCode`'un contracts'a taşınması BL-136 ile B'de) |
| K-35 | BL-138 | `sleep` enjeksiyonu | öneri → kabul | **Düzelt:** `sleep?: (ms, signal) => Promise<void>` opsiyonu; `authz-invalidation.test.ts:140` perf assert → rapor satırı ("ölç, assert etme"); `stop()` abort'unda kalan denemeler PEL'de kalır | BL-155 ile aynı worker test dosyaları | evet (flaky) · B | ✓ |

## Tema 5 — Test

| K | BL | karar | kaynak | öneri / seçilen | etki (kilidini açtığı) | M1 · kademe | onay |
|---|---|---|---|---|---|---|---|
| K-36 | BL-39 | `pageOf(rows, 0)` | öneri → kabul | **`limit ≥ 1` invariant'ı** (fırlat) + test | — | hayır · B | ✓ |
| K-37 | BL-40 | `-- transaction: maybe` | öneri → kabul | **Parse hatası** + büyük/küçük harf testi | M1 migration'ları için yanlış yazımı yakalar | evet (şema) · B | ✓ |
| K-38 | BL-41 | `ping()` ölü | öneri → kabul | **Sil;** readiness gelince yeniden (BL-137 bayat yorumuyla tek dilim) | BL-137 | hayır · B | ✓ |
| K-39 | BL-42 | Property üreteci | öneri → kabul | **Üreteci kod birimi sınırına bağla** + sınır çifti açık test | — | evet (flaky) · B | ✓ |
| K-40 | BL-79 | Mock IdP saat toleransı | kullanıcı | **Düzelt:** `iat/exp` FixedClock'tan; 1 yıllık `clockTolerance` kalkar | 2027-09-15 zaman bombası | evet · A | ✓ |
| K-41 | BL-89 | Int seed'i migrator ile | kullanıcı | **Düzelt:** seed uygulama komutlarıyla / `orbit_app`; harness kuralı "truth yalnızca doğrulama" | — | hayır · B (izci) | ✓ |

## Düzeltme turlarının review'larından gelen kararlar

| K | BL | karar | kaynak | öneri / seçilen | etki (kilidini açtığı) | M1 · kademe | onay |
|---|---|---|---|---|---|---|---|
| K-42 | BL-158 | `subject`/`issuer` uzunluk sınırı | öneri → kabul | **Düzelt:** `normalizeLoginClaims` girişinde `subject` 1..255, `issuer` ≤ 2048, dışı → `OidcExchangeError` (kırpma yok) | 54000 → 500 sınıfının son identity örneği | evet · A | ✓ uygulandı (A4 — UTF-8 bayt; 54000 payı 384 B ölçüldü) |
| K-43 | BL-159 | `TRUST_PROXY` geniş önek | öneri → kabul | **Düzelt:** prod'da `0.0.0.0`/`::` tabanı ya da önek < 8 (v4) / < 32 (v6) → red | — | evet · A | ✓ uygulandı (A5b — ek: çıplak `0.0.0.0`/`::` ve IPv4-mapped aralık IPv4'te /8'den genişse red; yazımdan bağımsız, BL-194) |
| K-44 | BL-160 | `NameSchema` bidi/zero-width | öneri → kabul | **Düzelt:** bidi override/izolat + zero-width reddi (ZWJ/ZWNJ serbest); BL-176 `safeText()` ile tek yardımcı | BL-176 aynı contracts dilimi | evet · A | ✓ |
| K-45 | BL-161 | 5xx mesajı iki kaynak | öneri → kabul | **Düzelt:** mapper gövdesi `toJSON()`'dan; HTTP 5xx metni `'Internal error'` olur (istemci `code`'a bakar) | — | hayır · B | ✓ |
| K-46 | BL-162 | CLI logger / `fail()` | öneri → kullanıcı düzeltmesi | **Orta yol (kullanıcı):** `cliLog = createLogger(…)`; `fail()` **varsayılan maskeli** (`describeError`), tam hata yalnızca `ORBIT_CLI_DEBUG=1` ile **stderr**'e. G1-a'daki "BL-01 sink 7 kabul" notu geri alındı (tur-1 BL-01, g1-a BL-162 satırlarına tarihli not) | BL-01 son sink | evet · A | ✓ uygulandı (A5a — `@orbit/core` `cliFailureLines`, api + db `fail()`; **kural:** CLI'da operatöre gösterilecek hata 4xx `AppError` olur (`ForbiddenError` guard, `ValidationError` kullanım/yapılandırma) — düz `Error` maskelenir) |
| K-47 | BL-165 | Redact `*.k` jokerleri | öneri → kabul | **Düzelt (ayrı küçük PR):** E′ (6 sabit + 23 üst düzey + `formatters.log` sığ maske), ADR-0005 E4 notu, child bindings kaynak-tarama; security onayı | BL-164 bölmesi aynı dosyada izci | evet · A | ✓ |
| K-48 | BL-166 | `pnpm audit` registry erişilebilirliği | öneri → kabul | **Kabul + CI adımında 1 yeniden deneme;** `continue-on-error` yok (kapı sessizleşmesin) | — | hayır · B | ✓ |
| K-49 | BL-175 | Scheme başına toplam koşul bütçesi | öneri → kabul | **Düzelt:** `assertSchemeConditionBudget` (öneri 256 KiB; `add`/`replace`/`copyFrom`) + `writeL2` girdi tavanı (DB fallback fail-safe) | BL-112 `grants.replaced` tarafı · BL-149 Redis dolum riski | evet · A | ✓ uygulandı (A3; yarış kilidi BL-189) |

**Onay durumu (2026-09-23):** 49 kalemin tamamı onaylı — kullanıcının önceki kararı 22 (K-01…K-13, K-19…K-23, K-26,
K-27, K-40, K-41) · öneri kabul 23 · kullanıcı düzeltmesiyle 2 (K-32 M1 öncesine çekildi, K-46 `ORBIT_CLI_DEBUG`
orta yolu) · G2-a'da kapanan 2 (K-15, K-16).
