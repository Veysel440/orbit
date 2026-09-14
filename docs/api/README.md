# docs/api

`openapi.json` üretilen dosyadır (zod-openapi); elle düzenlenmez. `pnpm --filter @orbit/api openapi`
komutu ile üretilir (Faz 1'de eklenir) ve contract test'te snapshot olarak karşılaştırılır.

## Hata gövdesi

Tüm hatalar `{ "error": { "code", "message", "details?", "requestId" } }` biçimindedir
(`apps/api/src/plugins/error-mapper.ts`); `code` → HTTP: `UNAUTHORIZED` 401 · `FORBIDDEN` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION` 422 (Fastify şema hatası 400) · `INTERNAL` 500.
Her yanıt `x-request-id` (uuidv7) taşır.

## Yetki reddi politikası: 404 mü 403 mü? (M7, [ADR-0004](../adr/0004-authz-model.md))

`authz.assert(actor, permission, { projectId, … })` reddettiğinde:

| Durum | Yanıt | Gerekçe |
|---|---|---|
| Aktör projeyi **göremiyor** (`project.browse` yok — üye değil, askıda, rolü/grant'i yok) ya da istenen izin `project.browse`'un kendisi | **404** `NOT_FOUND` (`"Project not found"`) | Kaynağın varlığı sızdırılmaz (IDOR: başka tenant'ın / görünmeyen projenin issue key'i) |
| Aktör projeyi görüyor ama izni yok | **403** `FORBIDDEN`, `details: { permission, projectId }` | UI doğru mesajı gösterir; `GET /projects/:id/permissions/me` ile düğmeler zaten gizlenir |
| Tenant-yöneticisi gerektiren uçlar (`/permission-schemes`, `/project-roles` yazma) | **403** | Yönetim uçlarının varlığı gizli değildir |
| API token scope yetersiz | Yukarıdaki kurallarla aynı (scope, izin kümesini daraltır) | Token `read` iken `issue.edit` → görülebilen projede 403 |

Modül seçeneği `hideAsNotFound` (varsayılan `true`) `false` yapılırsa her red 403 döner (yalnızca
kapalı/tek-tenant kurulumlar için). Bu politika izin matrisi testinin `http` sütunuyla doğrulanır
(`packages/modules/authz/test/fixtures/permission-matrix.csv`).

## MVP'de tenant-genel izinler

MVP'de tenant düzeyinde tek yetki bayrağı vardır: `tenant_members.is_tenant_admin`.
**Proje yaratma (`POST /projects`), grup/rol/permission-scheme yönetimi ve scheme atama yalnızca
tenant admin'e açıktır.** Jira'daki "global permissions" (create projects, browse users, bulk change…)
v2'de `tenant_permissions` tablosuyla gelir (M7 planı §13, karar Q3).
