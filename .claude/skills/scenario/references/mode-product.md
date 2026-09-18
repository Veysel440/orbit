# Mod: product — ürün / kullanım senaryoları

Amaç: "Bu sistemi gerçek bir ekip nasıl kullanır?" sorusuna, planın soyut kararlarını somut bir güne çevirerek cevap vermek. Çıktı üç işe yarar: (1) planda unutulan durumları ortaya çıkarır (`GAP`), (2) test modu için akış sağlar, (3) UI gelince (Faz 5) ekran gereksinimlerini besler.

Product senaryosu kod referansı vermez, ama her akış adımı bir izne / event'e / uca eşlenir. Eşlenemeyen adım = `GAP`.

## Çıktı: `docs/scenarios/<hedef>/product.md`

```markdown
# <Hedef> — kullanım senaryoları
Kaynaklar: ...
Evren: references/universe.md

## Personalar (bu hedefte rol alanlar)
## Tenant profilleri (acme / globex / nova bu hedefte nasıl farklılaşır)
## Akışlar
## Beklenti–gerçeklik farkları (kullanıcı ne bekler, sistem ne yapar)
## GAP listesi
```

## Personalar

Evrendeki her kullanıcının bu hedefteki motivasyonu, sıklığı, sabırsızlığı. Beş–sekiz satır, roman değil:

```markdown
### Deniz — ürün yöneticisi (acme, Viewers)
Günde 20 kez issue'lara bakar, haftada bir sprint raporunu okur. Düzenleme yetkisi yok ve
bunu ister — "yorumda yazarım, Bob düzeltir" alışkanlığı. En sinir olduğu şey: yetkisinin
neden olmadığını anlamamak. Beklediği: 403 yerine "bu işlem için Developers rolü gerekir" mesajı.
Eşleme: comment.add (var), issue.edit (yok), explain() ucu (var — Beklenti–gerçeklik'e bak).
```

Persona uydururken evrenden çıkma; yeni persona gerekiyorsa `universe.md`'ye ekle.

## Tenant profilleri

Aynı özellik üç tenant'ta farklı yaşanır. Her hedef için üçünü de bir paragrafla yaz:

- **acme** (küçük, tanıdık ekip): kural az, istisna çok. Alice her şeyi elle düzeltir. Grup neredeyse kullanılmaz.
- **globex** (kurumsal): rol ve grup ağır kullanılır, kişiye grant nadiren verilir. Tenant admin sayısı 3+. Provisioning sonrası Default scheme hemen kopyalanıp özelleştirilir. Denetim ve "kim ne zaman değiştirdi" beklentisi yüksek.
- **nova** (yeni, provisioning'siz): "ilk gün" deneyimi. Boş sistemde ne görülür, ilk kullanıcı ne yapar, provisioning çalışmadan ne kırılır.

## Akışlar

Her akış bir persona, bir hedef, bir gün. Adım adım; her adımın yanında eşleme.

```markdown
### AKIŞ SCN-authz-P-003 — Alice yeni gelen QA mühendisi için özel rol açar
Persona: Alice (tenant admin) · Süre: 10 dk · Sıklık: ayda 1

1. Alice Emre'yi davet eder. → tenant_member (PLANLANAN: davet akışı P5)
2. Emre'ye "Developers" vermek istemez: issue silebilmesini istemiyor. → yerleşik rollerin grant'ine bakar: GET /permission-schemes/default/grants
3. Yeni proje rolü "QA" açar. → POST /project-roles
4. Default scheme'e QA için issue.transition, issue.edit, comment.add ekler; issue.delete eklemez. → POST /permission-schemes/default/grants
5. Emre'yi ORB'de QA rolüne atar. → setRoleActors
6. Emre bir issue'yu "Done"a çeker: çalışır. → evaluate: allow (grant)
7. Emre bir issue silmeye çalışır: reddedilir. → evaluate: deny
8. Alice bir hafta sonra QA rolünü siler. → roles.delete → authz.changed (tek event, removed listesi)
   Emre'nin ORB'deki yetkileri gider; hâlâ tenant üyesi. Beklenti–gerçeklik: Emre bunu nasıl öğrenir? (GAP: bildirim yok)

Zaman notu: adım 4 → 6 arasında invalidation ≤ 1 s; Emre aynı saniyede denerse eski karar alabilir.
```

Kurallar:
- Her akışta **en az bir adım ters gider** ya da beklenmedik bir şey olur. Pürüzsüz akış gerçekçi değil.
- Her akışta eşlemesi olmayan adım `GAP`, sonraki fazda olan adım `PLANLANAN`, bilinçli ertelenmiş (ADR "Ertelenen" satırı) `ERTELENDİ`.
- Süre ve sıklık yaz: "ayda bir" olan akış ile "günde 50" olan akış farklı önceliktedir.
- Hedef başına 5–8 akış. En az biri globex'te, en az biri nova'da geçer. En az biri API token ile (insan değil, CI/script) yapılır.

## Beklenti–gerçeklik farkları

Product modunun en değerli bölümü. Kullanıcının makul beklentisi ile sistemin gerçek davranışı arasındaki her fark bir satır:

```markdown
| Beklenti | Gerçeklik | Kaynak | Öneri |
|---|---|---|---|
| "Rolü silince üyeler uyarılır" | Sessiz; sadece authz.changed yayınlanır | plan §7.3 | GAP → bildirim modülü (M?) |
| "Yetki neden yok, görürüm" | explain() var ama UI yok | authz app/explain | Faz 5 |
| "Redis çökse de giriş yapabilirim" | Evet, DB fallback + WARN | effective-loader | — (karşılanıyor) |
```

"Karşılanıyor" satırlarını da yaz; tablo yalnızca eksikleri listelerse plan haksız yere kötü görünür.

## Ton

Okuyan, kod bilmeyen bir ürün yöneticisi olabilir. Sembol adları parantez içinde ve kısa; cümleler insan hakkında, sistem hakkında değil. "Sistem 403 döner" değil, "Deniz düzenle butonuna basar, 'yetkiniz yok' görür."
