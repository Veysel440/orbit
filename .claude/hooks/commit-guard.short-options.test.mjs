// node --test .claude/hooks/commit-guard.short-options.test.mjs — kısa seçenek harf duyarlılığı (K1 S2).
// Danışman paketinin commit-guard'ı Windows akışlarımızı engelledi: kısa seçenek kurallarında `i` bayrağı (`-c` deseni
// `-C "<yol>"`u, tsx `-p` deseni `-P`'yi yakalıyordu). "İzinli komşu" satırları yanlış pozitifin kalktığını, "hâlâ engelli"
// satırları gevşeme olmadığını, sözleşme testi TÜM kurallarda kısa seçeneğin harf duyarlı kalmasını kilitler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { evaluate } from "./commit-guard.mjs";

const RAW_CFG = JSON.parse(readFileSync(CONFIG_URL, "utf8"));
const cfg = compileConfig(RAW_CFG);
const ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";
const OK_IDENT = "Veysel Tülü <veysel.tulu20@gmail.com> 1700000000 +0300";
const OK_DIFF = "+const a = 1;\n";
// `-C "C:/x/wt"` hook'ta resolve(root, toNativePath(yol)) ile çözülür → win32'de `C:\x\wt`.
const WT = "C:/x/wt";
const WT_DIR = resolve(ROOT, WT);

function fakeIo(over = {}) {
  const canned = {
    "var GIT_AUTHOR_IDENT": OK_IDENT,
    "var GIT_COMMITTER_IDENT": OK_IDENT,
    "diff --cached --name-only -z": "apps/api/src/x.ts\0",
    "diff --cached -U0 --no-color --no-ext-diff --no-textconv": OK_DIFF,
    "rev-parse --show-toplevel": ROOT,
    ...(over.git ?? {}),
  };
  return {
    calls: [],
    git(args, cwd) {
      const key = args.join(" ");
      this.calls.push({ key, cwd });
      const perDir = over.byDir?.[cwd];
      if (perDir && key in perDir) return perDir[key];
      if (key in canned) return canned[key];
      if (args[0] === "add" && args[1] === "--dry-run")
        return args
          .slice(2)
          .filter((a) => !a.startsWith("-"))
          .map((a) => `add '${a}'`)
          .join("\n");
      return null; // config --get alias.x → alias yok
    },
    readFile: (abs) => over.files?.[abs] ?? null,
    exists: () => true,
  };
}

const runWith = (command, io) => evaluate({ tool_name: "Bash", tool_input: { command } }, cfg, io, ROOT);
const run = (command, over) => runWith(command, fakeIo(over));
const has = (problems, re) => problems.some((p) => re.test(p));
const assertBlocked = (problems, re, msg) =>
  assert.ok(has(problems, re), `${msg ?? re} — bulunan: ${JSON.stringify(problems)}`);
const assertClean = (problems, msg) => assert.deepEqual(problems, [], msg);

// Worktree dizininin kendi git yanıtları (hedef index'in o dizinden okunduğunu ayırt etmek için ayrı değerler).
const WT_GIT = {
  "var GIT_AUTHOR_IDENT": OK_IDENT,
  "var GIT_COMMITTER_IDENT": OK_IDENT,
  "diff --cached --name-only -z": "wt-only.ts\0",
  "diff --cached -U0 --no-color --no-ext-diff --no-textconv": "+export const wt = 1;\n",
  "rev-parse --show-toplevel": WT_DIR,
  "add --dry-run a.ts": "add 'a.ts'",
};

// ---------------------------------------------------------------------------
// 1. İzinli komşular — büyük/küçük harf (-C ≠ -c, -P ≠ -p, -b ≠ -B, -d ≠ -D) ve izinli -c anahtarları
// ---------------------------------------------------------------------------
for (const c of [
  `git -C "${WT}" status --short`,
  `git -C '${WT}' log -1 --oneline`,
  `git -C "${WT}" checkout -b feature/x`,
  `git -C "${WT}" branch -d merged`,
  `git -C "${WT}" config user.name`,
  `git -C ${WT} status`,
  "git checkout -b feature/x",
  "git branch -d merged",
  "git switch -c feature/y",
  'git switch -c "feature/y"',
  'git grep -c "needle"',
  "git log -c --oneline -3",
  "git diff -M --stat",
  "git ls-files -o --exclude-standard",
  "git commit -F - <<'EOF'\nfeat(x): y\n\ngövde satırı\nEOF",
  `git -c core.longpaths=true worktree remove --force "${WT}"`,
  "git -c color.ui=never log --oneline",
  "git -c Color.UI=never -c core.quotePath=false status",
  "tsx scripts/x.ts",
  "tsx -P tsconfig.json scripts/x.ts",
  "node scripts/x.mjs -p 3",
  "bash scripts/gate.sh -c",
])
  test(`izinli komşu engellenmez (kısa seçenek harfi ayırt edilir): ${c}`, () => {
    assertClean(run(c, { byDir: { [WT_DIR]: WT_GIT } }), c);
  });

test('izinli komşu: git -C "<win yolu>" add, dry-run\'ı hedef worktree dizininde koşar ve geçer', () => {
  // Arrange
  const io = fakeIo({ byDir: { [WT_DIR]: WT_GIT } });
  // Act
  const problems = runWith(`git -C "${WT}" add a.ts`, io);
  // Assert
  assertClean(problems);
  assert.deepEqual(
    io.calls.filter((c) => c.key.startsWith("add --dry-run")).map((c) => c.cwd),
    [WT_DIR],
  );
});

test('izinli komşu: git -C "<win yolu>" commit, kimlik + stage + diff\'i hedef worktree dizininden okur ve geçer', () => {
  // Arrange
  const io = fakeIo({ byDir: { [WT_DIR]: WT_GIT } });
  // Act
  const problems = runWith(`git -C "${WT}" commit -m "feat(x): y"`, io);
  // Assert
  assertClean(problems);
  const gateCalls = io.calls.filter((c) => /^(var |diff --cached)/.test(c.key));
  assert.ok(
    gateCalls.length === 4 && gateCalls.every((c) => c.cwd === WT_DIR),
    JSON.stringify(gateCalls),
  );
});

// ---------------------------------------------------------------------------
// 2. Hâlâ engelli — uyarlama gevşeme getirmez
// ---------------------------------------------------------------------------
const GIT_C = /git -c \S+ — izin listesi dışı/;
const INLINE = /tsx\/bun\/deno -e/;
for (const [c, re] of [
  ["git -c alias.ci='!git push' ci", GIT_C],
  ["git -c 'alias.p=!git push' p", GIT_C],
  ['git -c core.hooksPath=/dev/null commit -m "feat(x): y"', GIT_C],
  [`git -C "${WT}" -c alias.p='!git push' p`, GIT_C],
  ["git -c core.sshCommand=x fetch", GIT_C],
  ["git -c CORE.PAGER=x log", GIT_C],
  ["git -c color.ui=never -c alias.x=y status", GIT_C],
  ["git -c =x status", GIT_C],
  ["git checkout -B main", /git checkout -B\/--force/],
  ["git switch -C main", /git switch -C\/-f/],
  ["git branch -f main HEAD~1", /git branch -f\/-m\/-M/],
  ["git branch -M main", /git branch -f\/-m\/-M/],
  ["git branch -D merged", /git branch -D/],
  ['tsx -e "x"', INLINE],
  ['tsx --eval "x"', INLINE],
  ['tsx -p "1"', INLINE],
  ['bun -e "x"', INLINE],
  ['deno eval "x"', /deno eval/],
  // Komut ADI harf duyarsız kalmalı (Windows'ta `GIT`/`TSX` çalışır): `i`'yi düz kaldıran düzeltme bunları açar.
  ["GIT -c alias.p='!git push' p", GIT_C],
  ['TSX -e "x"', INLINE],
])
  test(`hâlâ engelli (gevşeme yok): ${c}`, () => {
    assertBlocked(run(c, { byDir: { [WT_DIR]: WT_GIT } }), re, c);
  });

// ---------------------------------------------------------------------------
// 3. Harf duyarlılığı sözleşmesi (kilit) — TÜM dangerousCommands
// ---------------------------------------------------------------------------
// Desen kaynağında kısa seçenek literali: `-c`, `-e|`, `-[a-zA-Z]*f`, `-O` … (uzun `--prune`, `-Recurse` gibi kelime
// parçaları hariç). `\s`/`\b`/`\t` kaçışları önce boşluğa çevrilir (`\s-c`'deki `s` harf sayılmasın).
const SHORT_OPT = /(?<![\w\\-])-(\[a-zA-Z\]\*)?(\[[a-zA-Z]+\]|[a-zA-Z])(?![a-zA-Z])/;
const hasShortOpt = (pattern) => SHORT_OPT.test(pattern.replace(/\\[sbt]/g, " "));
// `i` bayrağı bilinçli olan kısa seçenekli kurallar (etiket öneki → gerekçe). Yeni giriş review ister.
const CASE_INSENSITIVE_REVIEWED = {
  "powershell -Command": "PowerShell parametreleri harf duyarsız (-c ≡ -C)",
  "cmd /c": "cmd anahtarları harf duyarsız (/c ≡ /C)",
  // K1 öncesi kurallar: çakışan büyük harf ya git'te yok (fazla engel, yanlış geçiş yok) ya da aynı ölçüde yıkıcı
  "git checkout -- / . / -f": "checkout'ta -F yok → yalnızca fazla engel",
  "git clean": "-X (yalnızca ignore'lananları siler) da yıkıcı → engellenmeli",
  "docker compose down -v": "down'da -V yok → yalnızca fazla engel",
  "git config <anahtar> <değer>": "-l okuma istisnası; -L git'te yok → yazma sayılmaz, git hata verir",
};
const reviewed = (label) => Object.keys(CASE_INSENSITIVE_REVIEWED).some((k) => label.startsWith(k));

test("kısa seçenekli kurallar harf duyarlı (-c ≠ -C, -p ≠ -P); istisna yalnızca gözden geçirilmiş liste", () => {
  // Arrange
  const rules = (RAW_CFG.dangerousCommands ?? []).filter((d) => hasShortOpt(d.pattern));
  // Act
  const caseInsensitive = rules
    .filter((d) => (d.flags ?? "").includes("i") && !reviewed(d.label))
    .map((d) => d.label);
  // Assert
  assert.deepEqual(caseInsensitive, []);
});

test("sözleşme filtresi: kısa seçenekli kuralları seçer, uzun seçenek / komut adı kurallarını seçmez", () => {
  // Arrange — pozitif kontrol: filtre boş küme üretip sözleşmeyi sessizce geçirmesin
  const labels = (RAW_CFG.dangerousCommands ?? []).filter((d) => hasShortOpt(d.pattern)).map((d) => d.label);
  // Act
  const picked = (needle) => labels.some((l) => l.includes(needle));
  // Assert
  assert.deepEqual(
    {
      tsx: picked("tsx/bun/deno -e"),
      branchD: picked("git branch -D"),
      node: picked("node -e/-p (satır içi kod;"),
      sh: picked("sh -c (dolaylı"),
      unset: picked("--unset"),
      stash: picked("git stash (yalnızca list/show"),
      iex: picked("Invoke-Expression"),
      reflogPrune: picked("reflog expire"),
      removeItem: picked("Remove-Item -Recurse"),
    },
    {
      tsx: true,
      branchD: true,
      node: true,
      sh: true,
      unset: false,
      stash: false,
      iex: false,
      reflogPrune: false,
      removeItem: false,
    },
  );
});

// K1 arch Y5: Git Bash NTFS'te komut adını harf duyarsız bulur (`GIT`, `RM` çalışır). `i` bayraksız kuralın ÖZNE komut
// adı (desendeki ilk komut adı) küçük harf literal olamaz — karakter sınıfı ([Gg][Ii][Tt]) ya da `i` bayrağı.
const CMD_NAMES =
  "git|gh|node|npx|npm|pnpm|yarn|bash|sh|zsh|dash|python|perl|ruby|php|tsx|bun|deno|docker|cmd|pwsh|powershell|rm|env|xargs|find|eval|awk|sed|source";
const FIRST_NAME = new RegExp(`(?<![\\w\\]-])(${CMD_NAMES})(?![\\w\\]-])`);

test("Y5: `i` bayraksız kuralda özne komut adı küçük harf literal değil (büyük harfli ad da engellenir)", () => {
  // Arrange
  const literal = (RAW_CFG.dangerousCommands ?? [])
    .filter((d) => !(d.flags ?? "").includes("i"))
    // `\s`/`\b`/`\t` → boşluk; dosya uzantısı (`\.(sh|bash)`, `\.php`) komut adı değil → atılır
    .filter((d) => FIRST_NAME.test(d.pattern.replace(/\\[sbt]/g, " ").replace(/\\\.\(?[\w|]+\)?/g, " ")))
    .map((d) => d.label);
  // Assert
  assert.deepEqual(literal, []);
});

test("Y5 kontrol: büyük harfli komut adıyla eski kaçışlar engelli", () => {
  for (const [c, re] of [
    ["GIT branch -D x", /git branch -D/],
    ["Git checkout -B main", /git checkout -B/],
    ["GIT switch -C main", /git switch -C/],
    ["GIT branch -f main HEAD~1", /git branch -f/],
    ["RM -rf x", /rm -r/],
    ["FIND . -delete", /find -delete/],
    ["ENV -S 'x'", /env -S/],
  ])
    assertBlocked(run(c), re, c);
});

test("komut adı karakter sınıfıyla harf duyarsız: kısa seçenekli her kuralın büyük harfli adı da engellenir", () => {
  for (const [c, re] of [
    ["NODE -e x", /node -e/],
    ["Bash -c x", /sh -c/],
    ["PYTHON -c x", /python -c/],
    ["PERL -e x", /perl\/ruby -e/],
    ["GH api repos/x -f a=b", /gh yazma/],
    ["CMD /C dir", /cmd \/c/],
  ])
    assertBlocked(run(c), re, c);
});
