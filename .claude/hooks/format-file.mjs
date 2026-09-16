#!/usr/bin/env node
// .claude/hooks/format-file.mjs — PostToolUse(Edit|Write): dokunulan dosyayı prettier ile biçimlendirir.
// Hook girdisi stdin'den JSON gelir; tool_input.file_path okunur.
import { execSync } from "node:child_process";
let raw = "";
for await (const c of process.stdin) raw += c;
let fp = "";
try {
  fp = JSON.parse(raw)?.tool_input?.file_path ?? "";
} catch {
  /* JSON değilse biçimlendirilecek dosya yok */
}
if (!fp || !/\.(ts|tsx|js|mjs|cjs|json|md|yml|yaml|css)$/i.test(fp)) process.exit(0);
if (/\/(node_modules|dist|\.turbo)\//.test(fp)) process.exit(0);
try {
  execSync(`pnpm exec prettier --write "${fp}"`, { stdio: "ignore" });
} catch {
  /* prettier yoksa ya da dosya ignore'daysa sessiz geç */
}
process.exit(0);
