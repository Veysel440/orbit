// node --test .claude/hooks/commit-guard.test.mjs — commit-guard saf fonksiyon testleri.
// Gerçek config dosyası kullanılır (regex'ler de test edilir); git/dosya I/O sahte.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandDir as resolveRoot } from "./_lib.mjs";
import { hookEnv } from "./_testenv.mjs";
import { CONFIG_URL, compileConfig, isForbiddenPath, scanAddedLines } from "./_policy.mjs";
import { gitCommand, splitSegments, stripHeredocs, tokenize } from "./_shell.mjs";
import { checkDangerous } from "./_indirect.mjs";
import { evaluate, lintMessage, parseCommitArgs } from "./commit-guard.mjs";

const cfg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";
const OK_IDENT = "Veysel Tülü <veysel.tulu20@gmail.com> 1700000000 +0300";
const OK_DIFF = "+const a = 1;\n+export const b = 'x';\n";
// Sentetik secret fixture'ları — parçalı, ki bu dosyanın kendisi kapının secret taramasından geçsin.
const AWS_KEY = "AKIA" + "IOSFODNN7EXAMPLE"; // AWS dokümantasyon örneği
const HEX32 = "a1b2c3d4" + "e5f6g7h8i9j0k1l2m3n4o5p6";
const GH_TOKEN = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789";
const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ" + ".SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"; // jwt.io örneği
const PW12 = "Kx9m" + "Q2vL7pRt"; // 12 karakter, rastgele görünen parola
const PW8 = "Ab3d" + "Ef7h";
const PW7 = "Ab3d" + "Ef7";
const ORBIT_TOK = "orbit_" + "tok_a1b2c3d4e5f6g7h8i9j0";

function fakeIo(over = {}) {
  const canned = {
    "var GIT_AUTHOR_IDENT": OK_IDENT,
    "var GIT_COMMITTER_IDENT": OK_IDENT,
    "diff --cached --name-only -z": "apps/api/src/x.ts\0",
    "diff --cached -U0 --no-color --no-ext-diff --no-textconv": OK_DIFF,
    "rev-parse --show-toplevel": ROOT,
    // K1 sec3 F4: `git checkout <ref>` ref doğrulaması (`main` bir dal)
    "rev-parse --verify -q main^{commit}": "abc1234\n",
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
      if (args[0] === "add" && args[1] === "--dry-run") {
        if (over.dryRun !== undefined) return over.dryRun;
        return args
          .slice(2)
          .filter((a) => !a.startsWith("-"))
          .map((a) => `add '${a}'`)
          .join("\n");
      }
      return null;
    },
    readFile(abs) {
      return over.files?.[abs] ?? null;
    },
    // K1.1 (b): kapı kilidi durumu + korunan yollar (sahte; gerçek işaret okunmaz). Verilmezse denetim yok (eski io)
    ...(over.gate ? { gate: () => over.gate } : {}),
  };
}

const run = (command, over) =>
  evaluate({ tool_input: { command } }, cfg, fakeIo(over), ROOT);
const has = (problems, re) => problems.some((p) => re.test(p));
const assertBlocked = (problems, re, msg) =>
  assert.ok(
    has(problems, re),
    `${msg ?? re} — bulunan: ${JSON.stringify(problems)}`,
  );
const assertClean = (problems) => assert.deepEqual(problems, []);

// ---------------------------------------------------------------------------
// Ayrıştırma
// ---------------------------------------------------------------------------
test("splitSegments: ayırıcılar ve tırnak bilinci", () => {
  const segs = splitSegments('a && b; c | d\ne "x; y" (f) $(g) `h`');
  assert.deepEqual(
    segs.map((s) => s.raw.trim()),
    ["a", "b", "c", "d", 'e "x; y"', "f", "g", "h"],
  );
  assert.equal(segs[4].code.trim(), 'e ""'); // tırnak içi boşaltıldı
});

test("splitSegments: tırnak içi komut ikamesi code'da kalır, 2>&1 bölünmez", () => {
  const segs = splitSegments('git commit -m "$(git push)" 2>&1');
  assert.equal(segs.length, 1);
  assert.match(segs[0].code, /\$\(git push\)/);
  assert.match(segs[0].raw, /2>&1/);
});

test("tokenize: tırnaklar çözülür, kaçışlar korunur", () => {
  assert.deepEqual(
    tokenize(`git commit -m "feat(x): a \\"b\\"" -m 'c d' e\\ f`),
    ["git", "commit", "-m", 'feat(x): a "b"', "-m", "c d", "e f"],
  );
});

test("stripHeredocs: gövde çıkar, işaretçi kalır", () => {
  const { text, bodies } = stripHeredocs(
    "git commit -F - <<'EOF'\nfeat(x): y\n\nbody\nEOF\n",
  );
  assert.deepEqual(bodies, ["feat(x): y\n\nbody"]);
  assert.match(text, /<<'EOF' ␟HD0␟/);
  assert.doesNotMatch(text, /body/);
});

test("gitCommand: env ön eki, sarmalayıcı, global seçenek, git.exe, GIT", () => {
  for (const c of [
    "GIT_TRACE=1 git commit -m x",
    "command git commit -m x",
    "env git commit -m x",
    "timeout 30 git commit -m x",
    "git -C . commit -m x",
    "git -c core.quotepath=off --no-pager commit -m x",
    "GIT commit -m x",
    "git.exe commit -m x",
    "/usr/bin/git commit -m x",
    "git commit -m x > /dev/null 2>&1",
  ]) {
    const g = gitCommand(tokenize(splitSegments(c)[0].raw));
    assert.equal(g?.sub, "commit", c);
    assert.deepEqual(g.args, ["-m", "x"], c);
  }
  assert.equal(gitCommand(tokenize("pnpm test")), null);
});

// ---------------------------------------------------------------------------
// Genel
// ---------------------------------------------------------------------------
test("ilgisiz komut geçer", () => {
  assertClean(run("pnpm test"));
  assertClean(run("git status --short && git diff --stat"));
  assertClean(run("git log --oneline | grep push"));
  assertClean(run("bash .claude/.claude-check.sh"));
  assertClean(run("node --test .claude/hooks/commit-guard.test.mjs"));
});

test("mutlu yol: düzgün commit geçer", () => {
  assertClean(run('git commit -m "feat(authz): permission scheme ekle"'));
  assertClean(
    run(
      'git commit -m "fix(identity): oturumu purge job\'da kapat" -m "Refs: ADR-0005"',
    ),
  );
});

test("git add + git commit aynı çağrıda engellenir", () => {
  assertBlocked(
    run('git add a.ts && git commit -m "feat(x): y"'),
    /iki ayrı çağrı/,
  );
  assertBlocked(
    run('git add a.ts\ngit commit -m "feat(x): y"'),
    /iki ayrı çağrı/,
  );
});

// ---------------------------------------------------------------------------
// Tetikleyici atlatma biçimleri
// ---------------------------------------------------------------------------
test("çok satırlı / alt kabuk / ön ek biçimleri yakalanır", () => {
  const bad = /Conventional Commits/;
  assertBlocked(
    run('pnpm typecheck\ngit commit -m "Added stuff."'),
    bad,
    "newline",
  );
  assertBlocked(run('(git commit -m "wip")'), bad, "parantez");
  assertBlocked(run('echo $(git commit -m "wip")'), bad, "$( )");
  assertBlocked(run('command git commit -m "wip"'), bad, "command");
  assertBlocked(run('git -C . commit -m "wip"'), bad, "-C");
  assertBlocked(run('GIT commit -m "wip"'), bad, "büyük harf");
  assertBlocked(run('git.exe commit -m "wip"'), bad, ".exe");
});

test("kimlik override biçimleri engellenir", () => {
  assertBlocked(
    run('GIT_AUTHOR_EMAIL=x@ethis.tr git commit -m "feat(x): y"'),
    /GIT_AUTHOR/,
  );
  assertBlocked(
    run('git -c user.email=x@ethis.tr commit -m "feat(x): y"'),
    /-c user/,
  );
  assertBlocked(
    run('git commit --author="A <a@ethis.tr>" -m "feat(x): y"'),
    /--author/,
  );
  assertBlocked(run("git config user.email x@ethis.tr"), /git config user/);
  assertBlocked(run("git config --global user.name x"), /--global/);
  assertClean(run("git config user.email"));
  assertClean(run("git config --get user.email"));
  assertClean(run("git config user.name && git config user.email")); // okuma zinciri: yazma değil
  assertClean(run("git config user.name\ngit config user.email"));
  assertBlocked(run("git config user.name 'X Y'"), /git config user/);
  assertBlocked(run("git config user.email x@y.test && git status"), /git config user/);
});

test("tırnak içi komut ikamesinde git commit engellenir", () => {
  assertBlocked(run('echo "$(git commit -m wip)"'), /komut ikamesi/);
});

// ---------------------------------------------------------------------------
// commit bayrakları
// ---------------------------------------------------------------------------
test("-a / -am / -i / -o / pathspec yasak", () => {
  assertBlocked(run('git commit -am "feat(x): y"'), /-a\/--all/);
  assertBlocked(run('git commit -a -m "feat(x): y"'), /-a\/--all/);
  assertBlocked(run('git commit --all -m "feat(x): y"'), /-a\/--all/);
  assertBlocked(run('git commit -i a.ts -m "feat(x): y"'), /--include/);
  assertBlocked(run('git commit -o a.ts -m "feat(x): y"'), /--only/);
  assertBlocked(run('git commit -m "feat(x): y" -- a.ts'), /Pathspec/);
  assertBlocked(run('git commit -m "feat(x): y" a.ts'), /Pathspec/);
  assertBlocked(
    run('git commit --pathspec-from-file=x -m "feat(x): y"'),
    /pathspec-from-file/,
  );
});

test("-am ile mesaj lint'i de çalışır", () => {
  const p = run('git commit -am "Added stuff."');
  assertBlocked(p, /-a\/--all/);
  assertBlocked(p, /Conventional Commits/);
});

test("amend / no-verify / -n / -C / --fixup / --squash / -t / --trailer / -p / -e yasak", () => {
  assertBlocked(run('git commit --amend -m "feat(x): y"'), /--amend/);
  assertBlocked(run('git commit --no-verify -m "feat(x): y"'), /--no-verify/);
  assertBlocked(run('git commit -n -m "feat(x): y"'), /--no-verify/);
  assertBlocked(run('git commit -nm "feat(x): y"'), /--no-verify/);
  assertBlocked(run("git commit -C HEAD"), /reuse-message/);
  assertBlocked(run("git commit --reuse-message=HEAD"), /reuse-message/);
  assertBlocked(run("git commit --fixup HEAD~1"), /--fixup/);
  assertBlocked(run("git commit --squash HEAD~1"), /--squash/);
  assertBlocked(run("git commit -t msg.txt"), /--template/);
  assertBlocked(
    run('git commit -m "feat(x): y" --trailer "Co-authored-by: C <c@x>"'),
    /--trailer/,
  );
  assertBlocked(run("git commit -p"), /--patch/);
  assertBlocked(run("git commit -e"), /--edit/);
});

test("mesaj yoksa engellenir (editör açılır)", () => {
  assertBlocked(run("git commit"), /Commit mesajı yok/);
  assertBlocked(run("git commit -s"), /Commit mesajı yok/);
});

// ---------------------------------------------------------------------------
// Mesaj biçimleri
// ---------------------------------------------------------------------------
test("-m varyantları: bitişik, --message=, çoklu -m", () => {
  assertClean(run('git commit -m"feat(x): y"'));
  assertClean(run('git commit --message="feat(x): y"'));
  assertClean(run('git commit --message "feat(x): y" --message "govde"'));
  assertBlocked(run('git commit -m"Added."'), /Conventional Commits/);
});

test("heredoc: -F - ile, herhangi bir delimiter", () => {
  assertClean(run("git commit -F - <<'EOF'\nfeat(x): y\n\nbody satırı\nEOF"));
  assertClean(run('git commit -F - <<"MSG"\nfeat(x): y\nMSG\n'));
  assertBlocked(
    run("git commit -F - <<'MSG'\nAdded stuff.\nMSG"),
    /Conventional Commits/,
  );
  assertBlocked(run("git commit -F -"), /heredoc yok/);
});

test("heredoc: -m \"$(cat <<'EOF' … EOF)\" biçimi gövdeyi kullanır", () => {
  assertClean(
    run("git commit -m \"$(cat <<'EOF'\nfeat(x): y\n\nbody\nEOF\n)\""),
  );
  assertBlocked(
    run("git commit -m \"$(cat <<'EOF'\nAdded stuff\nEOF\n)\""),
    /Conventional Commits/,
  );
});

test("-F dosya: repo içi okunur, hassas/dış dosya reddedilir, içerik yansıtılmaz", () => {
  const msgPath = `${ROOT}${process.platform === "win32" ? "\\" : "/"}msg.txt`;
  assertClean(
    run("git commit -F msg.txt", { files: { [msgPath]: "feat(x): y\n" } }),
  );
  const bad = run("git commit -F msg.txt", {
    files: { [msgPath]: "DATABASE_URL=postgres://x:y@z/db\n" },
  });
  assertBlocked(bad, /Conventional Commits/);
  assert.ok(
    !bad.some((p) => p.includes("DATABASE_URL")),
    "dosya içeriği yansıtılmamalı",
  );
  assertBlocked(run("git commit -F .env"), /hassas olmayan/);
  assertBlocked(run("git commit -F ../outside.txt"), /repo içi/);
  assertBlocked(run("git commit -F yok.txt"), /okunamadı/);
});

test("lintMessage kuralları", () => {
  assertClean(
    lintMessage("feat(authz): x ekle\n\n- neden\n\nRefs: ADR-0004", cfg),
  );
  assertBlocked(lintMessage("feat(authz): " + "x".repeat(60), cfg), /karakter/);
  assertBlocked(lintMessage("feat(authz): x ekle.", cfg), /noktalama/);
  assertBlocked(lintMessage("feat(authz): x ekle\ngövde", cfg), /boş satır/);
  assertBlocked(
    lintMessage("feat(authz): x ekle\n\n" + "y".repeat(80), cfg),
    /aşıyor \(satır 3, 80 kr\)/,
  );
  assertClean(
    lintMessage(
      "feat(authz): x ekle\n\nhttps://example.com/" + "y".repeat(80),
      cfg,
    ),
  );
  assertBlocked(lintMessage("feat(api)!: x kaldır", cfg), /BREAKING CHANGE/);
  assertClean(lintMessage("feat(api)!: x kaldır\n\nBREAKING CHANGE: y", cfg));
  assertBlocked(
    lintMessage(
      "feat(x): y\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
      cfg,
    ),
    /trailer/,
  );
  assertBlocked(lintMessage("sec(x): y", cfg), /Conventional Commits/);
  assertBlocked(lintMessage("feat(X): y", cfg), /Conventional Commits/);
});

// ---------------------------------------------------------------------------
// Kimlik ve stage
// ---------------------------------------------------------------------------
test("kimlik: çözümlenemeyen, kurum, bot, izinsiz adres", () => {
  const cmd = 'git commit -m "feat(x): y"';
  assertBlocked(
    run(cmd, { git: { "var GIT_AUTHOR_IDENT": null } }),
    /çözümlenemedi/,
  );
  assertBlocked(
    run(cmd, { git: { "var GIT_AUTHOR_IDENT": "X <x@ethis.tr> 1 +0000" } }),
    /Kurum e-postası/,
  );
  assertBlocked(
    run(cmd, { git: { "var GIT_COMMITTER_IDENT": "X <bot@x.test> 1 +0000" } }),
    /Bot/,
  );
  assertBlocked(
    run(cmd, {
      git: { "var GIT_AUTHOR_IDENT": "X <someone@gmail.com> 1 +0000" },
    }),
    /Beklenmeyen e-posta/,
  );
});

test("kimlik: allowedEmails boşsa fail-closed", () => {
  const empty = compileConfig({
    ...JSON.parse(readFileSync(CONFIG_URL, "utf8")),
    allowedEmails: [],
  });
  const p = evaluate(
    { tool_input: { command: 'git commit -m "feat(x): y"' } },
    empty,
    fakeIo(),
    ROOT,
  );
  assertBlocked(p, /allowedEmails boş/);
});

test("stage: boş, hassas dosya, okunamayan liste/diff fail-closed", () => {
  const cmd = 'git commit -m "feat(x): y"';
  assertBlocked(
    run(cmd, { git: { "diff --cached --name-only -z": "" } }),
    /Stage'de değişiklik yok/,
  );
  assertBlocked(
    run(cmd, { git: { "diff --cached --name-only -z": "apps/api/.env\0" } }),
    /Hassas dosya stage'de: apps\/api\/\.env/,
  );
  assertBlocked(
    run(cmd, { git: { "diff --cached --name-only -z": null } }),
    /Stage listesi okunamadı/,
  );
  assertBlocked(
    run(cmd, {
      git: { "diff --cached -U0 --no-color --no-ext-diff --no-textconv": null },
    }),
    /diff'i okunamadı/,
  );
});

test("secret taraması: gerçek değerler yakalanır, placeholder ve dev sabitleri geçer, değer maskelenir", () => {
  const cmd = 'git commit -m "feat(x): y"';
  const diffKey = "diff --cached -U0 --no-color --no-ext-diff --no-textconv";
  const bad = (line, re) => {
    const p = run(cmd, { git: { [diffKey]: `+${line}\n` } });
    assertBlocked(p, re, line);
    return p;
  };
  const good = (line) =>
    assertClean(run(cmd, { git: { [diffKey]: `+${line}\n` } }));

  // Fixture'lar parçalı yazılır: bu dosyanın kendisi de kapıdan geçmek zorunda (aşağıdaki "kendi kapısı" testi).
  const p = bad(AWS_KEY, /AWS access key/);
  assert.ok(!p.some((x) => x.includes(AWS_KEY)), "değer maskelenmeli");
  bad("AUTH_SECRET=" + HEX32, /secret değeri/);
  bad('AUTH_SECRET: "' + HEX32 + '"', /secret değeri/);
  bad('"OIDC_CLIENT_SECRET": "' + HEX32.slice(0, 24) + '"', /secret değeri/);
  bad(GH_TOKEN, /GitHub token/);
  bad("DATABASE_URL=postgres://orbit:p4ss" + "w0rd@postgres.prod.example.com:5432/orbit", /Postgres DSN/);
  bad("REDIS_URL=redis://:s3cret" + "pass@cache.example.com:6379", /Redis DSN/);
  bad("const t = '" + JWT + "'", /JWT/);
  bad("-----BEGIN OPENSSH " + "PRIVATE KEY-----", /özel anahtar/);
  const multi = bad(AWS_KEY + " " + GH_TOKEN, /AWS access key/);
  assertBlocked(multi, /GitHub token/, "aynı satırdaki ikinci secret de etiketlenmeli");
  assert.ok(!multi.some((x) => x.includes(AWS_KEY) || x.includes(GH_TOKEN)), "aynı satırdaki her secret maskelenmeli");

  good("AUTH_SECRET=change-me-change-me-change-me-change-me");
  good("AUTH_SECRET=change-me-1234567890abcdef");
  good("OIDC_CLIENT_SECRET=<client-secret-from-idp>");
  good("AUTH_SECRET=${AUTH_SECRET}");
  good("AUTH_SECRET=xxxxxxxxxxxxxxxx1234");
  good("AUTH_SECRET: z.string().min(32),");
  good("DATABASE_URL=postgres://orbit_app:orbit_app@localhost:5433/orbit_dev");
  good(
    "DATABASE_URL=postgres://orbit_app:orbit_app@orbit-postgres:5432/orbit_dev",
  );
  good("REDIS_URL=redis://localhost:6379");
  good("SESSION_TOKEN_BYTES=32");
});

test("BG-58: harf duyarsız anahtar, ≥ 8 karakter değer, satır içi process.env fallback'i", () => {
  const cmd = 'git commit -m "feat(x): y"';
  const diffKey = "diff --cached -U0 --no-color --no-ext-diff --no-textconv";
  const bad = (line) =>
    assertBlocked(run(cmd, { git: { [diffKey]: `+${line}\n` } }), /secret değeri/, line);
  const good = (line) =>
    assertClean(run(cmd, { git: { [diffKey]: `+${line}\n` } }));

  // küçük harfli / camelCase anahtar, 12 karakterlik değer — eski desen (harf duyarlı, ≥ 16) geçiriyordu
  bad('password = "' + PW12 + '"');
  bad("db_password: '" + PW12 + "'");
  bad("const authSecret = '" + PW12 + "';");
  bad('const apiKey = "' + PW12 + '"');
  bad("privateKey=" + PW12);
  bad("const token = '" + ORBIT_TOK + "';"); // eski "dev sabiti geçer" vakası: küçük harfli anahtar artık yakalanır
  // minimum uzunluk 8 (NIST SP 800-63B alt sınırı): 8 yakalanır, 7 geçer
  bad("password=" + PW8);
  good("password=" + PW7);
  // process.env muafiyeti yalnızca DEĞERE ve yalnızca önek olarak: satır içi fallback sır yakalanır
  bad('password = process.env.DB_PASS ?? "' + PW12 + '"');
  bad("secret = process.env.APP_SECRET || '" + PW12 + "'");
  bad("password=" + PW12 + "process.env");
  good("password = process.env.DB_PASS2;");
  good("const authSecret = process.env.A3_AUTH_SECRET ?? randomBytes(32).toString('hex');"); // tools/measure/a3/measure.mts:277
  // sonek daraltması: anahtar kelimeden sonra yalnızca `_SEGMENT` — camelCase sonekli adlar sır değil
  good("tokenPrefix: 'orbt_0000000',");
  good("tokenId: '01920000-0000-7000-8000-00000000cccc',");
  // yer tutucu içeren maskeleme fikstürü
  good("const SECRET = 'change-me-secret';");
});

// ---------------------------------------------------------------------------
// BG-43: hedef repo = komutun çalıştığı dizin (hook girdisi cwd + git -C), ana repo değil
// ---------------------------------------------------------------------------
const WT = process.platform === "win32" ? "C:\\wt" : "/wt";
const DIFF_KEY = "diff --cached -U0 --no-color --no-ext-diff --no-textconv";
const WT_SECRET = {
  "diff --cached --name-only -z": "s.ts\0",
  [DIFF_KEY]: `+const k = '${AWS_KEY}';\n`,
  "rev-parse --show-toplevel": WT,
};

test("BG-43: git -C <worktree> commit hedef dizinin index'ini tarar", () => {
  for (const command of [
    `git -C ${WT} commit -m "feat(x): y"`,
    'git -C .. -C wt commit -m "feat(x): y"', // göreli zincir kökten sırayla çözülür
  ]) {
    const io = fakeIo({ byDir: { [WT]: WT_SECRET } });
    const p = evaluate({ tool_input: { command } }, cfg, io, ROOT);
    assertBlocked(p, /AWS access key/, command);
    const stageCalls = io.calls.filter((c) => c.key.startsWith("diff --cached"));
    assert.ok(stageCalls.length > 0 && stageCalls.every((c) => c.cwd === WT), JSON.stringify(stageCalls));
  }
});

test("BG-43: git -C <dir> add dry-run'ı ve -F mesaj dosyası hedef dizinde çözülür", () => {
  const io = fakeIo({ byDir: { [WT]: { "rev-parse --show-toplevel": WT } } });
  evaluate({ tool_input: { command: `git -C ${WT} add a.ts` } }, cfg, io, ROOT);
  assert.deepEqual(
    io.calls.filter((c) => c.key.startsWith("add --dry-run")).map((c) => c.cwd),
    [WT],
  );
  const msgPath = `${WT}${process.platform === "win32" ? "\\" : "/"}msg.txt`;
  assertClean(
    run(`git -C ${WT} commit -F msg.txt`, {
      byDir: { [WT]: { "rev-parse --show-toplevel": WT } },
      files: { [msgPath]: "feat(x): y\n" },
    }),
  );
});

test("BG-43: resolveRoot hook girdisindeki cwd'yi CLAUDE_PROJECT_DIR'e tercih eder", () => {
  const prev = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = ROOT;
  try {
    assert.equal(resolveRoot({ cwd: WT }), WT);
    assert.equal(resolveRoot({}), ROOT);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = prev;
  }
});

test("BG-43: cd + add/commit aynı çağrıda ve index/repo yönlendirmesi engellenir", () => {
  for (const c of [
    `cd ${WT} && git commit -m "feat(x): y"`,
    `pushd ${WT}; git add a.ts`,
    `Set-Location ${WT}; git commit -m "feat(x): y"`,
  ])
    assertBlocked(run(c), /cd/, c);
  for (const c of [
    'GIT_INDEX_FILE=/tmp/i git commit -m "feat(x): y"',
    'GIT_DIR=/x/.git git commit -m "feat(x): y"',
    'export GIT_WORK_TREE=/x; git add a.ts',
    '$env:GIT_INDEX_FILE = "i"; git commit -m "feat(x): y"',
  ])
    assertBlocked(run(c), /GIT_DIR/, c);
  for (const c of [
    'git --git-dir=/x/.git commit -m "feat(x): y"',
    "git --work-tree /x add a.ts",
  ])
    assertBlocked(run(c), /--git-dir/, c);
  assertClean(run("cd apps/api && pnpm test")); // add/commit yoksa cd serbest
  assertClean(run("git --git-dir=/x/.git log --oneline -1"));
});

test("BG-43 (gerçek git): worktree'de stage'lenmiş sır hook'tan geçmez", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "cg-bg43-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const main = join(tmp, "main");
  const wt = join(tmp, "wt");
  const g = (cwd, ...a) =>
    execFileSync("git", ["-c", "user.name=cg", "-c", "user.email=cg@example.test", ...a], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  execFileSync("git", ["init", "-q", main]);
  // yerel kimlik = izinli adres: kapı kimlik yüzünden değil, yalnızca taradığı index yüzünden karar versin
  g(main, "config", "user.name", "cg");
  g(main, "config", "user.email", cfg.allowedEmails[0]);
  writeFileSync(join(main, "a.txt"), "a\n");
  g(main, "add", "a.txt");
  g(main, "commit", "-qm", "init");
  g(main, "worktree", "add", "-q", wt);
  writeFileSync(join(main, "b.txt"), "zararsız\n");
  g(main, "add", "b.txt"); // ana index dolu ve temiz: bugün kapı bunu tarayıp geçer
  writeFileSync(join(wt, "s.txt"), `const k = '${AWS_KEY}';\n`);
  g(wt, "add", "s.txt");

  const hook = fileURLToPath(new URL("./commit-guard.mjs", import.meta.url));
  const runHook = (command, cwd) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_input: { command }, cwd }),
      env: hookEnv({ CLAUDE_PROJECT_DIR: main }),
      encoding: "utf8",
    });
  for (const [label, command, cwd] of [
    ["git -C <wt>", `git -C "${wt}" commit -m "chore(x): y"`, main],
    ["cwd = wt", 'git commit -m "chore(x): y"', wt],
  ]) {
    const r = runHook(command, cwd);
    assert.equal(r.status, 2, `${label}: exit ${r.status} — ${r.stderr}`);
    assert.match(r.stderr, /Olası AWS access key/, label);
  }
  // pozitif kontrol: aynı hook ana repo'nun (temiz) index'ini okuyup geçiriyor
  const clean = runHook('git commit -m "chore(x): y"', main);
  assert.equal(clean.status, 0, clean.stderr);
});

test("K1.1 (b) (gerçek git, alt süreç, sahte ev = kilit kapalı): stage'de korunan yol → exit 2; korunan yol yok → exit 0", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "cg-k11-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const g = (...a) => execFileSync("git", a, { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  g("init", "-q");
  g("config", "user.name", "cg");
  g("config", "user.email", cfg.allowedEmails[0]);
  mkdirSync(join(tmp, ".claude", "hooks"), { recursive: true });
  writeFileSync(join(tmp, ".claude", "hooks", "x.mjs"), "export const x = 1;\n");
  writeFileSync(join(tmp, "a.txt"), "a\n");
  const hook = fileURLToPath(new URL("./commit-guard.mjs", import.meta.url));
  const commit = () =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_input: { command: 'git commit -m "chore(x): y"' }, cwd: tmp }),
      env: hookEnv({ CLAUDE_PROJECT_DIR: tmp }),
      encoding: "utf8",
    });
  g("add", "a.txt");
  const ok = commit();
  assert.equal(ok.status, 0, ok.stderr);
  g("add", ".claude/hooks/x.mjs");
  const r = commit();
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /kilit kapalı.*korunan yol.*\.claude\/hooks\/x\.mjs/i);
});

// K1.1 delta 3 (b) — tespit katmanı: kilit KAPALIYKEN stage'de korunan yol varsa commit engellenir (yalnızca dosya adı)
test("K1.1 (b): kilit kapalıyken stage'de korunan yol → commit deny; kilit açıkken ya da korunan yol yokken geçer", () => {
  const PATHS = [".claude/hooks/", ".claude/settings.json", "scripts/gate.sh"];
  const staged = (names, open) => ({
    git: { "diff --cached --name-only -z": `${names.join("\0")}\0` },
    gate: { open, paths: PATHS },
  });
  const commit = 'git commit -m "fix(claude): kapıyı sıkılaştır"';
  for (const names of [[".claude/hooks/file-guard.mjs"], ["apps/api/src/x.ts", ".claude/settings.json"], ["scripts/gate.sh"]])
    assertBlocked(run(commit, staged(names, false)), /kilit kapalı.*korunan yol/i, names.join(","));
  // Windows: git yolu büyük/küçük harf farklı verebilir (core.ignorecase)
  if (process.platform === "win32") assertBlocked(run(commit, staged([".Claude/Hooks/x.mjs"], false)), /korunan yol/i);
  assertClean(run(commit, staged([".claude/hooks/file-guard.mjs"], true)));
  assertClean(run(commit, staged(["apps/api/src/x.ts", "docs/audits/a.md", ".claude/hooksx/y"], false)));
  // `git add` bu denetimi tetiklemez (stage commit anında doğrulanır)
  assertClean(run("git add .claude/hooks/file-guard.mjs", { gate: { open: false, paths: PATHS } }));
});

test("K1.1 S13 (b): stage'de kilitli migration → commit deny, kilit AÇIK ya da KAPALI; yeni migration geçer", () => {
  const LOCKED = ["packages/db/migrations/0001_outbox.sql"];
  const commit = 'git commit -m "fix(db): migration düzelt"';
  const staged = (names, open) => ({
    git: { "diff --cached --name-only -z": `${names.join("\0")}\0` },
    gate: { open, paths: [".claude/hooks/"], locked: LOCKED },
  });
  for (const open of [false, true])
    assertBlocked(run(commit, staged(["packages/db/migrations/0001_outbox.sql"], open)), /kilitli migration/i, `kilit ${open}`);
  assertClean(run(commit, staged(["packages/db/migrations/0009_new.sql", "packages/db/migrations/checksums.json"], false)));
});

// ---------------------------------------------------------------------------
// git add
// ---------------------------------------------------------------------------
test("git add: hassas dosya (Windows ters bölü dahil), -f, tırnak", () => {
  assertBlocked(run("git add .\\.env"), /Hassas dosya.*\.env/);
  assertBlocked(run("git add apps\\api\\.env"), /Hassas dosya/);
  assertBlocked(run('git add -f "apps/api/.env"'), /Hassas dosya/);
  assertBlocked(run("git add id_rsa"), /Hassas dosya/);
  assertBlocked(run("git add .claude/settings.local.json"), /Hassas dosya/);
  assertClean(run("git add .env.example"));
  assertClean(
    run("git add apps/api/src/x.ts packages/db/migrations/0006_x.sql"),
  );
});

test("git add: dizin argümanı dry-run ile çözülür; dry-run hatası fail-closed", () => {
  assertBlocked(
    run("git add apps", {
      dryRun: "add 'apps/api/src/x.ts'\nadd 'apps/api/x.pem'\n",
    }),
    /x\.pem/,
  );
  assertClean(run("git add apps", { dryRun: "add 'apps/api/src/x.ts'\n" }));
  assertBlocked(run("git add yok.ts", { dryRun: null }), /dry-run/);
});

test("git add: etkileşimli bayraklar engellenir", () => {
  assertBlocked(run("git add -p a.ts"), /etkileşimli/);
  assertBlocked(run("git add --interactive"), /etkileşimli/);
  assertClean(run("git add -A", { dryRun: "add 'a.ts'\n" }));
});

test("isForbiddenPath liste kapsamı", () => {
  for (const p of [
    ".env",
    ".env.local",
    "apps/api/.env.production",
    "x.pem",
    "k.key",
    "a.p12",
    "id_ed25519",
    "id_ed25519.pub",
    "foo.secret",
    ".npmrc",
    ".netrc",
    "_netrc",
    ".pgpass",
    "credentials.json",
    "service-account-prod.json",
    "a.tfstate",
    "db.sqlite",
  ])
    assert.ok(isForbiddenPath(p, cfg), p);
  for (const p of [
    ".env.example",
    ".env.sample",
    "env.ts",
    "keys.ts",
    "package.json",
    "README.md",
  ])
    assert.ok(!isForbiddenPath(p, cfg), p);
});

// ---------------------------------------------------------------------------
// DANGEROUS katı
// ---------------------------------------------------------------------------
test("tehlikeli / dolaylı komutlar engellenir", () => {
  const blocked = [
    ["git push", /git push/],
    ["git push origin main", /git push/],
    ["git -C . push origin main", /git push/],
    ["pnpm exec git push --force origin main", /pnpm exec/],
    ["pnpm dlx shx rm -rf packages", /pnpm exec\/dlx|rm -r/],
    ["npx some-tool", /npx/],
    ["node -e \"require('child_process').execSync('git push')\"", /node -e/],
    ["node --input-type=module -e 'x'", /node -e/],
    ["bash -c 'git push'", /sh -c/],
    ['powershell -Command "git push"', /powershell/],
    ["cmd /c git push", /cmd \/c/],
    ["git reset --hard", /reset --hard/],
    ["git reset HEAD --hard", /reset --hard/],
    ["git reset --hard HEAD~1", /reset --hard/],
    ["git rebase -i HEAD~3", /rebase/],
    ["git restore a.ts", /restore/],
    ["git checkout -- a.ts", /checkout/],
    ["git checkout .", /checkout/],
    ["git stash drop", /stash/],
    ["git branch -D x", /branch -D/],
    ["git clean -fd", /clean/],
    ["pnpm db:reset", /db:reset/],
    ["pnpm --filter @orbit/db db:reset", /db:reset/],
    ["pnpm run db:reset", /db:reset/],
    ["ORBIT_CONFIRM_RESET=yes pnpm db:reset", /ORBIT_CONFIRM_RESET|db:reset/],
    ["tsx packages/db/src/cli/reset.ts", /reset CLI/],
    ["docker compose -f infra/docker-compose.yml down -v", /down -v/],
    ["docker compose down --volumes", /down -v/],
    [
      "docker compose -f infra/docker-compose.yml down --remove-orphans -v",
      /down -v/,
    ],
    ["docker volume rm orbit_pg", /volume rm/],
    ["docker volume prune -f", /volume rm/],
    ["docker system prune -a", /system prune/],
    ["rm -rf packages", /rm -r/],
    ["rm -r x", /rm -r/],
    ["cd x && rm -Rf y", /rm -r/],
    ["Remove-Item -Recurse -Force x", /Remove-Item/],
    ['echo "$(git push)"', /git push/],
  ];
  for (const [c, re] of blocked) assertBlocked(run(c), re, c);
});

test("izinli komşular geçer", () => {
  for (const c of [
    "pnpm --filter @orbit/authz exec vitest run --coverage",
    "pnpm exec prettier --check .",
    "pnpm exec tsc --noEmit",
    "git reset HEAD -- a.ts",
    "git restore --staged a.ts",
    "git checkout -b feature/x",
    "git checkout main",
    "git branch -d merged",
    "docker compose -f infra/docker-compose.yml down",
    "docker compose -f infra/docker-compose.yml up -d",
    "docker compose -f infra/docker-compose.yml ps",
    "rm a.tmp",
    'git commit -m "feat(ci): push hook ekle"',
    "git log --oneline -5",
    "git stash list",
    "node --check .claude/hooks/commit-guard.mjs",
    "pnpm test:int -- --sequence.shuffle",
  ])
    assertClean(run(c));
});

test("checkDangerous tırnak içi düz metni yok sayar", () => {
  assert.deepEqual(
    checkDangerous(
      splitSegments('git commit -m "git push yapma"')
        .map((s) => s.code)
        .join("\n"),
      cfg,
    ),
    [],
  );
});

// ---------------------------------------------------------------------------
// Bileşenler
// ---------------------------------------------------------------------------
test("parseCommitArgs: -S/-u bitişik değer yanlış pozitif üretmez", () => {
  const r = parseCommitArgs(["-Sabc", "-uno", "-m", "feat(x): y"]);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.msgParts, ["feat(x): y"]);
});

test("scanAddedLines: satır başına tek bulgu", () => {
  const p = scanAddedLines(["+" + AWS_KEY + " " + GH_TOKEN], cfg);
  assert.equal(p.length, 1);
});

test("kendi kapısı: bu test dosyası ve config, stage'lendiğinde secret taramasından geçer", () => {
  for (const url of [new URL("./commit-guard.test.mjs", import.meta.url), CONFIG_URL, new URL("./commit-guard.mjs", import.meta.url)]) {
    const lines = readFileSync(url, "utf8").split(/\r?\n/).map((l) => "+" + l);
    assert.deepEqual(scanAddedLines(lines, cfg), [], String(url));
  }
});
