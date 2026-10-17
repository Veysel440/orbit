#!/usr/bin/env node
// .claude/hooks/db-guard.mjs — PreToolUse(Bash|PowerShell): veritabanı kapısı (proje kuralları mekanik hâle gelir).
//
//   1. psql oturumları (çağrı ayrıştırması `_psql.mjs`): hedef LİTERAL bir test DB'si değilse (orbit_dev, bakım DB'si, -d
//      yok, değişkenli ya da kaçışlı ad) oturum sunucu tarafında salt okuma ister — `default_transaction_read_only` yalnızca
//      konteyner/süreç PGOPTIONS'ından ya da conninfo `options`'tan, argv olarak ayrıştırılıp SON değerle okunur.
//      Salt okuma oturumunda: salt okumayı kapatma (yorum/tırnak soyulmuş SQL'de) → ENGEL; süper kullanıcı (conninfo
//      `user` -U'yu ezer; -U yoksa da) → ENGEL; görünmeyen SQL, VACUUM FULL/CLUSTER/REINDEX, `U&`/DO/EXECUTE → ONAY.
//      Bakım DB'si salt okumasız: yalnızca görünür `DROP/CREATE DATABASE <test>`. Her oturumda: `\c`, `\gexec`, boru
//      çıktısı (`\o |`, `\g |`, `\w |`), bilinmeyen/belirsiz psql uzun seçeneği → ENGEL; psql değişkeni (`:x`, `\set`)
//      → ONAY; kabuk ya da tanınmayan başlatıcı içinde psql → ENGEL (fail-closed). pg_restore yalnızca test hedefine
//      (`-l` kendi argümanında; çözülemeyen hedef → ENGEL); test dışı DB'nin pg_dump'ı psql'e aktarılmaz.
//   2. DROP/CREATE/ALTER DATABASE, dropdb/createdb yalnızca testDatabasePatterns adlarına (RENAME hedefi dahil; değişkenli
//      ad çözülemez → ENGEL; satır/blok yorumu ayraç sayılır); orbit_dev şablon olarak kopyalanmaz.
//   3. Küme geneli: rol/üyelik/sahiplik, ALTER SYSTEM, sunucu dosya/kabuk erişimi (COPY … PROGRAM / TO|FROM '<dosya>',
//      lo_import/export, pg_read_file, pg_ls_*dir, pg_reload_conf, `\!`), dblink / postgres_fdw / CREATE EXTENSION|SERVER
//      → ENGEL her DB'de (yorumlar soyulmuş metinde de); pg_terminate/cancel_backend → ONAY.
//   4. Redis: toplu silme/yönetim → ENGEL; `*` desenli SCAN/KEYS + DEL/UNLINK → ENGEL; EVAL/FCALL → ONAY.
//   5. scripts/verify/lib.sh PG yardımcıları (`PGW`, `_verify_psql`, lib.sh'ı source etmek) → ONAY (içleri görülmez).
//
// Sınır (HOOKS.md): metin tabanlı kapı bilinçli gizlemeyle sızabilir — kalıcı çözüm sunucu tarafı `orbit_ro` (BL-219).
// Hızlı ön süzgeç eşleşmezse hiçbir şey yapılmaz. Fail-closed yalnızca ön süzgeç eşleştiğinde. Testler: db-guard.test.mjs.
import { isMain, loadGuardConfig, runHook } from "./_lib.mjs";
import {
  invocation,
  isUnknown,
  parseConn,
  parsePgAdminArgs,
  parsePgDumpArgs,
  PG_ADMIN,
  parsePgRestoreArgs,
  parsePsqlArgs,
  readOnlyOptions,
} from "./_psql.mjs";
import {
  commandBodies,
  gitCommand,
  hdIndexes,
  MESSAGE_GIT_SUBS,
  prepareCommand,
  quotedSubstitutions,
  splitSegments,
  tokenize,
} from "./_shell.mjs";

export const PREFILTER =
  /\b(psql|pg_dump|pg_restore|pgbench|vacuumdb|reindexdb|clusterdb|dropdb|createdb|createuser|dropuser|pg_ctl|redis-cli)\b|\b(DROP|CREATE|ALTER)\s+DATABASE\b|\b(CREATE|ALTER|DROP)\s+(ROLE|USER|GROUP)\b|\bALTER\s+SYSTEM\b|\b(REASSIGN|DROP)\s+OWNED\b|\bPROGRAM\b|\blo_(import|export)\b|\bpg_(terminate|cancel)_backend\b|\bPGW\b|\b_verify_psql\b|verify[\\/]lib\.sh/i;

const DB_DEFAULTS = {
  maintenanceDatabases: ["postgres", "template0", "template1"],
  superUsers: ["orbit", "postgres"],
};

// salt okumayı kapatma (yorumlar ve çift tırnak soyulmuş SQL'de); pg_settings yalnızca yazma biçimi (K1 db D3)
const READ_ONLY_ESCAPE =
  /\bREAD\s+WRITE\b|\b(SET|RESET)\b[^;]*\b(default_)?transaction_read_only\b|\bRESET\s+ALL\b|\bSESSION\s+CHARACTERISTICS\b|\bUPDATE\s+pg_settings\b|\bset_config\s*\(\s*(?!'app\.tenant_id')/i;
const OPAQUE_SQL = /\bU&["']|(^|;)\s*DO\b|\bEXECUTE\b/i; // K1 db O3: içerik metinden çözülemez
const LOCKING_MAINTENANCE = /\bVACUUM\b[^;]*\bFULL\b|\bCLUSTER\b|\bREINDEX\b/i;
const RECONNECT = /\\(c|connect)(\s|$)/;
const GEXEC = /\\gexec\b/;
// K1 db Y4/db3 N2: boru çıktısı (`\g (format=csv) |x` dahil) ve meta-komut argümanında ters tırnak konteynerde kabuk açar
const PIPE_META = /\\(o|out|g|gx|w|write)\b[^\n|]*\||^[ \t]*\\[a-z]+[^\n]*`/m;
const PSQL_VARS = /(?<!:):["']?[A-Za-z_]|\\g?set\b/; // K1 db Y5: değişken açılımı metni gizler
const INCLUDE = /\\i(r|nclude(_relative)?)?(\s|$)/;
const PIPED_PSQL = /(^|[^|])\|(?!\|)[^|;&\n]*\bpsql\b/;

// Ad: tırnak/kaçış soyulur; `$`, `%`, `(` içeren (çözülemeyen) ad test desenine uymaz → engel
const NAME = String.raw`\\?["']?([^\s;"'\\)]+)`;
const SEP = String.raw`(?:\s|/\*[\s\S]*?\*/|--[^\n]*\n)+`;
const DB_DDL = new RegExp(String.raw`\b(DROP|CREATE|ALTER)${SEP}DATABASE${SEP}(?:IF${SEP}(?:NOT${SEP})?EXISTS${SEP})?` + NAME, "gi");
const DB_RENAME = new RegExp(String.raw`\bALTER${SEP}DATABASE${SEP}\S+${SEP}RENAME${SEP}TO${SEP}` + NAME, "gi");
const DB_CLI = /\b(dropdb|createdb)(?:\.exe)?((?:[ \t]+-{1,2}[A-Za-z-]+(?:[=\t ]+(?!-)\S+)?)*)[ \t]+\\?["']?([^\s;"'\\)]+)/gi;
const TEMPLATE_DEV = (dev) => new RegExp(String.raw`(\s-T\s*|--template[=\s]+|\bTEMPLATE\s*=?\s*)\\?["']?${dev}\b`, "i");
// K1 db4 D4-3: createuser/dropuser = CREATE/DROP ROLE'ün CLI biçimi
const CLUSTER =
  /\b(createuser|dropuser)\b|\b(CREATE|ALTER|DROP)\s+(ROLE|USER|GROUP)\b|\bALTER\s+SYSTEM\b|\b(REASSIGN|DROP)\s+OWNED\b|\b(GRANT|REVOKE)\s+(?![^;"]*\bON\b)[^;"]*\b(TO|FROM)\b/i;
// sunucu dosya/kabuk erişimi + psql istemci kabuğu; COPY … TO STDOUT / FROM STDIN serbest (K1 db O1/O5)
const SERVER_FILES =
  /\bCOPY\b[^;]*\bPROGRAM\b|\bCOPY\b[^;]*\b(TO|FROM)\s*(E?'|U&'|\$|\/)|\blo_(import|export)\s*\(|\\!|\bpg_(read_file|read_binary_file|ls_\w*dir|stat_file|reload_conf|file_write)\s*\(/i;
const REMOTE_DB = /\bdblink\w*\s*\(|\bpostgres_fdw\b|\bCREATE\s+(EXTENSION|SERVER)\b/i; // K1 db O6: \c yasağının yan yolu
const BACKEND_KILL = /\bpg_(terminate|cancel)_backend\s*\(/i;
const PG_CTL = /\bpg_ctl(\.exe)?\b(?![^;&|\n]*\bstatus\b)/i; // K1 db4 D4-6: sunucuyu durdurur/yeniden başlatır
const LIB_PG = /\bPGW\b|\b_verify_psql\b|(^|[\s;&|(])(source|\.)\s+\S*verify[\\/]lib\.sh/;

const REDIS = /\bredis-cli(\.exe)?\b/i;
const REDIS_BULK =
  /\b(FLUSHALL|FLUSHDB|SWAPDB|SHUTDOWN|DEBUG\s+\w|CONFIG\s+(SET|REWRITE|RESETSTAT)|SLAVEOF|REPLICAOF|MIGRATE|ACL\s+(SETUSER|DELUSER|LOAD|SAVE)|CLIENT\s+(KILL|PAUSE)|MODULE\s+(LOAD|UNLOAD)|FUNCTION\s+(FLUSH|DELETE|RESTORE))\b/i;
const REDIS_WILDCARD = /(--pattern|\bKEYS)\s+["']?\*["']?(?=[\s|;&)]|$)/i;
const REDIS_DELETE = /\b(DEL|UNLINK)\b/i;
const REDIS_SCRIPT = /\b(EVAL|EVALSHA|EVAL_RO|FCALL|FCALL_RO)\b|--eval\b/i;

const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
const stripSql = (s) => stripComments(s).replace(/"/g, "");
const withoutLiterals = (s) => s.replace(/'(?:[^']|'')*'/g, "''");
const statements = (s) =>
  stripSql(s)
    .split(";")
    .map((x) => x.trim())
    .filter(Boolean);

/** Kurallar için bağlam: config değerleri + yardımcılar. */
function contextOf(gc) {
  const testRes = gc.testDatabasePatterns.map((p) => new RegExp(p));
  return {
    dev: gc.devDatabase,
    isTestDb: (name) => testRes.some((re) => re.test(name ?? "")),
    allowed: testRes.map((re) => re.source).join(" | "),
    maintenance: new Set(gc.maintenanceDatabases ?? DB_DEFAULTS.maintenanceDatabases),
    superUsers: new Set(gc.superUsers ?? DB_DEFAULTS.superUsers),
    unresolved: (s) => /[$`%(){}\\*?]/.test(s),
  };
}

const result = () => ({ deny: [], ask: [] });

/** Bakım DB'si (salt okumasız) beyaz listesi: yalnızca görünür `DROP/CREATE DATABASE <test>` (TEMPLATE test ya da template0/1). */
function maintenanceAllowed(sql, ctx) {
  const st = statements(sql);
  return (
    st.length > 0 &&
    st.every((s) => {
      const m =
        /^DROP\s+DATABASE\s+(?:IF\s+EXISTS\s+)?(\S+?)(?:\s+(?:WITH\s*)?\(\s*FORCE\s*\))?$/i.exec(s) ??
        /^CREATE\s+DATABASE\s+(\S+?)(?:\s+(?:WITH\s+)?(?:TEMPLATE|OWNER|ENCODING|LOCALE|LC_COLLATE|LC_CTYPE|STRATEGY|IS_TEMPLATE)\s*=?\s*\S+)*$/i.exec(s);
      const tpl = /\bTEMPLATE\s*=?\s*(\S+)/i.exec(s)?.[1];
      return m && ctx.isTestDb(m[1]) && (!tpl || ctx.isTestDb(tpl) || /^template[01]$/.test(tpl));
    })
  );
}

/**
 * psql çağrısı → oturum (K1 arch delta 3 #5: sınıflandırma kurallardan ayrı). conninfo `user` -U'yu ezer (O4); psql yalnızca
 * SON -d'yi kullanır (db3 N3); conninfo `options` PGOPTIONS'un yerine geçer. Dönen: `null` (bilgi çağrısı) ya da oturum.
 */
export function sessionOf(v, piped, ctx) {
  const p = parsePsqlArgs(v.args);
  if (p.info) return null;
  const known = (k) => (isUnknown(v.env[k]) ? undefined : v.env[k]);
  const conn = parseConn(p.conns.at(-1) ?? "");
  const db = conn.db || (isUnknown(v.env.PGDATABASE) ? "$PGDATABASE" : v.env.PGDATABASE) || null;
  const sql = [...p.sql, ...v.stdin.sql].join("\n");
  return {
    p,
    db,
    where: db ?? "(varsayılan DB)",
    user: conn.user ?? p.user ?? known("PGUSER") ?? null,
    readOnly: readOnlyOptions(conn.options ?? known("PGOPTIONS") ?? null),
    sql,
    invisible:
      p.files > 0 || v.stdin.file || (piped && !v.stdin.sql.length) || /[$`]/.test(p.sql.join("")) || INCLUDE.test(sql),
    cls: db && !ctx.unresolved(db) && ctx.isTestDb(db) ? "test" : db && ctx.maintenance.has(db) ? "maintenance" : "other",
  };
}

/** 1. psql oturumları. */
export function checkPsqlSessions(invs, ctx) {
  const r = result();
  if (invs.some((v) => v.kind === "wrapped"))
    r.deny.push("psql bir kabuğun içinde (`sh -c '… psql …'`) — kapı oturumu çözemez; psql'i doğrudan çağır.");
  for (const v of invs.filter((x) => x.kind === "launcher"))
    if (v.certain)
      r.deny.push(`psql/pg_* başlatıcı arkasında (\`${v.head}\`) — kapı oturumu çözemez; doğrudan ya da \`docker exec\` ile çağır.`);
    else
      r.ask.push(`psql/pg_* adı \`${v.head}\` komutunun argümanında — çalıştırıyorsa kapı oturumu göremez, onay gerekir.`);
  for (const v of invs.filter((x) => x.kind === "psql")) {
    const s = sessionOf(v, v.piped, ctx); // `piped`: invocationsOf'un çağrı düzeyinde yazdığı zorunlu alan
    if (!s) continue;
    if (s.p.unknownOpt) {
      r.deny.push(`psql seçeneği tanınmıyor ya da belirsiz kısaltma (\`${s.p.unknownOpt}\`) — tam adı yaz.`);
      continue;
    }
    const { p, sql, invisible, cls, where, readOnly, user } = s;

    if (RECONNECT.test(sql)) {
      r.deny.push("psql içinde yeniden bağlanma (`\\c` / `\\connect`) yasak — hedefi -d ile ver (oturum ayarları düşebilir).");
      continue;
    }
    if (GEXEC.test(sql)) {
      r.deny.push("`\\gexec` (sorgu sonucunu SQL olarak koşturur — gizli DROP DATABASE…) yasak.");
      continue;
    }
    if (PIPE_META.test(sql) || p.outputs.some((o) => o.trimStart().startsWith("|"))) {
      r.deny.push("psql boru çıktısı (`\\o |`, `\\g |`, `-o '|…'`) ya da meta-komutta ters tırnak konteynerde kabuk açar — yasak.");
      continue;
    }
    if (PSQL_VARS.test(withoutLiterals(stripSql(sql))))
      r.ask.push("psql değişkeni (`:x`, `\\set`, `\\gset`) — açılımı metinden görünmez, onay gerekir.");
    if (cls === "test") continue;
    if (cls === "maintenance" && !readOnly) {
      if (invisible || !maintenanceAllowed(sql, ctx))
        r.deny.push(
          `bakım DB'sinde (${where}) salt okumasız yalnızca görünür \`DROP/CREATE DATABASE <test>\` ifadeleri; okuma için ` +
            `-e PGOPTIONS='-c default_transaction_read_only=on' ve orbit_app/orbit_migrator.`,
        );
      continue;
    }
    if (!readOnly) {
      r.deny.push(
        `${where === ctx.dev ? ctx.dev : `${where} (literal test DB değil)`}'e psql yalnızca sunucu tarafında salt okumayla: ` +
          `-e PGOPTIONS='-c default_transaction_read_only=on' (yazma yasak — ölçüm/deney orbit_test_*; ${ctx.dev}'i elle ` +
          `doğrulama betiği ve kullanıcı değiştirir).`,
      );
      continue;
    }
    if (!user || ctx.superUsers.has(user))
      r.deny.push(`${where} oturumunda süper kullanıcı (${user ?? "-U yok"}) yasak — -U orbit_app ya da orbit_migrator.`);
    if (READ_ONLY_ESCAPE.test(stripSql(sql)))
      r.deny.push(
        `${where} oturumunda salt okumayı kapatma girişimi (READ WRITE / read_only SET-RESET / RESET ALL / SESSION CHARACTERISTICS / pg_settings yazma / set_config) yasak.`,
      );
    if (invisible) r.ask.push(`${where}'e görünmeyen SQL (-f / \\i / < dosya / boru / $…) — içerik denetlenemez, onay gerekir.`);
    if (OPAQUE_SQL.test(stripComments(sql)))
      r.ask.push(`${where} oturumunda U&-kaçışlı ad / DO / EXECUTE — içerik metinden çözülemez, onay gerekir.`);
    if (LOCKING_MAINTENANCE.test(stripSql(sql)))
      r.ask.push(`${where}'de VACUUM FULL / CLUSTER / REINDEX (ACCESS EXCLUSIVE — pnpm dev'i kilitler) onay gerekir.`);
  }
  return r;
}

/** pg_restore yalnızca test hedefine; test dışı DB'nin pg_dump'ı test DB'sine aktarılmaz. */
export function checkPgTools(invs, ctx) {
  const r = result();
  const unknownOpt = (kind, opt) =>
    r.deny.push(`${kind} seçeneği tanınmıyor (\`${opt}\`) — değer alıp almadığı bilinmez, hedef çözülemez; tam ve bilinen adı yaz.`);
  for (const v of invs.filter((x) => x.kind === "pg_restore")) {
    const { target, list, create, unknown, info } = parsePgRestoreArgs(v.args);
    if (unknown) unknownOpt("pg_restore", unknown);
    if (unknown || info || list) continue;
    if (create) {
      r.deny.push(
        "pg_restore -C/--create: -d yalnızca DROP/CREATE DATABASE için kullanılır, veri arşivdeki DB ADINA yüklenir (hedef komuttan görünmez) — test DB'yi `createdb orbit_test_*` ile yarat, -C'siz geri yükle.",
      );
      continue;
    }
    if (target === undefined) continue;
    const db = parseConn(target).db ?? "";
    if (ctx.unresolved(target) || !ctx.isTestDb(db))
      r.deny.push(`pg_restore yalnızca test veritabanına (${ctx.allowed}): "${target}" (nesneleri düşürüp yeniden kurar).`);
  }
  // K1 db4 D4-5: hedef oturumdan (PGDATABASE dahil)
  const testPsql = invs.some((v) => v.kind === "psql" && sessionOf(v, false, ctx)?.cls === "test");
  for (const v of invs.filter((x) => x.kind === "pg_dump")) {
    const { source, unknown } = parsePgDumpArgs(v.args);
    const env = isUnknown(v.env.PGDATABASE) ? "" : (v.env.PGDATABASE ?? "");
    const src = unknown ? "" : (parseConn(source ?? "").db ?? env); // K1 db5 D5-8: kaynak yoksa PGDATABASE
    if (testPsql && !ctx.isTestDb(src))
      r.deny.push(`${src || "test dışı DB"} test DB'sine kopyalanmaz (pg_dump | psql) — ölçüm verisi seed'den üretilir.`);
  }
  // K1 db3 N4 / db4 D4-4: pgbench / vacuumdb / reindexdb / clusterdb yalnızca literal test DB'sine; araç başına tablo,
  // tüm hedefler (-d ve konumsallar) test DB'si olmalı (--all, hedefsiz, tanınmayan uzun seçenek → engel)
  for (const v of invs.filter((x) => PG_ADMIN.has(x.kind))) {
    const { targets, all, unknown, info } = parsePgAdminArgs(v.kind, v.args);
    if (unknown) {
      unknownOpt(v.kind, unknown);
      continue;
    }
    if (info) continue; // --help / --version (K1 db5 D5-6)
    const env = isUnknown(v.env.PGDATABASE) ? undefined : v.env.PGDATABASE;
    const dbs = targets.length ? targets.map((t) => (ctx.unresolved(t) ? t : (parseConn(t).db ?? ""))) : [env ?? ""];
    const bad = dbs.find((db) => !db || ctx.unresolved(db) || !ctx.isTestDb(db));
    if (all || bad !== undefined)
      r.deny.push(`${v.kind} yalnızca test veritabanına (${ctx.allowed}): "${all ? "--all" : bad || "(hedef yok)"}".`);
  }
  return r;
}

/** 2. veritabanı adları. */
export function checkDbNames(command, ctx) {
  const r = result();
  for (const m of command.matchAll(DB_DDL))
    if (!ctx.isTestDb(m[2])) r.deny.push(`${m[1].toUpperCase()} DATABASE yalnızca test veritabanlarına (${ctx.allowed}): "${m[2]}".`);
  for (const m of command.matchAll(DB_RENAME))
    if (!ctx.isTestDb(m[1])) r.deny.push(`ALTER DATABASE … RENAME TO yalnızca test adına (${ctx.allowed}): "${m[1]}".`);
  for (const m of command.matchAll(DB_CLI))
    if (!ctx.isTestDb(m[3])) r.deny.push(`${m[1]} yalnızca test veritabanlarına (${ctx.allowed}): "${m[3]}".`);
  if (TEMPLATE_DEV(ctx.dev).test(command))
    r.deny.push(`${ctx.dev} şablon olarak kopyalanmaz — ölçüm verisi seed'den üretilir (db-specialist Bölüm 3 #7).`);
  return r;
}

/** 3. küme geneli + sunucu dosyası + uzak DB; 5. lib.sh yardımcıları. Yorumlar soyulmuş metin de taranır (O5). */
export function checkCluster(command) {
  const r = result();
  const both = (re) => re.test(command) || re.test(stripSql(command));
  if (both(CLUSTER))
    r.deny.push(
      "Rol/üyelik/sahiplik ya da sistem değişikliği (ROLE|USER|GROUP, createuser/dropuser, rol GRANT/REVOKE, REASSIGN/DROP OWNED, ALTER SYSTEM) yalnızca init betiği ve migration ile.",
    );
  if (both(SERVER_FILES))
    r.deny.push(
      "Sunucuda dosya/kabuk erişimi (COPY … PROGRAM / TO|FROM '<dosya>', lo_import/lo_export, pg_read_file, pg_ls_*dir, pg_reload_conf, \\!) yasak — her veritabanında.",
    );
  if (both(REMOTE_DB)) r.deny.push("dblink / postgres_fdw / CREATE EXTENSION|SERVER yasak — başka veritabanına yan yol.");
  if (BACKEND_KILL.test(command)) r.ask.push("pg_terminate_backend / pg_cancel_backend — açık oturumları (pnpm dev) keser, onay gerekir.");
  if (PG_CTL.test(command)) r.ask.push("pg_ctl (stop/restart/kill/promote) — sunucuyu ve açık oturumları keser, onay gerekir.");
  if (LIB_PG.test(command))
    r.ask.push("scripts/verify/lib.sh PG yardımcıları (PGW yazma, _verify_psql) — içleri kapıdan görünmez, onay gerekir.");
  return r;
}

/** 4. Redis. */
export function checkRedis(command) {
  const r = result();
  if (!REDIS.test(command)) return r;
  if (REDIS_BULK.test(command))
    r.deny.push("Redis toplu silme/yönetim komutu (FLUSHALL/FLUSHDB/SWAPDB/CONFIG SET/ACL…) yasak — anahtarları önekle sil.");
  if (REDIS_WILDCARD.test(command) && REDIS_DELETE.test(command))
    r.deny.push("Redis'te `*` desenli toplu DEL/UNLINK yasak (fiilen FLUSHDB) — önekli desen kullan (orbit-test:*).");
  if (REDIS_SCRIPT.test(command)) r.ask.push("Redis betiği (EVAL/FCALL/--eval) — içerik denetlenemez, onay gerekir.");
  return r;
}

/**
 * Komut → çağrılar. PowerShell'de bash heredoc/devamı ve `\` kaçışı yok (K1 sec3 F2/F3). Bash'te mesaj dışı heredoc
 * gövdeleri (ör. `bash <<'EOF' … psql … EOF`) de komut gibi ayrıştırılır (K1 db3 N1).
 */
export function invocationsOf(command, ps = false, depth = 0) {
  const { text, bodies } = prepareCommand(command, { ps });
  const piped = PIPED_PSQL.test(text); // K1 db4 D4-2: boru bağlamı çağrının kendi düzeyinden
  const invs = splitSegments(text, { ps })
    .map((s) => invocation(s, bodies, { ps }))
    .filter(Boolean)
    .map((v) => ({ ...v, piped }));
  if (depth < 4) {
    for (const body of commandBodies(text, bodies)) invs.push(...invocationsOf(body, false, depth + 1).invs);
    // K1 db5 D5-2 / db6 D6-1: çift tırnaklı `"$(…)"` içindeki komutlar, SEGMENT başına (yorumsuz). HD işaretçisi taşıyan
    // ikamenin gövdesi bağlanmaz (mesaj gövdesi komut sayılmaz) → içindeki psql'in stdin'i görünmez SQL (db6 D6-2)
    for (const s of splitSegments(text, { ps }))
      for (const sub of quotedSubstitutions(s.raw, { ps })) {
        const subInvs = invocationsOf(sub, ps, depth + 1).invs;
        if (hdIndexes(sub).length) for (const v of subInvs) if (v.stdin) v.stdin.file = true;
        invs.push(...subInvs);
      }
  }
  return { text, invs };
}

/**
 * Ön süzgeç ham metinde VE taranacak metinde (K1 arch delta 5 MAJOR-F: PowerShell `` ps`ql `` backtick'i soyulunca
 * görünür). Dönen: { command (ham, CRLF normal), scan, ps } ya da null.
 */
function prefiltered(input) {
  const command = String(input?.tool_input?.command ?? "").replace(/\r\n?/g, "\n");
  const ps = input?.tool_name === "PowerShell";
  const scan = scanText(command, ps);
  return PREFILTER.test(command) || PREFILTER.test(scan) ? { command, scan, ps } : null;
}

/**
 * Ad/küme/Redis kurallarının taradığı metin (K1 db6 D6-4): hazırlanmış metnin segmentleri (yorumsuz) + mesaj dışı heredoc
 * gövdeleri. commit/tag/notes MESAJI komut değildir → taranmaz; ama mesajdaki `"$(…)"` ikamesi çalışır → taranır.
 */
function scanText(command, ps) {
  const { text, bodies } = prepareCommand(command, { ps });
  const parts = [];
  for (const s of splitSegments(text, { ps })) {
    const g = gitCommand(tokenize(s.raw, { ps }));
    if (!g || !MESSAGE_GIT_SUBS.has(g.sub)) {
      parts.push(s.raw);
      continue;
    }
    // mesajdaki ikame çalışır; içinde çağrı (psql …) varsa heredoc gövdesi de onun girdisidir, mesaj değil (K1 db7 G4)
    for (const sub of quotedSubstitutions(s.raw, { ps })) {
      parts.push(sub);
      if (invocationsOf(sub, ps).invs.length) parts.push(...hdIndexes(sub).map((n) => bodies[n] ?? ""));
    }
  }
  return [...parts, ...commandBodies(text, bodies)].join("\n");
}

export function handle(input, gc = loadGuardConfig()) {
  const hit = prefiltered(input);
  if (!hit) return { action: "allow" };
  const ctx = contextOf(gc);
  const { invs } = invocationsOf(hit.command, hit.ps);
  const parts = [
    checkPsqlSessions(invs, ctx),
    checkPgTools(invs, ctx),
    checkDbNames(hit.scan, ctx),
    checkCluster(hit.scan),
    checkRedis(hit.scan),
  ];
  const deny = parts.flatMap((p) => p.deny);
  const ask = parts.flatMap((p) => p.ask);
  if (deny.length) return { action: "deny", reasons: [...new Set(deny)] };
  if (ask.length) return { action: "ask", reason: [...new Set(ask)].join(" · ") };
  return { action: "allow" };
}

if (isMain(import.meta.url))
  runHook("db-guard", (input) => handle(input), {
    failClosed: (input) => prefiltered(input) !== null,
  });
