// node --test .claude/hooks/_indirect.test.mjs — dolaylı çalıştırma tespitinin doğrudan testleri (K1 arch delta 3 #6).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { checkGitAbbrevs, checkGitConfigs, checkPowerShell, checkQuotedWords } from "./_indirect.mjs";
import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { gitCommand, psStripEscapes, splitSegments, tokenize } from "./_shell.mjs";

const cfg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const gits = (cmd) => splitSegments(cmd).map((s) => gitCommand(tokenize(s.raw))).filter(Boolean);

test("checkGitAbbrevs: yalnızca alt komutun yıkıcı seçeneklerinin ≥ 3 karakterlik öneki", () => {
  assert.match(checkGitAbbrevs(gits("git reset --har HEAD"))[0], /`--har` ≡ `--hard`/);
  assert.match(checkGitAbbrevs(gits("git branch --mo a b"))[0], /`--mo` ≡ `--move`/);
  assert.deepEqual(checkGitAbbrevs(gits("git reset --hard HEAD")), [], "tam ad kuralın işi");
  assert.deepEqual(checkGitAbbrevs(gits("git log --forc")), [], "log'da yıkıcı liste yok");
  assert.deepEqual(checkGitAbbrevs(gits("git reset --")), []);
});

test("checkGitConfigs: izin listesi harf duyarsız; boş ve liste dışı anahtar engel", () => {
  assert.deepEqual(checkGitConfigs(gits("git -c Color.UI=never -c core.longpaths=true status"), cfg), []);
  assert.match(checkGitConfigs(gits("git -c core.pager=x log"), cfg)[0], /git -c core\.pager/);
  assert.match(checkGitConfigs(gits("git -c =x status"), cfg)[0], /git -c <boş>/);
});

test("psStripEscapes: tırnak dışı backtick soyulur, backtick⏎ devam; çift tırnak içi korunur", () => {
  assert.equal(psStripEscapes("g`it push"), "git push");
  assert.equal(psStripEscapes("git `\npush"), "git push");
  assert.equal(psStripEscapes('echo "a`u{70}"'), 'echo "a`u{70}"');
  assert.equal(psStripEscapes("echo 'a`b'"), "echo 'a`b'");
});

test("checkPowerShell: çağrı operatörü yalnız literal ile; Start-Process/Invoke-Command baş komut", () => {
  const ps = (cmd) => checkPowerShell(cmd, splitSegments(cmd));
  assert.deepEqual(ps("& node scripts/x.mjs"), []);
  assert.deepEqual(ps('& "C:/Program Files/nodejs/node.exe" x.mjs'), []);
  assert.equal(ps("& $g push").length, 1);
  assert.equal(ps("& (Get-Command git) push").length, 1);
  assert.match(ps("Start-Process git")[0], /Start-Process/);
  assert.deepEqual(ps("git add ."), [], "`. ` sonunda hedef yok");
});

test("checkQuotedWords: boşluksuz tırnaklı kelime çözülür, cümle yer tutucu, bulunan tekrar yazılmaz", () => {
  const q = (cmd, found) => checkQuotedWords(splitSegments(cmd), cfg, found);
  assert.match(q('git reset "--hard"')[0], /reset --hard.*tırnaklı\/kaçışlı kelime çözüldü/);
  assert.deepEqual(q('git commit -m "push the thing"'), [], "boşluklu metin yer tutucu");
  const first = q("rm '-rf' x");
  assert.deepEqual(q("rm '-rf' x", [first[0].replace(/ \(tırnaklı.*$/, "")]), [], "bulunan tekrar yazılmaz");
});
