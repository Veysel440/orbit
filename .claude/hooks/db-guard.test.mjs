// node --test .claude/hooks/db-guard.test.mjs — veritabanı kapısı.
// orbit_dev politikası: psql oturumu yalnızca sunucu tarafında salt okumayla (kara liste her zaman sızar — K1 db review
// Y1/Y2/O1); küme geneli işlemler ve Redis toplu komutları her DB'de; test DB adları testDatabasePatterns ile (S3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { GUARD_CONFIG_URL } from "./_lib.mjs";
import { handle } from "./db-guard.mjs";
import { hookEnv } from "./_testenv.mjs";

const gc = JSON.parse(readFileSync(GUARD_CONFIG_URL, "utf8"));
const run = (command) => handle({ tool_name: "Bash", tool_input: { command } }, gc);
const RO = "-e PGOPTIONS='-c default_transaction_read_only=on'";
const DEV = "docker exec orbit-postgres psql -U orbit -d orbit_dev -v ON_ERROR_STOP=1 -Atc";
const DEV_RO = `docker exec ${RO} orbit-postgres psql -U orbit_migrator -d orbit_dev -AtX -c`;
const TEST = "docker exec orbit-postgres psql -U orbit -d orbit_test_bench_a7c -Atc";
const PG = "docker exec orbit-postgres psql -U orbit -d postgres -c";
const expectAll = (action, cases) => {
  for (const c of cases) {
    const r = run(c);
    assert.equal(r.action, action, `${c}\n→ ${JSON.stringify(r)}`);
  }
};

// ---------------------------------------------------------------------------
// orbit_dev: salt okuma oturumu zorunlu
// ---------------------------------------------------------------------------
test("orbit_dev: salt okumasız psql oturumu engellenir (yazma, okuma, stdin, heredoc, URI, değişken, büyük harf)", () => {
  expectAll("deny", [
    `${DEV} "DELETE FROM users WHERE email LIKE 'a7b-%'"`,
    `${DEV} "SELECT version FROM schema_migrations"`,
    `${DEV} "WITH u AS (INSERT INTO users (id) SELECT gen_random_uuid() RETURNING id) SELECT 1"`,
    `docker exec -i orbit-postgres psql -d orbit_dev <<'SQL'\nTRUNCATE outbox_events;\nSQL`,
    `echo "TRUNCATE outbox_events" | docker exec -i orbit-postgres psql -U orbit -d orbit_dev`,
    `docker exec -i orbit-postgres psql -d orbit_dev <<< "DELETE FROM users"`,
    `'DELETE FROM users' | docker exec -i orbit-postgres psql -d orbit_dev`,
    `psql postgres://orbit:orbit@localhost:5433/orbit_dev -c "ALTER TABLE x ADD COLUMN y int"`,
    `${PG} "\\c orbit_dev" -c "DELETE FROM users"`,
    `docker exec orbit-postgres sh -c 'psql -d "$POSTGRES_DB" -c "DELETE FROM users"'`,
    `PGDATABASE=orbit_dev psql -c "DELETE FROM users"`,
    `docker exec orbit-postgres psql -U orbit -d ORBIT_DEV -c "DELETE FROM users"`,
  ]);
  const r = run(`${DEV} "SELECT 1"`);
  assert.ok(r.reasons.some((x) => /salt okumayla/.test(x)), JSON.stringify(r));
});

test("orbit_dev: salt okuma oturumunda okuma serbest — EXPLAIN ANALYZE, CTE, metin içi anahtar kelime dahil", () => {
  expectAll("allow", [
    `${DEV_RO} "SELECT version, name FROM schema_migrations ORDER BY 1 DESC LIMIT 3"`,
    `${DEV_RO} "SELECT count(*) FROM users WHERE status = 'deleted' AND note = '(update)'"`,
    `${DEV_RO} "SET app.tenant_id = '0192e3a0-1b2c-7d3e-8f40-123456789abc'; EXPLAIN (ANALYZE, BUFFERS) SELECT 1"`,
    // DML burada sunucuda reddedilir (salt okuma) — kapının işi oturumu salt okumaya zorlamak
    `${DEV_RO} "EXPLAIN ANALYZE DELETE FROM users"`,
    `docker exec -i -e PGOPTIONS="-c default_transaction_read_only=on" orbit-postgres psql -U orbit_app -d orbit_dev -v ON_ERROR_STOP=1 -c "SELECT 1"`,
    `psql "postgres://orbit_app@localhost:5433/orbit_dev?options=-c%20default_transaction_read_only%3Don" -c "SELECT 1"`.replace(
      "%3Don",
      "=on",
    ),
    "pnpm test:int",
    'git commit -m "feat(db): orbit_dev için DELETE yok"',
  ]);
});

test("orbit_dev: salt okumayı kapatma girişimi engellenir; görünmeyen SQL onay ister; pg_restore engellenir", () => {
  expectAll("deny", [
    `${DEV_RO} "BEGIN READ WRITE; DELETE FROM users; COMMIT"`,
    `${DEV_RO} "SET default_transaction_read_only = off; DELETE FROM users"`,
    `${DEV_RO} "SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE"`,
    `${DEV_RO} "RESET ALL"`,
    `${DEV_RO} "SELECT set_config('default_transaction_read_only', 'off', false)"`,
    "pg_restore --clean --if-exists -d orbit_dev /tmp/x.dump",
    `docker exec orbit-postgres pg_restore -U orbit -d orbit_dev /tmp/x.dump`,
  ]);
  expectAll("ask", [
    `docker exec ${RO} orbit-postgres psql -U orbit_app -d orbit_dev -f /tmp/x.sql`,
    `docker exec ${RO} orbit-postgres psql -U orbit_app -d orbit_dev -Af /tmp/x.sql`,
    `${DEV_RO} "\\i /tmp/x.sql"`,
  ]);
  expectAll("allow", ["pg_restore -l /tmp/x.dump", "pg_restore -d orbit_test_x /tmp/x.dump", `pg_dump -d orbit_dev -s`]);
});

test("orbit_dev (sec M4): bölünmüş/kodlanmış ad, başka segmentteki salt okuma, değerden bağımsız read_only SET, \\! engellenir", () => {
  expectAll("deny", [
    // kabuk tırnağıyla bölünmüş ve %-kodlanmış dev adı → salt okuma şartı yine aranır
    `docker exec orbit-postgres psql -U orbit -d "orbit"_dev -c "DELETE FROM users"`,
    `docker exec orbit-postgres psql -U orbit -d 'orbit_'dev -c "DELETE FROM users"`,
    `psql "postgres://orbit@localhost:5433/orbit%5Fdev" -c "DELETE FROM users"`,
    // salt okuma ayarı başka bir komutta (yorumda / echo'da) — o psql çağrısına uygulanmıyor
    `echo "default_transaction_read_only=on" && docker exec orbit-postgres psql -U orbit -d orbit_dev -c "DELETE FROM users"`,
    // değer önekleri / DEFAULT ile salt okumayı kapatma
    `${DEV_RO} "SET default_transaction_read_only = f; DELETE FROM users"`,
    `${DEV_RO} "SET default_transaction_read_only TO DEFAULT"`,
    `${DEV_RO} "SET transaction_read_only = of"`,
    // psql istemci kabuğu
    `${DEV_RO} "\\! id"`,
    `${TEST} "\\! id"`,
  ]);
});

test("test veritabanında yazma serbest (salt okuma gerekmez)", () => {
  expectAll("allow", [
    `${TEST} "DELETE FROM users"`,
    `${TEST} "CREATE INDEX CONCURRENTLY x ON y (z)"`,
    `${TEST} "GRANT SELECT ON t TO orbit_app"`,
    `${TEST} "COPY (SELECT 1) TO STDOUT"`,
  ]);
});

// ---------------------------------------------------------------------------
// Veritabanı adları (S3: ^orbit_test(_[a-z0-9]+)*$)
// ---------------------------------------------------------------------------
test("DROP/CREATE DATABASE ve dropdb/createdb: test adları serbest (çok segmentli, ölçüm m_, bench)", () => {
  expectAll("allow", [
    `${PG} "DROP DATABASE IF EXISTS orbit_test_runner_checksum WITH (FORCE)"`,
    `${PG} "DROP DATABASE IF EXISTS orbit_test_m_h1_x WITH (FORCE)"`,
    `${PG} "CREATE DATABASE orbit_test_m_k1_seed"`,
    `${PG} "CREATE DATABASE orbit_test_bench_a7c TEMPLATE orbit_test_bench_tpl"`,
    `${PG} "DROP DATABASE orbit_test"`,
    `${PG} "DROP DATABASE orbit_test_api"`,
    "createdb -U orbit orbit_test_roundtrip",
    "dropdb orbit_test_bench_abc",
    "dropdb -U orbit orbit_test_k1",
  ]);
});

test("DROP/CREATE/ALTER DATABASE ve dropdb/createdb: test dışı, değişkenli, yorumla ayrılmış, şablon orbit_dev engellenir", () => {
  expectAll("deny", [
    `${PG} "DROP DATABASE orbit_dev"`,
    `${PG} "DROP DATABASE IF EXISTS \\"orbit_dev\\""`,
    `psql -U orbit -d postgres -c 'DROP DATABASE IF EXISTS "orbit_dev"'`,
    `${PG} "CREATE DATABASE orbit_test_"`,
    `${PG} "DROP DATABASE orbit_testx"`,
    `${PG} "DROP DATABASE orbit_dev_test"`,
    `${PG} "DROP DATABASE postgres"`,
    `${PG} "DROP DATABASE orbit_test__x"`,
    `${PG} "CREATE DATABASE prod_copy"`,
    `${PG} "DROP DATABASE /**/ postgres"`,
    `${PG} "DROP DATABASE $DB"`,
    `${PG} "ALTER DATABASE ORBIT_DEV RENAME TO orbit_test_old"`,
    `${PG} "CREATE DATABASE orbit_test_x TEMPLATE orbit_dev"`,
    "dropdb orbit_dev",
    'dropdb "$DB"',
    "dropdb -U orbit --if-exists orbit",
    "createdb -T orbit_dev orbit_test_x",
  ]);
  const r = run(`${PG} "DROP DATABASE IF EXISTS \\"orbit_dev\\""`);
  assert.ok(r.reasons.some((x) => /"orbit_dev"/.test(x)), `ad doğru yakalanmalı (IF değil): ${JSON.stringify(r)}`);
});

test("config sözleşmesi: testDatabasePatterns devDatabase'i eşlemez, hepsi ^…$ çapalı", () => {
  const patterns = gc.testDatabasePatterns;
  assert.equal(gc.devDatabase, "orbit_dev");
  assert.ok(patterns.length > 0);
  assert.deepEqual(patterns.filter((p) => new RegExp(p).test("orbit_dev")), []);
  assert.deepEqual(patterns.filter((p) => !p.startsWith("^") || !p.endsWith("$")), []);
});

// ---------------------------------------------------------------------------
// Küme geneli
// ---------------------------------------------------------------------------
test("küme geneli: rol/üyelik/sahiplik, ALTER SYSTEM, COPY PROGRAM, lo_export her DB'de engellenir; backend kesme onay ister", () => {
  expectAll("deny", [
    `psql -d orbit_test -c "ALTER ROLE orbit_app BYPASSRLS"`,
    `psql -d orbit_test -c "CREATE USER x"`,
    `psql -c "ALTER SYSTEM SET fsync = off"`,
    `${TEST} "GRANT orbit_migrator TO orbit_app"`,
    `${TEST} "ALTER GROUP orbit_migrator ADD USER orbit_app"`,
    `${TEST} "REASSIGN OWNED BY orbit_migrator TO orbit_app"`,
    `${TEST} "COPY (SELECT 1) TO PROGRAM 'id'"`,
    `${TEST} "SELECT lo_export(1, '/tmp/x')"`,
  ]);
  expectAll("ask", [`${TEST} "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'orbit_app'"`]);
});

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------
test("Redis: toplu silme/yönetim (heredoc ve boru dahil) ve * desenli DEL engellenir; betik onay ister; okuma serbest", () => {
  expectAll("deny", [
    "docker exec orbit-redis redis-cli FLUSHALL",
    "docker exec orbit-redis redis-cli FLUSHALL ASYNC",
    "docker exec orbit-redis redis-cli -n 0 flushdb",
    "docker exec orbit-redis redis-cli CONFIG SET save ''",
    "docker exec orbit-redis redis-cli CONFIG REWRITE",
    "docker exec orbit-redis redis-cli SWAPDB 0 1",
    "docker exec orbit-redis redis-cli ACL SETUSER x on",
    "docker exec -i orbit-redis redis-cli <<'EOF'\nFLUSHALL\nEOF",
    "echo FLUSHALL | docker exec -i orbit-redis redis-cli",
    "docker exec orbit-redis redis-cli --scan --pattern '*' | xargs docker exec orbit-redis redis-cli DEL",
    "docker exec orbit-redis redis-cli KEYS '*' | xargs redis-cli UNLINK",
  ]);
  expectAll("ask", [
    `docker exec orbit-redis redis-cli EVAL "return redis.call('keys','*')" 0`,
    "docker exec orbit-redis redis-cli --eval /tmp/x.lua",
  ]);
  expectAll("allow", [
    "docker exec orbit-redis redis-cli --scan --pattern 'orbit-test:*'",
    "docker exec orbit-redis redis-cli DBSIZE",
    "docker exec orbit-redis redis-cli GET debug:flag",
    "docker exec orbit-redis redis-cli --scan --pattern 'orbit-test:*' | xargs -r docker exec orbit-redis redis-cli UNLINK",
  ]);
});

// ---------------------------------------------------------------------------
// K1 db delta (tur 3): hedef literal test DB değilse salt okuma zorunlu; salt okuma kanıtı yalnızca PGOPTIONS / conninfo
// options'tan (son değer); bakım DB'sinde yalnızca DROP/CREATE DATABASE <test>
// ---------------------------------------------------------------------------
const RO_APP = `docker exec ${RO} orbit-postgres psql -U orbit_app`;

test("N1: salt okuma kanıtı yalnızca PGOPTIONS/conninfo options'tan ve SON değer — yorum, -v, sonradan off, ikinci PGOPTIONS, options= sayılmaz", () => {
  expectAll("deny", [
    `docker exec orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users -- default_transaction_read_only=on"`,
    `docker exec orbit-postgres psql -U orbit_app -v x=default_transaction_read_only=on -d orbit_dev -c "DELETE FROM users"`,
    `docker exec -e PGOPTIONS='-c default_transaction_read_only=on -c default_transaction_read_only=off' orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `docker exec ${RO} -e PGOPTIONS='-c work_mem=4MB' orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `docker exec ${RO} orbit-postgres psql -U orbit_app "dbname=orbit_dev options=-cwork_mem=4MB" -c "DELETE FROM users"`,
    `docker exec ${RO} orbit-postgres psql -U orbit_app -d postgres -c "\\c orbit_dev" -c "DELETE FROM users"`,
    `docker exec ${RO} orbit-postgres psql -U orbit_app -d orbit_test_x -c "\\connect orbit_dev" -c "DELETE FROM users"`,
    `docker exec ${RO} orbit-postgres sh -c 'unset PGOPTIONS; psql -U orbit_app -d orbit_dev -c "DELETE FROM users"'`,
  ]);
});

test("N2: hedef literal test DB değilse (kaçışlı, $'…', değişken, ikame, -d yok) salt okuma zorunlu", () => {
  expectAll("deny", [
    `docker exec orbit-postgres psql -U orbit_app -d orbit_d\\ev -c "DELETE FROM users"`,
    `psql -U orbit_app -d $'orbit_\\x64ev' -c "DELETE FROM users"`,
    `D=orbit; psql -U orbit_app -d \${D}_dev -c "DELETE FROM users"`,
    `psql -U orbit_app -d "$(echo orbit_dev)" -c "DELETE FROM users"`,
    `docker exec orbit-postgres psql -U orbit_app -c "DELETE FROM users"`,
    `docker exec -e PGDATABASE=orbit_dev orbit-postgres psql -U orbit_app -c "DELETE FROM users"`,
  ]);
  expectAll("allow", [
    `docker exec -i orbit-postgres psql -U orbit -d orbit_test_x < packages/db/migrations/0001_outbox.sql`,
    `docker exec -e PGDATABASE=orbit_test_x orbit-postgres psql -U orbit -c "DELETE FROM users"`,
    "docker exec orbit-postgres psql --version",
  ]);
});

test("N3: salt okuma kaçışı yorum/tırnak/boşluk hileleriyle de engellenir; görünmeyen SQL onay ister", () => {
  expectAll("deny", [
    `${RO_APP} -d orbit_dev -c "BEGIN READ/**/WRITE; DELETE FROM users"`,
    `${RO_APP} -d orbit_dev <<'SQL'\nBEGIN READ -- x\nWRITE;\nDELETE FROM users;\nSQL`,
    `${RO_APP} -d orbit_dev -c 'SET "default_transaction_read_only" TO off'`,
    `${RO_APP} -d orbit_dev -c "SET/**/SESSION CHARACTERISTICS AS TRANSACTION READ ONLY"`,
    `${RO_APP} -d orbit_dev -c "SELECT set_config(name, 'off', false) FROM pg_settings WHERE name LIKE '%_r%only'"`,
  ]);
  expectAll("ask", [
    `cat /tmp/x.sql | ${RO_APP} -d orbit_dev`,
    `${RO_APP} -d orbit_dev -c "$(cat /tmp/x.sql)"`,
    `${RO_APP} -d orbit_dev -c "$SQL"`,
    `${RO_APP} -d orbit_dev -c "VACUUM FULL users"`,
  ]);
  expectAll("allow", [`${RO_APP} -d orbit_dev -c "SELECT set_config('app.tenant_id', '0192e3a0-1b2c-7d3e-8f40-123456789abc', false)"`]);
});

test("N4: satır yorumu ayracı, U& ad, \\gexec; bakım DB'sinde yalnızca DROP/CREATE DATABASE <test>", () => {
  expectAll("deny", [
    `docker exec -i orbit-postgres psql -U orbit -d postgres <<'SQL'\nDROP --x\nDATABASE U&"orbit\\005fdev" WITH (FORCE)\nSQL`,
    `${PG} "SELECT 'DROP DATA'||'BASE orbit'||'_dev' \\gexec"`,
    `${TEST} "SELECT 'DROP DATABASE x' \\gexec"`,
    `${PG} "DELETE FROM pg_database"`,
    `${PG} "SELECT 1"`,
    `${PG} "DROP DATABASE IF EXISTS orbit_test_x; SELECT pg_reload_conf()"`,
  ]);
  expectAll("allow", [
    `${PG} "DROP DATABASE IF EXISTS orbit_test_x WITH (FORCE); CREATE DATABASE orbit_test_x TEMPLATE orbit_test_bench_tpl"`,
    `docker exec ${RO} orbit-postgres psql -U orbit_app -d postgres -c "SELECT datname FROM pg_database"`,
  ]);
});

test("sec N1/N2: tırnak içindeki `<<` gövde açmaz, satır devamı birleşir — psql satırı gizlenemez", () => {
  expectAll("deny", [
    `echo "<<SQL"\ndocker exec orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"\nSQL`,
    `docker exec orbit-postgres psql -U orbit_app \\\n  -d orbit_dev -c "DELETE FROM users"`,
  ]);
});

test("N5: pg_restore -l yalnızca pg_restore'un kendi argümanında; test dışı hedefe geri yükleme engellenir", () => {
  expectAll("deny", [
    "pg_restore --clean -d orbit_dev x.dump && ls -l",
    "pg_restore -d postgres x.dump",
    "docker exec orbit-postgres pg_dump -U orbit orbit_dev | docker exec -i orbit-postgres psql -U orbit -d orbit_test_x",
  ]);
  expectAll("allow", ["pg_restore -l x.dump", "pg_restore --list x.dump | head", "pg_restore -d orbit_test_x x.dump"]);
});

test("O1/O2: dev'de süper kullanıcı yok; sunucu dosyası okuma/yazma ve conf yenileme her yerde yasak; lib.sh PG yardımcıları onay ister", () => {
  expectAll("deny", [
    `docker exec ${RO} orbit-postgres psql -U orbit -d orbit_dev -c "SELECT 1"`,
    `docker exec ${RO} orbit-postgres psql -d orbit_dev -c "SELECT 1"`,
    `${TEST} "COPY users TO '/var/lib/postgresql/data/x'"`,
    `${TEST} "SELECT pg_read_file('/etc/passwd')"`,
    `${TEST} "SELECT pg_reload_conf()"`,
  ]);
  expectAll("ask", [
    `source scripts/verify/lib.sh; PGW "DELETE FROM users" "SELECT 1"`,
    `. scripts/verify/lib.sh && _verify_psql orbit_app off "DELETE FROM users"`,
  ]);
  expectAll("allow", [`${TEST} "COPY users TO STDOUT"`]);
});

// ---------------------------------------------------------------------------
// K1 db delta 2 (tur kodu)
// ---------------------------------------------------------------------------
test("db Y1: docker önündeki env öneki konteynerin env'i değildir; değersiz `-e K` değeri bilinmez", () => {
  expectAll("deny", [
    `PGOPTIONS='-c default_transaction_read_only=on' docker exec orbit-postgres psql -U orbit_migrator -d orbit_dev -c "DELETE FROM users"`,
    `docker exec ${RO} -e PGOPTIONS orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
  ]);
  expectAll("allow", [`PGOPTIONS='-c default_transaction_read_only=on' psql -U orbit_app -d orbit_dev -c "SELECT 1"`]);
});

test("db Y2: tanınmayan başlatıcı arkasındaki psql reddedilir (fail-closed); docker compose exec ayrıştırılır", () => {
  expectAll("deny", [
    `docker compose exec postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `docker container exec orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `winpty docker exec orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `docker exec orbit-postgres su postgres -c "psql -d orbit_dev -c 'DELETE FROM users'"`,
    `docker exec ${RO} orbit-postgres env -u PGOPTIONS psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `sudo -u postgres psql -d orbit_dev -c "DELETE FROM users"`,
    `docker exec -ie PGOPTIONS=-cdefault_transaction_read_only=off orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
  ]);
  expectAll("allow", [
    `docker compose -f infra/docker-compose.yml exec -T -e PGOPTIONS='-c default_transaction_read_only=on' postgres psql -U orbit_app -d orbit_dev -c "SELECT 1"`,
    `docker compose exec postgres psql -U orbit -d orbit_test_x -c "DELETE FROM users"`,
  ]);
});

test("db Y3: PGOPTIONS argv olarak ayrıştırılır — yalnızca tam ad (tire ≡ alt çizgi), son değer", () => {
  expectAll("deny", [
    `docker exec -e PGOPTIONS='-c application_name=default_transaction_read_only=on' orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `docker exec -e PGOPTIONS='-c x.default_transaction_read_only=on' orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
    `docker exec -e PGOPTIONS='-c default_transaction_read_only=on --default-transaction-read-only=off' orbit-postgres psql -U orbit_app -d orbit_dev -c "DELETE FROM users"`,
  ]);
  expectAll("allow", [
    `docker exec -e PGOPTIONS=-cdefault_transaction_read_only=on orbit-postgres psql -U orbit_app -d orbit_dev -c "SELECT 1"`,
    `docker exec -e PGOPTIONS=--default-transaction-read-only=on orbit-postgres psql -U orbit_app -d orbit_dev -c "SELECT 1"`,
  ]);
});

test("db Y4/Y5: psql boru çıktısı (`\\o |`, `\\g |`, `\\w |`) her oturumda yasak; psql değişkeni / \\set onay ister", () => {
  expectAll("deny", [
    `${TEST} "\\o |psql -U orbit -d orbit_dev -c 'DELETE FROM users'"`,
    `${TEST} "SELECT 1 \\g |sh"`,
    `${TEST} "\\w |x"`,
  ]);
  expectAll("ask", [
    `docker exec -i orbit-postgres psql -U orbit -d orbit_test_x -v k='DATABASE orbit_dev' <<'SQL'\nDROP :k WITH (FORCE);\nSQL`,
    `${TEST} "\\set a orbit_dev"`,
  ]);
});

test("db Y6: conninfo kaçışı çözülür; pg_restore kısa küme / uzun önek hedefi; çözülemeyen hedef reddedilir", () => {
  expectAll("deny", [
    `psql -U orbit_app -d "dbname=orbit_dev application_name=a\\ dbname=orbit_test_x" -c "DELETE FROM users"`,
    "pg_restore -cd orbit_dev x.dump",
    "pg_restore --db=orbit_dev x.dump",
    "pg_restore -d $DB x.dump",
  ]);
  expectAll("allow", [
    "pg_restore --dbname orbit_test_x x.dump",
    "pg_restore -cd orbit_test_x x.dump",
    // arch delta 3 #4: pg_dump'ta -t değer alır — kaynak "tbl" sanılıp yanlış engellenmez
    "docker exec orbit-postgres pg_dump -U orbit -t tbl orbit_test_x | docker exec -i orbit-postgres psql -U orbit -d orbit_test_y",
  ]);
});

test("db O3–O6, D3: U&/DO/EXECUTE onay; bilinmeyen psql uzun seçeneği red; conninfo user -U'yu ezer; sunucu dosyası ve dblink yasak", () => {
  expectAll("ask", [
    `${RO_APP} -d orbit_dev -c 'SET U&"default\\005ftransaction_read_only" = off'`,
    `${RO_APP} -d orbit_dev -c "DO 'BEGIN PERFORM 1; END'"`,
    `${RO_APP} -d orbit_dev -c "SELECT 1; EXECUTE p"`,
  ]);
  expectAll("deny", [
    `${RO_APP} -d orbit_dev --comm "SET default_transaction_read_only = off"`,
    `${RO_APP} "dbname=orbit_dev user=orbit" -c "SELECT 1"`,
    `${TEST} "COPY t FROM '/var/lib/postgresql/data/pg_hba.conf'"`,
    `${TEST} "COPY t TO/**/'/x'"`,
    `${TEST} "COPY t TO U&'/x'"`,
    `${TEST} "SELECT pg_ls_logdir()"`,
    `${TEST} "CREATE EXTENSION dblink"`,
    `${TEST} "SELECT dblink_exec('dbname=orbit_dev', 'DELETE FROM users')"`,
    `${TEST} "CREATE SERVER x FOREIGN DATA WRAPPER postgres_fdw"`,
  ]);
  expectAll("allow", [`${RO_APP} -d orbit_dev -c "SELECT name, setting FROM pg_settings WHERE name = 'work_mem'"`]);
});

// ---------------------------------------------------------------------------
// K1 delta 3 (security F2/F3, db N1–N5)
// ---------------------------------------------------------------------------
const runPs = (command) => handle({ tool_name: "PowerShell", tool_input: { command } }, gc);

test("sec3 F2/F3: PowerShell'de `\\` kaçış ve satır devamı değil — psql satırı gizlenemez", () => {
  for (const c of [
    'Set-Location C:\\repo\\\npsql -U orbit_app -d orbit_dev -c "DELETE FROM t"',
    'Write-Output "C:\\x\\"; psql -U orbit_app -d orbit_dev -c "DELETE FROM t"',
    '<#<<EOF#>\npsql -U orbit_app -d orbit_dev -c "DELETE FROM t"\nEOF',
  ])
    assert.equal(runPs(c).action, "deny", c);
});

test("db3 N1: kabuğa heredoc gövdesiyle verilen psql de ayrıştırılır", () => {
  expectAll("deny", [
    `bash <<'EOF'\npsql -U orbit_app -d orbit_dev -c "DELETE FROM users"\nEOF`,
    `docker exec -i orbit-postgres sh <<'EOF'\npsql -d orbit_dev -c "DELETE FROM users"\nEOF`,
  ]);
});

test("db3 N2/N3/N4/N5: -o '|komut', meta-komutta ters tırnak, son -d geçerli, pgbench/vacuumdb…, TEMPLATE =", () => {
  expectAll("deny", [
    `docker exec orbit-postgres psql -U orbit -d orbit_test_x -o '|id' -c "SELECT 1"`,
    `docker exec orbit-postgres psql -U orbit -d orbit_test_x --output='|id' -c "SELECT 1"`,
    `${TEST} "\\echo \`id\`"`,
    `psql -U orbit_app -d "dbname=orbit_test_x options='-c default_transaction_read_only=on'" -d orbit_dev -c "DELETE FROM users"`,
    "pgbench -f x.sql orbit_dev",
    "docker exec orbit-postgres vacuumdb --full orbit_dev",
    "reindexdb -d orbit_dev",
    `${PG} "CREATE DATABASE orbit_test_x TEMPLATE = orbit_dev"`,
  ]);
  expectAll("allow", [
    "docker exec orbit-postgres reindexdb -U orbit orbit_test_x",
    `timeout 60 docker exec ${RO} orbit-postgres psql -U orbit_app -d orbit_dev -c "SELECT 1"`,
    `docker exec orbit-postgres psql -U orbit -d orbit_test_x -o /tmp/out.txt -c "SELECT 1"`,
  ]);
});

test("db4 D4-1/D4-4/arch4 B: araç başına seçenek tablosu — bayrak değer yutmaz, hedef ilk konumsal, bilinmeyen uzun seçenek red", () => {
  expectAll("deny", [
    "pg_restore -e -d orbit_dev x.dump",
    "pg_restore -e --clean --dbname=orbit_dev x.dump",
    "pg_restore --bogus-opt -d orbit_test_x x.dump",
    "vacuumdb --full orbit_dev --maintenance-db orbit_test_x",
    "vacuumdb orbit_dev orbit_test_x",
    "vacuumdb --bogus-opt orbit_test_x",
    "pgbench -i orbit_dev",
  ]);
  expectAll("allow", [
    "pg_restore --no-owner --if-exists -c -e -d orbit_test_x x.dump",
    "docker exec orbit-postgres pgbench -i -U orbit orbit_test_bench_x",
    "pgbench -S -n -N -c 4 -j 2 -T 10 orbit_test_bench_x",
    "vacuumdb -f orbit_test_x",
    "vacuumdb -F orbit_test_x",
    "vacuumdb --analyze-only --maintenance-db=postgres orbit_test_x",
    "reindexdb -s orbit_test_x",
  ]);
});

test("sec4 N1/N2/N3: yorum, PS here-string ve then/do arkasındaki psql de ayrıştırılır", () => {
  expectAll("deny", [
    `# orbit_dev'e bak\ndocker exec orbit-postgres psql -U orbit -d orbit_dev -c "DELETE FROM users"`,
    `if true; then docker exec orbit-postgres psql -U orbit -d orbit_dev -c "UPDATE users SET x = 1"; fi`,
  ]);
  const ps = runPs(`$m = @'\nADR'ye\n'@\ndocker exec orbit-postgres psql -U orbit -d orbit_dev -c "DELETE FROM users"`);
  assert.equal(ps.action, "deny", JSON.stringify(ps));
});

test("arch5 E/F: baştaki yönlendirme ve coproc arkasındaki psql; önek stdin dosyası görünmez SQL; PS backtick'li ad", () => {
  expectAll("deny", [
    `2>/dev/null psql -U orbit -d orbit_dev -c "DELETE FROM users"`,
    `coproc psql -U orbit -d orbit_dev -c "DELETE FROM users"`,
  ]);
  expectAll("ask", [`< x.sql docker exec -i ${RO} orbit-postgres psql -U orbit_app -d orbit_dev`]);
  const ps = runPs('ps`ql -U orbit -d orbit_dev -c "DELETE FROM users"');
  assert.equal(ps.action, "deny", JSON.stringify(ps));
});

test("db5 D5-1/D5-3: rakamla başlayan kısa küme hedefi yutmaz; pg_restore -C asıl hedefi gizler → engel", () => {
  expectAll("deny", [
    "pg_restore -1d orbit_dev x.dump",
    "pg_restore -1cd orbit_dev x.dump",
    "pg_restore -c -C -d orbit_test_m_x x.dump",
    "pg_restore --create -d orbit_test_x x.dump",
  ]);
  expectAll("allow", ["pg_restore -1 -d orbit_test_x x.dump", "pg_restore -c --if-exists -d orbit_test_x x.dump"]);
});

test("db5 D5-2: çift tırnaklı komut ikamesindeki psql de ayrıştırılır (bash ve PowerShell)", () => {
  expectAll("deny", [
    `OUT="$(docker exec orbit-postgres psql -U orbit -d orbit_dev -tAc 'DELETE FROM users RETURNING 1')"`,
    `echo "n=$(psql -U orbit -d orbit_dev -tAc 'UPDATE users SET x = 1')"`,
    'echo "n=`psql -U orbit -d orbit_dev -tAc \'DELETE FROM users\'`"',
  ]);
  expectAll("allow", [
    `x="$(docker exec orbit-postgres psql -U orbit -d orbit_test_x -tAc 'select 1')"`,
    "git commit -m \"$(cat <<'EOF'\nfeat(x): psql -d orbit_dev notu\nEOF\n)\"",
  ]);
  const ps = runPs(`$n = "$(psql -U orbit -d orbit_dev -tAc 'DELETE FROM users')"`);
  assert.equal(ps.action, "deny", JSON.stringify(ps));
});

test("db5 D5-4: bilinmeyen başlatıcı arkasındaki psql reddedilir (fail-closed); salt okuma komutları serbest", () => {
  expectAll("deny", [
    `powershell -Command "psql -U orbit -d orbit_dev -c 'DELETE FROM users'"`,
    `eval "psql -U orbit -d orbit_dev -c 'DELETE FROM users'"`,
    "pnpm exec psql -U orbit -d orbit_dev -c 'DELETE FROM users'",
    "watch psql -U orbit -d orbit_dev -c 'DELETE FROM users'",
  ]);
  expectAll("allow", ["which psql", "command -v psql", "echo psql hakkında", "git log --grep psql", "vacuumdb --help", "pg_restore -V"]);
});

test("db5 D5-5: `)` sonrası `#` yorum — heredoc ve segment ayrıştırıcıları aynı kuralı kullanır", () => {
  expectAll("deny", [`(true)# <<EOF\npsql -U orbit -d orbit_dev -c "DELETE FROM users"\nEOF`]);
});

test("db6 D6-1: yorumdaki tırnak ve ANSI-C `$'…'` tırnaklı ikame taramasını kaydırmaz; env -S içindeki psql", () => {
  const DEL = `psql -U orbit -d orbit_dev -c 'DELETE FROM t'`;
  expectAll("deny", [
    `# orbit_dev'e bak\nT="$(docker exec orbit-postgres ${DEL})"`,
    `# "\nT="$(${DEL})"`,
    `x=$'a\\'b'; T="$(${DEL})"`,
    `env -S "${DEL}"`,
  ]);
  const ps = runPs(`# don't\necho "$(${DEL})"`);
  assert.equal(ps.action, "deny", JSON.stringify(ps));
});

test("db6 D6-2/D6-3/D6-5: ikamedeki heredoc görünmez SQL; bilinmeyen baş onay, bilinen başlatıcı engel; -d varken ilk konumsal kullanıcı", () => {
  expectAll("ask", [
    `T="$(docker exec -i ${RO} orbit-postgres psql -U orbit_app -d orbit_dev <<'SQL'\nSELECT 1\nSQL\n)"`,
    `gh pr create --title x --body "psql notu"`,
    "node --test --test-name-pattern=psql x.test.mjs",
  ]);
  expectAll("allow", [
    `time git commit -m "psql notu"`,
    `export X="$(docker exec ${RO} orbit-postgres psql -U orbit_app -d orbit_dev -c 'SELECT 1')"`,
    "docker exec orbit-postgres which psql",
  ]);
  expectAll("deny", [
    `docker exec ${RO} -e PGUSER=orbit_app orbit-postgres psql -d orbit_dev orbit -c "SELECT 1"`,
    `eval "psql -U orbit -d orbit_dev -c 'DELETE FROM t'"`,
  ]);
});

test("db7 G1–G5 (delta 6 gerilemeleri): PG aracı bağımsız token ise kesin başlatıcı; docker içinde env -S; commit ikamesindeki psql gövdesi; PGOPTIONS+=", () => {
  const DEL = `-c "DELETE FROM users"`;
  expectAll("deny", [
    `env -iv psql -U orbit -d orbit_dev ${DEL}`,
    `docker exec orbit-postgres gosu postgres psql -d orbit_dev ${DEL}`,
    `pnpm --filter x exec psql -d orbit_dev ${DEL}`,
    `docker exec orbit-postgres env -S "psql -U orbit -d orbit_dev -c 'DELETE FROM users'"`,
    "git commit -m \"$(psql -U orbit -d orbit_test_x <<'SQL'\nDROP ROLE orbit_app;\nSQL\n)\"",
    `PGOPTIONS='-c default_transaction_read_only=on' PGOPTIONS+=' -c default_transaction_read_only=off' psql -U orbit_app -d orbit_dev ${DEL}`,
  ]);
  expectAll("allow", ["docker exec orbit-postgres command -v psql", "for t in psql pg_dump; do echo $t; done"]);
  expectAll("ask", [`gh pr create --title x --body "psql notu"`]);
});

test("sec7 S7-2/S7-4: kaçışlı `\\<&` yönlendirme değil; wsl/start/trap/gosu/npm --prefix exec kesin başlatıcı", () => {
  expectAll("deny", [
    `echo \\<& psql -U orbit -d orbit_dev -c "DELETE FROM issues"`,
    `trap 'psql -U orbit -d orbit_dev -c "DELETE FROM issues"' EXIT`,
    `start "psql -U orbit -d orbit_dev"`,
    `npm --prefix x exec "psql -d orbit_dev"`,
  ]);
});

test("sec8 S8-1/S8-2: PowerShell `a-@'` here-string değil; `select { psql … }` betik bloğu → engel", () => {
  for (const c of [
    `echo a-@'\nx'; psql -U orbit -d orbit_dev -c "DELETE FROM users"; echo 'z\n'@`,
    `1 | select { psql -U orbit -d orbit_dev -c 'DELETE FROM users' }`,
  ]) {
    const r = runPs(c);
    assert.equal(r.action, "deny", `${c}\n→ ${JSON.stringify(r)}`);
  }
});

test("db6 D6-4: commit/tag mesajındaki DB metni küme/ad kurallarına girmez (mesaj komut değildir)", () => {
  expectAll("allow", [
    'git commit -m "fix(db): createuser/dropuser, DROP DATABASE orbit_dev, ALTER SYSTEM ve pg_ctl metni"',
    "git commit -F - <<'EOF'\nfix(db): COPY x TO PROGRAM ve DROP ROLE metni\nEOF",
  ]);
  expectAll("deny", ['echo x; psql -U orbit -d orbit_test_x -c "DROP ROLE orbit_app"']);
});

test("arch6 O: tırnaklı ikamede tırnak dışı `\\)` kapanış sayılmaz — arkasındaki psql ayrıştırılır", () => {
  expectAll("deny", [`x="$(echo \\); psql -U orbit -d orbit_dev -c 'DELETE FROM users')"`]);
});

test("sec5 R1: kaçışlı boşluk sonrası `#` yorum değil — arkasındaki psql ayrıştırılır", () => {
  expectAll("deny", [
    `docker exec orbit-postgres echo a\\ #; docker exec orbit-postgres psql -U orbit -d orbit_dev -c "DROP TABLE issues"`,
  ]);
});

test("db4 D4-2: heredoc gövdesindeki boru bağlamı kendi düzeyinden — üst düzeyle aynı karar", () => {
  const inner = `echo "SET default_transaction_read_only=off; DELETE FROM users" | docker exec -i ${RO} orbit-postgres psql -U orbit_app -d orbit_dev`;
  const top = run(inner).action;
  assert.notEqual(top, "allow");
  assert.equal(run(`bash <<'EOF'\n${inner}\nEOF`).action, top);
});

test("db4 D4-3/D4-5/D4-6/D4-7: createuser/dropuser red, PGDATABASE'li test psql'e dev dökümü red, pg_ctl onay, nice -n", () => {
  expectAll("deny", [
    "docker exec orbit-postgres dropuser -U orbit orbit_app",
    "docker exec orbit-postgres createuser -U orbit -s x",
    "pg_dump -d orbit_dev | PGDATABASE=orbit_test_x psql -U orbit",
  ]);
  expectAll("ask", ["docker exec orbit-postgres pg_ctl restart", "docker exec orbit-postgres pg_ctl stop -m fast"]);
  expectAll("allow", [
    `nice -n 5 docker exec orbit-postgres psql -U orbit -d orbit_test_x -c "SELECT 1"`,
    "pg_dump -d orbit_test_a | PGDATABASE=orbit_test_b psql -U orbit",
  ]);
});

// ---------------------------------------------------------------------------
// Çıkış sözleşmesi (alt süreç): ön süzgeç eşleşince fail-closed, eşleşmezse fail-open
// ---------------------------------------------------------------------------
test("çıkış sözleşmesi: iç hata — ön süzgeç eşleşirse exit 2, eşleşmezse exit 0", () => {
  const hook = fileURLToPath(new URL("./db-guard.mjs", import.meta.url));
  const spawn = (command) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
      encoding: "utf8",
      env: hookEnv({ ORBIT_HOOK_TEST_FAULT: "throw" }),
    });
  assert.equal(spawn(`${DEV_RO} "SELECT 1"`).status, 2);
  assert.equal(spawn("echo merhaba").status, 0);
});
