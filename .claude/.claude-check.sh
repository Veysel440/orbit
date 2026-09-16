#!/usr/bin/env bash
# .claude yapısının tutarlılık kontrolü — repo kökünde: bash .claude-check.sh
set -u; ok=0; bad=0
need(){ if [ -e "$1" ]; then echo "  ok  $1"; ok=$((ok+1)); else echo "  YOK $1"; bad=$((bad+1)); fi; }
echo "Dosyalar:"
for f in .claude/settings.json .claude/hooks/commit-guard.mjs .claude/hooks/commit-guard.config.json .claude/hooks/format-file.mjs .claude/hooks/stop-gate.mjs \
         .claude/agents/commit-crafter.md .claude/agents/test-architect.md .claude/agents/architect-reviewer.md .claude/agents/security-auditor.md .claude/agents/db-specialist.md \
         .claude/skills/implement-module/SKILL.md .claude/skills/plan-module/SKILL.md .claude/skills/new-migration/SKILL.md .claude/skills/review/SKILL.md \
         .claude/skills/write-tests/SKILL.md .claude/skills/write-tests/references/patterns.md .claude/skills/test-audit/SKILL.md .claude/skills/commit/SKILL.md \
         .claude/skills/scenario/SKILL.md; do need "$f"; done
echo "Eski dosyalar (olmamalı):"
for f in .claude/agents/test-writer.md .claude/agents/security-reviewer.md .claude/agents/db-architect.md .claude/agents/perf-reviewer.md .claude/skills/review-pr; do
  if [ -e "$f" ]; then echo "  SİL $f"; bad=$((bad+1)); else echo "  ok  $f yok"; fi; done
echo "Eski ajan adı referansı (olmamalı):"
stale=$(grep -rnE "perf-reviewer|security-reviewer|db-architect|test-writer" .claude/skills .claude/agents --include=*.md 2>/dev/null | grep -v "yerine geçer"); if [ -n "$stale" ]; then echo "$stale"; bad=$((bad+1)); else echo "  ok"; fi
echo "Hook sözdizimi:"; for h in .claude/hooks/*.mjs; do node --check "$h" && echo "  ok  $h" || bad=$((bad+1)); done
echo "settings.json hook bağları:"; grep -q "commit-guard.mjs" .claude/settings.json && grep -q "stop-gate.mjs" .claude/settings.json && grep -q "format-file.mjs" .claude/settings.json && echo "  ok" || { echo "  EKSİK"; bad=$((bad+1)); }
echo "gitignore:"; grep -q "settings.local.json" .gitignore 2>/dev/null && echo "  ok  .claude/settings.local.json ignore'da" || { echo "  EKSİK: echo '.claude/settings.local.json' >> .gitignore"; bad=$((bad+1)); }
git ls-files --error-unmatch .claude/settings.local.json >/dev/null 2>&1 && { echo "  UYARI: settings.local.json git'te takipli → git rm --cached .claude/settings.local.json"; bad=$((bad+1)); } || echo "  ok  settings.local.json takipsiz"
echo "Kimlik:"; e=$(git config user.email); echo "  user.email = $e"; grep -q "\"$e\"" .claude/hooks/commit-guard.config.json && echo "  ok  allowedEmails ile eşleşiyor" || { echo "  UYARI: allowedEmails ile eşleşmiyor"; bad=$((bad+1)); }
echo "Kapı testi:"; r=$(echo '{"tool_input":{"command":"git commit -m \"Added stuff.\""}}' | node .claude/hooks/commit-guard.mjs 2>/dev/null; echo $?); [ "$r" = "2" ] && echo "  ok  kötü mesaj engellendi" || { echo "  HATA: kapı engellemedi (exit=$r)"; bad=$((bad+1)); }
r=$(echo '{"tool_input":{"command":"pnpm test"}}' | node .claude/hooks/commit-guard.mjs 2>/dev/null; echo $?); [ "$r" = "0" ] && echo "  ok  ilgisiz komut geçti" || { echo "  HATA: ilgisiz komut engellendi"; bad=$((bad+1)); }
echo; echo "Sonuç: $ok ok · $bad sorun"; [ $bad -eq 0 ]
