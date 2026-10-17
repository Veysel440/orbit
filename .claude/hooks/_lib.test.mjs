// node --test .claude/hooks/_lib.test.mjs — ortak iskelet sözleşmesi (BG-88).
import { test } from "node:test";
import assert from "node:assert/strict";

import { canonicalPath, commandDir, emit, isInside, projectRoot, samePath } from "./_lib.mjs";

const sink = () => {
  const s = { out: "", err: "" };
  return { s, io: { out: { write: (x) => (s.out += x) }, err: { write: (x) => (s.err += x) } } };
};

test("emit: deny/feedback exit 2 + stderr; ask stdout JSON exit 0; context stdout; allow sessiz", () => {
  let k = sink();
  assert.equal(emit("h", { action: "deny", reasons: ["a"] }, k.io), 2);
  assert.match(k.s.err, /\[h\] ENGELLENDİ\n - a/);
  assert.equal(k.s.out, "");
  k = sink();
  assert.equal(emit("h", { action: "feedback", reasons: ["b"] }, k.io), 2);
  assert.match(k.s.err, /UYARI/);
  k = sink();
  assert.equal(emit("h", { action: "ask", reason: "c" }, k.io), 0);
  const j = JSON.parse(k.s.out);
  assert.equal(j.hookSpecificOutput.permissionDecision, "ask");
  assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse");
  k = sink();
  assert.equal(emit("h", { action: "context", text: "x" }, k.io), 0);
  assert.equal(k.s.out, "x\n");
  k = sink();
  assert.equal(emit("h", { action: "allow" }, k.io), 0);
  assert.equal(k.s.out + k.s.err, "");
  k = sink();
  assert.equal(emit("h", { action: "block", text: "typecheck KIRMIZI." }, k.io), 2);
  assert.equal(k.s.err, "[h] typecheck KIRMIZI.\n");
  assert.equal(k.s.out, "");
});

const P = process.platform === "win32" ? { a: "C:\\a", b: "C:\\b", c: "C:\\c" } : { a: "/a", b: "/b", c: "/c" };

test("projectRoot: CLAUDE_PROJECT_DIR → girdi cwd → süreç cwd; commandDir: girdi cwd → CLAUDE_PROJECT_DIR", () => {
  assert.equal(projectRoot({ cwd: P.b }, { CLAUDE_PROJECT_DIR: P.a }), P.a);
  assert.equal(projectRoot({ cwd: P.b }, {}), P.b);
  assert.equal(projectRoot(null, {}), process.cwd());
  assert.equal(commandDir({ cwd: P.b }, { CLAUDE_PROJECT_DIR: P.a }), P.b);
  assert.equal(commandDir({}, { CLAUDE_PROJECT_DIR: P.a }), P.a);
  assert.equal(commandDir(null, {}), process.cwd());
});

test("canonicalPath: var olan en yakın ata çözülür + kuyruk; hiçbiri çözülmezse resolve", () => {
  // Arrange — sahte realpath: yalnızca kısa adlı kök var (uzun ada çözülür)
  const sep = process.platform === "win32" ? "\\" : "/";
  const SHORT = P.a + sep + "VCTUS~1";
  const LONG = P.a + sep + "VİCTUS";
  const realpath = (p) => {
    if (p.toLowerCase() === SHORT.toLowerCase()) return LONG;
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  // Act + Assert
  assert.equal(canonicalPath(SHORT, realpath), LONG, "var olan dizin");
  assert.equal(canonicalPath(`${SHORT}${sep}yeni${sep}x.txt`, realpath), `${LONG}${sep}yeni${sep}x.txt`, "yeni dosya");
  assert.equal(canonicalPath(`${P.c}${sep}x`, () => { throw new Error("ENOENT"); }), `${P.c}${sep}x`, "çözülemez");
});

test("isInside / samePath: Windows'ta harf duyarsız, önek tuzağı yok", () => {
  if (process.platform === "win32") {
    assert.ok(isInside("C:\\Repo\\a", "c:\\repo", "win32"));
    assert.ok(samePath("C:\\A\\b.json", "c:\\a\\B.json", "win32"));
  } else {
    assert.ok(isInside("/repo/a", "/repo"));
    assert.ok(!isInside("/repo-x/a", "/repo"), "önek tuzağı");
    assert.ok(!samePath("/a/B", "/a/b"));
  }
});
