// .claude/hooks/_paths.mjs — yol çözümü yardımcıları (K1 arch m3: file-guard.mjs'ten ayrıldı). Saf: dosya sistemine
// yalnızca enjekte edilen `ctx.canon` ile dokunur. Bağlam: { root, cmdDir, roots: { tmp, home }, platform, canon }.
// Tüketen: file-guard. Testler: file-guard.paths.test.mjs.
import { basename, dirname, join, resolve } from "node:path";

import { toNativePath, toPosix } from "./_shell.mjs";

/**
 * K1 sec L4: Windows'un yol adı normalleştirmesi — segment sonundaki nokta/boşluk atılır (`.env.` ≡ `.env`), NTFS
 * akış eki (`.env::$DATA`, `x:akış`) kesilir. Sürücü öneki ve yalnızca noktalı segment (`.`, `..`) korunur.
 */
export function winNormalize(p) {
  return String(p)
    .split(/([\\/])/)
    .map((seg, i) => {
      if (seg === "/" || seg === "\\" || /^\.+$/.test(seg) || (i === 0 && /^[A-Za-z]:$/.test(seg))) return seg;
      const noAds =
        i === 0 && /^[A-Za-z]:/.test(seg) ? seg.slice(0, 2) + seg.slice(2).replace(/:.*$/, "") : seg.replace(/:.*$/, "");
      return noAds.replace(/[. ]+$/, "") || noAds;
    })
    .join("");
}

/**
 * Göreli yolun tabanı: araçta proje kökü; kabukta komutun cwd'si, `git -C` yolları sırayla uygulanmış (K1 sec N9).
 * Değişkenli `-C` yolu çözülemez → hedef değişkenli sayılsın diye ham kalır.
 */
export function baseDir(t, ctx) {
  if (!t.shell) return ctx.root;
  return (t.dirs ?? []).reduce((d, c) => resolve(d, toNativePath(c, ctx.platform)), ctx.cmdDir);
}

/**
 * K1 sec N6: değeri bilinen değişkenler açılır — `$PWD` (komut dizini), `$HOME`/`USERPROFILE`, `TMPDIR`/`TEMP`/`TMP`,
 * `CLAUDE_PROJECT_DIR`; bash (`$X`, `${X}`), PowerShell (`$env:X`, harf duyarsız) ve cmd (`%X%`) biçimleri.
 */
export function expandVars(s, ctx) {
  const vars = {
    PWD: ctx.cmdDir,
    HOME: ctx.roots.home,
    USERPROFILE: ctx.roots.home,
    TMPDIR: ctx.roots.tmp,
    TEMP: ctx.roots.tmp,
    TMP: ctx.roots.tmp,
    CLAUDE_PROJECT_DIR: ctx.root,
  };
  const ci = (n) => vars[String(n).toUpperCase()];
  return s
    .replace(/\$env:(\w+)/gi, (m, n) => (ci(n) ? toPosix(ci(n)) : m))
    .replace(/%(\w+)%/g, (m, n) => (ci(n) ? toPosix(ci(n)) : m))
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => (vars[a ?? b] ? toPosix(vars[a ?? b]) : m));
}

const BRACE = /\{([^{}]*,[^{}]*)\}/;

/** Bash brace açılımı (iç içe olmayan; `{a,b}` → a, b; en fazla 64 sonuç). K1 sec2 Y3. */
export function braceExpand(s) {
  const m = BRACE.exec(s);
  if (!m) return [s];
  const out = [];
  for (const alt of m[1].split(",")) {
    for (const x of braceExpand(s.slice(0, m.index) + alt + s.slice(m.index + m[0].length))) {
      out.push(x);
      if (out.length >= 64) return out;
    }
  }
  return out;
}

export const hasGlob = (s) => /[*?[]/.test(s) || BRACE.test(s);

/** Glob deseni → RegExp (`*`, `?`, `[…]`/`[!…]`, `{a,b}`); Windows'ta harf duyarsız. */
export function globRe(pat, platform) {
  const one = (p) => {
    let re = "";
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === "*") re += "[^/\\\\]*";
      else if (c === "?") re += ".";
      else if (c === "[") {
        const j = p.indexOf("]", i + 1);
        if (j < 0) re += "\\[";
        else {
          re += `[${p.slice(i + 1, j).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
          i = j;
        }
      } else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
    }
    return re;
  };
  return new RegExp(`^(?:${braceExpand(pat).map(one).join("|")})$`, platform === "win32" ? "i" : "");
}

/**
 * Yol → mutlak (MSYS, `~`, Git Bash `/tmp`, bilinen değişkenler çözülür); değişkenli/ikameli yol `unresolved`.
 * Göreli yolun tabanı `from` (kabuk hedefinde komutun cwd'si, araçta proje kökü). `dirGlob`: dizin kısmında glob.
 */
export function resolveTarget(p, ctx, from = ctx.root) {
  let s = String(p ?? "").replace(/^["']|["']$/g, "");
  if (s === "~" || s.startsWith("~/")) s = ctx.roots.home + s.slice(1);
  s = expandVars(s, ctx);
  if (ctx.platform === "win32" && /^\/tmp(\/|$)/.test(s)) s = ctx.roots.tmp + s.slice(4);
  const unresolved = /[$`]/.test(s) || s.includes("%");
  const glob = hasGlob(s);
  const native = ctx.platform === "win32" ? winNormalize(toNativePath(s, ctx.platform)) : s;
  const abs = resolve(from, native);
  const dirGlob = glob && hasGlob(dirname(abs));
  // değişkenli yol çözülemez (ham kalır); glob'da yalnızca (glob'suz) dizin kısmı, diğerlerinde tam yol kanonik
  const canonical = unresolved || dirGlob ? abs : glob ? join(ctx.canon(dirname(abs)), basename(abs)) : ctx.canon(abs);
  // K1 sec N15: ad kanonik yoldan — 8.3 kısa ad (`ENV~1`) var olan dosyanın uzun adına (`.env`) çözülür
  const base = basename(toPosix(unresolved || glob ? native : canonical));
  return { abs: canonical, base, unresolved, glob, dirGlob };
}
