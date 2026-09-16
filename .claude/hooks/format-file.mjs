#!/usr/bin/env node
// .claude/hooks/format-file.mjs — PostToolUse(Edit|Write): dokunulan dosyayı prettier ile biçimlendirir.
// Hook girdisi stdin'den JSON gelir; tool_input.file_path okunur.
// Güvenlik: yol shell'e verilmez (execFileSync, shell:false) ve repo kökü dışındaki dosyaya dokunulmaz.
// Hız: prettier doğrudan node ile (pnpm sarmalı yok), `--cache`; .prettierignore'daki yollar için süreç açılmaz.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";

const IS_WIN = process.platform === "win32";

let raw = "";
for await (const c of process.stdin) raw += c;
let input = {};
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0); // JSON değilse biçimlendirilecek dosya yok
}
const fp = input?.tool_input?.file_path;
if (typeof fp !== "string" || !fp || fp.includes("\0")) process.exit(0);

const root = resolve(
  process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd(),
);
const abs = resolve(root, fp);
const prefix = root.endsWith(sep) ? root : root + sep;
const inside = IS_WIN
  ? abs.toLowerCase().startsWith(prefix.toLowerCase())
  : abs.startsWith(prefix);
if (!inside || !existsSync(abs)) process.exit(0);

const rel = abs.slice(prefix.length).split(sep).join("/");
if (!/\.(ts|tsx|js|mjs|cjs|json|md|yml|yaml|css)$/i.test(rel)) process.exit(0);
if (
  /(^|\/)(node_modules|dist|\.turbo|\.next|coverage)\//.test(rel) ||
  isPrettierIgnored(rel)
)
  process.exit(0);

try {
  const req = createRequire(join(root, "package.json"));
  const pkgPath = req.resolve("prettier/package.json");
  const binField = req(pkgPath).bin;
  const bin = join(
    dirname(pkgPath),
    typeof binField === "string" ? binField : binField.prettier,
  );
  execFileSync(
    process.execPath,
    [bin, "--write", "--cache", "--log-level", "silent", "--", abs],
    {
      cwd: root,
      stdio: "ignore",
      shell: false,
      timeout: 30_000,
    },
  );
} catch {
  /* prettier yoksa ya da dosya biçimlendirilemiyorsa sessiz geç */
}
process.exit(0);

/** .prettierignore'un gitignore-benzeri sözdizimini yeterince destekler: yorum, `dir/`, `a/b`, `*` ve `**`. */
function isPrettierIgnored(relPath) {
  let lines;
  try {
    lines = readFileSync(join(root, ".prettierignore"), "utf8").split(/\r?\n/);
  } catch {
    return false;
  }
  const parts = relPath.split("/");
  for (let line of lines) {
    line = line.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const dirOnly = line.endsWith("/");
    let pat = line.replace(/\/+$/, "").replace(/^\/+/, "");
    const anchored = line.startsWith("/") || pat.includes("/");
    const re = globToRe(pat);
    if (anchored) {
      // köke göre: dosyanın kendisi ya da üst dizinlerinden biri kalıba uyuyorsa
      const max = dirOnly ? parts.length - 1 : parts.length;
      for (let k = 1; k <= max; k++)
        if (re.test(parts.slice(0, k).join("/"))) return true;
    } else {
      // herhangi bir derinlikte dosya/dizin adı
      for (let i = 0; i < parts.length; i++) {
        const isLast = i === parts.length - 1;
        if (dirOnly && isLast) break;
        if (re.test(parts[i])) return true;
      }
    }
  }
  return false;
}

function globToRe(pat) {
  const src = pat
    .split("**")
    .map((p) =>
      p
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]"),
    )
    .join(".*");
  return new RegExp(`^${src}$`);
}
