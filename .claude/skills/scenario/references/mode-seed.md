# Mod: seed — gerçekçi demo verisi

Amaç: evreni (`universe.md`) veritabanına yazan, tekrar çalıştırılabilir, deterministik seed. Kullanım yerleri: dev DB'de manuel deneme, demo ortamı, integration test fixture'ı, ileride UI geliştirme.

## Önce mevcut seed'i oku

`apps/api/src/cli/` altındaki `db:seed` ve `tenant:create` / `tenant:provision` komutlarını oku. Yeni bir seed mekanizması kurma; mevcut kalıbı genişlet. Dikkat edilecekler:

- Seed **uygulama rolüyle** (`orbit_app`) çalışır, migrator rolüyle değil (ADR-0002, P2 kararı). RLS'e tabidir; her tenant kendi `db.tenant()` bağlamında yazılır.
- Provisioning aynı tx'te authz varsayılanlarını yazar (`createTenantProvisioningPort`). Seed bunu çağırır, elle rol/grant insert etmez.
- İdempotent: ikinci çalıştırma `created: false` döner, hiçbir şeyi ikiye katlamaz. Mevcut kalıp `ON CONFLICT` (`provisioning.ts`); "var mı bak, yoksa yaz" yarışta ikiler, kullanma.
- Event üretir: seed'in yazdığı her üyelik/grant `authz.changed` veya identity event'i yayınlar. Demo seed'i sonrası stream'de 40–60 event olması normal; consumer'lar ayakta değilse DLQ'ya düşmez, stream'de bekler.

## Çıktı 1: `docs/scenarios/<hedef>/seed.md` — veri spesifikasyonu

Kod yazmadan önce ne yazılacağını tablo halinde çıkar; kullanıcı onaylar, sonra fixture yazılır.

```markdown
# <Hedef> — seed spesifikasyonu
Evren: references/universe.md · Deterministik: UUIDv7, seed sabiti `orbit-demo-2026-09-15`

## Tenant'lar
| slug | ad | provisioning | not |
## Kullanıcılar ve üyelikler
| tenant | e-posta | ad | tenant rolü | gruplar | proje rolleri (PLANLANAN) |
## Gruplar
## Özel roller ve scheme'ler (yerleşiklerin dışında)
## API token'ları
| tenant | ad | scope | süre | not |
## Session'lar (isteğe bağlı — sadece test fixture'ı için)
## Beklenen event sayısı (seed sonrası stream)
## Doğrulama komutları
```

Doğrulama komutları bölümü: seed sonrası kullanıcının kendi terminalinde koşturup "doğru yazıldı mı" göreceği 4–6 curl / psql satırı. Örnek: Deniz olarak dev login → `GET /me/browsable-projects` → `{"all":false,"projectIds":[]}`; Ivan olarak → `{"all":true}`; `psql` ile `SELECT count(*) FROM permission_grants` → 46 + özel grant sayısı.

## Çıktı 2: fixture

Mevcut seed kalıbına göre yer ve biçim değişir; ikisinden birini seç, ikisini birden yazma:

- **Mevcut seed veri-odaklıysa** (JSON/TS sabit + döngü): `apps/api/src/cli/seed/fixtures/<hedef>.ts` — tek `export const` nesne, tipleri `@orbit/contracts`'tan.
- **Mevcut seed komut-odaklıysa** (`createTenant`, `provision`, `addMember` çağrıları): `apps/api/src/cli/seed/scenarios/<hedef>.ts` — mevcut yardımcıları çağıran bir fonksiyon.

Her iki durumda:
- Yeni CLI komutu: `pnpm db:seed -- --scenario <hedef>` (mevcut `db:seed` argüman alıyorsa onun yolunu izle; almıyorsa ekle ve `package.json` script'ini güncelle).
- Test fixture'ı olarak kullanılabilmesi için fonksiyon `db` ve `clock`'u parametre alır, global okumaz.
- `nova` tenant'ı **provisioning'siz** bırakılır; bu bilinçli. Seed'e "hepsini provision et" kısayolu koyma.

## Gerçekçilik

- İsimler evrenden; ek kullanıcı gerekiyorsa (globex 200 kişi) `user-001@globex.test` gibi numaralı ama okunabilir. Rastgele harf yığını değil.
- Dağılım gerçekçi: globex'te 200 üye, 12 grup, 4 tenant admin; acme'de 8 üye, 3 grup, 1 admin; nova'da 1 kişi.
- Zaman: üyelik tarihleri sabit başlangıçtan (2026-09-15) geriye yayılır, hepsi aynı saniye değil. `created_at` alanı varsa `clock` ile üretilir.
- Süresi dolmuş token (`alice-admin-tok`), kaldırılmış üye (Gökhan), davetli ama giriş yapmamış (Hale) — bu "kirli" kayıtlar demo'nun en değerli kısmı; atlama.

## Yapmaması gerekenler

- Migrator rolüyle seed yazmak (RLS'i atlar, gerçek uygulama davranışını test etmez)
- Şifre/secret içeren kayıt (`AUTH_SECRET` gibi) — seed veri yazar, yapılandırma değil
- `tenants` tablosuna doğrudan insert — `tenant:create` yolunu kullan
- Production'da çalışabilecek bir seed: komut `NODE_ENV=production`'da kendini reddetmeli (config'de dev login nasıl reddediliyorsa aynı kalıp)
