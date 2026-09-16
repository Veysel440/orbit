---
name: implement-module
description: Onaylanmış plana göre bir modülü migration→domain→repo→app→http→test sırasıyla uygular; mimari kapı, test-architect ve üçlü kapanış incelemesi akışa bağlıdır
---
Modül: $ARGUMENTS

Önkoşul: plan dosyası var ve onaylı — `docs/modules/M<N>-$ARGUMENTS.plan.md` (spec adlandırması,
ör. `M7-authz.plan.md`; tablo: docs/modules/README.md) ya da `docs/modules/$ARGUMENTS.plan.md`.
Yoksa dur, /plan-module öner. Plan "Durum" bölümünde onay işaretli değilse dur.

Sıra (her adımdan sonra `pnpm typecheck` çalıştır):
1. Migration'ı yaz (`/new-migration` akışı: `-- up`/`-- down`, RLS + `packages/db/src/rls.ts` allowlist,
   `pnpm db:check-rls`), `pnpm db:migrate` ile uygula.
2. domain/ — saf fonksiyonlar, tipler, `Result` ve event tipleri. Class/entity/aggregate yok; invariant'lar
   fonksiyonlarda yaşar. Saf TS, I/O ve `Date.now()`/rastgelelik yok (Clock/IdGen port'tan).
3. infrastructure/ — repository; `db.tenant(ctx)` client'ı, pg hata eşlemesi. Yalnızca bu modülün tabloları.
4. application/ — command/query handler'lar; `authz.assert` → domain → repository → aynı tx'te outbox publish.
5. http/ — route'lar, zod `.strict()` şemaları, OpenAPI tag'i. İş kuralı yok.
6. **Mimari kapı** — `architect-reviewer` alt-ajanını çağır (kapsam: bu modülün `src/**` + `apps/*` composition
   root değişiklikleri). `KAPI: GEÇMEZ` ise BLOCKER'ları düzelt ve yeniden çağır; geçmeden 7'ye geçme.
7. testing/ — in-memory fake repo, fake outbox, seed/world (`src/testing/`) ve `test/integration/harness.ts`;
   port sözleşmesi Drizzle repo ile aynı.
8. **Testler** — `test-architect` alt-ajanını çağır (önce `.claude/skills/write-tests/references/patterns.md`
   okur): davranış envanteri → unit → integration → concurrency → property. `pnpm --filter @orbit/$ARGUMENTS test`
   ve `test:int` yeşil olmalı; Docker kapalıysa "int koşulmadı" raporlanır, yeşil sayılmaz.
9. docs/events.md ve modül README'sini güncelle; plandan sapmaları planın "Kararlar / Sapmalar" bölümüne yaz.
10. **Kapanış incelemesi** — `architect-reviewer`, `security-auditor`, `db-specialist` alt-ajanlarını **paralel**
    çağır (= `/review working`). Herhangi biri `KAPI: DURDU` / `GEÇMEZ` verirse 11'e geçme: bulguları düzelt
    (BLOCKER/CRITICAL → MAJOR/HIGH sırasıyla), typecheck+test, ilgili ajanı yeniden çağır.
11. Kısa özet (ne yapıldı, ne eksik, hangi kararlar verildi) ve `/commit` — commit-crafter ile
    `feat($ARGUMENTS): …`; docs/ADR değişikliği ayrı `docs(...)` commit'i.

Sorun çıkarsa çözümü dene; 2 denemede çözemezsen dur ve bana sor.
