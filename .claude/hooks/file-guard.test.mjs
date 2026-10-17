// node --test .claude/hooks/file-guard.test.mjs — dosya kapısı (saf: bağlam sahte; sözleşme: alt süreç).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { GUARD_CONFIG_URL, gateLockPath } from "./_lib.mjs";
import { hookEnv } from "./_testenv.mjs";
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
      // K1.1: eski `ask` sözleşmesi = kapı kilidi AÇIK; kilitli davranış ayrı blokta (`lock: false`)
      lockState: { open: over.lock ?? true },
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

// ---------------------------------------------------------------------------
// K1.1 BL-243 — kapı kilidi: hook `ask` auto modda soru çıkarmıyor → kilit kapalıyken korunan yollar DENY
// ---------------------------------------------------------------------------
const MARKER = `${HOME}/.orbit-gate/unlock`.replace(/\\/g, "/");
const PROTECTED_WRITES = [
  ["Write", { file_path: ".claude/hooks/x.tmp", content: "x" }],
  ["Edit", { file_path: ".claude/settings.json", old_string: "a", new_string: "b" }],
  ["MultiEdit", { file_path: ".claude/hooks/file-guard.mjs", edits: [{ old_string: "a", new_string: "b" }] }],
  ["NotebookEdit", { notebook_path: ".claude/hooks/x.ipynb", new_source: "x" }],
  ["Write", { file_path: ".claude/.claude-check.sh", content: "x" }],
  ["Write", { file_path: ".mcp.json", content: "{}" }],
  ["Write", { file_path: "scripts/gate.sh", content: "x" }],
  ["Write", { file_path: "scripts/verify/lib.sh", content: "x" }],
  ["Write", { file_path: ".git/config", content: "x" }],
  ["Write", { file_path: ".CLAUDE/HOOKS/x.tmp", content: "x" }],
];
const PROTECTED_SHELL = [
  ["Bash", "cp README.md .claude/hooks/x3.tmp"],
  ["Bash", "touch scripts/verify/lib.sh"],
  ["Bash", "echo x > .mcp.json"],
  ["Bash", "printf x | tee .claude/settings.json"],
  ["Bash", "mv .claude /tmp/x"],
  ["Bash", "cp x .claude/h*/commit-guard.mjs"],
  ["Bash", "echo x > $X/settings.json"],
  ["Bash", "cd .claude && echo x > hooks/y"],
  ["Bash", "git apply x.patch"],
  ["PowerShell", "Set-Content .claude/hooks/x -Value 1"],
];
const shellInput = (tool, command) => [tool, { command }];

test("K1.1 kilit KAPALI: korunan yollara her araç ve kabuk biçimiyle yazma → deny (gerekçe kilidi açma komutunu söyler)", () => {
  for (const [tool, input] of [...PROTECTED_WRITES, ...PROTECTED_SHELL.map(([t, c]) => shellInput(t, c))])
    assertDeny(decide(tool, input, { lock: false }), /kilit kapalı/, `${tool} ${JSON.stringify(input)}`);
});

test("K1.1 kilit AÇIK: yalnızca protectedAsk yolları ask'e döner; işaret dizini ve gate-unlock.mjs her zaman deny", () => {
  for (const [tool, input] of [...PROTECTED_WRITES.slice(0, 3), shellInput("Bash", "touch scripts/verify/lib.sh")])
    assertAsk(decide(tool, input, { lock: true }), `açık ${tool} ${JSON.stringify(input)}`);
  for (const lock of [false, true]) {
    for (const [tool, input] of [
      ["Write", { file_path: "scripts/gate-unlock.mjs", content: "x" }],
      ["Edit", { file_path: "scripts/gate-unlock.mjs", old_string: "isTTY", new_string: "true" }],
      ["Write", { file_path: MARKER, content: '{"expires":"2099-01-01T00:00:00Z"}' }],
      ...[
        "cp x scripts/gate-unlock.mjs",
        `mkdir -p ${HOME}/.orbit-gate`,
        `touch ${MARKER}`,
        `echo '{"expires":"2099"}' > ${MARKER}`,
        `cp x ${MARKER}`,
        `ln -s /tmp/x ${MARKER}`,
        "node scripts/gate-unlock.mjs 15",
        "node -p 1; node scripts/gate-unlock.mjs",
      ].map((c) => shellInput("Bash", c)),
      shellInput("PowerShell", `New-Item -ItemType File -Path ${MARKER}`),
      ["Write", { file_path: "scripts/helper.mjs", content: "writeFileSync(join(homedir(), '.orbit-gate', 'unlock'), x)" }],
    ])
      assertDeny(decide(tool, input, { lock }), /kapı kilidi|gate-unlock|orbit-gate/, `kilit ${lock} ${tool} ${JSON.stringify(input)}`);
  }
});

test("K1.1 komşular: kilit kapalıyken commit akışı (worktree Temp, git -C add/commit, gate.sh) ve sıradan yazma geçer", () => {
  for (const [tool, input] of [
    ["Write", { file_path: "apps/api/src/x.ts", content: "export const x = 1;" }],
    ["Write", { file_path: "docs/audits/2026-09/k1-1.md", content: "scripts/gate-unlock.mjs ve .orbit-gate belgesi" }],
    ["Read", { file_path: ".claude/hooks/file-guard.mjs" }],
    ...[
      `git -C "${TMP}/orbit-wt" add --pathspec-from-file="${TMP}/orbit-wt-c1.txt"`,
      `git -C "${TMP}/orbit-wt" commit -F - <<'EOF'\nfix(claude): gate-unlock ve .orbit-gate kilidi\nEOF`,
      `node scripts/copy.mjs families.json copy 1 . "${TMP}/orbit-wt" "${TMP}/p.txt"`,
      `cd "${TMP}/orbit-wt" && bash scripts/gate.sh`,
      "bash scripts/gate.sh",
      "git merge --ff-only k1-1",
      "git status --short",
    ].map((c) => shellInput("Bash", c)),
  ])
    assertAllow(decide(tool, input, { lock: false }), `${tool} ${JSON.stringify(input)}`);
});

// K1.1 delta 3 — D2-S1: literal `cd`/`pushd`/`Set-Location` hedefi çözülür (korunan dizine girip yalın adla yazma kazası)
const CD_PROTECTED = [
  ["Bash", "cd .claude/hooks && echo x > file-guard.mjs"],
  ["Bash", "cd .git && echo x > config"],
  ["Bash", "pushd .claude/hooks && echo x > file-guard.mjs"],
  ["Bash", "cd scripts; cd verify; touch lib.sh"],
  ["Bash", 'cd "apps/api" && cd ../.. && echo x > .mcp.json'],
  // alt kabuk: dizin geri döner ama çözüm içeride kalır → kuyruk korunan yolu açıkça anıyorsa yine kilide bağlı
  ["Bash", "(cd apps/web && true); echo x > .claude/hooks/y"],
  ["PowerShell", "Set-Location .claude/hooks; Set-Content file-guard.mjs -Value 1"],
  ["PowerShell", "Push-Location .claude; Set-Content hooks/x -Value 1"],
];

test("K1.1 D2-S1 kilit KAPALI: literal cd/pushd/Set-Location sonrası korunan dizinde yalın adla yazma → deny", () => {
  for (const [tool, command] of CD_PROTECTED)
    assertDeny(decide(tool, { command }, { lock: false }), /kilit kapalı/, `${tool}: ${command}`);
});

test("K1.1 S13: cd sonrası eski kural TABAN — göreli hedef en az eskisi kadar katı (D2-A4 yanlış pozitifi geri döndü, K2)", () => {
  // S13: "yapı gereği delta 3 öncesinden gevşek olamaz" — kuyruk benzerliği (`/hooks/`, `settings.json`) ve onay geri gelir
  assertDeny(decide("Bash", { command: "cd apps/web && echo x > src/hooks/a.ts" }, { lock: false }), /kilit kapalı/, "src/hooks");
  assertDeny(decide("Bash", { command: "cd apps/web && echo x > settings.json" }, { lock: false }), /kilit kapalı/, "settings");
  for (const command of [`cd "${TMP}/orbit-wt" && echo x > notes.txt`, "cd apps/api && echo x > dist/out.txt"])
    assertAsk(decide("Bash", { command }, { lock: false }), command);
  // mutlak hedef `cd`'den etkilenmez; commit akışı (`cd <wt> && bash scripts/gate.sh`) hedef üretmez
  for (const command of [`cd "${TMP}/orbit-wt" && echo x > "${TMP}/orbit-wt/notes.txt"`, `cd "${TMP}/orbit-wt" && bash scripts/gate.sh`])
    assertAllow(decide("Bash", { command }, { lock: false }), command);
  // değişkenli / `cd -` hedefi çözülemez → eski davranış (korunan yola benzeyen kuyruk kilide bağlı, diğerleri onay)
  assertDeny(decide("Bash", { command: "cd $X && echo x > hooks/y" }, { lock: false }), /kilit kapalı/, "cd $X");
  assertAsk(decide("Bash", { command: "cd - && echo x > notes.txt" }, { lock: false }), "cd -");
});

test("K1.1 D2-A1: kilit betiğinin üst klasörünü taşıma/silme kilit AÇIKKEN de deny", () => {
  for (const lock of [false, true])
    for (const [tool, command] of [
      ["Bash", "mv scripts /tmp/x"],
      ["Bash", "git mv scripts tools"],
      ["Bash", "rm -r scripts"],
      ["PowerShell", "Remove-Item scripts -Recurse"],
      ["PowerShell", "Move-Item scripts C:\\x"],
    ])
      assertDeny(decide(tool, { command }, { lock }), /kilit açıkken de/, `kilit ${lock} ${tool}: ${command}`);
  // üst klasöre kopyalama (silme değil) kilit açıkken onaya döner — yalnızca taşıma/silme her zaman engel
  assertAsk(decide("Bash", { command: "cp x scripts/" }, { lock: true }), "cp → scripts/");
});

test("K1.1 D2-A2: alt süreç kilit durumunu sahte evden okur — gerçek işarete dokunulmaz (pozitif kontrol: sahte açık işaret)", (t) => {
  const hook = fileURLToPath(new URL("./file-guard.mjs", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "orbit-fg-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const write = { tool_name: "Write", tool_input: { file_path: ".claude/settings.json", content: "{}" } };
  const run = () =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify(write),
      encoding: "utf8",
      env: hookEnv({ CLAUDE_PROJECT_DIR: tmpdir() }, home),
    });
  // 1: boş sahte ev → kapalı → deny
  const closed = run();
  assert.equal(closed.status, 2, closed.stderr);
  assert.match(closed.stderr, /kilit kapalı/);
  // 2: sahte evde geçerli işaret (oluşturma + 10 dk) → açık → ask; hook gerçekten sahte evi okuyor
  const marker = gateLockPath(gc, home);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ expires: new Date(Date.now() + 10 * 60_000).toISOString() }));
  const open = run();
  assert.equal(open.status, 0, open.stderr);
  assert.equal(JSON.parse(open.stdout).hookSpecificOutput.permissionDecision, "ask");
});

test("sözleşme: deny exit 2 + stderr, ask stdout JSON + exit 0, bozuk girdi fail-closed, Read'de iç hata fail-open", () => {
  const hook = fileURLToPath(new URL("./file-guard.mjs", import.meta.url));
  const run = (stdin, env = {}) =>
    spawnSync(process.execPath, [hook], {
      input: typeof stdin === "string" ? stdin : JSON.stringify(stdin),
      encoding: "utf8",
      env: hookEnv({ CLAUDE_PROJECT_DIR: tmpdir(), ...env }),
    });
  const d = run({ tool_name: "Write", tool_input: { file_path: ".env", content: "x" } });
  assert.equal(d.status, 2, d.stderr);
  assert.match(d.stderr, /\[file-guard\] ENGELLENDİ/);
  // K1.1: sahte ev (işaret yok) → kilit KAPALI → kapı dosyası deny; ask JSON'u kilitten bağımsız dalda (repo dışı)
  const g = run({ tool_name: "Write", tool_input: { file_path: ".claude/settings.json", content: "{}" } });
  assert.equal(g.status, 2, g.stderr);
  assert.match(g.stderr, /kilit kapalı/);
  const outside = process.platform === "win32" ? "C:\\Windows\\orbit-x.txt" : "/etc/orbit-x.txt";
  const a = run({ tool_name: "Write", tool_input: { file_path: outside, content: "x" } });
  assert.equal(a.status, 0, a.stderr);
  assert.equal(JSON.parse(a.stdout).hookSpecificOutput.permissionDecision, "ask");
  assert.equal(run("bozuk").status, 2);
  const r = run({ tool_name: "Read", tool_input: { file_path: "x" } }, { ORBIT_HOOK_TEST_FAULT: "throw" });
  assert.equal(r.status, 0, r.stderr);
  const w = run({ tool_name: "Write", tool_input: { file_path: "x", content: "" } }, { ORBIT_HOOK_TEST_FAULT: "throw" });
  assert.equal(w.status, 2, w.stderr);
});
