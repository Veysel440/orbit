// node --test .claude/hooks/file-guard.paths.test.mjs — file-guard yol çözümü ve kabuk hedef çıkarımı.
//
// 1. Kanonik yol (K1 S4): Windows 8.3 kısa ad (C:\Users\VCTUS~1\…) ile uzun ad (C:\Users\VİCTUS\…) aynı dizin; gevşeme yok.
// 2. Komut dizini (K1 arch M2): kabuktaki göreli yol hook girdisi `cwd`'sine göre; `cd` sonrası göreli yazma çözülemez.
// 3. Hedef çıkarımı (K1 sec H1/M3): okuma komutunun dosya çıktısı (`--output`, `-o`), okuma kaynağı (`--no-index`,
//    `--contents`), kopya/taşıma dizin hedefi, ln/rsync, git checkout/restore yolları, PowerShell anahtar parametreleri,
//    hedefi bilinmeyen yazıcılar (git apply, patch, tar -x, unzip) ve Windows ad normalleştirmesi (K1 sec L4).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { loadGuardConfig, toPosix } from "./_lib.mjs";
import { winNormalize } from "./_paths.mjs";
import { buildCtx, handle } from "./file-guard.mjs";

const gc = loadGuardConfig();
const cg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const REPO = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const IS_WIN = process.platform === "win32";
const MANIFEST_PUSHED = JSON.stringify({ "0001_outbox.sql": "aa", "0007_processed_events_append_only.sql": "cc" });
const show = (r) => JSON.stringify(r);

// ---------------------------------------------------------------------------
// 1. Kanonik yol — gerçek repo ve gerçek tmp (manifest enjekte: git'e bağımlı değil)
// ---------------------------------------------------------------------------
const shortTmp = os.tmpdir();
const longTmp = fs.realpathSync.native(shortTmp);
const HAS_83 = shortTmp !== longTmp;
const SKIP_83 = "8.3 kısa ad yok";

const realCtx = (input, tmp) =>
  buildCtx(input, {
    roots: { tmp, home: os.homedir() },
    platform: process.platform,
    env: { CLAUDE_PROJECT_DIR: REPO },
    gitShow: (ref) => (ref === "origin/main" ? MANIFEST_PUSHED : null),
    lockState: { open: true }, // K1.1: kanonik yol sözleşmesi kilit açıkken (ask); kilitli davranış file-guard.test.mjs
  });
const decideReal = (tool_name, tool_input, tmp = shortTmp) => {
  const input = { tool_name, tool_input, cwd: REPO };
  return handle(input, realCtx(input, tmp));
};

test("S4 Vaka A: kök kısa adla (os.tmpdir) verilmişken uzun adlı tmp altındaki yeni dosyaya Write izinli", (t) => {
  if (!HAS_83) return t.skip(SKIP_83);
  const target = path.join(longTmp, "k1-adapt-xyz", "x.txt");
  const r = decideReal("Write", { file_path: target, content: "x" }, shortTmp);
  assert.equal(r.action, "allow", `${target}\n→ ${show(r)}`);
});

test("S4 Vaka B: kök kısa adla verilmişken kısa adlı tmp altındaki yeni dosyaya Write izinli", () => {
  const target = path.join(shortTmp, "k1-adapt-xyz", "x.txt");
  const r = decideReal("Write", { file_path: target, content: "x" }, shortTmp);
  assert.equal(r.action, "allow", `${target}\n→ ${show(r)}`);
});

test("S4 Vaka C: kök uzun adla verilmişken kısa adlı tmp altındaki yeni dosyaya Write izinli", (t) => {
  if (!HAS_83) return t.skip(SKIP_83);
  const target = path.join(shortTmp, "k1-adapt-xyz", "x.txt");
  const r = decideReal("Write", { file_path: target, content: "x" }, longTmp);
  assert.equal(r.action, "allow", `${target}\n→ ${show(r)}`);
});

test("S4 Bash: kısa/uzun adlı tmp altına kabuk yönlendirmesi izinli", () => {
  for (const base of HAS_83 ? [longTmp, shortTmp] : [shortTmp]) {
    const command = `printf x > "${toPosix(base)}/k1-adapt-xyz/y.txt"`;
    const r = decideReal("Bash", { command }, shortTmp);
    assert.equal(r.action, "allow", `${command}\n→ ${show(r)}`);
  }
});

test("S4 Vaka D: izinli kök dışındaki sistem yoluna Write onay ister (gevşeme yok)", () => {
  const target = IS_WIN ? "C:/Windows/Temp-k1-not-allowed/x.txt" : "/etc/k1-x";
  const r = decideReal("Write", { file_path: target, content: "x" });
  assert.equal(r.action, "ask", `${target}\n→ ${show(r)}`);
  assert.match(r.reason, /repo dışına yazma/);
});

test("S4 Vaka D: tmp'nin kardeş öneki (<tmp>-k1-sibling) kısa ve uzun adla onay ister (önek gevşemesi yok)", () => {
  for (const tmp of [shortTmp, longTmp])
    for (const base of [shortTmp, longTmp]) {
      const target = path.join(`${base}-k1-sibling`, "x.txt");
      const r = decideReal("Write", { file_path: target, content: "x" }, tmp);
      assert.equal(r.action, "ask", `kök=${tmp} hedef=${target}\n→ ${show(r)}`);
    }
});

test("S4 Vaka D: kapı dosyası onay ister, settings.local.json engellenir", () => {
  const ask = decideReal("Write", { file_path: ".claude/hooks/x.mjs", content: "x" });
  assert.equal(ask.action, "ask", show(ask));
  assert.match(ask.reason, /kapı\/ayar dosyası/);
  const deny = decideReal("Write", { file_path: ".claude/settings.local.json", content: "{}" });
  assert.equal(deny.action, "deny", show(deny));
  assert.ok(deny.reasons.some((x) => /hassas/.test(x)), show(deny));
});

// Repo kökü de 8.3 kısa adla yazılabilir: kısa kullanıcı öneki tmp çiftinden türetilir (ortak son ekler atılır).
function shortRepoRoot() {
  if (!HAS_83) return null;
  const s = shortTmp.split(path.sep);
  const l = longTmp.split(path.sep);
  while (s.length && l.length && s.at(-1).toLowerCase() === l.at(-1).toLowerCase()) {
    s.pop();
    l.pop();
  }
  const sp = s.join(path.sep);
  const lp = l.join(path.sep);
  if (!sp || !lp || !REPO.toLowerCase().startsWith(lp.toLowerCase() + path.sep)) return null;
  return sp + REPO.slice(lp.length);
}
const SHORT_REPO = shortRepoRoot();

test("S4 Vaka E: kısa adlı repo yolundan kapı dosyasına onay, kilitli migration'a ENGEL (ask değil)", (t) => {
  if (!SHORT_REPO) return t.skip("repo için 8.3 kısa ad türetilemedi");
  const hook = path.join(SHORT_REPO, ".claude", "hooks", "x.mjs");
  assert.equal(decideReal("Write", { file_path: hook, content: "x" }).action, "ask", hook);
  const mig = path.join(SHORT_REPO, ...gc.migrations.dir.split("/"), "0001_outbox.sql");
  const r = decideReal("Write", { file_path: mig, content: "x" });
  assert.equal(r.action, "deny", `${mig}\n→ ${show(r)}`);
});

// ---------------------------------------------------------------------------
// 2–3. Komut dizini ve hedef çıkarımı — sahte kök (saf)
// ---------------------------------------------------------------------------
const ROOT = IS_WIN ? "C:\\repo" : "/repo";
const TMP = IS_WIN ? "C:\\Temp" : "/tmp";
const T = toPosix(TMP);
const MIG = gc.migrations.dir;
const LOCKED = `${MIG}/0001_outbox.sql`;

// sahte dizin içerikleri (glob genişletme için; K1 sec N7/N8)
const DIRS = {
  "apps/api": [".env", ".env.example", "a.ts"],
  ".claude": ["hooks", "settings.json", "skills"],
  "": [".claude", "apps", "packages"],
};
const fakeReaddir = (abs) => {
  const rel = toPosix(path.relative(ROOT, abs));
  if (rel in DIRS) return DIRS[rel];
  throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
};
const fakeCtx = (input, platform = process.platform) =>
  buildCtx(input, {
    env: { CLAUDE_PROJECT_DIR: ROOT },
    guardConfig: gc,
    commitGuardConfig: cg,
    platform,
    roots: { tmp: TMP, home: IS_WIN ? "C:\\Users\\u" : "/home/u" },
    gitShow: (ref) => (ref === "origin/main" ? MANIFEST_PUSHED : null),
    readFile: () => MANIFEST_PUSHED,
    readdir: fakeReaddir,
    lockState: { open: true }, // K1.1: eski `ask` sözleşmesi = kapı kilidi açık (kilitli davranış file-guard.test.mjs)
  });
const decide = (tool_name, tool_input, { cwd = ROOT, platform } = {}) => {
  const input = { tool_name, tool_input, cwd };
  return handle(input, fakeCtx(input, platform));
};
const expect = (cases, tool = "Bash", opts) => {
  for (const [command, want, re] of cases) {
    const r = decide(tool, { command }, opts);
    assert.equal(r.action, want, `${tool}: ${command}\n→ ${show(r)}`);
    if (re) assert.match(r.action === "deny" ? r.reasons.join(" | ") : r.reason, re, command);
  }
};

test("komut dizini: göreli kabuk yolu hook girdisi cwd'sine göre çözülür (apps/api'den ../../ kilitli migration)", () => {
  const opts = { cwd: path.join(ROOT, "apps", "api") };
  expect(
    [
      [`rm ../../${LOCKED}`, "deny", /kilitli migration/],
      ["echo x > ../../.claude/settings.json", "ask", /kapı\/ayar/],
      ["echo x > dist/out.txt", "allow"],
      // proje kökünden çözülseydi repo dışı sayılırdı: komut dizini tabanı doğru
      ["echo x > ../web/x.txt", "allow"],
    ],
    "Bash",
    opts,
  );
});

test("komut dizini: `cd` sonrası göreli yazma — eski kural (ad + benzerlik + onay) ve literal cd çözümlerinin en katısı (K1.1 S13)", () => {
  expect([
    [`cd ${MIG} && rm 0001_outbox.sql`, "deny", /kilitli migration/],
    ["cd .claude && echo x > hooks/a.mjs", "ask", /kapı\/ayar dosyası değişiyor \(\.claude\/hooks\/a\.mjs\)|korunan yola benziyor/],
    ["cd apps/api && cat .env", "deny", /sır dosyası/],
    [`cd ${T} && echo x > ${T}/y.txt`, "allow"],
    [`cd ${T} && echo x > y.txt`, "ask", /cd. sonrası/],
    ["cd apps/api && cat package.json", "allow"],
    // çözümlerden biri repo dışı (cd yok), biri kapı dosyası (cd apps/api) — ikisi de onay (kilit açık bağlam)
    ["cd apps/api && echo x > ../../.claude/settings.json", "ask", /repo dışına|kapı\/ayar|korunan/],
    ["cd $D && echo x > hooks/a.mjs", "ask", /cd. sonrası/],
  ]);
});

test("H1: okuma komutunun dosya çıktısı ve okuma kaynağı çıkarılır", () => {
  expect([
    ["git diff --output=.claude/settings.json HEAD~1", "ask", /kapı\/ayar/],
    ["git log -p --output .claude/hooks/x.patch", "ask", /kapı\/ayar/],
    ["git format-patch -o .claude/hooks HEAD~1", "ask", /kapı\/ayar/],
    [`pnpm vitest run --outputFile=${LOCKED}`, "deny", /kilitli migration/],
    ["pnpm test -- --outputFile.junit=.claude/hooks/r.xml", "ask", /kapı\/ayar/],
    ["eslint -o .claude/settings.json .", "ask", /kapı\/ayar/],
    ["tsc --outDir .claude/hooks", "ask", /kapı\/ayar/],
    ["git diff --no-index .env /dev/null", "deny", /sır dosyası/],
    ["git blame --contents .env x.ts", "deny", /sır dosyası/],
    ["git blame --contents=apps/api/.env x.ts", "deny", /sır dosyası/],
  ]);
});

test("M3: kopya/taşıma dizin hedefi, ln, rsync, git checkout/restore yolları", () => {
  expect([
    [`cp -t ${MIG} ${T}/0001_outbox.sql`, "deny", /kilitli migration/],
    [`cp ${T}/0001_outbox.sql ${MIG}/`, "deny", /kilitli migration/],
    [`mv --target-directory=.claude/hooks ${T}/x.mjs`, "ask", /kapı\/ayar/],
    [`ln -s ${T}/x .claude/hooks/x.mjs`, "ask", /kapı\/ayar/],
    [`rsync ${T}/x.sql ${LOCKED}`, "deny", /kilitli migration/],
    [`git checkout HEAD~3 -- ${LOCKED}`, "deny", /kilitli migration/],
    [`git restore ${LOCKED}`, "deny", /kilitli migration/],
    [`git restore --source=HEAD~1 -- ${LOCKED}`, "deny", /kilitli migration/],
    ["echo x > .git/hooks/pre-commit", "ask", /kapı\/ayar/],
    ["echo {} > .mcp.json", "ask", /kapı\/ayar/],
    ["echo x >> scripts/gate.sh", "ask", /kapı\/ayar/],
  ]);
});

test("M3: hedefi bilinmeyen yazıcı onay ister; hedef izinli repo dışı dizinse ya da salt okumaysa geçer", () => {
  expect([
    ["git apply x.patch", "ask", /git apply/],
    ["git am 0001.patch", "ask", /git am/],
    ["patch -p1 < x.patch", "ask", /patch/],
    [`tar -xzf ${T}/a.tgz`, "ask", /tar -x/],
    ["unzip x.zip -d .claude", "ask", /unzip/],
    ["git apply --check x.patch", "allow"],
    ["git apply --stat x.patch", "allow"],
    ["patch --dry-run -p1 < x.patch", "allow"],
    [`tar -xzf ${T}/a.tgz -C ${T}/out`, "allow"],
    [`tar -czf ${T}/a.tgz apps`, "allow"],
    ["unzip -l x.zip", "allow"],
  ]);
});

test("M3: PowerShell anahtar parametresi (-Force/-Recurse) yolu yutmaz; Copy/Move kaynağı ve hedefi denetlenir", () => {
  expect(
    [
      [`Remove-Item -Force ${LOCKED}`, "deny", /kilitli migration/],
      ["Remove-Item -Recurse -Force -Path .claude/hooks", "ask", /kapı\/ayar/],
      [`Remove-Item -Path:${LOCKED}`, "deny", /kilitli migration/],
      [`Copy-Item .env ${T}/x`, "deny", /sır dosyası/],
      ["Move-Item -Path a.txt -Destination .claude/hooks/", "ask", /kapı\/ayar/],
      [`Move-Item ${LOCKED} ${T}/y`, "deny", /kilitli migration/],
      ["Set-Content -Path .claude/settings.json -Value x", "ask", /kapı\/ayar/],
      ["Set-Content -Encoding utf8 .claude/settings.json x", "ask", /kapı\/ayar/],
      [`Rename-Item -Path ${MIG}/0009_x.sql -NewName 0001_outbox.sql`, "deny", /kilitli migration/],
      ["Get-Content -Raw .env", "deny", /sır dosyası/],
      [`Remove-Item -Force ${T}/x`, "allow"],
      ["Get-Content README.md", "allow"],
    ],
    "PowerShell",
  );
});

test("L4: Windows ad normalleştirmesi — sondaki nokta/boşluk ve NTFS akışı aynı dosyaya iner", () => {
  assert.equal(winNormalize(".env."), ".env");
  assert.equal(winNormalize(".env  . "), ".env");
  assert.equal(winNormalize(".env::$DATA"), ".env");
  assert.equal(winNormalize("C:/r/.claude/hooks./x.mjs"), "C:/r/.claude/hooks/x.mjs");
  assert.equal(winNormalize("../a/./b"), "../a/./b");
  const win = { platform: "win32" };
  assert.equal(decide("Write", { file_path: ".env.", content: "x" }, win).action, "deny");
  assert.equal(decide("Write", { file_path: ".env ", content: "x" }, win).action, "deny");
  assert.equal(decide("Read", { file_path: ".env::$DATA" }, win).action, "deny");
  assert.equal(decide("Write", { file_path: ".claude/hooks./x.mjs", content: "x" }, win).action, "ask");
  assert.equal(decide("Write", { file_path: `${MIG}/0001_outbox.sql.`, content: "x" }, win).action, "deny");
});

test("N9: git hedefleri `-C` dizinine göre; `checkout <ref> <yol>` (`--` olmadan) yazma hedefi", () => {
  expect([
    ["git -C .claude/hooks checkout HEAD~1 -- commit-guard.mjs", "ask", /kapı\/ayar/],
    [`git -C ${MIG} checkout HEAD~1 -- 0001_outbox.sql`, "deny", /kilitli migration/],
    [`git checkout HEAD~1 ${LOCKED}`, "deny", /kilitli migration/],
    [`git checkout ${LOCKED}`, "deny", /kilitli migration/],
    ["git -C $W checkout x -- .env", "deny", /hassas/],
    ["git checkout -b feature/x", "allow"],
    ["git checkout main", "allow"],
  ]);
});

test("N10: PowerShell parametre öneki, yazıcı cmdlet'lerde tüm argümanlar, Tee-Object/-OutFile/Export-*/[IO.File]", () => {
  expect(
    [
      [`Remove-Item -Pat ${LOCKED}`, "deny", /kilitli migration/],
      ["Set-Content -Va x -Pa .claude/settings.json", "ask", /kapı\/ayar/],
      ["Set-Content -Value x .claude/settings.json", "ask", /kapı\/ayar/],
      ["Remove-Item -R -Fo .claude/hooks", "ask", /kapı\/ayar/],
      ["Copy-Item a.txt -Dest .claude/hooks/", "ask", /kapı\/ayar/],
      ["Get-Process | Tee-Object -FilePath .claude/settings.json", "ask", /kapı\/ayar/],
      ["Invoke-WebRequest https://x -OutFile .claude/hooks/x.mjs", "ask", /kapı\/ayar/],
      ["Get-Process | Export-Csv .claude/settings.json", "ask", /kapı\/ayar/],
      ["[IO.File]::WriteAllText('x', 'y')", "ask", /IO\.File/],
      ["[System.IO.File]::Delete('x')", "ask", /IO\.File/],
      [`Set-Content -Path ${T}/x.txt -Value hello`, "allow"],
      ["Get-Content -Tail 5 README.md", "allow"],
    ],
    "PowerShell",
  );
});

test("N15: ad kanonik yoldan — var olan dosyanın 8.3 kısa adı (`ENV~1`) uzun adla (`.env`) denetlenir", () => {
  // Arrange — sahte kanonikleştirici: realpathSync.native'in Windows'taki kısa ad → uzun ad çözümü
  const canonical = (p) => p.replace(/ENV~1$/i, ".env");
  const input = { tool_name: "Read", tool_input: { file_path: "apps/api/ENV~1" }, cwd: ROOT };
  const ctx = buildCtx(input, {
    env: { CLAUDE_PROJECT_DIR: ROOT },
    guardConfig: gc,
    commitGuardConfig: cg,
    roots: { tmp: TMP, home: IS_WIN ? "C:\\Users\\u" : "/home/u" },
    gitShow: () => MANIFEST_PUSHED,
    canonical,
  });
  // Act + Assert
  assert.equal(handle(input, ctx).action, "deny", "Read");
  const bashIn = { tool_name: "Bash", tool_input: { command: "cat apps/api/ENV~1" }, cwd: ROOT };
  assert.equal(handle(bashIn, ctx).action, "deny", "kabuk");
});

// K1 security delta — önceden var olan, kullanıcı kararıyla bu tura alınanlar
test("N6: bilinen değişkenli yol açılır ($PWD, $HOME, $CLAUDE_PROJECT_DIR, $env:USERPROFILE); bilinmeyen değişken korunan sonekte onay", () => {
  expect([
    ["echo x > $PWD/.claude/settings.json", "ask", /kapı\/ayar/],
    ["echo x > ${PWD}/.claude/hooks/x.mjs", "ask", /kapı\/ayar/],
    ['echo x > "$HOME/.claude/settings.json"', "ask", /repo dışına/],
    ["echo x > $CLAUDE_PROJECT_DIR/.claude/hooks/x.mjs", "ask", /kapı\/ayar/],
    ["echo x > $X/.claude/settings.json", "ask", /korunan yol/],
    ["echo x > //localhost/C$/repo/.claude/settings.json", "ask", /korunan yol/],
    [`echo x > $PWD/${LOCKED}`, "deny", /kilitli migration/],
    ["echo x > $X/out.txt", "allow"],
    ["echo x > $PWD/apps/api/x.txt", "allow"],
  ]);
  expect(
    [["Set-Content -Path $env:USERPROFILE\\.claude\\settings.json -Value x", "ask", /repo dışına/]],
    "PowerShell",
  );
});

test("N7: glob'lu okuma genişletilir — eşleşen sır dosyası engellenir (kabuk, PowerShell, Grep glob)", () => {
  expect([
    ["cat apps/api/.en?", "deny", /sır dosyası/],
    ["git diff --no-index /dev/null apps/api/.env*", "deny", /sır dosyası/],
    ["cat apps/api/*.ts", "allow"],
    ["cat apps/api/.env.exam*", "allow"],
    ["cat nope/.en?", "allow"],
  ]);
  expect([["gc apps/api/.en*", "deny", /sır dosyası/]], "PowerShell");
  assert.equal(decide("Grep", { pattern: "x", path: "apps/api", glob: ".env*" }).action, "deny", "Grep glob");
  assert.equal(decide("Grep", { pattern: "x", path: "apps/api", glob: "*.ts" }).action, "allow", "Grep glob ts");
});

test("N8: korunan yolun / migration dizininin ÜST dizinine yazma (taşıma, silme, kopyalama) onay ister; dizinin kendisi engelli", () => {
  expect([
    [`mv .claude ${T}/x`, "ask", /üst dizin/],
    [`mv packages/db ${T}/x`, "ask", /üst dizin/],
    [`mv ${MIG} ${T}/m`, "deny", /migration dizini/],
    ["cp -r x/. .claude/", "ask", /üst dizin|kapı\/ayar/],
    ["rm .claude/*", "ask", /kapı\/ayar/],
    ["mkdir -p .claude/skills/x", "allow"],
    ["mv apps/api/a.ts apps/api/b.ts", "allow"],
  ]);
  expect([["Rename-Item .claude x", "ask", /üst dizin/]], "PowerShell");
});

// K1 security delta 2
test("sec2 Y3: dizin kısmında glob ve brace — sır adı yine denetlenir (N7 gerilemesi)", () => {
  expect([
    ["cat apps/*/.env", "deny", /sır dosyası/],
    ["cat apps/api/{.env,a.ts}", "deny", /sır dosyası/],
    ["cat apps/*/package.json", "allow"],
  ]);
  assert.equal(decide("Grep", { pattern: "x", path: "apps/api", glob: "{.env,a.ts}" }).action, "deny", "Grep brace");
});

test("sec2 Y4: yazmada dizin glob'u açılır; açılamazsa kilitli migration adı engel, korunan yola eşleşen onay", () => {
  expect([
    [`cp ${T}/x packages/db/migr*/0001_outbox.sql`, "deny", /kilitli migration/],
    [`cp ${T}/x.mjs .claude/h*/commit-guard.mjs`, "ask", /kapı\/ayar|korunan yol/],
    [`cp ${T}/x apps/*/x.txt`, "allow"],
  ]);
});

test("sec2 Y9: değişkenli yolda korunan yolun son segmenti ya da `/`'suz bitişik kuyruk da onay ister", () => {
  expect([
    ["echo x > $X/settings.json", "ask", /korunan yol/],
    ["echo x > $X.claude/settings.json", "ask", /korunan yol/],
    ["echo x > $X/gate.sh", "ask", /korunan yol/],
    ["echo x > ${X}settings.json", "ask", /korunan yol/],
    ["echo x > $X/notes.txt", "allow"],
  ]);
});

test("sec2 Y10: New-Item -Path <dizin> -Name <ad> birleşik hedef", () => {
  expect(
    [
      ["New-Item -Path apps/api -Name .env -Force", "deny", /hassas/],
      ["New-Item -Path .claude -Name settings.json -ItemType File", "ask", /kapı\/ayar/],
      ["New-Item -Path apps/api -Name x.ts", "allow"],
    ],
    "PowerShell",
  );
});

test("sec4 N1/N2/N3: yorum, PS here-string ve then/do arkasındaki yazıcı hedefi çıkarılır", () => {
  expect([
    ["if true; then cp a apps/api/.env; fi", "deny", /hassas|sır/],
    ["# ADR'ye göre\ncp a apps/api/.env", "deny", /hassas|sır/],
  ]);
  expect(
    [
      ["$m = @'\nADR'ye\n'@\nCopy-Item a apps/api/.env", "deny", /hassas|sır/],
      ["# ADR'ye\nCopy-Item a apps/api/.env", "deny", /hassas|sır/],
    ],
    "PowerShell",
  );
});

test("sec6 S6-2/S6-3/S6-7: tırnaklı ikamedeki okuma, backtick sonrası `#`, `<&` öneki — sır okuması görünür", () => {
  expect([
    ['X="$(grep DATABASE_URL apps/api/.env)" pnpm test', "deny", /sır|hassas/],
    ['echo "$(cat apps/api/.env)"', "deny", /sır|hassas/],
    ["echo `date`#; cat apps/api/.env", "deny", /sır|hassas/],
    ["<& 0 cat apps/api/.env", "deny", /sır|hassas/],
    ["A+=1 cat apps/api/.env", "deny", /sır|hassas/],
  ]);
  expect([['echo "$(Get-Content apps/api/.env)"', "deny", /sır|hassas/]], "PowerShell");
});

test("sec7 S7-2: kaçışlı `\\>|` yönlendirme değil — arkasındaki okuma görünür", () => {
  expect([["echo \\>| cat apps/api/.env", "deny", /sır|hassas/]]);
});

test("arch6 L: `>|` (noclobber'ı ezen yönlendirme) yazma hedefi görünür", () => {
  expect([["echo x >| apps/api/.env", "deny", /hassas|sır/]]);
});

test("sec5 R5: `env -C <dizin>` arkasındaki göreli yazma hedefi çözülemez → onay", () => {
  expect([["env -C .claude tee hooks/commit-guard.mjs < x", "ask", /./]]);
});

test("arch5 F: PowerShell backtick kaçışı file-guard'da da soyulur (tek ön işleme girişi)", () => {
  expect([["Set-Con`tent -Path " + LOCKED + " -Value x", "deny", /kilitli migration/]], "PowerShell");
});

test("sec2 Y2: PowerShell komutuna bash heredoc / satır devamı uygulanmaz", () => {
  expect([["<#<<EOF#>\nSet-Content .claude/settings.json x\nEOF", "ask", /kapı\/ayar/]], "PowerShell");
  // sec3 F2: `\"` PowerShell'de kaçış değil — tırnak kapanır, arkadaki yazıcı denetlenir
  expect([['Write-Output "a\\"; Remove-Item .claude/settings.json', "ask", /kapı\/ayar/]], "PowerShell");
});

test("izinli komşular: salt okuma, Temp'e çıktı, normal argümanlar", () => {
  expect([
    ["git diff --stat HEAD~1", "allow"],
    ["git log --output-indicator-new=+ -p -1", "allow"],
    ["git restore --staged apps/api/src/x.ts", "allow"],
    ["git diff --no-index --stat apps/a.ts apps/b.ts", "allow"],
    ["pnpm test -- --reporter=verbose", "allow"],
    [`node scripts/x.mjs > ${T}/o.txt`, "allow"],
    [`pnpm vitest run --outputFile=${T}/r.json`, "allow"],
    [`cp apps/a.txt ${T}/b.txt`, "allow"],
    ["mkdir -p apps/api/tmp", "allow"],
  ]);
});
