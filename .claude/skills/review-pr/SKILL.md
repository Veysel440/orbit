---
name: review-pr
description: Mevcut branch'in diff'ini mimari kurallar, güvenlik ve performans açısından inceler
---
1. `git diff main...HEAD` al.
2. security-reviewer ve perf-reviewer subagent'larını paralel çalıştır.
3. CLAUDE.md "Mimari kurallar" listesine göre ihlalleri tek tek işaretle.
4. Bulguları önem sırasına göre (blocker / major / minor) listele; her biri için dosya:satır ve öneri.
5. Düzeltme yapma; sadece rapor ver.
