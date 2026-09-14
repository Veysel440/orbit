# Architecture Decision Records

Format: `NNNN-<slug>.md` — Durum / Bağlam / Karar / Alternatifler / Sonuçlar. Bir kararı
değiştiren yeni ADR eskisini "superseded by NNNN" olarak işaretler; eski dosya silinmez.

| # | Karar | Durum |
|---|---|---|
| [0001](./0001-modular-monolith.md) | Modüler monolit: tek deploy, modüller public API + event ile konuşur | Kabul edildi |
| [0002](./0002-multi-tenancy-rls.md) | Çoklu kiracılık: shared schema + `tenant_id` + Postgres RLS (FORCE) | Kabul edildi |
| [0003](./0003-outbox-events.md) | Transactional outbox + Redis event bus, idempotent consumer'lar | Kabul edildi |
| [0004](./0004-authz-model.md) | Yetkilendirme: kendi permission-scheme + project-role + ABAC-lite motoru (Casbin / CASL / OpenFGA yerine) | Kabul edildi |
| [0005](./0005-authentication.md) | Kimlik doğrulama: OIDC (`openid-client`) + tenant-scoped opak oturumlar (Auth.js yerine) | Kabul edildi |

Sonraki adaylar (modül planlarında yazılır): hybrid field storage (M1), kendi workflow motoru vs
XState (M2), lexorank (M3), elle yazılmış JQL parser (M4), closure table (M6), history "aynı tx"
kararı (M9).
