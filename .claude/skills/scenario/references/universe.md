# Ortak evren — tüm senaryo modları bunu kullanır

Evren kurgusaldır. Gerçek şirket, kişi veya alan adı yok. Yeni aktör gerektiğinde buraya ekle; senaryoda tek seferlik isim üretme, yoksa test/seed/product birbirine referans veremez.

## Tenant A — `acme` (küçük ürün ekibi)

Zaten dev DB'de seed edilmiş tenant. Yazılım ürünü geliştiren 8 kişilik bir ekip. Provisioning uygulanmış: 3 yerleşik rol (Administrators / Developers / Viewers), Default scheme, Ek B grant seti.

| Kullanıcı | E-posta | Tenant rolü | Not |
|---|---|---|---|
| Alice | alice@acme.test | tenant admin | Kurucu; her şeyi görür. Dev seed'de var. |
| Bob | bob@acme.test | üye, Developers | Backend geliştirici. Dev seed'de var. |
| Ceren | ceren@acme.test | üye, Developers | Frontend; Bob'la aynı projelerde |
| Deniz | deniz@acme.test | üye, Viewers | Ürün yöneticisi; okur, yorum ekler, düzenlemez |
| Emre | emre@acme.test | üye, özel rol `QA` | Test mühendisi; `issue.transition` var, `issue.delete` yok |
| Fatma | fatma@acme.test | üye, grup `support` | Destek; sadece `SUP` projesinde |
| Gökhan | gokhan@acme.test | eski üye (kaldırılmış) | `tenant_member.removed` senaryoları için |
| Hale | hale@acme.test | davetli, henüz giriş yapmamış | İlk login / provisioning senaryoları |

Gruplar: `backend` (Bob, Ceren), `support` (Fatma), `leads` (Alice, Deniz).

Projeler (M1 gelene kadar `PLANLANAN`):
- `ORB` — ana ürün; Default scheme; Bob, Ceren, Emre, Deniz üye
- `SUP` — destek takibi; özel scheme `support-scheme` (Viewers'a `comment.add` ekli); Fatma + Alice
- `ARC` — arşiv; hiç üye yok, sadece tenant admin görür

API token'ları:
- `alice-ci` — scope `read`, CI raporlama için
- `bob-cli` — scope `write`
- `alice-admin-tok` — scope `admin`, süresi dolmuş (expired token senaryoları)

## Tenant B — `globex` (büyük kurumsal)

İzolasyon senaryolarının "öteki tarafı". 200+ kişilik, çok projeli. Provisioning uygulanmış.

| Kullanıcı | E-posta | Tenant rolü | Not |
|---|---|---|---|
| Ivan | ivan@globex.test | tenant admin | |
| Jale | jale@globex.test | üye, Developers | Bob'un "ikizi": aynı rol, farklı tenant — çapraz erişim testleri için |
| Kaan | kaan@globex.test | üye, Viewers | |

Projeler: `GLX-CORE`, `GLX-DATA`, `GLX-INFRA` (hepsi `PLANLANAN`).

Kritik durum: **Bob'un e-postası globex'te de kayıtlı değil** ama `alice@acme.test` benzeri bir adresle globex'te ayrı bir kullanıcı (`alice@globex.test`) var — aynı kişi değil, çapraz tenant kimlik karışıklığı senaryoları için.

## Tenant C — `nova` (yeni, provisioning uygulanmamış)

`pnpm tenant:create` ile açılmış ama `tenant:provision` çalıştırılmamış tenant. Roller yok, scheme yok. "Provisioning'siz tenant'ta ilk login ne olur" senaryolarının sahnesi. Kullanıcı: Leyla (leyla@nova.test), tenant admin.

## Sabit zaman

Senaryolarda tarih gerekiyorsa **2026-09-15 10:00 UTC** başlangıç kabul edilir (`Clock` port'u ile sabitlenir). Session TTL 30 gün → 2026-10-15; idle 7 gün → 2026-09-22.

## Sabit ID'ler

Seed modunda ID'ler deterministik üretilir (UUIDv7, sabit seed). Test modunda ID'ye ihtiyaç yok, aktör adı yeter. Product modunda ID hiç geçmez.
