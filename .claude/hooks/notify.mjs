#!/usr/bin/env node
// .claude/hooks/notify.mjs — Notification (permission_prompt | idle_prompt ≈ 60 s boşta): sesli uyarı + günlük.
//
// `.claude/logs/notify.log`'a `<ISO zaman damgası> <tür>` (mesaj metni yazılmaz — izin isteği komutu taşıyabilir).
// Ses: Windows'ta gizli, ayrık bir PowerShell `[console]::beep`, macOS'ta `afplay`; ORBIT_NOTIFY_SILENT=1 sesi kapatır.
// FAIL-OPEN: her durumda exit 0 ve boş stdout. Testler: notify.test.mjs (node --test).
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const LOG_DIR = fileURLToPath(new URL("../logs/", import.meta.url));
const LOG = join(LOG_DIR, "notify.log");
const SAFE_TYPE = /^[a-z_]{1,40}$/;

/**
 * Ses komutu — mutlak yol: Windows'ta çıplak `powershell.exe` önce çalışma dizininde (repo kökü) aranır.
 * `null` = bu platformda ses yok.
 */
export function beepCommand(platform = process.platform, env = process.env) {
  if (platform === "win32") {
    const ps = win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return [ps, ["-NoProfile", "-NonInteractive", "-Command", "[console]::beep(880,180); [console]::beep(660,220)"]];
  }
  if (platform === "darwin") return ["/usr/bin/afplay", ["/System/Library/Sounds/Glass.aiff"]];
  return null;
}

function beep() {
  const command = beepCommand();
  if (!command) return;
  const [cmd, args] = command;
  const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined);
  child.unref();
}

export function handle(input, now) {
  const type =
    typeof input.notification_type === "string" && SAFE_TYPE.test(input.notification_type)
      ? input.notification_type
      : "?";
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(LOG, `${new Date(now).toISOString()} ${type}\n`);
  } catch {
    /* günlük yazılamasa da ses çalsın */
  }
  if (process.env.ORBIT_NOTIFY_SILENT !== "1") beep();
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  // test kancası: iç hatada da exit 0 (notify.test.mjs)
  const fault = process.env.ORBIT_HOOK_TEST_FAULT;
  if (fault === "throw") throw new Error("test fault");
  if (fault === "reject") void Promise.reject(new Error("test fault"));
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) return;
  handle(input, Date.now());
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  const done = () => process.exit(0);
  process.on("uncaughtException", done);
  process.on("unhandledRejection", done);
  main().then(() => setImmediate(done), done);
}
