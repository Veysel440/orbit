# @orbit/web

Next.js 15 (App Router) + React 19. Faz 0'da tek boş sayfa (`src/app/page.tsx`).

- `pnpm --filter @orbit/web dev` → http://localhost:3000
- `pnpm --filter @orbit/web typecheck` = `next typegen && tsc --noEmit` — `next-env.d.ts` ve `.next/types/` üretilir, git'e girmez.
- Planlanan: TanStack Query + Zustand (veri/state), dnd-kit (tahta), TipTap (rich text), Tailwind + ortak bileşenler `@orbit/ui`.
- UI kuralları için bu klasöre `CLAUDE.md` eklenecek (Faz 5).
