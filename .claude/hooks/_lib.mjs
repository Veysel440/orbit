// .claude/hooks/_lib.mjs — K1 hook'larının ortak iskeleti (BG-88).
//
// Sözleşme: her hook bir saf `handle(input, ctx)` yazar ve şu sonuçlardan birini döner:
//   { action: "allow" }                     → exit 0, çıktı yok
//   { action: "deny", reasons: [...] }      → stderr + exit 2 (PreToolUse: araç engellenir, gerekçe ajana gider)
//   { action: "ask", reason }               → stdout JSON permissionDecision:"ask" + exit 0 (kullanıcı onaylar)
//   { action: "feedback", reasons: [...] }  → stderr + exit 2 (PostToolUse: araç koştu, gerekçe ajana gider)
//   { action: "context", text }             → stdout metin + exit 0 (SessionStart: bağlama eklenir)
//   { action: "block", text }               → stderr `[ad] metin` + exit 2 (Stop: ajan durmaz, metin ajana gider)
// İç hata: `failClosed(input)` true ise exit 2 (güvenlik kapısı), değilse exit 0 (gözlem/UX hook'u).
// Test kancası: ORBIT_HOOK_TEST_FAULT=throw|reject iç hatayı taklit eder.
import { readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const GUARD_CONFIG_URL = new URL("./guard.config.json", import.meta.url);

export function loadGuardConfig(url = GUARD_CONFIG_URL) {
  return JSON.parse(readFileSync(url, "utf8"));
}

/** Politika kökü (migration dizini, kapı dosyaları): CLAUDE_PROJECT_DIR → hook girdisi cwd → süreç cwd. */
export const projectRoot = (input, env = process.env) =>
  resolve(env.CLAUDE_PROJECT_DIR || input?.cwd || process.cwd());

/**
 * Kabuk yollarının tabanı: komutun KOŞTUĞU dizin (hook girdisi cwd → CLAUDE_PROJECT_DIR → süreç cwd) — commit-guard
 * resolveRoot (BG-43) ile aynı öncelik. `apps/api`'de açılmış kabuktaki `../../x` göreli yolu buna göre çözülür (K1 arch M2).
 */
export const commandDir = (input, env = process.env) =>
  resolve(input?.cwd || env.CLAUDE_PROJECT_DIR || process.cwd());

/**
 * Kanonik mutlak yol (K1 S4): en yakın VAR OLAN atanın `realpathSync.native`'i + kalan kuyruk. Windows'ta 8.3 kısa ad
 * (`C:\Users\VCTUS~1`) ile uzun ad (`C:\Users\VİCTUS`) aynı yola iner; sembolik bağ / junction çözülür. Var olmayan hedef
 * (yeni dosya) için de çalışır. Hiçbir ata çözülemezse `resolve(p)`.
 */
export function canonicalPath(p, realpath = realpathSync.native) {
  let cur = resolve(p);
  const tail = [];
  for (;;) {
    try {
      return tail.length ? join(realpath(cur), ...tail.reverse()) : realpath(cur);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/** `abs`, `dir`'in kendisi ya da altında mı? Windows'ta harf duyarsız. */
export function isInside(abs, dir, platform = process.platform) {
  const a = resolve(abs);
  const d = resolve(dir);
  const prefix = d.endsWith(sep) ? d : d + sep;
  if (platform === "win32") {
    const al = a.toLowerCase();
    return al === d.toLowerCase() || al.startsWith(prefix.toLowerCase());
  }
  return a === d || a.startsWith(prefix);
}

/** İki yol aynı dosya mı (Windows'ta harf duyarsız)? */
export function samePath(a, b, platform = process.platform) {
  const x = resolve(a);
  const y = resolve(b);
  return platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export { toPosix } from "./_shell.mjs"; // saf modüller `_shell`'den alır (K1 arch delta 4 MINOR-C)

/** `{tmp}` / `{home}` yer tutucularını çözer. */
export function expandRoot(p, env = { tmp: tmpdir(), home: homedir() }) {
  return String(p).replace("{tmp}", env.tmp).replace("{home}", env.home);
}

export const rxList = (list, flags = "i") => (list ?? []).map((p) => new RegExp(p, flags));
export const matchesAny = (res, s) => res.some((re) => re.test(s));

/** Sonucu Claude Code hook sözleşmesine yazar ve çıkış kodunu döner (process.exit'i çağıran runHook). */
export function emit(name, result, io = { out: process.stdout, err: process.stderr }) {
  const a = result?.action ?? "allow";
  if (a === "block") {
    io.err.write(`[${name}] ${String(result.text ?? "").replace(/\n?$/, "\n")}`);
    return 2;
  }
  if (a === "deny" || a === "feedback") {
    const head = a === "deny" ? "ENGELLENDİ" : "UYARI (araç koştu; düzelt)";
    io.err.write(`[${name}] ${head}\n` + (result.reasons ?? []).map((r) => ` - ${r}`).join("\n") + "\n");
    return 2;
  }
  if (a === "ask") {
    io.out.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: `[${name}] ${result.reason}`,
        },
      }),
    );
    return 0;
  }
  if (a === "context" && result.text) io.out.write(result.text.endsWith("\n") ? result.text : result.text + "\n");
  return 0;
}

/** stdin JSON → handle → emit → exit. Ana modül olarak çalıştırıldığında çağrılır. */
export async function runHook(name, handle, { failClosed = () => false } = {}) {
  let input = null;
  const crash = (e) => {
    if (failClosed(input)) {
      process.stderr.write(`[${name}] ENGELLENDİ\n - iç hata (fail-closed): ${e?.message ?? e}\n`);
      process.exit(2);
    }
    process.exit(0);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const fault = process.env.ORBIT_HOOK_TEST_FAULT;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }
  if (fault === "throw") throw new Error("test fault");
  if (fault === "reject") await Promise.reject(new Error("test fault"));
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    if (failClosed(input)) {
      process.stderr.write(`[${name}] ENGELLENDİ\n - hook girdisi JSON değil (fail-closed).\n`);
      process.exit(2);
    }
    process.exit(0);
  }
  const code = emit(name, await handle(input));
  process.exitCode = code;
}

/** `import.meta.url` ana modül mü (Windows harf duyarsız)? */
export const isMain = (metaUrl) =>
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]).toLowerCase() === fileURLToPath(metaUrl).toLowerCase();
