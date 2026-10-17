// node --test .claude/hooks/stop-gate.test.mjs — Stop kapısı (saf: git/pnpm/eslint enjekte; K1 arch M5 + sec L6).
import { test } from "node:test";
import assert from "node:assert/strict";

import { handle, STOP_DEFAULTS } from "./stop-gate.mjs";

const ROOT = process.platform === "win32" ? "C:\\repo" : "/repo";
const fail = (stdout, extra = {}) => Object.assign(new Error("x"), { stdout, stderr: "", ...extra });
const TIMEOUT = () => fail("", { code: "ETIMEDOUT" });

/** Sahte bağımlılıklar; `calls` her çağrıyı ve verilen zaman aşımını kaydeder. */
function deps(over = {}) {
  let clock = 0;
  const calls = [];
  return {
    calls,
    env: { CLAUDE_PROJECT_DIR: ROOT },
    changedTs: () => over.changed ?? ["apps/api/src/a.ts"],
    exists: () => true,
    eslintBin: () => (over.noEslint ? null : "/eslint.js"),
    now: () => clock,
    typecheck: (_root, timeout) => {
      calls.push(["typecheck", timeout]);
      clock += over.typecheckMs ?? 1_000;
      if (over.typecheck) throw over.typecheck;
    },
    eslint: (_root, _bin, files, timeout) => {
      calls.push(["eslint", timeout, files.length]);
      if (over.eslint) throw over.eslint;
    },
    // K1.1 tespit katmanı: kilit durumu ve korunan yollardaki git değişikliği sahte (gerçek işaret/git okunmaz)
    lockState: () => over.lock ?? { open: false },
    protectedChanges: () => over.protectedChanged ?? [],
    lockedMigrations: () => over.locked ?? [],
    notify: (type) => calls.push(["notify", type]),
  };
}
const gc = (stopGate = {}) => ({ stopGate: { ...STOP_DEFAULTS, ...stopGate } });

test("temiz ağaç ve stop_hook_active: hiçbir şey koşmadan geçer", () => {
  const clean = deps({ changed: [] });
  assert.deepEqual(handle({}, clean, gc()), { action: "allow" });
  assert.deepEqual(clean.calls, []);
  const active = deps();
  assert.deepEqual(handle({ stop_hook_active: true }, active, gc()), { action: "allow" });
  assert.deepEqual(active.calls, []);
});

test("typecheck kırmızı → block (exit 2 metni son satırları ve dosyaları taşır)", () => {
  const d = deps({ typecheck: fail("a.ts(1,1): error TS2322") });
  const r = handle({}, d, gc());
  assert.equal(r.action, "block");
  assert.match(r.text, /^typecheck KIRMIZI\./);
  assert.match(r.text, /TS2322/);
  assert.match(r.text, /apps\/api\/src\/a\.ts/);
});

test("typecheck zaman aşımı → fail-open (Stop kilitlenmez); eslint koşmaz", () => {
  const d = deps({ typecheck: TIMEOUT() });
  assert.deepEqual(handle({}, d, gc()), { action: "allow" });
  assert.deepEqual(d.calls.map(([n]) => n), ["typecheck"]);
});

test("eslint kırmızı → block; eslint zaman aşımı → yok sayılır", () => {
  assert.match(handle({}, deps({ eslint: fail("1 error") }), gc()).text, /eslint \(değişen dosyalar\) KIRMIZI/);
  assert.deepEqual(handle({}, deps({ eslint: TIMEOUT() }), gc()), { action: "allow" });
});

test("maxLintFiles aşılırsa, lint kapalıysa ya da eslint yoksa eslint koşmaz", () => {
  const many = deps({ changed: Array.from({ length: 51 }, (_, i) => `a${i}.ts`) });
  handle({}, many, gc({ maxLintFiles: 50 }));
  assert.deepEqual(many.calls.map(([n]) => n), ["typecheck"]);
  const off = deps();
  handle({}, off, gc({ lint: false }));
  assert.deepEqual(off.calls.map(([n]) => n), ["typecheck"]);
  const none = deps({ noEslint: true });
  assert.deepEqual(handle({}, none, gc()), { action: "allow" });
});

test("L6: timeoutMs TOPLAM bütçe — eslint kalan süreyle sınırlı, 5 s altında atlanır", () => {
  const d = deps({ typecheckMs: 150_000 });
  handle({}, d, gc({ timeoutMs: 170_000 }));
  assert.deepEqual(d.calls, [["typecheck", 170_000], ["eslint", 20_000, 1]]);
  const late = deps({ typecheckMs: 167_000 });
  handle({}, late, gc({ timeoutMs: 170_000 }));
  assert.deepEqual(late.calls.map(([n]) => n), ["typecheck"]);
  const early = deps({ typecheckMs: 1_000 });
  handle({}, early, gc({ timeoutMs: 170_000 }));
  assert.equal(early.calls[1][1], 60_000, "eslint tavanı 60 s");
});

// K1.1 delta 3 — tespit katmanı (kabuk ayrıştırmaz): senin açmadığın kilit ve sessiz kapı değişikliği görünür olsun
const UNTIL = new Date(2026, 9, 17, 14, 35); // yerel saat

test("K1.1 tespit: kilit AÇIK → her Stop'ta (temiz ağaç ve stop_hook_active dahil) bitiş saatli satır; alarm değil", () => {
  for (const input of [{}, { stop_hook_active: true }]) {
    const d = deps({ changed: [], lock: { open: true, until: UNTIL } });
    const r = handle(input, d, gc());
    assert.equal(r.action, "notice", JSON.stringify(r));
    assert.match(r.text, /kapı kilidi AÇIK — bitiş 14:35/);
    assert.ok(!d.calls.some(([n]) => n === "notify"), "açık kilit sesli uyarı değil");
  }
});

test("K1.1 tespit: kilit KAPALI + korunan yolda git değişikliği → yüksek sesli uyarı (satır + notify)", () => {
  const d = deps({ changed: [], protectedChanged: [".claude/hooks/x.tmp"] });
  const r = handle({}, d, gc());
  assert.equal(r.action, "notice", JSON.stringify(r));
  assert.match(r.text, /KAPI KİLİDİ KAPALI.*\.claude\/hooks\/x\.tmp/);
  assert.deepEqual(d.calls.filter(([n]) => n === "notify"), [["notify", "gate_lock_alarm"]]);
});

test("K1.1 tespit: typecheck kırmızıyken uyarı block metnine eklenir; kilit kapalı + korunan yol temiz → eski davranış", () => {
  const d = deps({ typecheck: fail("a.ts(1,1): error TS2322"), protectedChanged: [".mcp.json"] });
  const r = handle({}, d, gc());
  assert.equal(r.action, "block");
  assert.match(r.text, /KAPI KİLİDİ KAPALI.*\.mcp\.json/);
  assert.match(r.text, /TS2322/);
  assert.deepEqual(handle({}, deps({ changed: [] }), gc()), { action: "allow" });
});

test("K1.1 S13 tespit: kilitli migration değişikliği kilit açıkken de yüksek sesli uyarı (satır + notify)", () => {
  const M = "packages/db/migrations/0001_outbox.sql";
  for (const lock of [{ open: false }, { open: true, until: UNTIL }]) {
    const d = deps({ changed: [], lock, locked: [M], protectedChanged: [M] });
    const r = handle({ stop_hook_active: true }, d, gc());
    assert.equal(r.action, "notice", JSON.stringify(r));
    assert.match(r.text, /KİLİTLİ MIGRATION değişti: packages\/db\/migrations\/0001_outbox\.sql/);
    assert.deepEqual(d.calls.filter(([n]) => n === "notify"), [["notify", "gate_lock_alarm"]]);
  }
});

test("git okunamazsa (null) kapı yine typecheck koşar", () => {
  const d = deps();
  d.changedTs = () => null;
  assert.deepEqual(handle({}, d, gc()), { action: "allow" });
  assert.deepEqual(d.calls.map(([n]) => n), ["typecheck"]);
});
