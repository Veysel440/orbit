// .claude/hooks/_psql.mjs — psql / pg_restore / pg_dump çağrı ayrıştırıcısı (K1 arch M1: db-guard.mjs'ten ayrıldı).
// Saf (I/O yok), karar vermez. Tüketen: db-guard. Testler: _psql.test.mjs, db-guard.test.mjs.
//
// Çağrı biçimleri: doğrudan (`PGOPTIONS=… psql …`), `docker exec`, `docker container exec`, `docker compose … exec`,
// `docker-compose exec`; konteyner içinde `env [-u K] psql`. docker ÖNÜNDEKİ env ataması konteynere geçmez (K1 db Y1);
// `-e K` (değersiz) host değerini geçirir → değer bilinmez. Tanınmayan başlatıcı (su, sudo, winpty, kabuk…) arkasında
// psql → `launcher` (çağıran fail-closed reddeder, K1 db Y2).
import { cmdName, HD_RE, launcherClass, SHELLS, skipPrefix, tokenize } from "./_shell.mjs";

// K1 db3 N4: bakım/yük araçları da (pgbench betikle yazar, vacuumdb --full / reindexdb / clusterdb ACCESS EXCLUSIVE alır)
export const PG_ADMIN = new Set(["pgbench", "vacuumdb", "reindexdb", "clusterdb"]);
const PG_TOOLS = new Set(["psql", "pg_restore", "pg_dump", ...PG_ADMIN]);
const PG_TOOL_RE = new RegExp(`\\b(${[...PG_TOOLS].join("|")})\\b`, "i");
const UNKNOWN = Symbol("bilinmeyen değer");

const dec = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Bağlantı dizesi (URI, `anahtar=değer` conninfo ya da düz ad) → { db?, user?, options? }. conninfo `\` kaçışı çözülür. */
export function parseConn(s) {
  const out = {};
  const uri = /^postgres(?:ql)?:\/\/(?:([^:@/?]*)(?::[^@/?]*)?@)?[^/?]*(?:\/([^?]*))?(?:\?(.*))?$/i.exec(s);
  if (uri) {
    if (uri[1]) out.user = dec(uri[1]);
    if (uri[2]) out.db = dec(uri[2]);
    for (const kv of (uri[3] ?? "").split("&")) {
      const eq = kv.indexOf("=");
      if (eq < 0) continue;
      const [k, v] = [kv.slice(0, eq), dec(kv.slice(eq + 1))];
      if (k === "dbname") out.db = v;
      if (k === "user") out.user = v;
      if (k === "options") out.options = v;
    }
    return out;
  }
  if (/^\s*\w+\s*=/.test(s)) {
    for (const m of s.matchAll(/(\w+)\s*=\s*('(?:[^'\\]|\\.)*'|(?:[^\s\\]|\\.)*)/g)) {
      const raw = m[2].startsWith("'") ? m[2].slice(1, -1) : m[2];
      const v = raw.replace(/\\(.)/g, "$1");
      if (m[1] === "dbname") out.db = v;
      if (m[1] === "user") out.user = v;
      if (m[1] === "options") out.options = v;
    }
    return out;
  }
  out.db = s;
  return out;
}

/**
 * libpq `options` / PGOPTIONS → Map(ad → SON değer) (K1 db Y3). Boşlukla bölünür (`\` kaçışı), yalnızca `-c ad=değer`,
 * `-cad=değer`, `--ad=değer` biçimleri; ad küçük harf ve `-` ≡ `_` (sunucu böyle okur).
 */
export function parsePgOptions(str) {
  const words = [];
  let cur = "";
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "\\" && i + 1 < str.length) cur += str[++i];
    else if (/\s/.test(str[i])) {
      if (cur) words.push(cur);
      cur = "";
    } else cur += str[i];
  }
  if (cur) words.push(cur);
  const out = new Map();
  const set = (kv) => {
    const eq = kv.indexOf("=");
    if (eq > 0) out.set(kv.slice(0, eq).toLowerCase().replace(/-/g, "_"), kv.slice(eq + 1));
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "-c") set(words[++i] ?? "");
    else if (/^-c./.test(w)) set(w.slice(2));
    else if (/^--./.test(w)) set(w.slice(2));
  }
  return out;
}

/** Oturum sunucu tarafında salt okuma mı (options metni bilinmiyorsa hayır)? */
export const readOnlyOptions = (options) =>
  typeof options === "string" && /^(on|true|1|yes)$/i.test(parsePgOptions(options).get("default_transaction_read_only") ?? "");

const PSQL_LONG = {
  // değer alanlar
  "--command": "c", "--dbname": "d", "--file": "f", "--host": "h", "--port": "p", "--username": "U", "--set": "v",
  "--variable": "v", "--output": "o", "--log-file": "L", "--field-separator": "F", "--record-separator": "R",
  "--pset": "P", "--table-attr": "T",
  // bayraklar
  "--list": "", "--version": "", "--no-psqlrc": "", "--single-transaction": "", "--help": "", "--echo-all": "",
  "--echo-errors": "", "--echo-queries": "", "--echo-hidden": "", "--no-readline": "", "--quiet": "",
  "--single-step": "", "--single-line": "", "--no-align": "", "--csv": "", "--html": "", "--tuples-only": "",
  "--expanded": "", "--field-separator-zero": "", "--record-separator-zero": "", "--no-password": "", "--password": "",
};

/** getopt_long gibi: tam ad ya da benzersiz önek → tam ad; belirsiz/bilinmeyen → null. */
const longName = (given, table) => {
  if (given in table) return given;
  const c = Object.keys(table).filter((k) => k.startsWith(given));
  return c.length === 1 ? c[0] : null;
};

/** psql argümanları → { conns, user, sql, files, info, unknownOpt }. Kısa küme (`-Atc`), bitişik değer, uzun önek. */
export function parsePsqlArgs(args) {
  const r = { conns: [], user: null, sql: [], files: 0, outputs: [], info: false, unknownOpt: null, positional: [] };
  const take = (f, v) => {
    if (f === "c") r.sql.push(v);
    if (f === "d") r.conns.push(v);
    if (f === "U") r.user = v;
    if (f === "f") r.files++;
    if (f === "o" || f === "L") r.outputs.push(v); // `-o '|komut'` popen açar (K1 db3 N2)
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^(-V|-\?)$/.test(a)) r.info = true;
    else if (a === "--") r.positional.push(...args.slice(i + 1, (i = args.length)));
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = longName(eq < 0 ? a : a.slice(0, eq), PSQL_LONG);
      if (!name) {
        r.unknownOpt = a; // K1 db O3: kısaltma belirsiz ya da bilinmeyen → çağıran reddeder (SQL/dosya gizlenebilir)
        continue;
      }
      if (name === "--version" || name === "--help") r.info = true;
      const f = PSQL_LONG[name];
      if (f) take(f, eq < 0 ? (args[++i] ?? "") : a.slice(eq + 1));
    } else if (a.startsWith("-") && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const f = a[k];
        if (!"cdfhpUvoLFRPT".includes(f)) continue;
        take(f, a.slice(k + 1) || (args[++i] ?? ""));
        break;
      }
    } else r.positional.push(a);
  }
  // psql startup.c: konumsallar sırayla önce boş dbname'i, sonra boş username'i doldurur (K1 db6 D6-5: `-d X orbit` →
  // kullanıcı orbit)
  for (const p of r.positional) {
    if (!r.conns.length) r.conns.push(p);
    else if (!r.user) r.user = p;
  }
  return r;
}

/**
 * getopt benzeri ayrıştırıcı, araç başına tablo (K1 db4 D4-1/D4-4, arch4 MINOR-B): `spec.shortValue` değer alan kısa
 * harfler; `spec.long` uzun ad → kısa harf (değer alanlar `shortValue`'daki harfe, yalnızca uzun olan değerliler `=`,
 * bayraklar ""). Kısa küme (`-cdX`), bitişik değer, uzun ad öneki. Tanınmayan uzun seçenek `unknown`'a yazılır —
 * değer alıp almadığı bilinmez (konumsal hedefi yutabilir/kaydırabilir), çağıran reddeder.
 * Kısa küme rakamla da başlayabilir (`-1d X` = `-1 -d X`, K1 db5 D5-1); tek `-` konumsaldır (stdin).
 * Dönen: { values: Map(harf → değerler), flags: Set, positional, unknown, info (`-V`/`-?`/`--version`/`--help`) }.
 */
function parseCli(args, spec) {
  const values = new Map();
  const flags = new Set();
  const positional = [];
  let unknown = null;
  const put = (f, v) => values.set(f, [...(values.get(f) ?? []), v]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") positional.push(...args.slice(i + 1, (i = args.length)));
    else if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = longName(eq < 0 ? a : a.slice(0, eq), spec.long);
      const f = name ? spec.long[name] : null;
      if (!name) unknown ??= a;
      else if (f === "=" || (f && spec.shortValue.includes(f))) put(f === "=" ? name : f, eq < 0 ? (args[++i] ?? "") : a.slice(eq + 1));
      else flags.add(f || name);
    } else if (/^-[^-]/.test(a)) {
      for (let k = 1; k < a.length; k++) {
        const f = a[k];
        if (spec.shortValue.includes(f)) {
          put(f, a.slice(k + 1) || (args[++i] ?? ""));
          break;
        }
        flags.add(f);
      }
    } else positional.push(a);
  }
  return { values, flags, positional, unknown, info: flags.has("V") || flags.has("?") };
}

const INFO_LONG = { "--help": "?", "--version": "V" };
const CONN = { "--dbname": "d", "--host": "h", "--port": "p", "--username": "U", "--no-password": "w", "--password": "W" };
const CONN_LONG = { ...INFO_LONG, ...CONN, "--role": "=" };
const PG_RESTORE = {
  // `-e` = --exit-on-error (bayrak; K1 db4 D4-1: değer sanılınca ardındaki `-d` yutuluyordu)
  shortValue: "dfFIjLnNPStTUhp",
  long: {
    ...CONN_LONG, "--no-publications": "", "--no-subscriptions": "", "--strict-names": "",
    "--enable-row-security": "", "--no-table-access-method": "", "--use-set-session-authorization": "", "--file": "f", "--format": "F", "--list": "l", "--use-list": "L", "--clean": "c", "--create": "C",
    "--data-only": "a", "--schema-only": "s", "--exit-on-error": "e", "--index": "I", "--jobs": "j", "--schema": "n",
    "--exclude-schema": "N", "--function": "P", "--superuser": "S", "--table": "t", "--trigger": "T", "--no-owner": "O",
    "--no-privileges": "x", "--no-acl": "x", "--single-transaction": "1", "--verbose": "v", "--if-exists": "",
    "--disable-triggers": "", "--no-comments": "", "--no-tablespaces": "", "--no-security-labels": "",
    "--no-data-for-failed-tables": "", "--section": "=", "--filter": "=",
  },
};
const PG_DUMP = {
  shortValue: "dfFjnNtTUhpEZSe",
  long: {
    ...CONN_LONG, "--file": "f", "--format": "F", "--jobs": "j", "--schema": "n", "--exclude-schema": "N", "--table": "t",
    "--exclude-table": "T", "--encoding": "E", "--compress": "Z", "--superuser": "S", "--extension": "e",
    "--schema-only": "s", "--data-only": "a", "--clean": "c", "--create": "C", "--no-owner": "O", "--no-privileges": "x",
    "--no-acl": "x", "--verbose": "v", "--blobs": "b", "--if-exists": "", "--inserts": "", "--column-inserts": "",
    "--no-comments": "", "--no-tablespaces": "", "--exclude-table-data": "=", "--section": "=", "--filter": "=",
    "--lock-wait-timeout": "=", "--snapshot": "=", "--rows-per-insert": "=", "--table-and-children": "=",
    "--exclude-table-and-children": "=", "--exclude-table-data-and-children": "=", "--strict-names": "",
    "--no-publications": "", "--no-subscriptions": "", "--quote-all-identifiers": "", "--serializable-deferrable": "",
    // K1 db6 D6-6: PG16 pg_dump'ın kalan uzun seçenekleri (yanlış pozitif engeli)
    "--no-blobs": "B", "--large-objects": "b", "--no-large-objects": "B", "--no-sync": "", "--load-via-partition-root": "",
    "--on-conflict-do-nothing": "", "--include-foreign-data": "=", "--disable-triggers": "", "--enable-row-security": "",
    "--use-set-session-authorization": "", "--no-security-labels": "", "--no-table-access-method": "", "--no-toast-compression": "",
    "--no-unlogged-table-data": "", "--disable-dollar-quoting": "", "--extra-float-digits": "=", "--exclude-extension": "=",
    "--attribute-inserts": "",
  },
};
// `--filter` PG17'de geldi; PG16'da araç hata verir (tabloda olması hedef kaçırmaz — K1 db5 D5-9)

/**
 * pg_restore hedefi: `-d X`, `-cdX`/`-1d X` kümesi, `--dbname`/benzersiz önek; `{ target, list, create, unknown, info }`.
 * `create` (`-C`/`--create`): `-d` yalnızca DROP/CREATE DATABASE için kullanılır, veri arşivdeki DB ADINA yüklenir — asıl
 * hedef komuttan görünmez (K1 db5 D5-3).
 */
export function parsePgRestoreArgs(args) {
  const p = parseCli(args, PG_RESTORE);
  return { target: p.values.get("d")?.at(-1), list: p.flags.has("l"), create: p.flags.has("C"), unknown: p.unknown, info: p.info };
}

/** pg_dump kaynağı: `-d X` / `--dbname` / ilk konumsal (K1 arch delta 3 #4: `-t`, `-n` değer alır); `{ source, unknown }`. */
export function parsePgDumpArgs(args) {
  const p = parseCli(args, PG_DUMP);
  return { source: p.values.get("d")?.at(-1) ?? p.positional[0], unknown: p.unknown };
}

// bakım araçlarında `--role` yok (K1 db5 D5-9)
const MAINT_CONN = { ...INFO_LONG, ...CONN, "--maintenance-db": "=", "--echo": "e", "--quiet": "q", "--verbose": "v", "--all": "a" };
/** Bakım/yük araçlarının kendi tabloları (K1 db4 D4-4: birleşik tablo `pgbench -i`, `vacuumdb -f` hedefini yutuyordu). */
const PG_ADMIN_SPEC = {
  // pgbench: `-d` = --debug (bayrak), `-v` = --vacuum-all; hedef yalnızca konumsal
  pgbench: {
    shortValue: "IFsbcDfjLMPRtThpU",
    long: {
      ...INFO_LONG, "--vacuum-all": "v", "--show-script": "=", "--host": "h", "--port": "p", "--username": "U", "--initialize": "i", "--init-steps": "I", "--fillfactor": "F",
      "--no-vacuum": "n", "--quiet": "q", "--scale": "s", "--builtin": "b", "--client": "c", "--connect": "C",
      "--define": "D", "--file": "f", "--jobs": "j", "--log": "l", "--latency-limit": "L", "--protocol": "M",
      "--progress": "P", "--report-latencies": "r", "--report-per-command": "r", "--rate": "R", "--select-only": "S",
      "--transactions": "t", "--time": "T", "--skip-some-updates": "N", "--debug": "d",
      "--foreign-keys": "", "--unlogged-tables": "", "--progress-timestamp": "", "--verbose-errors": "",
      "--exit-on-abort": "", "--failures-detailed": "", "--partitions": "=", "--partition-method": "=",
      "--tablespace": "=", "--index-tablespace": "=", "--random-seed": "=", "--sampling-rate": "=",
      "--aggregate-interval": "=", "--log-prefix": "=", "--max-tries": "=",
    },
  },
  vacuumdb: {
    shortValue: "dtnNjPhpU",
    long: {
      ...MAINT_CONN, "--table": "t", "--schema": "n", "--exclude-schema": "N", "--jobs": "j", "--parallel": "P",
      "--full": "f", "--freeze": "F", "--analyze": "z", "--analyze-only": "Z", "--analyze-in-stages": "",
      "--disable-page-skipping": "", "--skip-locked": "", "--no-index-cleanup": "", "--force-index-cleanup": "",
      "--no-process-toast": "", "--no-process-main": "", "--no-truncate": "", "--min-xid-age": "=",
      "--min-mxid-age": "=", "--buffer-usage-limit": "=",
    },
  },
  reindexdb: {
    shortValue: "dijSthpU",
    long: { ...MAINT_CONN, "--index": "i", "--jobs": "j", "--schema": "S", "--table": "t", "--system": "s", "--concurrently": "", "--tablespace": "=" },
  },
  clusterdb: { shortValue: "dthpU", long: { ...MAINT_CONN, "--table": "t" } },
};

/**
 * Bakım/yük aracı hedefleri: `-d`/`--dbname` değerleri + konumsallar (PG16: konumsal yalnızca `-d` yoksa alınır, ikisi
 * birden "too many arguments" — kapı daha katı: hepsi test DB olmalı); `--all`/`-a` tüm DB'ler;
 * `{ targets, all, unknown, info }`.
 */
export function parsePgAdminArgs(tool, args) {
  const spec = PG_ADMIN_SPEC[tool];
  const p = parseCli(args, spec);
  const all = tool !== "pgbench" && p.flags.has("a");
  const targets = [...(tool === "pgbench" ? [] : (p.values.get("d") ?? [])), ...p.positional];
  return { targets, all, unknown: p.unknown, info: p.info };
}

/** Değer alan docker/compose exec seçenekleri (kısa küme sonda değer alır: `-ie K=V`). */
const DOCKER_VALUE_SHORT = "euw";
const DOCKER_VALUE_LONG = new Set(["--env", "--user", "--workdir", "--env-file", "--detach-keys", "--index"]);
const COMPOSE_GLOBAL_VALUE = new Set(["-f", "--file", "-p", "--project-name", "--env-file", "--profile", "--project-directory", "--ansi", "--parallel"]);

/**
 * `K=V` → env'e yazar; değersiz `K` (docker `-e K`: host değeri geçer) ve `K+=V` (ekleme — `PGOPTIONS+=' -c …=off'` son
 * değeri değiştirir; K1 db7 G5) → değer bilinmez (fail-closed).
 */
function assign(kv, into) {
  const eq = kv.indexOf("=");
  if (eq > 0 && kv[eq - 1] === "+") into[kv.slice(0, eq - 1)] = UNKNOWN;
  else if (eq > 0) into[kv.slice(0, eq)] = kv.slice(eq + 1);
  else if (kv) into[kv] = UNKNOWN;
}

/**
 * Baş öneki (`_shell.skipPrefix` — tek kaynak, K1 arch delta 4 MAJOR-A): env işlemleri (`A=1`, `env -u K`, `env -i`) `into`'ya
 * sırayla uygulanır. `{ i, ok, redirs }` — ok=false: sudo/doas (kullanıcı/env değiştirir; `i` = sarmalayıcının kendisi) ya da
 * tanınmayan sarmalayıcı seçeneği. `redirs`: önekteki yönlendirmeler (`< x.sql psql` görünmez stdin — K1 arch delta 5 MAJOR-E).
 */
function readPrefix(toks, i, into) {
  const r = skipPrefix(toks, i);
  for (const op of r.ops) {
    if (op.set) assign(op.set, into);
    else if (op.unset) delete into[op.unset];
    else if (op.clear) for (const k of Object.keys(into)) delete into[k];
  }
  if (r.unknown) return { i: r.i, ok: false, redirs: r.redirs };
  const su = r.wrappers.find((w) => w.name === "sudo" || w.name === "doas");
  // `command -v psql` çalıştırmaz (K1 db5 D5-6); `env -S "psql …"` = kabuk (K1 db6)
  return { i: su ? su.at : r.i, ok: !su, redirs: r.redirs, describe: r.describe, split: r.split };
}

/**
 * `docker exec` / `docker container exec` / `docker compose … exec` / `docker-compose exec` → konteyner içindeki komutun
 * başlangıç indeksi ve konteyner env'i (`-e`; docker önündeki atamalar GEÇMEZ — K1 db Y1). Tanınmayan biçim → null.
 */
function readDockerExec(toks, i) {
  const head = cmdName(toks[i]);
  let j = i + 1;
  if (head === "docker" && toks[j] === "container") j++;
  if (head === "docker-compose" || toks[j] === "compose") {
    if (head === "docker") j++;
    while (j < toks.length && toks[j] !== "exec" && toks[j].startsWith("-")) j += COMPOSE_GLOBAL_VALUE.has(toks[j]) ? 2 : 1;
  }
  if (toks[j] !== "exec") return null;
  j++;
  const env = {};
  while (j < toks.length && toks[j].startsWith("-")) {
    const a = toks[j];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const v = DOCKER_VALUE_LONG.has(name) ? (eq < 0 ? toks[++j] : a.slice(eq + 1)) : null;
      if (name === "--env" && v !== null) assign(v ?? "", env);
    } else {
      const flags = a.slice(1);
      const at = [...flags].findIndex((f) => DOCKER_VALUE_SHORT.includes(f));
      if (at >= 0) {
        const v = flags.slice(at + 1) || toks[++j] || "";
        if (flags[at] === "e") assign(v, env);
      }
    }
    j++;
  }
  return { i: j + 1, env }; // j: konteyner / servis adı
}

/** Yönlendirmeler: `< dosya` (görünmez stdin), `<<<` (görünür), heredoc işaretçisi (görünür gövde); kalanlar argüman. */
function readRedirections(rest, bodies) {
  const args = [];
  const stdin = { file: false, sql: [] };
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    const hd = HD_RE.exec(t);
    if (hd) stdin.sql.push(bodies[Number(hd[1])] ?? "");
    else if (t === "<<<") stdin.sql.push(rest[++k] ?? "");
    else if (/^<<<./.test(t)) stdin.sql.push(t.slice(3));
    else if (/^<</.test(t)) continue;
    else if (t === "<" || /^\d*<$/.test(t)) {
      stdin.file = true;
      k++;
    } else if (/^\d*<[^<]/.test(t)) stdin.file = true;
    else if (/^(\d*|&)>{1,2}$/.test(t)) k++;
    else if (/^(\d*|&)>/.test(t)) continue;
    else args.push(t);
  }
  return { args, stdin };
}

/**
 * Segment → çağrı ya da null:
 *   { kind: "psql" | "pg_restore" | "pg_dump" | PG_ADMIN, args, env, stdin: { file, sql[] } }
 *   { kind: "wrapped" }  — kabuk içinde psql (`sh -c '… psql …'`)
 *   { kind: "launcher", head } — tanınmayan başlatıcı arkasında psql/pg_* (su, sudo, winpty, `docker <tanınmayan>`)
 * env: düz nesne; değeri bilinmeyen anahtar `UNKNOWN` sembolüdür (`isUnknown`).
 */
export function invocation(seg, bodies, sh = {}) {
  const toks = tokenize(seg.raw, sh);
  let env = {}; // doğrudan çağrıda host env geçerli
  let pre = readPrefix(toks, 0, env);
  if (pre.describe) return null;
  if (pre.split) return PG_TOOL_RE.test(seg.raw) ? { kind: "wrapped" } : null;
  if (!pre.ok) return launcherIf(toks, seg, sh,pre.i);
  let i = pre.i;
  const redirs = [...pre.redirs]; // docker önündeki `<` de `-i` ile psql'in stdin'idir
  if (["docker", "docker-compose"].includes(cmdName(toks[i]))) {
    const dx = readDockerExec(toks, i);
    if (!dx) return launcherIf(toks, seg, sh,i);
    env = dx.env;
    pre = readPrefix(toks, dx.i, env);
    if (pre.describe) return null; // konteyner içinde de (K1 db7 Y1/G3)
    if (pre.split) return PG_TOOL_RE.test(seg.raw) ? { kind: "wrapped" } : null;
    if (!pre.ok) return launcherIf(toks, seg, sh,pre.i);
    i = pre.i;
    redirs.push(...pre.redirs);
  }
  const head = cmdName(toks[i]);
  if (SHELLS.has(head) && /\bpsql\b/i.test(seg.raw)) return { kind: "wrapped" };
  if (!PG_TOOLS.has(head)) return launcherIf(toks, seg, sh,i);
  return { kind: head, ...readRedirections([...redirs, ...toks.slice(i + 1)], bodies), env };
}

/**
 * Segmentte psql/pg_* geçiyor ama baş bir PG aracı (ya da çözülen docker exec) değilse `_shell.launcherClass`'a göre:
 * yok/"mention" → null (yalnızca atama `x="$(psql …)"` — ikame db-guard'da ayrıca ayrıştırılır); "certain" → `launcher`
 * certain (engel); "other" (`gh … --body "…psql…"`, `node --test …psql…`) → `launcher` (onay) — K1 db5 D5-4 / db6 D6-3.
 * Tırnaklı alt komut (`su postgres -c "psql …"`) da sayılır.
 */
function launcherIf(toks, seg, sh, i) {
  const mentions = toks.slice(1).some((t) => PG_TOOLS.has(cmdName(t))) || PG_TOOL_RE.test(seg.raw);
  const cls = mentions ? launcherClass(toks, i, sh) : null;
  if (cls === null || cls === "mention") return null;
  // PG aracı adı BAĞIMSIZ kelime olarak geçiyorsa (`gosu postgres psql …`, `pnpm --filter x exec psql`, tanınmayan
  // sarmalayıcı seçeneği arkasında `psql`) çalıştırılıyordur → engel; yalnızca metin içinde (`--body "…psql…"`) → onay
  // (K1 db7 G1/G2)
  const standalone = toks.slice(i).some((t) => PG_TOOLS.has(cmdName(t)));
  return { kind: "launcher", head: cmdName(toks[i]), certain: cls === "certain" || standalone };
}

export const isUnknown = (v) => v === UNKNOWN;
