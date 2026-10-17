#!/usr/bin/env bash
# .claude yapısının tutarlılık kontrolü — repo kökünde: bash .claude/.claude-check.sh
set -u; ok=0; bad=0
need(){ if [ -e "$1" ]; then echo "  ok  $1"; ok=$((ok+1)); else echo "  YOK $1"; bad=$((bad+1)); fi; }
G=.claude/hooks/commit-guard.mjs
gate(){ # gate '<komut>' <beklenen exit> [stderr'de aranan regex] [stderr'de OLMAMASI gereken regex] — stderr: $err
  local cmd="$1" want="$2" must="${3:-}" mustnot="${4:-}" json rc
  json=$(printf '%s' "$cmd" | PYTHONIOENCODING=utf-8 python -c 'import json,sys;print(json.dumps({"tool_input":{"command":sys.stdin.read()}}))' 2>/dev/null) \
    || json="{\"tool_input\":{\"command\":\"$cmd\"}}"
  err=$(printf '%s' "$json" | node "$G" 2>&1 >/dev/null); rc=$?
  if [ "$rc" != "$want" ]; then echo "  HATA exit=$rc (beklenen $want): $cmd"; bad=$((bad+1)); return; fi
  if [ -n "$must" ] && ! printf '%s' "$err" | grep -qE "$must"; then echo "  HATA stderr'de '$must' yok: $cmd"; bad=$((bad+1)); return; fi
  if [ -n "$mustnot" ] && printf '%s' "$err" | grep -qE "$mustnot"; then echo "  HATA stderr'de '$mustnot' var: $cmd"; bad=$((bad+1)); return; fi
  echo "  ok  [$want] $cmd"; ok=$((ok+1))
}
echo "Dosyalar:"
for f in .claude/settings.json .claude/hooks/commit-guard.mjs .claude/hooks/commit-guard.config.json .claude/hooks/commit-guard.test.mjs .claude/hooks/format-file.mjs .claude/hooks/stop-gate.mjs \
         .claude/hooks/tool-timing.mjs .claude/hooks/tool-timing.test.mjs .claude/hooks/notify.mjs .claude/hooks/notify.test.mjs \
         .claude/hooks/_lib.mjs .claude/hooks/_lib.test.mjs .claude/hooks/guard.config.json .claude/hooks/HOOKS.md \
         .claude/hooks/file-guard.mjs .claude/hooks/file-guard.test.mjs .claude/hooks/db-guard.mjs .claude/hooks/db-guard.test.mjs \
         .claude/hooks/bash-nudge.mjs .claude/hooks/bash-nudge.test.mjs .claude/hooks/content-lint.mjs .claude/hooks/content-lint.test.mjs \
         .claude/hooks/session-start.mjs .claude/hooks/session-start.test.mjs .claude/hooks/commit-guard.hardening.test.mjs \
         .claude/hooks/_shell.mjs .claude/hooks/_policy.mjs .claude/hooks/commit-guard.short-options.test.mjs \
         .claude/hooks/file-guard.paths.test.mjs .claude/hooks/stop-gate.test.mjs .claude/hooks/hooks.contract.test.mjs \
         .claude/hooks/_targets.mjs .claude/hooks/_indirect.mjs .claude/hooks/_psql.mjs .claude/hooks/_paths.mjs .claude/hooks/_manifest.mjs \
         .claude/hooks/_shell.test.mjs .claude/hooks/_psql.test.mjs .claude/hooks/_indirect.test.mjs \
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
echo "settings.json hook bağları:"; grep -q "commit-guard.mjs" .claude/settings.json && grep -q "stop-gate.mjs" .claude/settings.json && grep -q "format-file.mjs" .claude/settings.json \
  && grep -q "tool-timing.mjs" .claude/settings.json && grep -q "notify.mjs" .claude/settings.json && grep -q '"PostToolUseFailure"' .claude/settings.json && echo "  ok" || { echo "  EKSİK"; bad=$((bad+1)); }
echo "K1 hook bağları:"; for h in file-guard db-guard bash-nudge content-lint session-start; do grep -q "hooks/$h.mjs" .claude/settings.json && echo "  ok  $h" || { echo "  EKSİK  $h"; bad=$((bad+1)); }; done
# K1 M5 / BL-210: kapılar mutlak yolla ve `|| exit 2` ile (göreli yol alt dizin cwd'de bulunamaz → exit 1 → sessiz atlama)
echo "Kapı bağları (mutlak yol + || exit 2):"; for g in commit-guard file-guard db-guard; do grep -qF "\$CLAUDE_PROJECT_DIR/.claude/hooks/$g.mjs\\\" || exit 2" .claude/settings.json && echo "  ok  $g" || { echo "  EKSİK  $g"; bad=$((bad+1)); }; done
echo "gitignore:"; grep -q "settings.local.json" .gitignore 2>/dev/null && echo "  ok  .claude/settings.local.json ignore'da" || { echo "  EKSİK: echo '.claude/settings.local.json' >> .gitignore"; bad=$((bad+1)); }
git check-ignore -q .claude/logs/tool-timing.jsonl && echo "  ok  .claude/logs/ ignore'da" || { echo "  EKSİK: .claude/logs/ .gitignore'da değil"; bad=$((bad+1)); }
git ls-files --error-unmatch .claude/settings.local.json >/dev/null 2>&1 && { echo "  UYARI: settings.local.json git'te takipli → git rm --cached .claude/settings.local.json"; bad=$((bad+1)); } || echo "  ok  settings.local.json takipsiz"
echo "Kimlik:"; e=$(git config user.email); echo "  user.email = $e"; grep -q "\"$e\"" .claude/hooks/commit-guard.config.json && echo "  ok  allowedEmails ile eşleşiyor" || { echo "  UYARI: allowedEmails ile eşleşmiyor"; bad=$((bad+1)); }
echo "Hook birim testleri (node --test, TAP; araç testlerinin tamamı: pnpm test:tools):"
tlog=$(mktemp "${TMPDIR:-/tmp}/claude-check-test.XXXXXX") || tlog=""
if [ -z "$tlog" ]; then echo "  HATA mktemp"; bad=$((bad+1))
elif node --test --test-reporter=tap .claude/hooks/*.test.mjs >"$tlog" 2>&1; then echo "  ok  $(grep -E '^# pass' "$tlog") ($(ls .claude/hooks/*.test.mjs | wc -l | tr -d ' ') dosya)"; ok=$((ok+1))
else echo "  HATA:"; grep -E "^not ok|^# (pass|fail)" "$tlog"; bad=$((bad+1)); fi
[ -n "$tlog" ] && rm -f "$tlog"
echo "Gözlem/UX hook'ları fail-open (bozuk JSON → exit 0, stdout boş):"
for h in tool-timing notify bash-nudge content-lint session-start stop-gate; do
  out=$(printf '{' | ORBIT_NOTIFY_SILENT=1 node ".claude/hooks/$h.mjs" 2>/dev/null); rc=$?
  if [ "$rc" = 0 ] && [ -z "$out" ]; then echo "  ok  $h"; ok=$((ok+1)); else echo "  HATA $h exit=$rc stdout='$out'"; bad=$((bad+1)); fi
done
echo "Kapı hook'ları fail-closed (bozuk JSON → exit 2):"
for h in commit-guard file-guard; do
  printf '{' | node ".claude/hooks/$h.mjs" >/dev/null 2>&1; rc=$?
  if [ "$rc" = 2 ]; then echo "  ok  $h"; ok=$((ok+1)); else echo "  HATA $h exit=$rc (beklenen 2)"; bad=$((bad+1)); fi
done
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
gate 'cd apps && git commit -m "chore(claude): x"'                   2 "Set-Location"
gate 'GIT_INDEX_FILE=x git commit -m "chore(claude): x"'             2 "GIT_INDEX_FILE"
echo "Öz-test + worktree vakası (geçici repo ve worktree, repo dışında — Temp):"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/cg-check.XXXXXX" 2>/dev/null) || tmp=""
case "$tmp" in "${TMPDIR:-/tmp}"/cg-check.??????) ;; *) echo "  HATA mktemp: '$tmp'"; bad=$((bad+1)); tmp="" ;; esac
if [ -n "$tmp" ]; then
  w=$(cygpath -m "$tmp" 2>/dev/null || printf '%s' "$tmp")   # hook (node) Windows yolu ister
  gq(){ git -c user.name=cg-check -c user.email=cg-check@example.test "$@" >/dev/null 2>&1; }
  # sentetik değerler parçalı: bu betik de commit'lenirken kapının secret taramasından geçer
  k="AK""IA$(printf 'Q%.0s' 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16)"
  gq init -q "$tmp/main" && git -C "$tmp/main" config user.email "$e" && git -C "$tmp/main" config user.name cg-check \
    && printf 'a\n' > "$tmp/main/a.txt" && gq -C "$tmp/main" add a.txt && gq -C "$tmp/main" commit -qm init \
    && gq -C "$tmp/main" worktree add -q "$tmp/wt" \
    && printf 'zararsız\n' > "$tmp/main/b.txt" && gq -C "$tmp/main" add b.txt \
    && printf "const k = '%s';\n" "$k" > "$tmp/wt/s.txt" && gq -C "$tmp/wt" add s.txt \
    || { echo "  HATA geçici repo/worktree kurulamadı"; bad=$((bad+1)); }
  gate "git -C \"$w/main\" commit -m \"chore(x): y\""                 0                               # kontrol: temiz ana index geçer
  gate "git -C \"$w/wt\" commit -m \"chore(x): y\""                   2 "Olası AWS access key"        # BG-43: worktree'nin kendi index'i
  { printf "const k = '%s';\n" "$k"; printf -- '-----BEGIN RSA PRIVATE %s-----\n' KEY; printf 'db_password = "%s%s"\n' Kx9m Q2vL7pRt; } > "$tmp/main/probe.txt"
  gq -C "$tmp/main" add probe.txt
  gate "git -C \"$w/main\" commit -m \"chore(x): y\""                 2 "Olası"
  n=$(printf '%s\n' "$err" | grep -c '^ - Olası')
  if [ "$n" = 3 ]; then echo "  ok  öz-test 3/3 (AWS anahtarı · özel anahtar başlığı · küçük harfli 12 kr parola)"; ok=$((ok+1))
  else echo "  HATA öz-test $n/3:"; printf '%s\n' "$err" | sed 's/^/      /'; bad=$((bad+1)); fi
  case "$tmp" in "${TMPDIR:-/tmp}"/cg-check.??????) rm -rf "$tmp" ;; esac
fi
echo; echo "Sonuç: $ok ok · $bad sorun"; [ $bad -eq 0 ]
