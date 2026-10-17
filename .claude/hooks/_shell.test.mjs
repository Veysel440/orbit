// node --test .claude/hooks/_shell.test.mjs — kabuk ayrıştırıcısının doğrudan tablolu testleri (K1 arch m1/m6).
// Tüketici testleri (commit-guard / file-guard / db-guard) davranışı; bunlar ayrıştırıcının kendi sözleşmesini kilitler.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  cmdName,
  commandBodies,
  gitCommand,
  HD,
  psHereStrings,
  quotedSubstitutions,
  skipPrefix,
  splitSegments,
  stripHeredocs,
  stripPrefix,
  tokenize,
} from "./_shell.mjs";

test("stripHeredocs: girdi → { text, bodies } tablosu", () => {
  const cases = [
    // [ad, girdi, beklenen metin, beklenen gövdeler]
    ["basit", "cat <<EOF\na\nb\nEOF\necho x", `cat <<EOF ${HD(0)}\necho x`, ["a\nb"]],
    ["tırnaklı ayraç", "cat <<'EOF'\n$x\nEOF", `cat <<'EOF' ${HD(0)}`, ["$x"]],
    ["<<- ve girintili kapanış", "cat <<-EOF\n\ta\n\tEOF", `cat <<-EOF ${HD(0)}`, ["\ta"]],
    ["aynı satırda iki heredoc", "x <<A <<B\n1\nA\n2\nB", `x <<A ${HD(0)} <<B ${HD(1)}`, ["1", "2"]],
    ["kapanmayan heredoc metnin sonuna kadar", "cat <<EOF\na\nb", `cat <<EOF ${HD(0)}`, ["a\nb"]],
    ["`EOF)` kapanışı: `)` metinde kalır", 'x="$(cat <<EOF\na\nEOF\n)"', `x="$(cat <<EOF ${HD(0)}\n)"`, ["a"]],
    ["$(cat <<EOF) çift tırnak içinde", 'git commit -m "$(cat <<\'EOF\'\nfeat: x\nEOF\n)"', `git commit -m "$(cat <<'EOF' ${HD(0)}\n)"`, ["feat: x"]],
    ["çift tırnak içindeki << heredoc değil", 'echo "<<EOF"\nls', 'echo "<<EOF"\nls', []],
    ["tek tırnak içindeki << heredoc değil", "echo '<<EOF'\nls", "echo '<<EOF'\nls", []],
    ["yorumdaki << heredoc değil", "# <<EOF\nls", "# <<EOF\nls", []],
    ["here-string heredoc değil", "cat <<< x\nls", "cat <<< x\nls", []],
    ["aritmetik kaydırma heredoc değil", "echo $((a<<EOF))\nls", "echo $((a<<EOF))\nls", []],
    ["parametre açılımı heredoc değil", "echo ${x/<<EOF/}\nls", "echo ${x/<<EOF/}\nls", []],
    ["ANSI-C tırnak heredoc değil", "echo $'\\'<<EOF'\nls", "echo $'\\'<<EOF'\nls", []],
    ["alt kabuk parantezi $( bağlamını kapatmaz", 'echo "$( (true); echo "<<EOF")"\nls', 'echo "$( (true); echo "<<EOF")"\nls', []],
    ["ayraç tam kelime + tırnak çözülür", 'cat <<E"O"F\nE\nEOF\nls', `cat <<E"O"F ${HD(0)}\nls`, ["E"]],
    ["satır devamı birleşir", "git \\\ncommit -m x", "git commit -m x", []],
    ["tek tırnak içinde devam yok", "echo 'a\\\nb'", "echo 'a\\\nb'", []],
  ];
  for (const [name, input, text, bodies] of cases) {
    const r = stripHeredocs(input);
    assert.deepEqual({ text: r.text, bodies: r.bodies }, { text, bodies }, name);
    assert.equal(r.quoted.length, bodies.length, `${name}: quoted[] gövde başına`);
  }
});

test("stripHeredocs.quoted: tırnaklı/kaçışlı ayraç (bash gövdede ikame yapmaz) ↔ tırnaksız; `$'E'` ayracı çözülür", () => {
  assert.deepEqual(stripHeredocs("cat <<'A' <<\"B\" <<\\C <<D\n1\nA\n2\nB\n3\nC\n4\nD").quoted, [true, true, true, false]);
  assert.deepEqual(stripHeredocs("cat <<$'E'\nx\nE\nls").bodies, ["x"]);
});

test("commandBodies: commit/tag/notes mesajı dışındaki gövdeler", () => {
  const { text, bodies } = stripHeredocs("git commit -F - <<'EOF'\nfeat: x\nEOF\ncat <<EOF > f\ngit push\nEOF");
  assert.deepEqual(commandBodies(text, bodies), ["git push"]);
});

test("splitSegments / tokenize: ANSI-C `$'…'` tırnağı (kaçışlı `\\'` kapatmaz)", () => {
  assert.deepEqual(
    splitSegments("echo $'a\\'b'; ls").map((s) => s.raw.trim()),
    ["echo $'a\\'b'", "ls"],
  );
  assert.deepEqual(tokenize("echo $'a\\'b' $'x\\ty'"), ["echo", "a'b", "x\ty"]);
});

test("skipPrefix: tüm tüketiciler aynı tablo — sarmalayıcı seçenekleri, env işlemleri, bilinmeyen seçenek", () => {
  // [girdi, beklenen baş, bilinmeyen seçenek var mı]
  const cases = [
    ["nice -n 5 git commit", "git", false],
    ["env -i git add x", "git", false],
    ["env -u A -C /tmp git status", "git", false],
    ["command -p git commit", "git", false],
    ["time -f %e git log", "git", false],
    ["exec -a x git log", "git", false],
    ["/usr/bin/nice -n 5 git log", "git", false],
    ["timeout -k 2 5 git log", "git", false],
    ["X=1 nohup -- git log", "git", false],
    ["nice --bogus 5 git log", null, true],
  ];
  for (const [cmd, head, unknown] of cases) {
    const words = tokenize(cmd);
    const r = skipPrefix(words);
    assert.equal(r.unknown !== null, unknown, `${cmd}: bilinmeyen`);
    if (head) assert.equal(cmdName(words[r.i]), head, `${cmd}: baş`);
    if (head) assert.equal(cmdName(stripPrefix(words)[0]), head, `${cmd}: stripPrefix`);
  }
  const ops = skipPrefix(tokenize("A=1 env -u A -i B=2 psql")).ops;
  assert.deepEqual(ops, [{ set: "A=1" }, { unset: "A" }, { clear: true }, { set: "B=2" }]);
  assert.deepEqual(skipPrefix(tokenize("sudo -u postgres psql")).wrappers, [{ name: "sudo", at: 0 }]);
  assert.deepEqual(skipPrefix(tokenize("2>/dev/null < x.sql psql")).redirs, ["2>/dev/null", "<", "x.sql"]);
});

test("splitSegments yorum kümesi bash'inkinin alt kümesi: `a\\ #`, backtick içi, `${x:- #}`, `\\f#`, `$(x)#` yorum değil (K1 sec5 R1)", () => {
  const sees = (cmd, opts) => splitSegments(cmd, opts).some((s) => /git push/.test(s.raw));
  for (const c of ["echo a\\ #; git push", "echo `true #`; git push", "echo ${x:- #}; git push", "echo \f#; git push", "echo $(x)#; git push"])
    assert.ok(sees(c), JSON.stringify(c));
  assert.ok(!sees("echo a # git push"), "gerçek yorum yine atılır");
});

test("psHereStrings: yalnızca kod bağlamı; `` `\" `` dengesi korunur (K1 sec5 R3/R4)", () => {
  const sees = (cmd) => splitSegments(psHereStrings(cmd), { ps: true }).some((s) => /git push/.test(s.raw));
  assert.ok(sees('echo @"\n`"\n"@ ; git push origin main ; echo "x"'), "R3");
  assert.ok(sees("# @'\ngit push origin main ; echo\n'@ x'"), "R4 yorum");
  assert.ok(sees("echo \"@'\"\ngit push origin main\n'@ x'"), "R4 dizge");
});

test("quotedSubstitutions: PowerShell'de `\\` kaçış değil — `\"$(Split-Path C:\\)\"` kapanışta biter (K1 arch7 R2)", () => {
  assert.deepEqual(quotedSubstitutions('echo "$(Split-Path C:\\)"; ls', { ps: true }), ["Split-Path C:\\"]);
  assert.deepEqual(quotedSubstitutions('echo "$(echo \\); ls)"'), ["echo \\); ls"]);
});

test("skipPrefix: env -C / sudo -D dizin değiştirir (K1 sec5 R5)", () => {
  assert.deepEqual(skipPrefix(tokenize("env -C ../wt git commit")).ops, [{ chdir: "../wt" }]);
  assert.deepEqual(skipPrefix(tokenize("sudo -D /x git commit")).ops, [{ chdir: "/x" }]);
});

test("cmdName / stripPrefix / gitCommand: yol, harf, .exe; sarmalayıcı; global seçenek ve -c değerleri", () => {
  assert.equal(cmdName("/usr/bin/ENV"), "env");
  assert.equal(cmdName("C:\\Program Files\\Git\\cmd\\git.exe"), "git");
  assert.deepEqual(stripPrefix(["X=1", "/usr/bin/env", "nice", "git", "status"]), ["git", "status"]);
  assert.deepEqual(stripPrefix(["timeout", "-k", "2", "--foreground", "5", "git", "push"]), ["git", "push"]);
  const g = gitCommand(tokenize('git -C "C:/x" -P -c color.ui=never -ccore.pager=x log -1'));
  assert.deepEqual(
    { sub: g.sub, chdirs: g.chdirs, configs: g.configs, args: g.args },
    { sub: "log", chdirs: ["C:/x"], configs: ["color.ui=never", "core.pager=x"], args: ["-1"] },
  );
});
