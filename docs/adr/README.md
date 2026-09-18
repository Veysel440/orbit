# Architecture Decision Records

Format: `NNNN-<slug>.md` — Durum / Bağlam / Karar / Alternatifler / Sonuçlar. Bir kararı
değiştiren yeni ADR eskisini "superseded by NNNN" olarak işaretler; eski dosya silinmez.

| # | Karar | Durum |
|---|---|---|
| [0001](./0001-modular-monolith.md) | Modüler monolit: tek deploy, modüller public API + event ile konuşur | Kabul edildi |
| [0002](./0002-multi-tenancy-rls.md) | Çoklu kiracılık: shared schema + `tenant_id` + Postgres RLS (FORCE) | Kabul edildi |
| [0003](./0003-outbox-events.md) | Transactional outbox + Redis event bus, idempotent consumer'lar | Kabul edildi |
| [0004](./0004-authz-model.md) | Yetkilendirme: kendi permission-scheme + project-role + ABAC-lite motoru (Casbin / CASL / OpenFGA yerine) | Kabul edildi |
| [0005](./0005-authentication.md) | Kimlik doğrulama: OIDC (`openid-client`) + tenant-scoped opak oturumlar (Auth.js yerine); **Ek karar (M7-P4):** oturuma bağlı CSRF token, CORS, header'lar, redaction, Redis AUTH, DB zaman aşımları | Kabul edildi · Ek karar: Uygulandı (M7-P4 Adım 3) |
| [0006](./0006-rate-limiting-gcra.md) | Rate limiting: GCRA (Redis Lua, tek RTT), grup politikası, fail-open/fail-closed (katalog A6) | Uygulandı (M7-P4 Adım 1) |
| [0007](./0007-cursor-pagination.md) | Liste uçlarında keyset pagination: HMAC imzalı opak cursor, `(sortCol, id)` tuple (katalog A7) | Uygulandı (M7-P4 Adım 2) |

## Yönlendirme — eski ajan/skill adları (2026-09-16)

ADR'lerde, `docs/plan.md`'de ve M7 planlarında geçen eski Claude Code ajan/skill adları yeniden
adlandırıldı; metinler tarihsel olarak korunur, okurken şu eşlemeyi uygula:

| Eski (metinlerde) | Yeni (`.claude/agents`, `.claude/skills`) |
|---|---|
| `security-reviewer` | `security-auditor` |
| `db-architect`, `perf-reviewer` | `db-specialist` (ikisinin yerine) |
| `test-writer` | `test-architect` |
| `/review-pr` | `/review` (`/review last`, `/review staged`, `/review arch`) |

"security-reviewer raporunda blocker yok" gibi kabul kriterleri `security-auditor` raporunda
`KAPI: GEÇTİ` olarak okunur.

Sonraki adaylar (modül planlarında yazılır): hybrid field storage (M1), kendi workflow motoru vs
XState (M2), lexorank (M3), elle yazılmış JQL parser (M4), closure table (M6), history "aynı tx"
kararı (M9).
