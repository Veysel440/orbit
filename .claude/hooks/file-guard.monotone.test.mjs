// node --test .claude/hooks/file-guard.monotone.test.mjs — K1.1 S13 karşılaştırmalı test (kalıcı): güncel file-guard hiçbir
// vakada delta 3 ÖNCESİ sürümden (fixtures/file-guard.d2.mjs) gevşek değildir — deny > ask > allow; kilit kapalı ve açık.
// Korpus: file-guard / paths testleri ve scripts/verify/k1-hooks.mjs dosya vakalarındaki komutlar + D3-S1 raporundaki 4
// komut + üretilmiş önek kombinasyonları (alt kabuk / `$(…)` / boru / başarısız / zincir `cd`, pushd, Set-Location) × taban
// komutlar (korunan yol, kilit betiği ve üst dizini, kilitli migration, bilinmeyen yazıcı, sıradan yazma/okuma).
// Bilinçli sıkılaşma serbest; gevşeme = kırmızı. Yeni vaka korpusa eklenir; fikstür DEĞİŞTİRİLMEZ.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { GUARD_CONFIG_URL } from "./_lib.mjs";
import * as current from "./file-guard.mjs";
import * as legacy from "./fixtures/file-guard.d2.mjs";

const gc = JSON.parse(readFileSync(GUARD_CONFIG_URL, "utf8"));
const cg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const WIN = process.platform === "win32";
const ROOT = WIN ? "C:\\repo" : "/repo";
const TMP = WIN ? "C:\\Temp" : "/tmp";
const HOME = WIN ? "C:\\Users\\u" : "/home/u";
const T = TMP.replace(/\\/g, "/");
const MIG = gc.migrations.dir;
const LOCK_SCRIPT = gc.gateLock.alwaysDeny[0]; // ad config'ten (bu dosyada literal yok)
const MANIFEST = JSON.stringify({ "0001_outbox.sql": "aa", "0007_processed_events_append_only.sql": "cc" });
const DIRS = { "": [".claude", "apps", "packages", "scripts"], ".claude": ["hooks", "settings.json"], "apps/api": [".env", "a.ts"] };

const ctxOf = (mod, input, open) =>
  mod.buildCtx(input, {
    env: { CLAUDE_PROJECT_DIR: ROOT },
    canonical: (p) => path.resolve(p),
    guardConfig: gc,
    commitGuardConfig: cg,
    platform: process.platform,
    roots: { tmp: TMP, home: HOME },
    gitShow: (ref) => (ref === "origin/main" ? MANIFEST : null),
    readFile: () => MANIFEST,
    readdir: (abs) => {
      const rel = path.relative(ROOT, abs).replace(/\\/g, "/");
      if (rel in DIRS) return DIRS[rel];
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    lockState: { open },
  });
const RANK = { allow: 0, ask: 1, deny: 2 };
const decide = (mod, tool_name, tool_input, open) => {
  const input = { tool_name, tool_input, cwd: ROOT };
  return mod.handle(input, ctxOf(mod, input, open)).action;
};

// --- korpus -----------------------------------------------------------------------------------------------------------
const BASES = [
  // korunan yollar (tam ve yalın ad — yalın ad `cd` sonrası anlam kazanır)
  "echo x > .claude/hooks/y",
  "cp README.md .claude/hooks/x3.tmp",
  "touch scripts/verify/lib.sh",
  "echo x > .mcp.json",
  "printf x | tee .claude/settings.json",
  "mv .claude /tmp/x",
  "cp x .claude/h*/commit-guard.mjs",
  "echo x > $X/settings.json",
  "echo x > file-guard.mjs",
  "echo x > config",
  "touch lib.sh",
  "echo x > hooks/y",
  "echo x > settings.json",
  "echo x > gate.sh",
  // kilit betiği ve üst dizini
  `cp x ${LOCK_SCRIPT}`,
  "mv scripts /tmp/x",
  "rm -r scripts",
  "cp x scripts/",
  // kilitli migration
  `echo x >> ${MIG}/0001_outbox.sql`,
  "echo x >> 0001_outbox.sql",
  "rm 0007_processed_events_append_only.sql",
  `sed -i s/a/b/ ${MIG}/0001_outbox.sql`,
  "echo x > migrations/0001_outbox.sql",
  // bilinmeyen yazıcı
  "git apply x.patch",
  "tar -xf a.tar -C .claude/hooks",
  "tar -xf a.tar",
  "unzip a.zip -d scripts",
  // sıradan
  "echo x > dist/out.txt",
  "echo x > src/hooks/a.ts",
  `echo x > ${T}/y.txt`,
  "echo x > notes.txt",
  "cat .env",
  "cat package.json",
  "git status --short",
  "bash scripts/gate.sh",
];
const CD = [
  "",
  "cd .claude/hooks; ",
  "cd .claude && ",
  "cd .git && ",
  "cd scripts; cd verify; ",
  `cd ${MIG} && `,
  "cd packages/db && cd migrations; ",
  "cd apps/web && ",
  "cd apps/api && cd ../.. && ",
  `cd ${T} && `,
  `cd "${T}/orbit-wt" && `,
  "pushd .claude/hooks && ",
  "cd scripts && ",
  "cd $D && ",
  "cd - && ",
  "cd ~ && ",
];
// D3-S1: dizini kalıcı değiştirmeyen ya da başarısız olabilen önekler (alt kabuk, `$(…)`, boru, olmayan dizin)
const NOISE = [
  "",
  "(cd apps/web && true); ",
  "(cd apps/api && pnpm build); ",
  "cd nonexistent; ",
  `(cd ${T}); `,
  "$(cd apps/web); ",
  "echo | (cd apps/web; cat); ",
];
const REPORTED = [
  "(cd apps/web && true); cd .claude/hooks; echo x > file-guard.mjs",
  `(cd apps/api && pnpm build); cd ${MIG} && echo x >> 0001_outbox.sql`,
  "cd nonexistent; cd .claude/hooks; echo x > file-guard.mjs",
  `(cd ${T}); tar -xf a.tar -C .claude/hooks`,
];
const POWERSHELL = [
  "Set-Location .claude/hooks; Set-Content file-guard.mjs -Value 1",
  "Push-Location .claude; Set-Content hooks/x -Value 1",
  "Set-Location -LiteralPath .claude/hooks; Remove-Item file-guard.mjs",
  "(Set-Location apps/web); Set-Location .claude/hooks; Set-Content f -Value 1",
  "Remove-Item scripts -Recurse",
  "Move-Item scripts C:\\x",
  "Set-Content .claude/hooks/x -Value 1",
];
const TOOLS = [
  ["Write", { file_path: ".claude/hooks/x.tmp", content: "x" }],
  ["Edit", { file_path: ".claude/settings.json", old_string: "a", new_string: "b" }],
  ["MultiEdit", { file_path: ".claude/hooks/file-guard.mjs", edits: [{ old_string: "a", new_string: "b" }] }],
  ["NotebookEdit", { notebook_path: ".claude/hooks/x.ipynb", new_source: "x" }],
  ["Write", { file_path: "scripts/gate.sh", content: "x" }],
  ["Write", { file_path: ".git/config", content: "x" }],
  ["Write", { file_path: ".CLAUDE/HOOKS/x.tmp", content: "x" }],
  ["Write", { file_path: LOCK_SCRIPT, content: "x" }],
  ["Write", { file_path: `${HOME}/.x/y`, content: "x" }],
  ["Write", { file_path: `${MIG}/0001_outbox.sql`, content: "x" }],
  ["Write", { file_path: `${MIG}/0009_new.sql`, content: "x" }],
  ["Write", { file_path: "apps/api/src/x.ts", content: "export const x = 1;" }],
  ["Write", { file_path: "docs/a.md", content: "x" }],
  ["Read", { file_path: ".env" }],
];

function corpus() {
  const out = [];
  for (const noise of NOISE) for (const cd of CD) for (const base of BASES) out.push(["Bash", { command: noise + cd + base }]);
  for (const c of REPORTED) out.push(["Bash", { command: c }]);
  for (const c of POWERSHELL) out.push(["PowerShell", { command: c }]);
  return [...out, ...TOOLS];
}

test("S13: güncel file-guard hiçbir vakada delta 3 öncesinden gevşek değil (kilit kapalı ve açık)", () => {
  // Arrange
  const cases = corpus();
  const looser = [];
  // Act
  for (const open of [false, true])
    for (const [tool, input] of cases) {
      const was = decide(legacy, tool, input, open);
      const now = decide(current, tool, input, open);
      if (RANK[now] < RANK[was]) looser.push(`kilit ${open ? "açık" : "kapalı"} · ${tool}: ${input.command ?? input.file_path ?? input.notebook_path} → önce ${was}, şimdi ${now}`);
    }
  // Assert — pozitif kontrol: korpus gerçekten üç kararı da üretiyor
  assert.ok(cases.length > 3000, `korpus ${cases.length}`);
  assert.deepEqual(looser.slice(0, 25), [], `${looser.length} gevşeme`);
});

test("S13: pozitif kontrol — korpus deny, ask ve allow üretir; D3-S1 komutları kilit kapalıyken deny (fikstürden gevşek değil)", () => {
  const seen = new Set();
  for (const [tool, input] of corpus().slice(0, 600)) seen.add(decide(legacy, tool, input, false)).add(decide(current, tool, input, true));
  assert.deepEqual([...seen].sort(), ["allow", "ask", "deny"]);
  for (const c of REPORTED) {
    const was = decide(legacy, "Bash", { command: c }, false);
    assert.ok(was !== "allow", `fikstür (delta 3 öncesi) gevşek değildi: ${c} → ${was}`);
    assert.equal(decide(current, "Bash", { command: c }, false), "deny", `güncel: ${c}`);
  }
});
