#!/usr/bin/env node
// .claude/hooks/stop-gate.mjs — Stop: ana ajan durmadan önce typecheck yeşil olmalı.
// Yalnızca çalışma ağacında değişmiş/yeni .ts/.tsx dosyası varken çalışır (bu oturumun dokunduğu kod);
// ağaç temizse ya da yalnızca doküman/yapılandırma değiştiyse hiçbir şey yapmaz (~60 ms).
// Kırmızıysa exit 2 → ajan devam etmek zorunda kalır (stderr'de son satırlar).
// stop_hook_active=true ise (zaten bir kez zorlanmışsa) sonsuz döngüye girmemek için geçer.
import { execFileSync, execSync } from "node:child_process";
import { resolve } from "node:path";

let raw = "";
for await (const c of process.stdin) raw += c;
let input = {};
try {
  input = JSON.parse(raw);
} catch {
  /* JSON değilse stop_hook_active bilinmiyor; kapı normal çalışır */
}
if (input.stop_hook_active) process.exit(0);

const root = resolve(
  process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd(),
);

let changed;
try {
  changed = execFileSync(
    "git",
    [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
    ],
    {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  )
    .split("\n")
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
} catch {
  changed = null; // git yok / repo değil → kapı yine çalışsın
}
if (changed !== null && changed.length === 0) process.exit(0);

let out = "";
try {
  execSync("pnpm typecheck", {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  process.exit(0);
} catch (e) {
  out = String(e.stdout ?? "") + String(e.stderr ?? "");
}
const files = changed?.length
  ? `Değişmiş TS dosyaları: ${changed.slice(0, 10).join(", ")}${changed.length > 10 ? ` (+${changed.length - 10})` : ""}\n`
  : "";
process.stderr.write(
  "[stop-gate] typecheck KIRMIZI.\n" +
    files +
    "Hata bu oturumda değiştirdiğin dosyalardan kaynaklanıyorsa düzelt; değilse (önceden kırmızıydı / senin işin değil) " +
    "kullanıcıya bildir ve dur — ikinci Stop'ta kapı geçer. @ts-expect-error / kod silme ile yeşile boyama.\n" +
    out.split("\n").slice(-30).join("\n") +
    "\n",
);
process.exit(2);
