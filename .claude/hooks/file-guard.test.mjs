// node --test .claude/hooks/file-guard.test.mjs — dosya kapısı (saf: bağlam sahte; sözleşme: alt süreç).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { GUARD_CONFIG_URL } from "./_lib.mjs";
import { bashTargets, scriptedFiles } from "./_targets.mjs";
import { applyEdits, manifestPairs } from "./_manifest.mjs";
import { buildCtx, handle } from "./file-guard.mjs";

const gc = JSON.parse(readFileSync(GUARD_CONFIG_URL, "utf8"));
const cg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";
const TMP = process.platform === "win32" ? "C:\\Temp" : "/tmp";
const HOME = process.platform === "win32" ? "C:\\Users\\u" : "/home/u";
const MIG = gc.migrations.dir;
const MANIFEST_PUSHED = JSON.stringify({
  "0001_outbox.sql": "aa",
  "0006_sessions_by_revoked.sql": "bb",
  "0007_processed_events_append_only.sql": "cc",
});

function ctxFor(over = {}) {
  return buildCtx(
    { cwd: ROOT },
    {
      env: {},
      guardConfig: gc,
      commitGuardConfig: cg,
      roots: { tmp: TMP, home: HOME },
      gitShow: (ref) => (ref === "origin/main" ? (over.pushed ?? MANIFEST_PUSHED) : null),
      readFile: () => over.current ?? MANIFEST_PUSHED,
      ...over.deps,
    },
  );
}
const decide = (tool_name, tool_input, over) => handle({ tool_name, tool_input, cwd: ROOT }, ctxFor(over));
const assertDeny = (r, re, label) => {
  assert.equal(r.action, "deny", `${label}: ${JSON.stringify(r)}`);
  if (re) assert.ok(r.reasons.some((x) => re.test(x)), `${label}: ${JSON.stringify(r.reasons)}`);
};
const assertAsk = (r, label) => assert.equal(r.action, "ask", `${label}: ${JSON.stringify(r)}`);
const assertAllow = (r, label) => assert.equal(r.action, "allow", `${label}: ${JSON.stringify(r)}`);

test("kilitli migration: Edit/Write/kabuk ile düzenleme ve silme engellenir; numara kuralı", () => {
  const locked = `${MIG}/0007_processed_events_append_only.sql`;
  assertDeny(decide("Edit", { file_path: locked, old_string: "a", new_string: "b" }), /kilitli migration/, "Edit");
  assertDeny(decide("Write", { file_path: locked, content: "x" }), /kilitli migration/, "Write");
  for (const c of [
    `echo x >> ${locked}`,
    `sed -i 's/a/b/' ${locked}`,
    `rm ${locked}`,
    `git rm ${locked}`,
    `cp /tmp/x.sql ${locked}`,
    `mv ${locked} /tmp/y`,
    `rm ${MIG}/*.sql`,
  ])
    assertDeny(decide("Bash", { command: c }), null, c);
  assertDeny(decide("Write", { file_path: `${MIG}/0005_new.sql`, content: "x" }), /0008 ve üstü/, "eski numara");
  assertAllow(decide("Write", { file_path: `${MIG}/0008_fk_indexes.sql`, content: "x" }), "yeni migration");
  assertAllow(decide("Edit", { file_path: `${MIG}/0008_fk_indexes.sql`, old_string: "a", new_string: "b" }), "push'lanmamış");
});

test("checksums.json: yalnızca ekleme; kilitli kayıt değişemez/silinemez; kabukla yazılamaz", () => {
  const m = `${MIG}/checksums.json`;
  const added = JSON.stringify({ ...JSON.parse(MANIFEST_PUSHED), "0008_fk_indexes.sql": "dd" });
  assertAllow(decide("Write", { file_path: m, content: added }), "ekleme");
  const changed = JSON.stringify({ ...JSON.parse(MANIFEST_PUSHED), "0007_processed_events_append_only.sql": "zz" });
  assertDeny(decide("Write", { file_path: m, content: changed }), /kilitli migration kaydı/, "değişiklik");
  assertDeny(
    decide("Edit", { file_path: m, old_string: '"cc"', new_string: '"zz"' }),
    /kilitli migration kaydı/,
    "Edit ile değişiklik",
  );
  assertDeny(decide("Write", { file_path: m, content: "{bozuk" }), /geçerli JSON/, "bozuk JSON");
  assertDeny(decide("Bash", { command: `echo '{}' > ${m}` }), /yalnızca Edit\/Write/, "kabuk");
});

test("manifest okunamazsa migration dizinine yazma fail-closed; dizin dışı etkilenmez", () => {
  const blind = { deps: { gitShow: () => null, readFile: () => null } };
  assertDeny(decide("Write", { file_path: `${MIG}/0009_x.sql`, content: "x" }, blind), /fail-closed/, "kör");
  assertAllow(decide("Write", { file_path: "apps/api/src/x.ts", content: "x" }, blind), "ilgisiz");
});

test("sır dosyaları: yazma ve okuma engellenir (Read, Grep, kabuk), örnek dosyalar serbest", () => {
  assertDeny(decide("Write", { file_path: ".env", content: "A=1" }), /hassas/, "Write .env");
  assertDeny(decide("Write", { file_path: ".claude/settings.local.json", content: "{}" }), /hassas/, "kendi iznini yazma");
  assertDeny(decide("Read", { file_path: ".env" }), /sır dosyası/, "Read .env");
  assertDeny(decide("Read", { file_path: "apps/api/.env.local" }), /sır dosyası/, "Read .env.local");
  assertDeny(decide("Grep", { pattern: "X", path: ".env" }), /sır dosyası/, "Grep .env");
  for (const c of ["cat .env", "source .env", ". ./.env", "grep SECRET .env", "node x.mjs < .env", "cp .env /tmp/e"])
    assertDeny(decide("Bash", { command: c }), /sır dosyası/, c);
  assertAllow(decide("Read", { file_path: ".env.example" }), ".env.example");
  assertAllow(decide("Bash", { command: "grep -r '.env' docs" }), "desen dosya değil");
  assertAllow(decide("Bash", { command: "cp .env.example /tmp/e" }), "örnek kopyası");
});

test("kapı dosyaları kullanıcı onayı ister; skill/ajan belgeleri serbest", () => {
  assertAsk(decide("Edit", { file_path: ".claude/hooks/commit-guard.mjs", old_string: "a", new_string: "b" }), "hook");
  assertAsk(decide("Write", { file_path: ".claude/settings.json", content: "{}" }), "settings");
  assertAsk(decide("Bash", { command: "echo x >> .claude/hooks/commit-guard.config.json" }), "kabukla hook config");
  assertAllow(decide("Edit", { file_path: ".claude/skills/review/SKILL.md", old_string: "a", new_string: "b" }), "skill");
});

test("repo dışına yazma onay ister; tmp ve ~/.claude/projects serbest; değişkenli yol atlanır", () => {
  assertAsk(decide("Write", { file_path: join(HOME, ".bashrc"), content: "x" }), "home");
  assertAsk(decide("Bash", { command: "echo x >> ~/.bashrc" }), "~ genişletme");
  assertAllow(decide("Write", { file_path: join(TMP, "k1-wt", "a.ts"), content: "x" }), "tmp");
  assertAllow(decide("Write", { file_path: join(HOME, ".claude", "projects", "p", "memory", "m.md"), content: "x" }), "hafıza");
  assertAllow(decide("Bash", { command: 'echo x > "$W/out.json"' }), "değişkenli");
  assertAllow(decide("Bash", { command: "pnpm test > /dev/null 2>&1" }), "/dev/null");
  assertDeny(decide("Bash", { command: 'echo x > "$W/.env"' }), /hassas/, "değişkenli ama .env");
});

test("ilgisiz komutlar ve araçlar geçer", () => {
  for (const c of [
    "pnpm test:int",
    "git status -sb",
    "git log --oneline -5 | cat",
    "bash scripts/gate.sh",
    "docker ps",
    `git -C "C:/Users/x/AppData/Local/Temp/k1-wt" add apps/api/src/x.ts`,
  ])
    assertAllow(decide("Bash", { command: c }), c);
  assertAllow(decide("Read", { file_path: "apps/api/src/server.ts" }), "Read");
  assertAllow(decide("Grep", { pattern: "x" }), "Grep yolsuz");
  assertAllow(decide("Glob", { pattern: "**/*.ts" }), "Glob");
});

test("yardımcılar: manifestPairs biçimden bağımsız, applyEdits, scriptedFiles, bashTargets", () => {
  const re = new RegExp(gc.migrations.namePattern, "i");
  assert.deepEqual([...manifestPairs('{"0001_a.sql":"x"}', re).keys()], ["0001_a.sql"]);
  assert.deepEqual([...manifestPairs('{"files":{"0002_b.sql":{"sha256":"y"}}}', re).keys()], ["0002_b.sql"]);
  assert.deepEqual([...manifestPairs('[{"file":"migrations/0003_c.sql","sha256":"z"}]', re).keys()], ["0003_c.sql"]);
  assert.equal(manifestPairs("{x", re), null);
  assert.equal(applyEdits("a b a", [{ old_string: "a", new_string: "$&", replace_all: true }]), "$& b $&");
  assert.equal(applyEdits("a", [{ old_string: "q", new_string: "x" }]), null);
  assert.deepEqual(scriptedFiles(["-i", "s/a/b/", "f1", "f2"]), ["f1", "f2"]);
  assert.deepEqual(scriptedFiles(["-pi", "-e", "s/a/b/", "f1"]), ["f1"]);
  assert.deepEqual(
    bashTargets("cat a | tee b > c 2>&1; cp d e"),
    [
      { path: "a", mode: "read" },
      { path: "c", mode: "write" },
      { path: "b", mode: "write" },
      { path: "e", mode: "write" },
      { path: "d", mode: "read" },
      { path: "e/d", mode: "write" }, // hedef dizin olabilir → kaynağın adıyla da denetlenir (K1 M3)
    ],
  );
  assert.deepEqual(bashTargets("git commit -F - <<'EOF'\nrm -rf x > y\nEOF"), [], "heredoc gövdesi komut değil");
});

test("sözleşme: deny exit 2 + stderr, ask stdout JSON + exit 0, bozuk girdi fail-closed, Read'de iç hata fail-open", () => {
  const hook = fileURLToPath(new URL("./file-guard.mjs", import.meta.url));
  const run = (stdin, env = {}) =>
    spawnSync(process.execPath, [hook], {
      input: typeof stdin === "string" ? stdin : JSON.stringify(stdin),
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: tmpdir(), ...env },
    });
  const d = run({ tool_name: "Write", tool_input: { file_path: ".env", content: "x" } });
  assert.equal(d.status, 2, d.stderr);
  assert.match(d.stderr, /\[file-guard\] ENGELLENDİ/);
  const a = run({ tool_name: "Write", tool_input: { file_path: ".claude/settings.json", content: "{}" } });
  assert.equal(a.status, 0, a.stderr);
  assert.equal(JSON.parse(a.stdout).hookSpecificOutput.permissionDecision, "ask");
  assert.equal(run("bozuk").status, 2);
  const r = run({ tool_name: "Read", tool_input: { file_path: "x" } }, { ORBIT_HOOK_TEST_FAULT: "throw" });
  assert.equal(r.status, 0, r.stderr);
  const w = run({ tool_name: "Write", tool_input: { file_path: "x", content: "" } }, { ORBIT_HOOK_TEST_FAULT: "throw" });
  assert.equal(w.status, 2, w.stderr);
});
