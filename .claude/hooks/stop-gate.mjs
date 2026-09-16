#!/usr/bin/env node
// .claude/hooks/stop-gate.mjs — Stop: ana ajan durmadan önce typecheck yeşil olmalı.
// Kırmızıysa exit 2 → ajan devam etmek zorunda kalır (stderr'de son satırlar).
// stop_hook_active=true ise (zaten bir kez zorlanmışsa) sonsuz döngüye girmemek için geçer.
import { execSync } from "node:child_process";
let raw = "";
for await (const c of process.stdin) raw += c;
let input = {};
try {
  input = JSON.parse(raw);
} catch {
  /* JSON değilse stop_hook_active bilinmiyor; kapı normal çalışır */
}
if (input.stop_hook_active) process.exit(0);
let out = "";
try {
  execSync("pnpm typecheck", { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  process.exit(0);
} catch (e) {
  out = String(e.stdout ?? "") + String(e.stderr ?? "");
}
process.stderr.write("[stop-gate] typecheck KIRMIZI — durmadan önce düzelt:\n" + out.split("\n").slice(-30).join("\n") + "\n");
process.exit(2);
