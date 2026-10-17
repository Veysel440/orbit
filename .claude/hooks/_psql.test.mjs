// node --test .claude/hooks/_psql.test.mjs — psql çağrı ayrıştırıcısının doğrudan tablolu testleri (K1 arch M1/m6).
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  invocation,
  isUnknown,
  parseConn,
  parsePgAdminArgs,
  parsePgDumpArgs,
  parsePgOptions,
  parsePgRestoreArgs,
  parsePsqlArgs,
  readOnlyOptions,
} from "./_psql.mjs";
import { splitSegments, stripHeredocs } from "./_shell.mjs";

const inv = (cmd) => {
  const { text, bodies } = stripHeredocs(cmd);
  return invocation(splitSegments(text)[0], bodies);
};

test("parseConn: düz ad, URI (kodlu, options), conninfo (tırnak, `\\` kaçışı)", () => {
  assert.deepEqual(parseConn("orbit_test_x"), { db: "orbit_test_x" });
  assert.deepEqual(parseConn("postgres://orbit_app@localhost:5433/orbit%5Fdev?options=-c%20a%3Db"), {
    user: "orbit_app",
    db: "orbit_dev",
    options: "-c a=b",
  });
  assert.deepEqual(parseConn("dbname=orbit_dev options='-c x=1' user=orbit"), { db: "orbit_dev", options: "-c x=1", user: "orbit" });
  assert.deepEqual(parseConn("dbname=orbit_dev application_name=a\\ dbname=orbit_test_x").db, "orbit_dev");
});

test("parsePgOptions / readOnlyOptions: argv, tam ad, tire ≡ alt çizgi, son değer", () => {
  assert.equal(parsePgOptions("-c default_transaction_read_only=on -c work_mem=4MB").get("work_mem"), "4MB");
  assert.equal(readOnlyOptions("-c default_transaction_read_only=on"), true);
  assert.equal(readOnlyOptions("-cdefault_transaction_read_only=on"), true);
  assert.equal(readOnlyOptions("--default-transaction-read-only=on"), true);
  assert.equal(readOnlyOptions("-c default_transaction_read_only=on --default-transaction-read-only=off"), false);
  assert.equal(readOnlyOptions("-c application_name=default_transaction_read_only=on"), false);
  assert.equal(readOnlyOptions("-c x.default_transaction_read_only=on"), false);
  assert.equal(readOnlyOptions(null), false);
});

test("parsePsqlArgs: kısa küme, bitişik değer, uzun önek, belirsiz/bilinmeyen uzun seçenek", () => {
  const p = parsePsqlArgs(["-U", "orbit_app", "-dorbit_dev", "-Atc", "SELECT 1", "--file=x.sql"]);
  assert.deepEqual({ conns: p.conns, user: p.user, sql: p.sql, files: p.files }, {
    conns: ["orbit_dev"],
    user: "orbit_app",
    sql: ["SELECT 1"],
    files: 1,
  });
  assert.deepEqual(parsePsqlArgs(["--comma", "SELECT 2"]).sql, ["SELECT 2"]);
  assert.equal(parsePsqlArgs(["--c", "x"]).unknownOpt, "--c"); // --command / --csv belirsiz
  assert.equal(parsePsqlArgs(["--bogus"]).unknownOpt, "--bogus");
  assert.equal(parsePsqlArgs(["--version"]).info, true);
  assert.deepEqual(parsePsqlArgs(["orbit_test_x", "orbit"]).conns, ["orbit_test_x"]);
});

test("parsePgDumpArgs: -t/-n değer alır, kaynak -d ya da ilk konumsal", () => {
  assert.equal(parsePgDumpArgs(["-t", "tbl", "orbit_test_x"]).source, "orbit_test_x");
  assert.equal(parsePgDumpArgs(["-s", "-n", "public", "-d", "orbit_dev"]).source, "orbit_dev");
  assert.equal(parsePgDumpArgs(["--table=tbl", "--dbname=orbit_test_y"]).source, "orbit_test_y");
});

test("parsePgRestoreArgs: -d, -cd küme, --dbname / önek, -l; -e bayrak; tanınmayan uzun seçenek", () => {
  const r = (args) => {
    const { target, list, unknown } = parsePgRestoreArgs(args);
    return { target, list, unknown };
  };
  assert.deepEqual(r(["-cd", "orbit_dev", "x.dump"]), { target: "orbit_dev", list: false, unknown: null });
  assert.deepEqual(r(["--db=orbit_dev", "x.dump"]), { target: "orbit_dev", list: false, unknown: null });
  assert.deepEqual(r(["-l", "x.dump"]), { target: undefined, list: true, unknown: null });
  assert.deepEqual(r(["-L", "list.txt", "-d", "orbit_test_x"]), { target: "orbit_test_x", list: false, unknown: null });
  assert.equal(r(["-1d", "orbit_dev", "x.dump"]).target, "orbit_dev"); // K1 db5 D5-1
  assert.equal(parsePgRestoreArgs(["-C", "-d", "orbit_test_x"]).create, true); // K1 db5 D5-3
  assert.equal(parsePgRestoreArgs(["--version"]).info, true);
  assert.equal(r(["-e", "-d", "orbit_dev", "x.dump"]).target, "orbit_dev"); // K1 db4 D4-1
  assert.equal(r(["--bogus", "-d", "orbit_test_x"]).unknown, "--bogus");
});

test("parsePgAdminArgs: araç başına tablo — pgbench -d bayrak, vacuumdb -f/-F bayrak, tüm hedefler (K1 db4 D4-4)", () => {
  assert.deepEqual(parsePgAdminArgs("pgbench", ["-i", "-d", "orbit_test_b"]).targets, ["orbit_test_b"]);
  assert.deepEqual(parsePgAdminArgs("vacuumdb", ["-f", "-F", "orbit_test_x"]).targets, ["orbit_test_x"]);
  assert.deepEqual(parsePgAdminArgs("vacuumdb", ["-d", "orbit_test_x", "orbit_dev"]).targets, ["orbit_test_x", "orbit_dev"]);
  assert.equal(parsePgAdminArgs("reindexdb", ["-a"]).all, true);
  assert.equal(parsePgAdminArgs("clusterdb", ["--weird", "orbit_test_x"]).unknown, "--weird");
});

test("invocation: doğrudan / docker exec / compose; env sınırı; başlatıcı; kabuk; stdin", () => {
  const direct = inv("PGOPTIONS='-c default_transaction_read_only=on' psql -d x");
  assert.equal(direct.kind, "psql");
  assert.equal(direct.env.PGOPTIONS, "-c default_transaction_read_only=on");
  const hostPrefix = inv("PGOPTIONS=x docker exec c psql -d x");
  assert.equal(hostPrefix.env.PGOPTIONS, undefined, "docker önündeki atama konteynere geçmez");
  assert.ok(isUnknown(inv("docker exec -e PGOPTIONS c psql -d x").env.PGOPTIONS), "değersiz -e → bilinmez");
  assert.equal(inv("docker exec -ie PGOPTIONS=v c psql").env.PGOPTIONS, "v");
  assert.equal(inv("docker compose -f a.yml exec -T -e K=V svc psql").env.K, "V");
  assert.equal(inv("docker container exec c psql").kind, "psql");
  // `env -u` / `env -i` konteyner env'ini gerçekten siler (K1 arch delta 3 #6: inner boş değilken kanıt)
  assert.equal(inv("docker exec -e PGOPTIONS=x c env -u PGOPTIONS psql").env.PGOPTIONS, undefined);
  assert.equal(inv("docker exec -e PGOPTIONS=x -e K=V c env -i psql").env.K, undefined);
  assert.equal(inv("docker exec -e PGOPTIONS=x c psql").env.PGOPTIONS, "x", "pozitif kontrol");
  assert.deepEqual(inv("sudo -u postgres psql -d x"), { kind: "launcher", head: "sudo", certain: true });
  assert.deepEqual(inv('gh pr create --body "psql notu"'), { kind: "launcher", head: "gh", certain: false }); // K1 db6 D6-3
  assert.equal(inv("docker exec c which psql"), null);
  assert.equal(inv('docker exec c su postgres -c "psql -d x"').kind, "launcher");
  assert.deepEqual(inv("docker exec c sh -c 'psql -d x'"), { kind: "wrapped" });
  assert.equal(inv("echo psql"), null, "ilgisiz komut");
  assert.deepEqual(inv("docker exec -i c psql -d x < f.sql").stdin, { file: true, sql: [] });
  assert.deepEqual(inv("docker exec -i c psql -d x <<'SQL'\nSELECT 1;\nSQL").stdin, { file: false, sql: ["SELECT 1;"] });
});
