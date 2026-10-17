// node --test .claude/hooks/commit-guard.hardening.test.mjs — K1 sertleştirme + BG-85 + BL-205.
// Her "engellenmeli" satırı K1 öncesi kapıdan GEÇİYORDU (kırmızı kanıt: K1 tur kaydı); "izinli komşu" satırları
// yeni kuralların yanlış pozitif üretmediğini kilitler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { hasIndirectHead, headOf } from "./_indirect.mjs";
import { bashDequote, rawWords, toNativePath } from "./_shell.mjs";
import { evaluate } from "./commit-guard.mjs";

const cfg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";
const OK_IDENT = "Veysel Tülü <veysel.tulu20@gmail.com> 1700000000 +0300";

function io(over = {}) {
  const canned = {
    "var GIT_AUTHOR_IDENT": OK_IDENT,
    "var GIT_COMMITTER_IDENT": OK_IDENT,
    "diff --cached --name-only -z": "a.ts\0",
    "diff --cached -U0 --no-color --no-ext-diff --no-textconv": "+const a = 1;\n",
    "rev-parse --show-toplevel": ROOT,
    ...(over.git ?? {}),
  };
  return {
    calls: [],
    git(args, cwd) {
      const key = args.join(" ");
      this.calls.push({ key, cwd });
      if (key in canned) return canned[key];
      if (args[0] === "add" && args[1] === "--dry-run")
        return args.slice(2).filter((a) => !a.startsWith("-")).map((a) => `add '${a}'`).join("\n");
      return null; // config --get alias.x → yok
    },
    readFile: () => null,
    exists: (abs) => (over.exists ? over.exists(abs) : true),
  };
}
const run = (command, over, tool_name = "Bash") =>
  evaluate({ tool_name, tool_input: { command } }, cfg, io(over), ROOT);

// Gerekçe deseniyle (K1 arch Y6): yalnızca "bir şey engelledi" değil, DOĞRU kural engelledi.
const GIT_PUSH = /git push — push kullanıcıya ait/;
const INDIRECT = /dolaylı çalıştırma; komutu düz yaz/;
const CONFIG_WRITE = /git config <anahtar> <değer> yazma/;
const GIT_C = /git -c \S+ — izin listesi dışı anahtar/;
const ENV_GIT = /git'i yönlendiren ortam değişkeni/;
const ENV_PAGER = /pager\/editör ortam değişkeni/;
const GIT_EXEC = /git komut çalıştıran seçenek\/alt komut/;
const INDIRECT_OR_SUB = /dolaylı çalıştırma; komutu düz yaz|git alt komutu çözülemiyor/;

test("K1: push yasağını aşan biçimler engellenir (alias, -c, config, tırnaklı/değişken komut adı, ikame)", () => {
  blocks([
    ["git -c alias.ci='!git push origin main' ci", /git -c alias\.ci — izin listesi dışı/],
    ["git -c 'alias.ci=!git push' ci", /git -c alias\.ci — izin listesi dışı/],
    ["git config alias.p '!git push'", CONFIG_WRITE],
    ["git config --local alias.p x", CONFIG_WRITE],
    ["git config core.hooksPath /dev/null", CONFIG_WRITE],
    ["git config --unset core.editor", /git config yazma \(--add/],
    ["git --config-env=core.sshCommand=X fetch", /git --config-env/],
    ['"git" push origin main', GIT_PUSH],
    ["'git' push --force", GIT_PUSH],
    ["g''it push", GIT_PUSH],
    ["gi\\t push", GIT_PUSH],
    ["G=git; $G push origin main", INDIRECT],
    ['"$CMD" push', INDIRECT],
    ["$(echo git) push origin main", INDIRECT],
    ["`echo git` push", INDIRECT],
    ['eval "git push"', /eval \(dolaylı/],
    ["env -S 'git push origin main'", /env -S/],
    ["echo push | xargs git", /xargs ile dolaylı/],
    ["printf 'git push' | bash", /boruya bağlı/],
    ["echo x | node -", /boruya bağlı/],
    ["bash <<'EOF'\ngit push\nEOF", /stdin\/heredoc/],
    ["python - <<EOF\nimport os\nEOF", /stdin\/heredoc/],
  ]);
});

test("K1: commit kapısını atlayan / geçmişi taşıyan git komutları engellenir", () => {
  const MOVES = /commit-tree\/update-ref\/cherry-pick/;
  blocks([
    ["git commit-tree HEAD^{tree} -m x", MOVES],
    ["git update-ref refs/heads/main abc1234", MOVES],
    ["git cherry-pick abc1234", MOVES],
    ["git revert --no-edit HEAD", /git revert\/am/],
    ["git am < x.patch", /git revert\/am/],
    ["git merge feature", /git merge \(yalnızca --ff-only/],
    ["git pull", /git pull/],
    ["git pull --ff-only", /git pull/],
    ["git reset --soft HEAD~1", /git reset --soft/],
    ["git reset HEAD~1", /git reset <revizyon>/],
    ["git reset abc1234", /git reset <revizyon>/],
    ["git branch -f main HEAD~1", /git branch -f\/-m\/-M/],
    ["git branch -M main", /git branch -f\/-m\/-M/],
    ["git checkout -B main", /git checkout -B\/--force/],
    ["git switch -C main", /git switch -C\/-f/],
    ["git stash", /git stash \(yalnızca list\/show/],
    ["git stash pop", /git stash \(yalnızca list\/show/],
    ["git reflog expire --expire=now --all", /reflog expire/],
    ["git gc --prune=now", /reflog expire/],
    ["git prune", /reflog expire/],
    ["git update-index --assume-unchanged a.ts", /git update-index/],
  ]);
});

test("K1: gh yazma, satır içi kod ve dolaylı çalıştırma engellenir", () => {
  blocks([
    ["gh pr create --fill", /gh yazma/],
    ["gh pr merge 12", /gh yazma/],
    ["gh repo sync", /gh yazma/],
    ["gh api -X POST repos/x/y/pulls", /gh yazma/],
    ["gh api --method=DELETE repos/x/y", /gh yazma/],
    ['python -c "import os"', /python -c/],
    ["python3 -Ic 'print(1)'", /python -c/],
    ["perl -e 'print 1'", /perl\/ruby -e/],
    ["ruby -e 'p 1'", /perl\/ruby -e/],
    ['tsx -e "console.log(1)"', /tsx\/bun\/deno -e/],
    ["tsx --eval x", /tsx\/bun\/deno -e/],
    ["deno eval 1", /deno eval/],
    ["find . -exec git push \\;", /find -delete \/ -exec/],
    ["find . -name x -delete", /find -delete \/ -exec/],
    ["Invoke-Expression 'git push'", /Invoke-Expression/],
  ]);
});

test("BL-205: `..` ile izinli yol önekinden çıkış engellenir (tırnaklı yol dahil)", () => {
  blocks([
    ["node .claude/hooks/../../evil.mjs", /BL-205/],
    ['node ".claude/hooks/../../evil.mjs"', /BL-205/],
    ["bash scripts/../../evil.sh", /BL-205/],
    ["bash ./scripts/verify/../../x.sh", /BL-205/],
  ]);
});

test("K1: izinli komşular geçer (yanlış pozitif yok)", () => {
  for (const c of [
    "git merge --ff-only a7b-commits",
    "git merge-base HEAD origin/main",
    "git merge --abort",
    "git stash list",
    "git stash show -p",
    "git reset HEAD -- a.ts",
    "git reset -- a.ts",
    "git branch -d merged",
    "git branch --show-current",
    "git checkout -b feature/x",
    "git switch -c feature/y",
    "git config --get user.email",
    "git config user.email",
    "git config --list --show-origin",
    "git config --get-regexp ^alias",
    "git log -c --oneline -3",
    "git log --merges --grep=revert",
    "git -c color.ui=never log --oneline",
    "git -c core.quotepath=false status",
    "git worktree prune",
    "git remote prune origin",
    "git fetch origin",
    "gh pr view 12",
    "gh run list",
    "gh api repos/x/y/pulls",
    "python scripts/tr_timing.py",
    "python3 -m json.tool x.json",
    "node -v",
    "bash --version",
    "node --test .claude/hooks/commit-guard.test.mjs",
    "bash scripts/gate.sh",
    "pnpm test 2>&1 | node scripts/x.mjs",
    "node x.mjs <<'EOF'\n{}\nEOF",
    "node scripts/x.mjs < in.json",
    "x=$(git rev-parse HEAD)",
    'echo "$(date)"',
    "for f in a b; do echo $f; done",
    '"C:/Program Files/nodejs/node.exe" scripts/x.mjs',
    "ls ../orbit-backup",
    "cd .. && ls",
  ])
    assert.deepEqual(run(c), [], c);
});

test("K1: PowerShell aracında `$x = …` atamaları dolaylı komut adı sayılmaz", () => {
  assert.deepEqual(run("$x = 1; Get-ChildItem", {}, "PowerShell"), []);
  assert.ok(run("$x = 1; Get-ChildItem", {}, "Bash").length > 0);
});

test("K1: bilinmeyen git alt komutu bir alias ise engellenir; alias değilse ve bilinen komutsa geçer", () => {
  const p = run("git co -- a.ts", { git: { "config --get alias.co": "checkout" } });
  assert.ok(p.some((x) => /alias/.test(x)), JSON.stringify(p));
  assert.deepEqual(run("git status"), []);
});

test("K1 yardımcıları: rawWords / bashDequote / headOf / hasIndirectHead", () => {
  assert.deepEqual(rawWords(`A=1 "g"it 'x y' z\\ w`), ["A=1", `"g"it`, "'x y'", "z\\ w"]);
  assert.equal(bashDequote(`"g"i\\t`), "git");
  assert.deepEqual(headOf(`A=1 env -- "git" push`), { raw: `"git"`, word: "git" });
  for (const t of ["$G push", "X=1 $G", "a; $(x) y", "if true; then $X; fi", '"$C" x', "`x` y"])
    assert.equal(hasIndirectHead(t), true, t);
  for (const t of ["x=$(git rev-parse HEAD)", 'echo "$(date)"', "echo $X", "a | b $c", "printf '%s' '$x'"])
    assert.equal(hasIndirectHead(t), false, t);
});

test("BG-85: toNativePath yalnızca tek harfli sürücü desenini çevirir, yalnızca win32'de", () => {
  assert.equal(toNativePath("/c/Users/x", "win32"), "C:/Users/x");
  assert.equal(toNativePath("/d", "win32"), "D:/");
  for (const p of ["/tmp/x", "/cc/x", "//server/x", "C:/x", "rel/x"])
    assert.equal(toNativePath(p, "win32"), p, p);
  assert.equal(toNativePath("/c/Users/x", "linux"), "/c/Users/x");
});

// K1 security review (ilk tur) — H1/M1/M2/L1: her satır bugünkü kapıdan geçiyordu; gerekçe deseniyle kilitli
const blocks = (cases, tool = "Bash") => {
  for (const [c, re] of cases) {
    const p = run(c, {}, tool);
    assert.ok(p.some((x) => re.test(x)), `${c}\n→ ${JSON.stringify(p)}`);
  }
};

test("H1: git okuma komutları dosyaya yazamaz (--output)", () => {
  blocks([
    ["git diff --output=.claude/settings.json HEAD~1", /--output/],
    ["git log -p --output .claude/hooks/commit-guard.mjs", /--output/],
    ["git show --output=packages/db/migrations/0001_outbox.sql HEAD", /--output/],
    ["git format-patch -o .claude/hooks HEAD~1", /--output/],
  ]);
});

test("M1: tırnaklı alt komut, kelime içi değişken/glob, global -c anahtarı, GIT_* env, komut çalıştıran seçenekler", () => {
  blocks([
    ['git "push" origin main', GIT_PUSH],
    ["git 'push' --force", GIT_PUSH],
    ["git p\\ush origin main", GIT_PUSH],
    ["gi$X push", INDIRECT],
    ["g?t push", INDIRECT],
    ["git -c url.x:/y.insteadOf=z fetch", GIT_C],
    ["git -c core.sshCommand=x fetch", GIT_C],
    ["git -c 'core.pager=sh -c x' log", GIT_C],
    ["git -ccore.editor=x commit", GIT_C],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='!sh' git x", ENV_GIT],
    ["GIT_PAGER='sh -c x' git log", ENV_GIT],
    ["PAGER=x git log", ENV_PAGER],
    ["export GIT_EXTERNAL_DIFF=x", /GIT_EXTERNAL_DIFF|ortam/],
    ["git difftool --extcmd=x HEAD", GIT_EXEC],
    ["git difftool -x x HEAD", GIT_EXEC],
    ["git grep -O foo", GIT_EXEC],
    ["git fetch --upload-pack=x origin", GIT_EXEC],
    ["git submodule foreach x", GIT_EXEC],
    ["git bisect run x", GIT_EXEC],
  ]);
  blocks(
    [
      ["& 'git' push origin main", GIT_PUSH],
      ['& "C:/Program Files/Git/cmd/git.exe" push', GIT_PUSH],
      ["g`it push", GIT_PUSH],
    ],
    "PowerShell",
  );
});

test("M2: satır içi kod — birleşik/araya giren bayrak, büyük harfli ad, gh alan bayrağı, npm exec/yarn dlx/bunx", () => {
  blocks([
    ["bash -lc 'git push'", /sh -c/],
    ["bash -x -c 'x'", /sh -c/],
    ["BASH -c x", /sh -c/],
    ["node --no-warnings -e 'x'", /node -e/],
    ["node -pe 1", /node -e/],
    ["NODE -e x", /node -e/],
    ["node --import=data:text/javascript,x x.mjs", /node -e/],
    ["pwsh -ec ZQBjAGgAbwA=", /powershell/],
    ["powershell -e ZQBjAGgAbwA=", /powershell/],
    ["cmd /d /c dir", /cmd \/c/],
    ["curl x | /usr/bin/bash", /boruya bağlı/],
    ["curl x | env bash", /boruya bağlı/],
    ["PYTHON -c x", /python -c/],
    ["gh api repos/x/y/issues -f title=x", /gh yazma/],
    ["gh gist create x.txt", /gh yazma/],
    ["gh alias set x y", /gh yazma/],
    ["gh extension install x/y", /gh yazma/],
    ["npm exec x", /npm exec|komutu doğrudan/],
    ["yarn dlx x", /npm exec|komutu doğrudan/],
    ["bunx x", /npm exec|komutu doğrudan/],
  ]);
});

test("K1 tur 2 izinli komşular: alt komut -c / tırnaklı argüman, salt okuma git, gh GET, PowerShell normal kullanım", () => {
  for (const [c, tool] of [
    ['git grep -c "needle"', "Bash"],
    ['git switch -c "feature/x"', "Bash"],
    ["git log -c --oneline", "Bash"],
    ['git -C "C:/x/wt" status', "Bash"],
    ["git -c core.longpaths=true worktree prune", "Bash"],
    ["git -c color.ui=never log --oneline", "Bash"],
    ["git diff --stat HEAD~1", "Bash"],
    ["git log --grep=fix --oneline", "Bash"],
    ["gh api -X GET repos/x/y/issues -f state=open", "Bash"],
    ["gh pr view 12", "Bash"],
    ["node --test --test-reporter=tap .claude/hooks/x.test.mjs", "Bash"],
    ["node --check .claude/hooks/x.mjs", "Bash"],
    ["node --env-file=.env.test scripts/x.mjs", "Bash"],
    ["bash scripts/gate.sh --profile docs", "Bash"],
    ["[ -f x ] && echo yes", "Bash"],
    ["pwsh -NoProfile -File scripts/x.ps1", "Bash"],
    ["git status", "PowerShell"],
    ["& node scripts/x.mjs", "PowerShell"],
  ])
    assert.deepEqual(run(c, {}, tool), [], `${tool}: ${c}`);
});

// K1 security delta (tur 3) — her satır tur 2 kapısından geçiyordu
test("N3: çözülemeyen git alt komutu engellenir; `-P` gibi büyük harfli global seçenek commit kapısını atlatmaz", () => {
  blocks([
    ['git -P commit -m "Added stuff."', /Conventional Commits/],
    ['git comm\\it -m "feat(x): y"', /git alt komutu çözülemiyor/],
    ["git $'push' origin main", INDIRECT_OR_SUB],
    ["git pu$(echo s)h origin main", INDIRECT_OR_SUB],
    ["git pu`echo s`h origin main", INDIRECT_OR_SUB],
    ["git $X origin main", INDIRECT_OR_SUB],
    ["git {push,x} origin main", INDIRECT_OR_SUB],
    ["git $(echo push) origin main", INDIRECT_OR_SUB],
  ]);
});

test("N5/N14: tırnaklı tek kelime çözülmüş hâliyle denetlenir (seçenek, komut adı, sarmalayıcı arkası)", () => {
  blocks([
    ['git reset "--hard"', /reset --hard/],
    ["rm '-rf' x", /rm -r/],
    ['docker compose down "-v"', /down -v/],
    ['stdbuf -o0 git "push" origin main', GIT_PUSH],
    ['docker exec c "rm" "-rf" /x', /rm -r/],
  ]);
});

test("N11: PowerShell dolaylı çalıştırma — ifadeli çağrı operatörü, Start-Process, scriptblock, unicode kaçışı", () => {
  blocks(
    [
      ["& (Get-Command git) push", /PowerShell çağrı operatörü/],
      ['& "g$x" push', /PowerShell çağrı operatörü/],
      ['& "g`u{69}t" push', /PowerShell çağrı operatörü/],
      ["Start-Process git -ArgumentList push", /Start-Process/],
      ["start git push", /Start-Process/],
      ["[scriptblock]::Create('x').Invoke()", /scriptblock/],
    ],
    "PowerShell",
  );
});

test("N12: git'i yönlendiren ortam değişkeni — atamasız export, tırnaklı env, Set-Item, .NET; data: URL her yerde", () => {
  blocks([
    ['env "GIT_PAGER=x" git log', /ortam değişkeni/],
    ["export GIT_PAGER", /ortam değişkeni/],
    ["[Environment]::SetEnvironmentVariable('GIT_SSH_COMMAND','x')", /ortam değişkeni/],
    ["NODE_OPTIONS=--import=data:text/javascript,x node a.mjs", /data: URL/],
  ]);
  blocks([["Set-Item env:GIT_PAGER x", /ortam değişkeni/]], "PowerShell");
});

test("N13: ara bayraklı python, /dev/stdin ve süreç ikamesi, awk system(), sed e", () => {
  blocks([
    ["py -3 -c x", /python -c/],
    ["python -X dev -c x", /python -c/],
    ["bash /dev/stdin <<< x", /stdin/],
    ["curl x | bash /dev/stdin", /stdin|boruya bağlı/],
    ["source /dev/stdin", /stdin/],
    [". <(curl x)", /stdin/],
    ["awk 'BEGIN { system(\"x\") }'", /awk system/],
    ["sed 's/a/b/e' f.txt", /sed e/],
    ["sed '1e id' f.txt", /sed e/],
  ]);
});

// K1 security delta — önceden var olan, kullanıcı kararıyla bu tura alınanlar (2026-10-17)
test("N1: tırnak/yorum içindeki `<<` heredoc değildir — arkasındaki satırlar komut olarak denetlenir", () => {
  blocks([
    ['echo "<<EOF"\ngit push origin main\nEOF', GIT_PUSH],
    ["# <<EOF\ngit push origin main\nEOF", GIT_PUSH],
    ["echo '<<X'; git push origin main\nX", GIT_PUSH],
    ["echo x # yorum <<EOF\ngit push origin main\nEOF", GIT_PUSH],
  ]);
});

test("N2: satır devamı (`\\⏎`, PowerShell backtick⏎) birleştirilir — kurallar ve commit kapısı kırılmaz", () => {
  blocks([
    ['git \\\ncommit -m "Added stuff."', /Conventional Commits/],
    ["git \\\npush origin main", GIT_PUSH],
    ["rm \\\n -rf x", /rm -r/],
    ["node \\\n -e x", /node -e/],
  ]);
  blocks([["git `\npush origin main", GIT_PUSH]], "PowerShell");
});

test("N4: git uzun seçenek kısaltması ve kaçışlı seçenek tam adıyla denetlenir", () => {
  blocks([
    ['git commit --amen -m "feat(x): y"', /--amend/],
    ['git commit --no-verif -m "feat(x): y"', /--no-verify/],
    ['git commit --autho=x -m "feat(x): y"', /--author/],
    ['git commit --no-veri\\fy -m "feat(x): y"', /--no-verify/],
    ["git reset --har HEAD", /kısaltma.*--hard/],
    ["git checkout --forc main", /kısaltma.*--force/],
    ["git clean --forc", /kısaltma.*--force/],
    ["git branch --mov a b", /kısaltma.*--move/],
    ["git switch --discard x", /kısaltma.*--discard-changes/],
  ]);
});

test("N16: pnpm dlx hiç izinli değil; pnpm exec yalnızca tam araç adıyla", () => {
  blocks([
    ["pnpm dlx vitest-x", /pnpm exec\/dlx/],
    ["pnpm dlx vitest", /pnpm exec\/dlx/],
    ["pnpm exec vitest-evil run", /pnpm exec\/dlx/],
    ["pnpm --filter x exec eslint-x .", /pnpm exec\/dlx/],
  ]);
});

// K1 security delta 2
test("sec2 Y1: here-string, ayraç uyuşmazlığı, aritmetik/parametre/ANSI-C/alt kabuk bağlamı gövde açmaz; mesaj dışı gövde de denetlenir", () => {
  blocks([
    ["cat <<< x\ngit push origin main\nx", GIT_PUSH],
    ['cat <<E"O"F\nx\nE\ngit push origin main\nEOF', GIT_PUSH],
    ["cat <<EOF-1\nx\nEOF\ngit push origin main\nEOF-1", GIT_PUSH],
    ["echo $((a<<EOF))\ngit push origin main\nEOF", GIT_PUSH],
    ["echo ${x/<<EOF/}\ngit push origin main\nEOF", GIT_PUSH],
    ["echo $'\\'<<EOF'\ngit push origin main\nEOF", GIT_PUSH],
    ['echo "$( (true); echo "<<EOF")"\ngit push origin main\nEOF', GIT_PUSH],
    ["cat <<EOF > /dev/null\ngit push origin main\nEOF", /heredoc gövdesinde/],
  ]);
});

test("sec2 Y2: PowerShell'e bash satır devamı ve heredoc uygulanmaz", () => {
  blocks(
    [
      ["Write-Output a\\\ngit push origin main", GIT_PUSH],
      ["<#<<EOF#>\ngit push origin main\nEOF", GIT_PUSH],
    ],
    "PowerShell",
  );
});

test("sec2 Y8: tehlikeli seçenek alt komuttan hemen sonra gelmese de yakalanır", () => {
  blocks([
    ["git clean -q -fdx", /git clean/],
    ["git clean -n --force", /git clean/],
    ["git checkout -q -- src", /checkout -- \/ \. \/ -f/],
    ["git branch -d -f x", /git branch -f\/-m\/-M/],
    ["git branch -v -D x", /git branch -D/],
    ["git restore --staged -W f.ts", /git restore/],
    ["git checkout -q -B main", /git checkout -B/],
    ["git reset -q --no-refresh HEAD~1", /git reset <revizyon>/],
  ]);
});

test("sec2 Y12: kimlik/index ortam değişkeni adı yeter (export, Set-Item, küçük harf)", () => {
  blocks([
    ["read GIT_AUTHOR_EMAIL <<< x@y; export GIT_AUTHOR_EMAIL", /GIT_AUTHOR\/COMMITTER/],
    ["export git_committer_name", /GIT_AUTHOR\/COMMITTER/],
    ["export GIT_INDEX_FILE", /GIT_DIR\/GIT_WORK_TREE\/GIT_INDEX_FILE/],
  ]);
  blocks([["Set-Item env:GIT_AUTHOR_EMAIL x", /GIT_AUTHOR\/COMMITTER/]], "PowerShell");
});

test("sec2 izinli komşular: restore -S, branch listeleme, clean -n, pnpm --filter exec-x", () => {
  for (const c of [
    "git restore -S apps/api/src/x.ts",
    "git restore --staged apps/api/src/x.ts",
    "git branch --contains abc1234 -a",
    "git branch -vv",
    "git clean -n",
    "pnpm --filter @orbit/exec-x test",
    "pnpm --filter @orbit/dlx-tools build",
    "git commit -F - <<'EOF'\nfeat(x): y\n\ngit push ve GIT_DIR bu mesajda geçer\nEOF",
  ])
    assert.deepEqual(run(c), [], c);
});

// K1 security delta 3 (kaza sınıfı)
test("sec3 F1: tırnaksız ayraçlı commit mesajı heredoc'unda komut ikamesi engellenir", () => {
  blocks([
    ["git commit -F - <<EOF\nfeat(x): y\n\n`pnpm db:reset`\nEOF", /ayracı tırnakla/],
    ['git commit -m "$(cat <<EOF\nfeat(x): $(git push)\nEOF\n)"', /ayracı tırnakla/],
    ["git commit -F - <<EOF\nfeat(x): ${HOME}\nEOF", /ayracı tırnakla/],
  ]);
  assert.deepEqual(run("git commit -F - <<'EOF'\nfeat(x): y\n\n`pnpm db:reset` metni\nEOF"), [], "tırnaklı ayraç serbest");
  assert.deepEqual(run("git commit -F - <<EOF\nfeat(x): y\nEOF"), [], "ikamesiz tırnaksız gövde serbest");
});

test("sec3 F2: PowerShell'de `\\\"` kaçış değildir — tırnak kapanır, arkadaki komut denetlenir", () => {
  blocks(
    [
      ['Copy-Item a "C:\\out\\"; git push origin main', GIT_PUSH],
      ['Write-Output "a\\"; Remove-Item -Recurse x', /Remove-Item -Recurse/],
    ],
    "PowerShell",
  );
});

test("sec3 F4: `--`'suz git checkout yol argümanı (ref olmayan tek argüman ya da ref + yol) engellenir", () => {
  // `-` = `@{-1}` ref olarak doğrulanır (K1 sec4 M1)
  const refs = {
    git: {
      "rev-parse --verify -q main^{commit}": "abc\n",
      "rev-parse --verify -q HEAD^{commit}": "abc\n",
      "rev-parse --verify -q @{-1}^{commit}": "abc\n",
    },
  };
  for (const c of ["git checkout src/x.ts", "git checkout HEAD src/x.ts", "git checkout ./src"]) {
    const p = run(c, refs);
    assert.ok(p.some((x) => /checkout <yol>/.test(x)), `${c}\n→ ${JSON.stringify(p)}`);
  }
  for (const c of ["git checkout main", "git checkout -b feat/x", "git checkout --track origin/x", "git checkout -", "git checkout --detach HEAD"])
    assert.deepEqual(run(c, refs), [], c);
});

test("sec3 S6: pnpm kuralı çok sayıda seçenekte üstel geri izlemeye girmez", () => {
  const many = `pnpm ${"--x ".repeat(40)}build`;
  const t0 = performance.now();
  assert.deepEqual(run(many), []);
  assert.ok(performance.now() - t0 < 500, `${Math.round(performance.now() - t0)} ms`);
});

test("sec3 S2/S7: `$'…'` ayracı çözülür; `-F -` kendi segmentinin gövdesini lint eder", () => {
  blocks([["cat <<$'E'\nx\nE\ngit push origin main\nE", GIT_PUSH]]);
  const p = run("cat <<A > /dev/null\nveri\nA\ngit commit -F - <<'B'\nAdded stuff.\nB");
  assert.ok(p.some((x) => /Conventional Commits/.test(x)), JSON.stringify(p));
  assert.deepEqual(run("cat <<A > /dev/null\nAdded stuff.\nA\ngit commit -F - <<'B'\nfeat(x): y\nB"), []);
});

// K1 arch delta 4 MAJOR-A: sarmalayıcı seçenekleri (`nice -n 5`, `env -i`, `command -p`) kapıyı atlatmaz
test("arch4 A: sarmalayıcının kendi seçenekleri atlanır — commit/add kapısı yine koşar; bilinmeyen seçenek engel", () => {
  blocks([
    ['nice -n 5 git commit -m "Added stuff."', /Conventional Commits/],
    ['command -p git commit -m "Added stuff."', /Conventional Commits/],
    ['time -f "%e" git commit -m "Added stuff."', /Conventional Commits/],
    ["env -i git add -f .claude/settings.local.json", /Hassas dosya/],
    ["/usr/bin/nice -n 5 git push origin main", GIT_PUSH],
    ["nice --bogus 5 git commit -m x", /sarmalayıcı seçeneği tanınmıyor/],
  ]);
  assert.deepEqual(run("nice -n 5 pnpm test"), [], "izinli komşu");
});

// K1 security delta 4 (kaza sınıfı, önceden var): yorum / PS here-string / kabuk anahtar kelimesi sonraki komutu gizlemez
test("sec4 N1: yorumdaki tek tırnak sonraki satırı gizlemez (bash `#`, PowerShell `#` ve `<#…#>`)", () => {
  blocks([
    ["# main'e gönder\ngit push origin main", GIT_PUSH],
    ['# ADR\'ye göre\ngit commit -m "Added stuff."', /Conventional Commits/],
    ["git status # bak'\ngit push origin main", GIT_PUSH],
  ]);
  blocks(
    [
      ["# main'e\ngit push origin main", GIT_PUSH],
      ["<# a'b #> git push origin main", GIT_PUSH],
    ],
    "PowerShell",
  );
  const refs = { git: { "rev-parse --verify -q main^{commit}": "abc\n" } };
  for (const c of ["git checkout main  # dala dön", 'git commit -m "feat(x): y"  # not', "git log --format=%H#x -1", 'echo "a # b\'"'])
    assert.deepEqual(run(c, refs), [], c);
});

test("sec4 N2: PowerShell here-string gövdesi (`@'…'@`, `@\"…\"@`) sonraki komutu gizlemez", () => {
  blocks(
    [
      ["$m = @'\nfix(api): ADR'ye uy\n'@\ngit commit -m \"Added stuff.\"", /Conventional Commits/],
      ['$m = @"\nADR "uy\n"@\ngit commit -m "Added stuff."', /Conventional Commits/],
    ],
    "PowerShell",
  );
  assert.deepEqual(run("$m = @'\nveri 'tırnaklı' satır\n'@\ngit status", {}, "PowerShell"), []);
});

test("sec4 N3: if/then/do/!/{ arkasındaki git komutu denetlenir", () => {
  const refs = { git: { "rev-parse --verify -q main^{commit}": "abc\n" } };
  blocks([
    ['if ! git diff --cached --quiet; then git commit -m "Added stuff."; fi', /Conventional Commits/],
    ["if true; then git -c core.pager=less log; fi", GIT_C],
    ["while true; do git add -f .claude/settings.local.json; done", /Hassas dosya/],
  ]);
  const p = run("if true; then git checkout src/x.ts; fi", refs);
  assert.ok(p.some((x) => /checkout <yol>/.test(x)), JSON.stringify(p));
  assert.deepEqual(run("if true; then git checkout main; fi", refs), [], "izinli komşu");
});

test("sec4 M1/L1: `checkout -` + yol, --pathspec-from-file, yalnızca uzakta olan ad yol da ise engellenir", () => {
  const refs = {
    git: {
      "rev-parse --verify -q main^{commit}": "abc\n",
      "rev-parse --verify -q origin/docs^{commit}": "abc\n",
      "rev-parse --verify -q origin/feat^{commit}": "abc\n",
      "rev-parse --verify -q @{-1}^{commit}": "abc\n",
    },
    exists: (abs) => /docs$/.test(abs),
  };
  for (const c of ["git checkout - src/x.ts", "git checkout --pathspec-from-file=l.txt", "git checkout main --pathspec-from-file l.txt", "git checkout docs"]) {
    const p = run(c, refs);
    assert.ok(p.some((x) => /checkout <yol>|pathspec-from-file/.test(x)), `${c}\n→ ${JSON.stringify(p)}`);
  }
  for (const c of ["git checkout -", "git checkout feat", "git checkout main"]) assert.deepEqual(run(c, refs), [], c);
});

// K1 arch delta 5 MAJOR-E: önek tek kaynakta eksiksiz — yönlendirme, coproc/function, stdbuf, bitişik değer, başlatıcı
test("arch5 E: baştaki yönlendirme / coproc / function / stdbuf / bitişik değer commit kapısını atlatmaz; başlatıcı arkasında git engel", () => {
  blocks([
    ["2>/dev/null env git add -f .claude/settings.local.json", /Hassas dosya/],
    ['>/tmp/o X=1 git commit -m "Added stuff."', /Conventional Commits/],
    ['stdbuf -oL git commit -m "Added stuff."', /Conventional Commits/],
    ['coproc git commit -m "Added stuff."', /Conventional Commits/],
    ["function f { git add -f .claude/settings.local.json; }; f", /Hassas dosya/],
    ['nice -n5 git commit -m "Added stuff."', /Conventional Commits/],
    ['flock /tmp/l git commit -m "feat(x): y"', /başlatıcı/],
  ]);
  for (const c of ["2>/dev/null git status", "nice -n5 pnpm test", "docker run --rm alpine/git log", "env -uA git status"])
    assert.deepEqual(run(c), [], c);
});

// K1 security delta 5 (bu turun kodu): yorum kümesi, here-string bağlamı, env -C, öneki kısaltma, PS betik bloğu
test("sec5 R1–R5: yorum sanılan metin, `)#` heredoc'u, here-string bağlamı, env -C, --pathspec-fr, PS betik bloğu", () => {
  blocks([
    ['echo a\\ #; git commit -m "Added stuff."', /Conventional Commits/],
    ['(git status)#x <<EOF\ngit commit -m "Added stuff."\nEOF', /Conventional Commits/],
    ['env -C ../wt git commit -m "feat(x): y"', /git -C <dizin>/],
    ["git checkout --pathspec-fr=l.txt", /pathspec-from-file/],
  ]);
  blocks(
    [
      ['echo @"\n`"\n"@ ; git commit -m "Added stuff." ; echo "x"', /Conventional Commits/],
      ["# @'\ngit commit -m \"Added stuff.\" ; echo\n'@ x'", /Conventional Commits/],
      ['1 | % { git commit -m "feat(x): y" }', /başlatıcı/],
    ],
    "PowerShell",
  );
  assert.deepEqual(run("git status  # ADR'ye bak\ngit log -1"), [], "gerçek yorum (R7: yorumdaki `$` hâlâ yanlış pozitif → BG)");
});

// K1 arch delta 6 MAJOR-L/M: yönlendirme dilbilgisi (`&>>`, `>|`), simetrik başlatıcı kuralı, önekli değişken baş
test("arch6 L/M: `&>>`/`>|` öneki, MENTION_ONLY dışı baş arkasında git yazma, önek arkasında değişkenli komut adı", () => {
  blocks([
    ['&>> log git commit -m "Added stuff."', /Conventional Commits/],
    [">| /dev/null git add -f .claude/settings.local.json", /Hassas dosya/],
    ['pnpm exec git commit -m "feat(x): y"', /başlatıcı/],
    ["G=git; nice $G commit -m x", INDIRECT],
    ["2>/dev/null $G commit -m x", INDIRECT],
    ["timeout 5 $G push", INDIRECT],
  ]);
  for (const c of ["echo git commit", "docker run --rm alpine/git log", "[ -f x ] && git status", "rg git src"])
    assert.deepEqual(run(c), [], c);
});

// K1 security delta 6: PS tırnak dışı backtick kaçışı, kelime ortası `@'`, backtick sonrası `#`, başlatıcıdaki tüm git
// adayları ve komut dizgesi, tırnaklı ikamedeki git
test("sec6 S6-1…S6-6: PS kaçışlı tırnak, `a@'`, `` `x`# ``, başlatıcı git adayları, `\"$(git …)\"`", () => {
  blocks(
    [
      ["Write-Host `\"x`\"\n$m = @'\nADR'ye\n'@\ngit commit -m \"Added stuff.\"", /Conventional Commits/],
      ["echo a@'\nx'; git commit -m \"Added stuff.\"; echo 'z\n'@", /Conventional Commits/],
    ],
    "PowerShell",
  );
  blocks([
    ['echo `date +%s`#; git commit -m "Added stuff."', /Conventional Commits/],
    ['docker run -v C:/o:/git --label log alpine/git commit -m "Added stuff."', /başlatıcı/],
    ["winpty git -c core.fsmonitor=x status", GIT_C],
    ["script -qc 'git commit -m x' /dev/null", /başlatıcı/],
    [`echo "$(git -C . commit -m 'Added stuff.')"`, /Conventional Commits/],
  ]);
  for (const c of ['docker run --rm -v "$PWD":/git alpine/git log', "docker run --rm -w /git alpine/git status"])
    assert.deepEqual(run(c), [], c);
});

// K1 security delta 7 (S12 regresyon): ifade içi here-string, kaçışlı yönlendirme işleci, başlatıcıdaki kaçışlı/alias alt komut
test("sec7 S7-1…S7-3: `+@'`/`]@'` here-string, `\\>|` / `\\<&` kaçışlı, `flock l git c\\ommit`, `winpty git ci`", () => {
  blocks(
    [
      ["$m = \"a\"+@'\nK1'in notu\n'@; git commit -m \"Added stuff.\"", /Conventional Commits/],
      ["$m = [string]@'\nK1'in notu\n'@; git commit -m \"Added stuff.\"", /Conventional Commits/],
    ],
    "PowerShell",
  );
  blocks([
    ['echo \\>| git commit -m "Added stuff."', /Conventional Commits/],
    ["flock /tmp/l git c\\ommit -m x", /başlatıcı/],
    ["winpty git ci -m x", /başlatıcı/],
  ]);
});

// K1 security delta 8 (S12 regresyon): here-string yalnızca ifade başı biçimlerinde; PS `select { … }` betik bloğu çalıştırır
test("sec8 S8-1/S8-2: `a-@'` / `a.@'` / `a@@'` / `ş@'` here-string değil; PS `select { git commit … }` başlatıcı", () => {
  blocks(
    [
      ...["a-@'", "a.@'", "a@@'", "ş@'"].map((w) => [`echo ${w}\nx'; git commit -m "Added stuff."; echo 'z\n'@`, /Conventional Commits/]),
      ['1 | select { git commit -m "feat(x): y" }', /başlatıcı/],
    ],
    "PowerShell",
  );
  // S7-1 komşuları hâlâ here-string: `"a"+@'`, `[string]@'`, `-Value:@'`
  assert.deepEqual(run("$m = \"a\"+@'\nK1'in notu\n'@\ngit status", {}, "PowerShell"), []);
  assert.deepEqual(run("Set-Content x -Value:@'\nK1'in notu\n'@\ngit status", {}, "PowerShell"), []);
  // S8 kontrolü LOW-1: satır devamı (`` `⏎ ``) sonrası here-string yine tanınır
  blocks([["Set-Content x -Value `\n@'\nK1'in notu\n'@\ngit commit -m \"Added stuff.\"", /Conventional Commits/]], "PowerShell");
});

test("N1/N2/N4/N16 izinli komşular: gerçek heredoc gövdesi, $(cat <<EOF) mesajı, tam seçenekler, pnpm exec <araç>", () => {
  for (const c of [
    "git commit -F - <<'EOF'\nfeat(x): y\n\ngit push hakkında not\nEOF",
    "git commit -m \"$(cat <<'EOF'\nfeat(x): y\nEOF\n)\"",
    "cat <<'EOF' > /dev/null\nveri satırı\nEOF",
    'git commit --allow-empty -m "feat(x): y"',
    "git reset --quiet HEAD -- a.ts",
    "git branch --contains abc1234",
    "git checkout --track origin/x",
    "pnpm exec vitest run",
    "pnpm exec tsc --noEmit",
    "pnpm test \\\n  --filter x",
  ])
    assert.deepEqual(run(c), [], c);
});

test("K1 tur 3 izinli komşular: --no-pager, core.pager okuma, betik stdin girdisi, pwsh -File argümanı, sed/awk", () => {
  for (const [c, tool] of [
    ["git --no-pager log -1", "Bash"],
    ["git config --get core.pager", "Bash"],
    ["bash scripts/x.sh < input.txt", "Bash"],
    ["pwsh -File scripts/x.ps1 -e", "Bash"],
    ["sed 's/one/two/g' f.txt", "Bash"],
    ["awk '{ print $1 }' f.txt", "Bash"],
    ["NODE_OPTIONS=--max-old-space-size=4096 pnpm build", "Bash"],
    ['git log --format="%h %s" -3', "Bash"],
    ['git -C "C:/x/wt" status --short', "Bash"],
    ["& node scripts/x.mjs", "PowerShell"],
    ['& "C:/Program Files/nodejs/node.exe" scripts/x.mjs', "PowerShell"],
    ["git add .", "PowerShell"],
  ])
    assert.deepEqual(run(c, {}, tool), [], `${tool}: ${c}`);
});

test("BG-85: git add --pathspec-from-file — stdin yasak, dosya önceden olmalı, dry-run çevrilmiş yolla koşar", () => {
  assert.ok(run("git add --pathspec-from-file=-").some((p) => /stdin/.test(p)));
  const missing = run("git add --pathspec-from-file=paths.txt", { exists: () => false });
  assert.ok(missing.some((p) => /AYRI bir adımda/.test(p)), JSON.stringify(missing));
  const fio = io();
  evaluate({ tool_name: "Bash", tool_input: { command: "git add --pathspec-from-file paths.txt" } }, cfg, fio, ROOT);
  assert.ok(fio.calls.some((c) => c.key === "add --dry-run --pathspec-from-file=paths.txt"), JSON.stringify(fio.calls));
});
