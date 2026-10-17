// .claude/hooks/_lib.mjs — K1 hook'larının ortak iskeleti (BG-88).
//
// Sözleşme: her hook bir saf `handle(input, ctx)` yazar ve şu sonuçlardan birini döner:
//   { action: "allow" }                     → exit 0, çıktı yok
//   { action: "deny", reasons: [...] }      → stderr + exit 2 (PreToolUse: araç engellenir, gerekçe ajana gider)
//   { action: "ask", reason }               → stdout JSON permissionDecision:"ask" + exit 0 (kullanıcı onaylar)
//   { action: "feedback", reasons: [...] }  → stderr + exit 2 (PostToolUse: araç koştu, gerekçe ajana gider)
//   { action: "context", text }             → stdout metin + exit 0 (SessionStart: bağlama eklenir)
//   { action: "context", text, notice }     → stdout JSON additionalContext + systemMessage (kullanıcıya da görünür)
//   { action: "notice", text }              → stdout JSON systemMessage + exit 0 (Stop: kullanıcıya görünen satır)
//   { action: "block", text }               → stderr `[ad] metin` + exit 2 (Stop: ajan durmaz, metin ajana gider)
// İç hata: `failClosed(input)` true ise exit 2 (güvenlik kapısı), değilse exit 0 (gözlem/UX hook'u).
// Test kancası: ORBIT_HOOK_TEST_FAULT=throw|reject iç hatayı taklit eder.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { lockedManifest } from "./_manifest.mjs";
import { toPosix } from "./_shell.mjs";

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

// ---------------------------------------------------------------------------
// K1.1 BL-243 — kapı kilidi (guard.config.json `gateLock`)
// ---------------------------------------------------------------------------
const CLOCK_SKEW_MS = 5000;

/** Kilit işaretinin mutlak yolu (`{home}/.orbit-gate/unlock`). */
export const gateLockPath = (gc, home = homedir()) =>
  resolve(expandRoot(gc.gateLock?.marker ?? "{home}/.orbit-gate/unlock", { tmp: tmpdir(), home }));

/**
 * Kilit durumu: AÇIK yalnızca işaret düzenli dosyaysa (sembolik bağ değil), `şimdi < expires` ve
 * `expires − birthtime ≤ maxMinutes` ise — içerik düzenlenerek süre uzatılamaz (oluşturma zamanı değişmez). Her başka
 * durum (işaret yok, bozuk, süresi dolmuş, sınır aşımı, saat tutarsızlığı) KAPALI. Dönen: { open, until?, reason }.
 */
export function gateLockState(gc, deps = {}) {
  const file = gateLockPath(gc, deps.home);
  const lstat = deps.lstat ?? lstatSync;
  const read = deps.read ?? ((p) => readFileSync(p, "utf8"));
  const now = deps.now ?? Date.now();
  const maxMs = Math.min(gc.gateLock?.maxMinutes ?? 15, 15) * 60_000;
  let st;
  try {
    st = lstat(file);
  } catch {
    return { open: false, reason: "işaret yok" };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { open: false, reason: "işaret düzenli dosya değil" };
  let expires;
  try {
    expires = Date.parse(JSON.parse(read(file)).expires);
  } catch {
    return { open: false, reason: "işaret okunamadı" };
  }
  const born = st.birthtimeMs || st.ctimeMs;
  if (!Number.isFinite(expires)) return { open: false, reason: "işarette expires yok" };
  if (expires - born > maxMs + CLOCK_SKEW_MS) return { open: false, reason: "süre üst sınırı aşıldı" };
  if (now + CLOCK_SKEW_MS < born) return { open: false, reason: "oluşturma zamanı gelecekte" };
  if (now >= expires) return { open: false, reason: "süresi doldu" };
  return { open: true, until: new Date(expires) };
}

// ---------------------------------------------------------------------------
// K1.1 delta 3 — tespit katmanı (kabuk ayrıştırmaz): stop-gate, session-start (görünür satır), commit-guard (stage)
// ---------------------------------------------------------------------------
/** Kilit kapsamındaki yollar (repo-göreli posix; dizin `/` ile biter): protectedAsk ∪ gateLock.alwaysDeny. */
export const protectedPaths = (gc) => [...(gc.protectedAsk ?? []), ...(gc.gateLock?.alwaysDeny ?? [])];

/** `git status` argümanları: kilit kapsamındaki yollar (+ kilitli migration'lar) — değişiklik, izlenmeyen dahil. */
export const protectedStatusArgs = (gc, extra = []) => [
  "status",
  "--porcelain",
  "--untracked-files=all",
  "--",
  ...protectedPaths(gc),
  ...extra,
];

/**
 * K1.1 S13: kilitli migration yolları (repo-göreli) — file-guard'la aynı kaynak (`_manifest.lockedManifest`: lockedRef
 * manifesti → HEAD → çalışma kopyası). Okunamazsa null (tespit katmanı gözlemdir; birincil engel file-guard).
 */
export function lockedMigrationPaths(gc, { gitShow, readFile, root }) {
  const m = gc.migrations;
  const ctx = { gc, manifest: resolve(root, m.manifest), namePattern: new RegExp(m.namePattern, "i"), gitShow, readFile };
  const locked = lockedManifest(ctx);
  return locked === null ? null : [...locked.pairs.keys()].map((n) => `${toPosix(m.dir).replace(/\/$/, "")}/${n}`);
}

/** `git status --porcelain` çıktısı → yollar (yeniden adlandırmada yeni ad). */
export const porcelainPaths = (out) =>
  String(out)
    .split("\n")
    .map((l) => l.slice(3).trim().split(" -> ").pop())
    .filter(Boolean);

const hhmm = (d) => new Date(d).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });

const listOf = (xs) => xs.slice(0, 10).join(", ") + (xs.length > 10 ? ` (+${xs.length - 10})` : "");

/**
 * Satırlar (`\n` ile): kilitli migration'da git değişikliği → alarm, kilit durumundan BAĞIMSIZ (K1.1 S13); kilit AÇIK →
 * bitiş saatli satır (kullanıcının açmadığı kilit görünür olsun); KAPALI + kilit kapsamındaki yolda git değişikliği → alarm.
 * Değişiklik yoksa ya da git okunamadı (null) → sessiz. Dönen: { notice, alarm }.
 */
export function gateWatch(lock, changed, locked = []) {
  const set = new Set(locked.map((p) => p.toLowerCase()));
  const lockedHits = (changed ?? []).filter((c) => set.has(c.toLowerCase()));
  const protHits = (changed ?? []).filter((c) => !set.has(c.toLowerCase()));
  const lines = [];
  if (lockedHits.length)
    lines.push(
      `⚠ KİLİTLİ MIGRATION değişti: ${listOf(lockedHits)} — push'lanmış migration düzenlenmez/silinmez; değişikliği geri al, yeni migration yaz (commit engellenir)`,
    );
  if (lock?.open) lines.push(`kapı kilidi AÇIK — bitiş ${hhmm(lock.until)} (sen açmadıysan hemen kapat: --lock)`);
  else if (protHits.length)
    lines.push(
      `⚠ KAPI KİLİDİ KAPALI ama korunan yollarda değişiklik var: ${listOf(protHits)} — kilidi sen açıp değiştirmediysen incele (git diff), commit atma`,
    );
  return {
    notice: lines.length ? lines.join("\n") : null,
    alarm: lockedHits.length > 0 || (!lock?.open && protHits.length > 0),
  };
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
  // K1.1: `notice` kullanıcıya görünen satır (systemMessage); SessionStart'ta bağlamla birlikte JSON
  if (a === "notice") {
    io.out.write(JSON.stringify({ systemMessage: `[${name}] ${result.text}` }));
    return 0;
  }
  if (a === "context" && result.notice) {
    io.out.write(
      JSON.stringify({
        systemMessage: `[${name}] ${result.notice}`,
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: result.text ?? "" },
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
