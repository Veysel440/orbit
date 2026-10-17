// node --test .claude/hooks/notify.test.mjs — Notification hook'u (izin isteği / 60 s boşta).
// Hook geçici bir `<tmp>/.claude/hooks/` kopyasında alt süreç olarak koşar; ses ORBIT_NOTIFY_SILENT=1 ile kapalı.
// Sözleşme: her durumda exit 0 + boş stdout; günlüğe yalnızca zaman damgası + bildirim türü (mesaj metni değil).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { beepCommand } from "./notify.mjs";
import { hookEnv } from "./_testenv.mjs";

const SRC = fileURLToPath(new URL("./notify.mjs", import.meta.url));

test("ses komutu mutlak yol (Windows çalışma dizinindeki powershell.exe'yi çalıştırmaz)", () => {
  const [win] = beepCommand("win32", { SystemRoot: "C:\\Windows" });
  assert.ok(win32.isAbsolute(win), win);
  assert.equal(win, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.ok(win32.isAbsolute(beepCommand("win32", {})[0]));
  assert.ok(isAbsolute(beepCommand("darwin")[0]));
  assert.equal(beepCommand("linux"), null);
});

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "notify-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".claude", "hooks"), { recursive: true });
  const hook = join(root, ".claude", "hooks", "notify.mjs");
  copyFileSync(SRC, hook);
  const logs = join(root, ".claude", "logs");
  const log = join(logs, "notify.log");
  const run = (stdin, env = {}) => {
    const r = spawnSync(process.execPath, [hook], {
      input: typeof stdin === "string" ? stdin : JSON.stringify(stdin),
      encoding: "utf8",
      env: hookEnv({ ORBIT_NOTIFY_SILENT: "1", ...env }),
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const read = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  return { logs, run, read };
}

const assertSilent = (r, label) => {
  assert.equal(r.status, 0, `${label}: exit ${r.status} (stderr: ${r.stderr})`);
  assert.equal(r.stdout, "", `${label}: stdout boş olmalı`);
};

test("izin isteği ve boşta: satır = ISO zaman damgası + tür; mesaj metni yazılmaz", (t) => {
  const s = sandbox(t);
  for (const notification_type of ["permission_prompt", "idle_prompt"])
    assertSilent(
      s.run({
        hook_event_name: "Notification",
        notification_type,
        message: "Claude needs your permission to use Bash: DATABASE_URL=postgres://x",
      }),
      notification_type,
    );
  const lines = s.read().split("\n").filter(Boolean);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z permission_prompt$/);
  assert.match(lines[1], /^\S+Z idle_prompt$/);
  assert.ok(!s.read().includes("postgres"));
});

test("tür güvenli değilse '?' yazılır", (t) => {
  const s = sandbox(t);
  assertSilent(s.run({ hook_event_name: "Notification", notification_type: "x\ny z" }), "garip tür");
  assert.match(s.read(), /^\S+Z \?\n$/);
});

test("fail-open: bozuk/boş JSON, eksik alan, yazılamayan günlük, iç hata → exit 0, stdout boş", (t) => {
  const s = sandbox(t);
  for (const input of ["", "{", "null", "[]", {}, { notification_type: 5 }])
    assertSilent(s.run(input), `girdi ${JSON.stringify(input)}`);
  const before = s.read();
  assertSilent(s.run({ notification_type: "idle_prompt" }, { ORBIT_HOOK_TEST_FAULT: "throw" }), "throw");
  // istisna handle'dan önce oluştu → yeni satır yok (enjeksiyon gerçekten hata yolundan geçti)
  assert.equal(s.read(), before);
  // ayrık promise reddi: handle aynı tick'te koşabilir; sözleşme yalnızca exit 0 + boş stdout
  assertSilent(s.run({ notification_type: "idle_prompt" }, { ORBIT_HOOK_TEST_FAULT: "reject" }), "reject");
  rmSync(s.logs, { recursive: true, force: true });
  writeFileSync(s.logs, "dizin değil");
  assertSilent(s.run({ notification_type: "idle_prompt" }), "yazılamayan günlük");
});
