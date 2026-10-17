// node --test .claude/hooks/content-lint.test.mjs — eklenen metinde proje kuralları.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { CONFIG_URL, compileConfig } from "./_policy.mjs";
import { GUARD_CONFIG_URL } from "./_lib.mjs";
import { buildCtx, handle } from "./content-lint.mjs";

const gc = JSON.parse(readFileSync(GUARD_CONFIG_URL, "utf8"));
const cg = compileConfig(JSON.parse(readFileSync(CONFIG_URL, "utf8")));
const ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";
const ctx = { root: ROOT, gc, cg, modules: new Set(["identity", "authz"]), platform: process.platform };
const edit = (file_path, new_string) =>
  handle({ tool_name: "Edit", tool_input: { file_path, old_string: "x", new_string } }, ctx);
const findings = (r) => (r.action === "feedback" ? r.reasons : []);
const hit = (r, re) => findings(r).some((x) => re.test(x));
const TEST = "packages/modules/authz/test/unit/a.test.ts";
const RACE = "packages/modules/identity/test/integration/group-membership.concurrency.test.ts";
const SRC = "packages/modules/authz/src/application/x.ts";
const PW12 = "Kx9m" + "Q2vL7pRt";

test("test dosyası: .only ve koşulsuz skip/todo/xit; ORBIT_MEASURE kapılısı ve ignore serbest", () => {
  assert.ok(hit(edit(TEST, "it.only('x', () => {})"), /\.only/));
  assert.ok(hit(edit(TEST, "describe.only(`x`, () => {})"), /\.only/));
  assert.ok(hit(edit(TEST, "it.skip('x', () => {})"), /skip/));
  assert.ok(hit(edit(TEST, "xit('x', () => {})"), /skip/));
  assert.ok(hit(edit(TEST, "test.todo('sonra')"), /skip/));
  assert.equal(edit(TEST, "it.skipIf(process.env.ORBIT_MEASURE !== '1')('ölçüm', () => {})").action, "allow");
  assert.equal(edit(TEST, "it.skip('x') // content-lint-ignore: platform").action, "allow");
  assert.equal(edit("apps/api/src/only.ts", "export const only = 1;").action, "allow");
});

test("kanonik kök: 8.3 kısa adlı yol repo içi sayılır ve lint edilir (K1 arch M2)", () => {
  // Arrange — sahte kanonikleştirici: kısa ad önekini uzun ada çevirir (realpathSync.native'in Windows davranışı)
  const SHORT = process.platform === "win32" ? "C:\\REPO~1" : "/repo~1";
  const canonical = (p) => (p.toLowerCase().startsWith(SHORT.toLowerCase()) ? ROOT + p.slice(SHORT.length) : p);
  const c = buildCtx({ cwd: SHORT }, { env: { CLAUDE_PROJECT_DIR: ROOT }, guardConfig: gc, commitGuardConfig: cg, canonical });
  const file = `${SHORT}${process.platform === "win32" ? "\\" : "/"}${TEST}`;
  // Act
  const r = handle({ tool_name: "Write", tool_input: { file_path: file, content: "it.only('x', () => {})" } }, c);
  // Assert
  assert.ok(hit(r, /\.only/), JSON.stringify(r));
});

test("yarış testinde sleep/setTimeout; kapılı bekleme serbest", () => {
  assert.ok(hit(edit(RACE, "await new Promise((r) => setTimeout(r, 50));"), /yarış/));
  assert.ok(hit(edit(RACE, "await sleep(100);"), /yarış/));
  assert.equal(edit(RACE, "await gate.wait(); await delay(gate);").action, "allow");
  assert.equal(edit(TEST, "await new Promise((r) => setTimeout(r, 50));").action, "allow");
});

test("ts kaçışları ve gerekçesiz eslint-disable", () => {
  assert.ok(hit(edit(SRC, "// @ts-ignore"), /ts-ignore/));
  assert.ok(hit(edit(SRC, "// @ts-expect-error"), /açıklamasız/));
  assert.equal(edit(SRC, "// @ts-expect-error — kütüphane tipi eksik (#123)").action, "allow");
  assert.ok(hit(edit(SRC, "// eslint-disable-next-line no-console"), /gerekçesiz/));
  assert.equal(edit(SRC, "// eslint-disable-next-line no-console -- CLI çıktısı").action, "allow");
});

test("modül sınırı: başka modül paketi, göreli kaçış ve derin import; contracts/core/kendi modülü serbest", () => {
  assert.ok(hit(edit(SRC, "import { x } from '@orbit/identity';"), /modül sınırı/));
  assert.ok(hit(edit(SRC, "const m = await import(\"@orbit/identity\");"), /modül sınırı/));
  assert.ok(hit(edit(SRC, "import { y } from '../../../identity/src/application/ports';"), /göreli/));
  assert.ok(hit(edit(SRC, "import { db } from '@orbit/db/src/client';"), /derin import/));
  for (const ok of [
    "import { T } from '@orbit/contracts';",
    "import { ok } from '@orbit/core';",
    "import { a } from '@orbit/authz/testing';",
    "import { b } from './ports';",
    "import { c } from '../domain/cleanup';",
  ])
    assert.equal(edit(SRC, ok).action, "allow", ok);
  assert.equal(edit("apps/api/src/server.ts", "import { m } from '@orbit/identity';").action, "allow", "uygulama katmanı modülleri birleştirir");
});

test("console.log src'de uyarı; cli/test/scripts serbest", () => {
  assert.ok(hit(edit(SRC, "console.log('x')"), /logger/));
  assert.equal(edit("packages/db/src/cli/migrate.ts", "console.log('x')").action, "allow");
  assert.equal(edit(TEST, "console.log('x')").action, "allow");
});

test("sır: commit kapısının desenleri erken uyarı verir; parçalı fikstür ve yer tutucu serbest", () => {
  assert.ok(hit(edit(SRC, `const password = "${PW12}";`), /commit kapısı/));
  assert.equal(edit(SRC, "const password = process.env.DB_PASS;").action, "allow");
  assert.equal(edit(SRC, 'const PW = "Kx9m" + "Q2vL7pRt";').action, "allow");
});

test("repo dışı, node_modules ve Write/MultiEdit biçimleri", () => {
  assert.equal(edit("/elsewhere/x.test.ts", "it.only('x')").action, "allow");
  assert.equal(edit("node_modules/x/a.test.ts", "it.only('x')").action, "allow");
  const w = handle({ tool_name: "Write", tool_input: { file_path: TEST, content: "a\nit.only('x', f)\n" } }, ctx);
  assert.ok(findings(w).some((x) => /a\.test\.ts:\+2 /.test(x)), JSON.stringify(w));
  const m = handle(
    { tool_name: "MultiEdit", tool_input: { file_path: SRC, edits: [{ new_string: "ok" }, { new_string: "// @ts-ignore" }] } },
    ctx,
  );
  assert.ok(hit(m, /ts-ignore/));
});
