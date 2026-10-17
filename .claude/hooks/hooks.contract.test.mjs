// node --test .claude/hooks/hooks.contract.test.mjs — hook'lar arası sözleşmeler (K1 arch M1/M3/M4, sec L2).
//
// 1. Çıkış sözleşmesi (alt süreç): güvenlik kapıları iç hatada / bozuk girdide exit 2 (fail-closed), gözlem/UX hook'ları
//    exit 0 (fail-open). Tablo HOOKS.md "Hook'lar" tablosundaki fail-closed/open sütunuyla aynıdır.
// 2. Config sözleşmesi: okuma engeli (guard.config readDenied) yazma engelinin (commit-guard forbiddenPaths) alt kümesi;
//    okuma istisnası (readAllowed) yazma istisnasıyla (exemptPaths) aynı.
// 3. Kaynak taraması: hiçbir hook commit-guard.mjs'i import etmez (ortak kod _shell/_policy/_lib'de; kapı kütüphane değil).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { CONFIG_URL, compileConfig, isForbiddenPath } from "./_policy.mjs";
import { loadGuardConfig } from "./_lib.mjs";
import { headOf } from "./_indirect.mjs";
import { invocation } from "./_psql.mjs";
import { gitCommand, tokenize } from "./_shell.mjs";
import { bashTargets } from "./_targets.mjs";
import { pipelineHeads } from "./bash-nudge.mjs";
import { hookEnv } from "./_testenv.mjs";

const HOOKS_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO = fileURLToPath(new URL("../..", import.meta.url));

function runHookProc(file, stdin, fault) {
  const env = hookEnv({ CLAUDE_PROJECT_DIR: REPO });
  delete env.ORBIT_HOOK_TEST_FAULT;
  if (fault) env.ORBIT_HOOK_TEST_FAULT = fault;
  const r = spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], {
    input: stdin,
    encoding: "utf8",
    env,
    cwd: REPO,
    timeout: 20_000,
  });
  return r.status;
}

const pre = (tool_name, tool_input) =>
  JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd: REPO });

// [hook, açıklama, stdin, fault, beklenen çıkış]
const TABLE = [
  ["commit-guard.mjs", "JSON değil", "{bozuk", null, 2],
  ["file-guard.mjs", "Write + iç hata (throw)", pre("Write", { file_path: "x.txt", content: "" }), "throw", 2],
  ["file-guard.mjs", "Bash + iç hata (reject)", pre("Bash", { command: "echo x > y" }), "reject", 2],
  ["file-guard.mjs", "JSON değil", "{bozuk", null, 2],
  ["file-guard.mjs", "Read + iç hata (fail-open: okuma)", pre("Read", { file_path: "README.md" }), "throw", 0],
  ["db-guard.mjs", "psql + iç hata", pre("Bash", { command: "psql -d orbit_dev -c 'select 1'" }), "throw", 2],
  ["db-guard.mjs", "veritabanı dışı komut + iç hata", pre("Bash", { command: "ls" }), "throw", 0],
  ["bash-nudge.mjs", "iç hata", pre("Bash", { command: "cat README.md" }), "throw", 0],
  ["bash-nudge.mjs", "JSON değil", "{bozuk", null, 0],
  ["content-lint.mjs", "iç hata", pre("Write", { file_path: "a.ts", content: "" }), "reject", 0],
  ["session-start.mjs", "iç hata", JSON.stringify({ hook_event_name: "SessionStart" }), "throw", 0],
  ["stop-gate.mjs", "iç hata", JSON.stringify({ hook_event_name: "Stop" }), "throw", 0],
  ["stop-gate.mjs", "JSON değil", "{bozuk", null, 0],
];

for (const [file, label, stdin, fault, want] of TABLE)
  test(`çıkış sözleşmesi: ${file} — ${label} → exit ${want}`, () => {
    assert.equal(runHookProc(file, stdin, fault), want);
  });

test("çıkış sözleşmesi kapsamı: guard.config gates.hooks'taki her kapının tabloda fail-closed (exit 2) satırı var", () => {
  // Arrange — kapı listesi tek kaynak (K1 arch Y4); yeni kapı tabloya satır eklemeden geçemez
  const gates = loadGuardConfig().gates?.hooks ?? [];
  // Act
  const uncovered = gates.filter((h) => !TABLE.some(([file, , , , want]) => file === `${h}.mjs` && want === 2));
  // Assert
  assert.ok(gates.length >= 3, `gates.hooks: ${gates}`);
  assert.deepEqual(uncovered, []);
});

test("config sözleşmesi: okuma engeli ⊆ yazma engeli; okuma istisnası = yazma istisnası", () => {
  // Arrange
  const gc = loadGuardConfig();
  const cg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
  const readDenied = gc.readDenied.map((p) => new RegExp(p, "i"));
  const SAMPLES = [
    ".env", ".env.local", ".ENV.production", "a.pem", "x.key", "c.p12", "c.pfx", "k.jks", "k.p8", "k.ppk", "a.keystore",
    "s.tfstate", "v.tfvars", "id_rsa", "id_ed25519.pub", "x.secret", ".npmrc", ".pypirc", ".netrc", ".pgpass",
    ".git-credentials", ".htpasswd", "_netrc", "credentials.json", "service-account-prod.json", ".env.example",
  ];
  // Act
  const readOnlyDenied = SAMPLES.filter(
    (s) => readDenied.some((re) => re.test(s)) && !gc.readAllowed.some((p) => new RegExp(p, "i").test(s)) && !isForbiddenPath(s, cg),
  );
  const unexercised = gc.readDenied.filter((p) => !SAMPLES.some((s) => new RegExp(p, "i").test(s)));
  // Assert
  assert.deepEqual(readOnlyDenied, [], "okunamayan ama yazılabilen ad");
  assert.deepEqual(unexercised, [], "örnekle sınanmayan readDenied deseni (pozitif kontrol)");
  const cgRaw = JSON.parse(readFileSync(CONFIG_URL, "utf8"));
  assert.deepEqual(gc.readAllowed, cgRaw.exemptPaths);
});

test("korunan yollar settings permissions.ask'te: `Edit(/<yol>)` (K1.1 BL-243 — hook ask moda/oturum onayına bağlı)", () => {
  // Arrange — tek kaynak guard.config.json protectedAsk; dizin öneki → `/**`; `/` = settings kaynağına göre (proje kökü)
  const gc = loadGuardConfig();
  const settings = JSON.parse(readFileSync(new URL("../settings.json", import.meta.url), "utf8"));
  // asgari küme sabit (K1.1 sec K11-4): iki listeden BİRLİKTE çıkarılan yol da yakalanır; bu dosya korunan yolda
  const MIN = [
    ".claude/hooks/",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/.claude-check.sh",
    ".git/",
    ".mcp.json",
    "scripts/gate.sh",
    "scripts/verify/lib.sh",
  ];
  // Act — çift yönlü (K1.1 arch A1 / sec K11-4): settings'teki her `Edit(` ask kuralı protectedAsk ∪ gateLock.alwaysDeny'dan
  // türemeli (B: kilit betiği her zaman deny; ask ikinci katman)
  const repoPaths = [...(gc.protectedAsk ?? []), ...(gc.gateLock?.alwaysDeny ?? [])];
  const derived = repoPaths.map((p) => `Edit(/${p.endsWith("/") ? `${p}**` : p})`).sort();
  const editAsk = (settings.permissions?.ask ?? []).filter((r) => r.startsWith("Edit(")).sort();
  // Assert
  assert.deepEqual(MIN.filter((p) => !(gc.protectedAsk ?? []).includes(p)), [], "asgari korunan yol protectedAsk'ten çıkmış");
  assert.ok((gc.gateLock?.alwaysDeny ?? []).includes("scripts/gate-unlock.mjs"), "kilit betiği her zaman deny listesinde");
  assert.match(gc.gateLock?.marker ?? "", /^\{home\}\//, "işaret repo/Temp dışında, kullanıcı dizininde");
  assert.ok((gc.gateLock?.maxMinutes ?? 99) <= 15, "kilit en fazla 15 dk");
  assert.deepEqual(editAsk, derived, "permissions.ask Edit kuralları ↔ korunan yollar eşit değil (eksik ya da bayat kural)");
});

test("önek eşdeğerliği: beş tüketici aynı öneklerden aynı komuta ulaşır (K1 arch delta 5 MAJOR-E)", () => {
  // Arrange — tek kaynak `_shell.skipPrefix`; bir tüketici ayrışırsa o kapı komutu başka görür
  const PREFIXES = [
    ...["", "2>/dev/null ", ">/tmp/o A=1 ", "nice -n 5 ", "nice -n5 ", "coproc ", "stdbuf -oL ", "then ", "env -u X ", "! "],
    ...["&>> f ", ">| f ", "{fd}>f "], // K1 arch delta 6 MAJOR-L
  ];
  for (const p of PREFIXES) {
    // Act + Assert
    assert.equal(gitCommand(tokenize(`${p}git commit -m x`))?.sub, "commit", `gitCommand: ${p}`);
    assert.equal(headOf(`${p}git commit -m x`)?.word, "git", `headOf: ${p}`);
    assert.equal(invocation({ raw: `${p}psql -d x -c "SELECT 1"` }, [])?.kind, "psql", `invocation: ${p}`);
    assert.equal(pipelineHeads(`${p}cat x`)[0]?.word, "cat", `pipelineHeads: ${p}`);
    assert.ok(
      bashTargets(`${p}cp a b`).some((t) => t.path === "b" && t.mode === "write"),
      `bashTargets: ${p} → ${JSON.stringify(bashTargets(`${p}cp a b`))}`,
    );
  }
});

test("kaynak taraması: saf modüller (_shell, _psql, _indirect, _paths, _targets, _manifest) I/O, _lib ve kapı import etmez", () => {
  // Arrange — başlıklardaki "saf, karar vermez" sözleşmesi (K1 arch delta 3 #7, delta 4 MINOR-C: _lib = I/O iskeleti);
  // pozitif kontroller: _lib fs kullanır, file-guard _lib'i import eder
  const PURE = ["_shell.mjs", "_psql.mjs", "_indirect.mjs", "_paths.mjs", "_targets.mjs", "_manifest.mjs"];
  // K1 arch delta 5 MINOR-K: fs/promises, os, dinamik import, process.env/cwd/exit/argv da (process.platform yalnızca
  // varsayılan parametrede serbest — toNativePath)
  const FORBIDDEN =
    /from\s+["'](node:)?(child_process|fs|fs\/promises|net|os)["']|from\s+["']\.\/([\w.-]*-guard|_lib)\.mjs["']|\bimport\s*\(|\bprocess\.(env|cwd|exit|argv)\b/;
  // Act
  const offenders = PURE.filter((f) => FORBIDDEN.test(readFileSync(HOOKS_DIR + f, "utf8")));
  // Assert
  assert.ok(FORBIDDEN.test(readFileSync(HOOKS_DIR + "_lib.mjs", "utf8")), "pozitif kontrol: _lib.mjs node:fs import eder");
  assert.ok(FORBIDDEN.test(readFileSync(HOOKS_DIR + "file-guard.mjs", "utf8")), "pozitif kontrol: file-guard _lib import eder");
  assert.deepEqual(offenders, []);
});

test("kaynak taraması: hook'u alt süreçte koşan her test sahte ev kullanır (K1.1 D2-A2 — gerçek kilit işareti okunmaz)", () => {
  // Arrange — alt süreç = `spawnSync(process.execPath` / `execFileSync(process.execPath`; ortam `hookEnv(`'den gelmeli
  const tests = readdirSync(HOOKS_DIR).filter((f) => f.endsWith(".test.mjs"));
  const spawning = tests.filter((f) => /(spawnSync|execFileSync)\(\s*process\.execPath/.test(readFileSync(HOOKS_DIR + f, "utf8")));
  // Act — her `env:` ataması hookEnv(…) ile başlamalı; hookEnv'i hiç çağırmayan dosya da ihlal
  const offenders = spawning.filter((f) => {
    const src = readFileSync(HOOKS_DIR + f, "utf8");
    const envs = [...src.matchAll(/\benv\s*[:=]\s*([^,\n]+)/g)].map((m) => m[1].trim());
    return !src.includes("hookEnv(") || envs.some((e) => /^\{\s*\.\.\.process\.env/.test(e));
  });
  // Assert — pozitif kontrol: tarama alt süreç koşan testleri görüyor
  assert.ok(spawning.includes("file-guard.test.mjs") && spawning.includes("commit-guard.test.mjs"), spawning.join(","));
  assert.deepEqual(offenders, []);
});

test("kaynak taraması: hiçbir hook ve commit-guard dışı test commit-guard.mjs'i import etmez", () => {
  // Arrange — commit-guard kütüphane değil (K1 arch MAJOR-1, Y2); yalnızca kendi testleri onu içe aktarır
  const sources = readdirSync(HOOKS_DIR).filter((f) => f.endsWith(".mjs"));
  // Act
  const offenders = sources.filter(
    (f) =>
      !/^commit-guard(\.[\w-]+)?\.test\.mjs$|^commit-guard\.mjs$/.test(f) &&
      /from\s+["']\.\/commit-guard\.mjs["']/.test(readFileSync(HOOKS_DIR + f, "utf8")),
  );
  // Assert — pozitif kontrol: tarama gerçekten hook kaynaklarını görüyor
  assert.ok(sources.includes("file-guard.mjs") && sources.includes("_shell.mjs"), sources.join(","));
  assert.deepEqual(offenders, []);
});
