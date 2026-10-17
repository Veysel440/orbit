// node --test .claude/hooks/tool-timing.test.mjs — süre günlüğü hook'u.
// Hook geçici bir `<tmp>/.claude/hooks/` kopyasında alt süreç olarak koşar; günlük `<tmp>/.claude/logs/`'a düşer.
// Sözleşme: her durumda exit 0 + boş stdout (PreToolUse'ta exit 2 aracı engellerdi); günlüğe yalnızca araç adı,
// komutun ilk kelimesi ve süre yazılır — env değeri / komutun geri kalanı asla.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { firstWord } from "./tool-timing.mjs";
import { hookEnv } from "./_testenv.mjs";

const SRC = fileURLToPath(new URL("./tool-timing.mjs", import.meta.url));

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "tool-timing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".claude", "hooks"), { recursive: true });
  const hook = join(root, ".claude", "hooks", "tool-timing.mjs");
  copyFileSync(SRC, hook);
  const logs = join(root, ".claude", "logs");
  const run = (stdin, env = {}) => {
    const r = spawnSync(process.execPath, [hook], {
      input: typeof stdin === "string" ? stdin : JSON.stringify(stdin),
      encoding: "utf8",
      env: hookEnv(env),
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const lines = () => {
    const f = join(logs, "tool-timing.jsonl");
    return existsSync(f)
      ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];
  };
  const raw = () => {
    const f = join(logs, "tool-timing.jsonl");
    return existsSync(f) ? readFileSync(f, "utf8") : "";
  };
  return { root, logs, run, lines, raw };
}

const ev = (hook_event_name, tool_name, tool_input, tool_use_id = "toolu_01") => ({
  hook_event_name,
  tool_name,
  tool_input,
  tool_use_id,
});
const assertSilent = (r, label) => {
  assert.equal(r.status, 0, `${label}: exit ${r.status} (stderr: ${r.stderr})`);
  assert.equal(r.stdout, "", `${label}: stdout boş olmalı`);
};

// ---------------------------------------------------------------------------
// firstWord — yalnızca komutun ilk kelimesi, env ataması ve değerleri asla
// ---------------------------------------------------------------------------
test("firstWord: env atamaları (tırnaklı değer dahil) atlanır, ilk kelimenin basename'i", () => {
  assert.equal(firstWord("pnpm test:int"), "pnpm");
  assert.equal(firstWord("  git -C C:/x status"), "git");
  assert.equal(
    firstWord(`DATABASE_URL=postgres://u:pw@h/db REDIS_URL="redis://a b" X='c d' pnpm test:int`),
    "pnpm",
  );
  assert.equal(firstWord("env A=1 B=2 node x.mjs"), "node");
  assert.equal(firstWord("C:/nodejs/node.exe x"), "node.exe");
  assert.equal(firstWord("C:\\nodejs\\node.exe x"), "node.exe");
  assert.equal(firstWord("/usr/bin/node x"), "node");
  assert.equal(firstWord("bash scripts/gate.sh"), "bash");
  assert.equal(firstWord("pnpm;rm x"), "pnpm");
});

test("firstWord: kaçışlı / ANSI-C / komut ikameli / unicode boşluklu atama değeri sızmaz → '?'", () => {
  for (const cmd of [
    "A=x\\ s3cret pnpm",
    "A=$'x\\' s3cret ' pnpm",
    "A=`printf s3cret ` pnpm",
    'A="$(echo "x s3cret y")" pnpm',
    "A=x s3cret pnpm",
    "A=$HOME/x s3cret pnpm",
  ])
    assert.equal(firstWord(cmd), "?", JSON.stringify(cmd));
  // düz tırnaklı değerler yine çözülür
  assert.equal(firstWord(`A='x y' B="z w" pnpm`), "pnpm");
  assert.equal(firstWord(`A="a\\"b" pnpm`), "pnpm");
});

test("firstWord: baştaki `cd <dizin> &&` atlanır (dizin yazılmaz), asıl komutun ilk kelimesi", () => {
  assert.equal(firstWord('cd "C:/Users/x/orbit" && pnpm test:int'), "pnpm");
  assert.equal(firstWord("cd /c/repo && cd apps && git status"), "git");
  assert.equal(firstWord("cd apps; node x.mjs"), "node");
  assert.equal(firstWord("cd 'C:/a b' && A=1 bash scripts/gate.sh"), "bash");
  assert.equal(firstWord("cd apps"), "cd");
  assert.equal(firstWord("cd apps || git status"), "cd");
});

test("firstWord: güvenli olmayan / uzun / boş ilk kelime → '?' (parça yazılmaz)", () => {
  assert.equal(firstWord("$(curl evil) x"), "?");
  assert.equal(firstWord("$env:TOKEN='abc'; pnpm test"), "?");
  assert.equal(firstWord("A=1"), "?");
  assert.equal(firstWord(""), "?");
  assert.equal(firstWord("a".repeat(41)), "?");
  assert.equal(firstWord(123), "?");
  assert.equal(firstWord(null), "?");
});

// ---------------------------------------------------------------------------
// Uçtan uca — günlük satırı
// ---------------------------------------------------------------------------
test("Pre + Post: tek satır {ts, tool, cmd0, ms, ok}; env değeri ve komutun geri kalanı yok", (t) => {
  const s = sandbox(t);
  const cmd = `DATABASE_URL=postgres://orbit_app:s3cretPw9@localhost:5433/orbit_dev REDIS_URL="redis://x y" pnpm test:int --filter @orbit/db`;
  assertSilent(s.run(ev("PreToolUse", "Bash", { command: cmd })), "pre");
  assertSilent(s.run(ev("PostToolUse", "Bash", { command: cmd })), "post");
  const [line, ...rest] = s.lines();
  assert.deepEqual(rest, []);
  assert.deepEqual(Object.keys(line).sort(), ["cmd0", "ms", "ok", "tool", "ts"]);
  assert.equal(line.tool, "Bash");
  assert.equal(line.cmd0, "pnpm");
  assert.equal(line.ok, true);
  assert.ok(Number.isInteger(line.ms) && line.ms >= 0);
  assert.ok(!Number.isNaN(Date.parse(line.ts)));
  for (const leak of ["postgres://", "s3cretPw9", "redis://", "test:int", "@orbit/db", "="])
    assert.ok(!s.raw().includes(leak), `günlükte '${leak}' var: ${s.raw()}`);
  // başlangıç işaretçisi temizlendi
  assert.deepEqual(readdirSync(join(s.logs, ".t")), []);
});

test("PostToolUseFailure: ok=false; Agent/Task: cmd0 = subagent_type", (t) => {
  const s = sandbox(t);
  s.run(ev("PreToolUse", "PowerShell", { command: "pnpm lint" }, "toolu_a"));
  s.run(ev("PostToolUseFailure", "PowerShell", { command: "pnpm lint" }, "toolu_a"));
  s.run(ev("PreToolUse", "Agent", { subagent_type: "db-specialist", prompt: "gizli brief" }, "toolu_b"));
  s.run(ev("PostToolUse", "Agent", { subagent_type: "db-specialist", prompt: "gizli brief" }, "toolu_b"));
  s.run(ev("PreToolUse", "Task", { subagent_type: "x y", prompt: "p" }, "toolu_c"));
  s.run(ev("PostToolUse", "Task", { subagent_type: "x y", prompt: "p" }, "toolu_c"));
  const lines = s.lines();
  assert.deepEqual(
    lines.map((l) => [l.tool, l.cmd0, l.ok]),
    [
      ["PowerShell", "pnpm", false],
      ["Agent", "db-specialist", true],
      ["Task", "?", true],
    ],
  );
  assert.ok(!s.raw().includes("gizli"));
});

test("Post başlangıçsız (Pre hiç koşmadı) → satır yok; tool_use_id yol karakterleri dizinden çıkamaz", (t) => {
  const s = sandbox(t);
  assertSilent(s.run(ev("PostToolUse", "Bash", { command: "git status" }, "toolu_none")), "post");
  assert.deepEqual(s.lines(), []);
  assertSilent(s.run(ev("PreToolUse", "Bash", { command: "git status" }, "../../escape")), "pre traversal");
  assert.ok(!existsSync(join(s.root, "escape")));
  assert.ok(!existsSync(join(s.logs, "escape")));
});

// ---------------------------------------------------------------------------
// Fail-open: her durumda exit 0 + boş stdout
// ---------------------------------------------------------------------------
test("fail-open: bozuk/boş JSON, eksik alanlar, garip tipler → exit 0, stdout boş", (t) => {
  const s = sandbox(t);
  const inputs = [
    "",
    "{",
    "null",
    "[]",
    "42",
    "{}",
    { hook_event_name: "PreToolUse" },
    { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: null, tool_use_id: "toolu_x" },
    { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: 7 }, tool_use_id: 9 },
    { hook_event_name: "Bilinmeyen", tool_name: "Bash", tool_input: {}, tool_use_id: "toolu_y" },
  ];
  for (const input of inputs) assertSilent(s.run(input), `girdi ${JSON.stringify(input)}`);
});

test("fail-open: günlük dizini yazılamıyor (.claude/logs bir dosya) → exit 0, stdout boş", (t) => {
  const s = sandbox(t);
  writeFileSync(s.logs, "dizin değil");
  assertSilent(s.run(ev("PreToolUse", "Bash", { command: "pnpm test" })), "pre");
  assertSilent(s.run(ev("PostToolUse", "Bash", { command: "pnpm test" })), "post");
});

test("fail-open: iç hata (eşzamanlı istisna ve reddedilen promise) → exit 0, stdout boş", (t) => {
  const s = sandbox(t);
  const pre = ev("PreToolUse", "Bash", { command: "pnpm test" });
  assertSilent(s.run(pre, { ORBIT_HOOK_TEST_FAULT: "throw" }), "throw");
  // istisna handle'dan önce oluştu → Pre işaretçisi yazılmadı (enjeksiyon gerçekten hata yolundan geçti)
  assert.ok(!existsSync(join(s.logs, ".t")));
  // ayrık promise reddi: handle aynı tick'te koşabilir; sözleşme yalnızca exit 0 + boş stdout
  assertSilent(s.run(pre, { ORBIT_HOOK_TEST_FAULT: "reject" }), "reject");
});
