#!/usr/bin/env bash
# .claude yapısının tutarlılık kontrolü — repo kökünde: bash .claude/.claude-check.sh
set -u; ok=0; bad=0
need(){ if [ -e "$1" ]; then echo "  ok  $1"; ok=$((ok+1)); else echo "  YOK $1"; bad=$((bad+1)); fi; }
G=.claude/hooks/commit-guard.mjs
gate(){ # gate '<komut>' <beklenen exit> [stderr'de aranan regex] [stderr'de OLMAMASI gereken regex]
  local cmd="$1" want="$2" must="${3:-}" mustnot="${4:-}" json err rc
  json=$(printf '%s' "$cmd" | python -c 'import json,sys;print(json.dumps({"tool_input":{"command":sys.stdin.read()}}))' 2>/dev/null) \
    || json="{\"tool_input\":{\"command\":\"$cmd\"}}"
  err=$(printf '%s' "$json" | node "$G" 2>&1 >/dev/null); rc=$?
  if [ "$rc" != "$want" ]; then echo "  HATA exit=$rc (beklenen $want): $cmd"; bad=$((bad+1)); return; fi
  if [ -n "$must" ] && ! printf '%s' "$err" | grep -qE "$must"; then echo "  HATA stderr'de '$must' yok: $cmd"; bad=$((bad+1)); return; fi
  if [ -n "$mustnot" ] && printf '%s' "$err" | grep -qE "$mustnot"; then echo "  HATA stderr'de '$mustnot' var: $cmd"; bad=$((bad+1)); return; fi
  echo "  ok  [$want] $cmd"; ok=$((ok+1))
}
echo "Dosyalar:"
for f in .claude/settings.json .claude/hooks/commit-guard.mjs .claude/hooks/commit-guard.config.json .claude/hooks/commit-guard.test.mjs .claude/hooks/format-file.mjs .claude/hooks/stop-gate.mjs \
         .claude/agents/commit-crafter.md .claude/agents/test-architect.md .claude/agents/architect-reviewer.md .claude/agents/security-auditor.md .claude/agents/db-specialist.md \
         .claude/skills/implement-module/SKILL.md .claude/skills/plan-module/SKILL.md .claude/skills/new-migration/SKILL.md .claude/skills/new-migration/references/pg-ddl-guide.md .claude/skills/review/SKILL.md .claude/skills/review/references/cbm-graph.md \
         .claude/skills/write-tests/SKILL.md .claude/skills/write-tests/references/patterns.md .claude/skills/test-audit/SKILL.md .claude/skills/commit/SKILL.md \
         .claude/skills/scenario/SKILL.md .claude/skills/scenario/references/anchoring.md .claude/skills/scenario/references/universe.md \
         .claude/skills/scenario/references/mode-test.md .claude/skills/scenario/references/mode-product.md .claude/skills/scenario/references/mode-seed.md; do need "$f"; done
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
echo "Hook birim testleri (node --test):"
if node --test .claude/hooks/commit-guard.test.mjs >/tmp/.claude-check-test.log 2>&1; then echo "  ok  $(grep -E '^# pass' /tmp/.claude-check-test.log)"; ok=$((ok+1)); else echo "  HATA:"; grep -E "^not ok|^# (pass|fail)" /tmp/.claude-check-test.log; bad=$((bad+1)); fi
echo "Kapı duman testi (gerçek git, stderr içeriğiyle):"
gate 'git commit -m "Added stuff."'                                  2 "Conventional Commits"
gate 'git commit -m "chore(claude): x"'                               2 "Stage'de değişiklik yok|Hassas dosya|Olası" "Conventional Commits"
gate 'pnpm test'                                                      0
gate 'pnpm exec git push --force'                                     2 "pnpm exec"
gate 'docker compose -f infra/docker-compose.yml down -v'             2 "down -v"
gate 'git reset HEAD --hard'                                          2 "reset --hard"
gate 'git reset HEAD -- README.md'                                    0
gate 'git add -f .claude/settings.local.json'                         2 "Hassas dosya"
gate 'git add README.md && git commit -m "chore(claude): x"'          2 "iki ayrı çağrı"
echo; echo "Sonuç: $ok ok · $bad sorun"; [ $bad -eq 0 ]
