// node --test .claude/hooks/_lib.test.mjs — ortak iskelet sözleşmesi (BG-88).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canonicalPath,
  commandDir,
  emit,
  gateLockPath,
  gateLockState,
  gateWatch,
  isInside,
  lockedMigrationPaths,
  porcelainPaths,
  projectRoot,
  protectedPaths,
  protectedStatusArgs,
  samePath,
} from "./_lib.mjs";

// K1.1 BL-243: kapı kilidi işareti — yalnızca düzenli dosya, süresi dolmamış, `expires − birthtime ≤ 15 dk`
test("gateLockState: işaret yok / süresi dolmuş / üst sınırı aşan / sembolik bağ / bozuk → KAPALI; geçerli → AÇIK", () => {
  const gc = { gateLock: { marker: "{home}/.orbit-gate/unlock", maxMinutes: 15 } };
  const T0 = Date.parse("2026-10-17T12:00:00Z");
  const MIN = 60_000;
  const file = (o = {}) => ({ isFile: () => !o.link, isSymbolicLink: () => Boolean(o.link), birthtimeMs: o.born ?? T0, ctimeMs: T0 });
  const state = (st, body, now) =>
    gateLockState(gc, {
      home: "/h",
      now,
      lstat: () => {
        if (!st) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return st;
      },
      read: () => body,
    });
  const exp = (m) => JSON.stringify({ expires: new Date(T0 + m * MIN).toISOString() });
  assert.equal(gateLockPath(gc, "/h").replace(/\\/g, "/").endsWith("/h/.orbit-gate/unlock"), true);
  assert.equal(state(null, "", T0).open, false, "işaret yok");
  assert.equal(state(file(), exp(10), T0 + 5 * MIN).open, true, "geçerli");
  assert.equal(state(file(), exp(10), T0 + 11 * MIN).open, false, "süresi dolmuş");
  assert.equal(state(file(), exp(60), T0 + 5 * MIN).open, false, "üst sınırı aşan (içerik düzenlenip uzatılmış)");
  assert.equal(state(file({ link: true }), exp(10), T0 + MIN).open, false, "sembolik bağ");
  assert.equal(state(file(), "bozuk", T0 + MIN).open, false, "bozuk içerik");
  assert.equal(state(file({ born: T0 + 30 * MIN }), exp(10), T0).open, false, "oluşturma zamanı expires'tan sonra");
});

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
  // K1.1 tespit katmanı: kullanıcıya görünen satır (systemMessage) — Stop'ta tek başına, SessionStart'ta bağlamla birlikte
  k = sink();
  assert.equal(emit("h", { action: "notice", text: "kilit açık" }, k.io), 0);
  assert.deepEqual(JSON.parse(k.s.out), { systemMessage: "[h] kilit açık" });
  k = sink();
  assert.equal(emit("h", { action: "context", text: "x", notice: "n" }, k.io), 0);
  assert.deepEqual(JSON.parse(k.s.out), {
    systemMessage: "[h] n",
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "x" },
  });
});

// K1.1 delta 3 — tespit katmanı (kabuk ayrıştırmaz): kilit durumu + korunan yollardaki git değişikliği
test("tespit katmanı: korunan yol listesi (protectedAsk ∪ alwaysDeny), git status argümanları, porcelain çözümü", () => {
  const gc = { protectedAsk: [".claude/hooks/", ".mcp.json"], gateLock: { alwaysDeny: ["scripts/k.mjs"] } };
  assert.deepEqual(protectedPaths(gc), [".claude/hooks/", ".mcp.json", "scripts/k.mjs"]);
  assert.deepEqual(protectedStatusArgs(gc), [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ".claude/hooks/",
    ".mcp.json",
    "scripts/k.mjs",
  ]);
  assert.deepEqual(porcelainPaths(" M .claude/hooks/a.mjs\n?? .claude/hooks/x.tmp\nR  old.json -> .mcp.json\n"), [
    ".claude/hooks/a.mjs",
    ".claude/hooks/x.tmp",
    ".mcp.json",
  ]);
});

test("gateWatch: kilit AÇIK → bitiş saatli satır; KAPALI + korunan değişiklik → alarm; KAPALI + temiz/okunamaz → sessiz", () => {
  const until = new Date(2026, 9, 17, 14, 35); // yerel saat
  const open = gateWatch({ open: true, until }, []);
  assert.match(open.notice, /kapı kilidi AÇIK — bitiş 14:35/);
  assert.equal(open.alarm, false);
  assert.match(gateWatch({ open: true, until }, [".mcp.json"]).notice, /AÇIK/, "açıkken değişiklik beklenen iş");
  const alarm = gateWatch({ open: false }, [".claude/hooks/x.tmp"]);
  assert.equal(alarm.alarm, true);
  assert.match(alarm.notice, /KAPI KİLİDİ KAPALI.*\.claude\/hooks\/x\.tmp/);
  assert.deepEqual(gateWatch({ open: false }, []), { notice: null, alarm: false });
  assert.deepEqual(gateWatch({ open: false }, null), { notice: null, alarm: false });
  const many = gateWatch({ open: false }, Array.from({ length: 12 }, (_, i) => `.claude/hooks/f${i}`));
  assert.match(many.notice, /\(\+2\)/);
});

// K1.1 S13: kilitli migration'lar tespit katmanında — kilit durumundan BAĞIMSIZ
test("lockedMigrationPaths: lockedRef manifesti → HEAD → çalışma kopyası; okunamazsa null", () => {
  const gc = {
    migrations: { dir: "packages/db/migrations", manifest: "packages/db/migrations/checksums.json", namePattern: "^(\\d{4})_[a-z0-9_]+\\.sql$" },
  };
  const M = JSON.stringify({ "0001_outbox.sql": "aa", "0007_x.sql": "cc" });
  const show = (map) => (ref) => map[ref] ?? null;
  assert.deepEqual(lockedMigrationPaths(gc, { gitShow: show({ "origin/main": M }), readFile: () => null, root: "/r" }), [
    "packages/db/migrations/0001_outbox.sql",
    "packages/db/migrations/0007_x.sql",
  ]);
  assert.equal(lockedMigrationPaths(gc, { gitShow: show({ HEAD: M }), readFile: () => null, root: "/r" }).length, 2, "HEAD'e düşer");
  assert.equal(lockedMigrationPaths(gc, { gitShow: show({}), readFile: () => "bozuk", root: "/r" }), null);
  assert.deepEqual(protectedStatusArgs({ protectedAsk: [".mcp.json"] }, ["m/0001_a.sql"]).slice(-2), [".mcp.json", "m/0001_a.sql"]);
});

test("gateWatch: kilitli migration değişikliği kilit AÇIK ya da KAPALI → alarm; korunan yol satırıyla ayrı", () => {
  const until = new Date(2026, 9, 17, 14, 35);
  const locked = ["packages/db/migrations/0001_outbox.sql"];
  for (const lock of [{ open: false }, { open: true, until }]) {
    const w = gateWatch(lock, ["packages/db/migrations/0001_outbox.sql"], locked);
    assert.equal(w.alarm, true, JSON.stringify(lock));
    assert.match(w.notice, /KİLİTLİ MIGRATION değişti: packages\/db\/migrations\/0001_outbox\.sql/);
  }
  const both = gateWatch({ open: false }, [".mcp.json", "packages/db/migrations/0001_outbox.sql"], locked);
  assert.match(both.notice, /KİLİTLİ MIGRATION.*0001_outbox/);
  assert.match(both.notice, /KAPI KİLİDİ KAPALI.*\.mcp\.json/);
  assert.doesNotMatch(both.notice, /KAPI KİLİDİ KAPALI[^\n]*0001_outbox/, "migration korunan yol listesinde tekrar edilmez");
  // yeni (kilitli olmayan) migration değişikliği alarm değil
  assert.deepEqual(gateWatch({ open: false }, [], locked), { notice: null, alarm: false });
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
