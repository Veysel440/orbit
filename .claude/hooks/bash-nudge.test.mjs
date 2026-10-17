// node --test .claude/hooks/bash-nudge.test.mjs — okuma/arama/yazma için yerleşik araç yönlendirmesi.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { GUARD_CONFIG_URL } from "./_lib.mjs";
import { handle, pipelineHeads } from "./bash-nudge.mjs";

const gc = JSON.parse(readFileSync(GUARD_CONFIG_URL, "utf8"));
const run = (command, cfg = gc) => handle({ tool_name: "Bash", tool_input: { command } }, cfg);

test("boru hattı başındaki okuma/arama komutları doğru araca yönlendirilir", () => {
  const cases = [
    ["cat apps/api/src/server.ts", /Read/],
    ["head -50 docs/audits/2026-09/a7.md", /Read/],
    ["sed -n '470,500p' x.ts", /Read/],
    ["sed -i 's/a/b/' x.ts", /Edit/],
    ["grep -rn AUTH_SECRET apps", /Grep/],
    ["rg foo", /Grep/],
    ["find . -name '*.sql'", /Glob/],
    ["cd packages/db && grep -r x .", /Grep/],
    ["A=1 cat x", /Read/],
    ["cat > notes.md <<'EOF'\nmerhaba | dünya; find x\nEOF", /Write/],
    ["echo 'export const a = 1' > apps/api/src/a.ts", /Write\/Edit/],
    ["git status; cat x", /Read/],
  ];
  for (const [c, re] of cases) {
    const r = run(c);
    assert.equal(r.action, "deny", c);
    assert.ok(r.reasons.some((x) => re.test(x)), `${c}: ${JSON.stringify(r.reasons)}`);
  }
});

test("boru tüketicisi, heredoc gövdesi ve diğer komutlar serbest", () => {
  for (const c of [
    "git log --oneline | grep fix",
    "pnpm test 2>&1 | tail -30",
    "docker ps | grep orbit",
    "git commit -F - <<'EOF'\nfix(x): y\n\ngrep ve find artık yok; cat | sed\nEOF",
    "ls -la scripts",
    "wc -l x.ts",
    "echo hazır",
    "echo x > /tmp/log.txt",
    "bash scripts/gate.sh",
  ])
    assert.equal(run(c).action, "allow", c);
});

test("L6: yerleşik karşılığı olmayan kullanımlar serbest; komşuları hâlâ yönlendirilir", () => {
  for (const c of [
    "tail -f .claude/logs/tool-timing.jsonl",
    "tail -F -n 20 x.log",
    "tail --follow=name x.log",
    "awk 'BEGIN { print 2 ^ 10 }'",
    "head -c 16 /dev/urandom",
    "cat /dev/null",
  ])
    assert.equal(run(c).action, "allow", c);
  for (const c of [
    "tail -n 20 x.log",
    "awk '{ print $1 }' x.log",
    "awk 'BEGIN { x = 1 } { print }' x.log",
    "awk 'BEGIN { system(\"id\") }'",
    "awk 'BEGIN { \"id\" | getline x; print x }'",
    "cat /dev/null apps/api/.env.example",
    "tail -20 f",
    "timeout 5 cat x.log",
    "timeout -k 2 5 grep x f",
  ])
    assert.equal(run(c).action, "deny", c);
});

test("kapatılabilir; yalnızca Bash aracına uygulanır", () => {
  assert.equal(run("cat x", { ...gc, nudge: { enabled: false } }).action, "allow");
  assert.equal(handle({ tool_name: "PowerShell", tool_input: { command: "cat x" } }, gc).action, "allow");
});

test("pipelineHeads: tırnak içindeki ayırıcılar bölmez", () => {
  assert.deepEqual(
    pipelineHeads(`echo "a | grep b; c" && find . | xargs ls`).map((h) => h.word),
    ["echo", "find"],
  );
});
