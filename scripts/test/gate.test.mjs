// node --test scripts/test/gate.test.mjs — scripts/gate.sh'in koşmadan sınanabilen yüzeyi (profil, adım listesi,
// docs profili yol sınıflaması ve reddi, migrate status ayrıştırması). Tam kapı koşusu burada yok (gate.sh `pnpm test`'i
// çağırır). docs reddi vakaları geçici bir git deposunda koşar; red adımlar başlamadan exit 2 ile döner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bashPath } from './bash.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const GATE = join(ROOT, 'scripts', 'gate.sh');
const BASH = bashPath();
const gate = (args, { input = '', cwd = ROOT } = {}) =>
  spawnSync(BASH, [GATE, ...args], { cwd, input, encoding: 'utf8', timeout: 10_000 });

test('--list: full profili 6 adım, docs profili 4 adım (int ve rls yok)', () => {
  const full = gate(['--list']);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(full.stdout.trim().split(/\r?\n/), [
    'typecheck',
    'lint',
    'format',
    'test',
    'int',
    'rls',
  ]);
  const docs = gate(['--profile', 'docs', '--list']);
  assert.equal(docs.status, 0, docs.stderr);
  assert.deepEqual(docs.stdout.trim().split(/\r?\n/), ['typecheck', 'lint', 'format', 'test']);
});

test('bilinmeyen profil / argüman / değersiz --profile → exit 2 (asılı kalmaz)', () => {
  assert.equal(gate(['--profile', 'hızlı', '--list']).status, 2);
  assert.equal(gate(['--profile=', '--list']).status, 2);
  assert.equal(gate(['--skip-int']).status, 2);
  const bare = gate(['--profile']);
  assert.equal(bare.error, undefined, `asıldı: ${bare.error}`);
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /değer ister/);
});

test('docs profili sınıflaması: yalnızca docs/** ve *.md kabul, ilk aykırı yol raporlanır', () => {
  const cls = (paths) => gate(['--classify'], { input: paths.join('\n') + '\n' }).stdout.trim();
  assert.equal(cls(['docs/audits/backlog.md', 'README.md', '.claude/skills/fix/SKILL.md']), 'docs');
  assert.equal(cls(['docs/adr/0004-authz-model.md', 'docs/events.md']), 'docs');
  assert.equal(
    cls(['docs/a.md', 'apps/api/src/server.ts', 'turbo.json']),
    'kod: apps/api/src/server.ts',
  );
  assert.equal(cls(['scripts/gate.sh']), 'kod: scripts/gate.sh');
  assert.equal(cls(['README.md.bak']), 'kod: README.md.bak');
  assert.equal(cls([]), 'boş');
});

test('migrate status ayrıştırması: renderStatus son satırı ([db] öneki ve CRLF dahil)', () => {
  const pending = (text) => gate(['--pending-from-status'], { input: text }).stdout.trim();
  assert.equal(pending('[db] applied  0001_init.sql\n[db] 7 applied, 0 pending\n'), '0');
  assert.equal(
    pending('[db] applied  0007_x.sql\n[db] pending  0008_y.sql\n[db] 7 applied, 1 pending\r\n'),
    '1',
  );
  assert.equal(pending('7 applied, 12 pending\n'), '12');
  assert.equal(pending('ECONNREFUSED 127.0.0.1:5433\n'), '?');
  assert.equal(pending(''), '?');
});

test('test sayımı: turbo öneki ve ANSI sıyrılır; skip yalnızca Tests satırından; TAP # pass', () => {
  const count = (text) => gate(['--count-tests'], { input: text }).stdout.trim();
  const log = [
    '@orbit/db:test:int: \u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m12 passed\u001b[39m\u001b[22m | 1 skipped (13)',
    '@orbit/db:test:int: \u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m112 passed\u001b[39m\u001b[22m | 2 skipped (114)',
    '@orbit/api:test:int:       Tests  22 passed (22)',
    '//:test:tools: # pass 12',
    '//:test:tools: # skipped 0',
  ].join('\n');
  assert.equal(count(log), '146 test · 2 skip');
  assert.equal(count('      Tests  5 passed (5)\n'), '5 test');
  assert.equal(count('hiç test yok\n'), '');
});

test("--lock-probe: ölü sahipli ve 60 s'den eski pid'siz kilit devralınır; canlı sahip beklenir", (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lock = join(dir, 'int.lock');
  const probe = (env = {}) =>
    spawnSync(BASH, [GATE, '--lock-probe'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, GATE_LOCK_DIR: lock.replace(/\\/g, '/'), ...env },
    });
  // boş → alınır ve bırakılır
  assert.match(probe().stdout, /alındı/);
  // ölü sahip (MSYS'te olmayan pid) → devralınır
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), '999999\n');
  assert.match(probe().stdout, /alındı/);
  // pid'siz, eski kilit → devralınır (mtime 2 dk önce)
  mkdirSync(lock);
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  assert.match(probe().stdout, /alındı/);
  // pid'siz, taze kilit → beklenir; kısa sınırda exit 2 + elle silme önerisi
  mkdirSync(lock);
  const fresh = probe({ GATE_LOCK_WAIT_MAX: '2' });
  assert.equal(fresh.status, 2, fresh.stdout + fresh.stderr);
  assert.match(fresh.stderr, /rm -rf/);
  rmSync(lock, { recursive: true, force: true });
  // canlı sahip (MSYS pid'i — node'un process.pid'i Windows pid'idir, kullanılamaz) → çalınmaz, beklenir
  const live = spawnSync(BASH, ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' });
  const livePid = live.stdout.trim();
  t.after(() => spawnSync(BASH, ['-c', `kill ${livePid} 2>/dev/null; true`]));
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), `${livePid}\n`);
  const busy = probe({ GATE_LOCK_WAIT_MAX: '2' });
  assert.equal(busy.status, 2, busy.stdout + busy.stderr);
  assert.match(busy.stdout, new RegExp(`pid ${livePid}`));
  assert.ok(existsSync(join(lock, 'pid')), 'canlı sahibin kilidi çalındı');
  rmSync(lock, { recursive: true, force: true });
  // kilit biçiminde olmayan (pid/where dışında dosya taşıyan) eski pid'siz dizin SİLİNMEZ → beklenir, 2
  mkdirSync(lock);
  writeFileSync(join(lock, 'sentinel'), 'kalmalı');
  utimesSync(lock, old, old);
  const foreign = probe({ GATE_LOCK_WAIT_MAX: '2' });
  assert.equal(foreign.status, 2, foreign.stdout + foreign.stderr);
  assert.ok(existsSync(join(lock, 'sentinel')), 'kilit olmayan dizin silindi');
});

test('--lock-probe yalnızca gate-lock-*/…/*.lock yolunu kabul eder (keyfi dizin silinemez)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-other-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'proje');
  mkdirSync(target);
  writeFileSync(join(target, 'sentinel'), 'kalmalı');
  const r = spawnSync(BASH, [GATE, '--lock-probe'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, GATE_LOCK_DIR: target.replace(/\\/g, '/') },
  });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.ok(existsSync(join(target, 'sentinel')));
});

function tempRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-docs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  git('init', '-q');
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, 'code.sql'), 'SELECT 1;\n');
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'docs', 'x.md'), '# x\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { dir, git };
}

test("docs profili: kod dosyasını docs/'a taşıyan rename reddedilir (eski yol da sayılır)", (t) => {
  const { dir, git } = tempRepo(t);
  git('mv', 'code.sql', 'docs/code.sql');
  const r = gate(['--profile', 'docs'], { cwd: dir });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /reddedildi.*code\.sql/);
});

test("worktree: .env yoksa ana ağacın .env'inden yalnızca test:int anahtarları okunur, değer basılmaz", (t) => {
  const { dir, git } = tempRepo(t);
  writeFileSync(
    join(dir, '.env'),
    'AUTH_SECRET=gizli2\n$(touch pwn)=x\nexport REDIS_URL=$(touch pwn2)\n' +
      'DATABASE_URL_MIGRATOR=postgres://m:gizli3@localhost:5433/orbit_dev\n' +
      'DATABASE_URL="postgres://u:gizli1@localhost:5433/orbit_dev"', // son satır, yeni satırsız
  );
  const wt = `${dir}-wt`;
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  git('worktree', 'add', '-q', wt);
  // pnpm adımları geçici depoda hemen kırmızı → 1; önemli olan ön kontrol çıktısı
  const r = spawnSync(BASH, [GATE], { cwd: wt, encoding: 'utf8', timeout: 60_000 });
  const out = r.stdout + r.stderr;
  assert.match(out, /worktree: test:int ortamı ana ağacın \.env'inden/);
  assert.doesNotMatch(out, /\.env yok ve DATABASE_URL/);
  for (const leak of ['gizli1', 'gizli2', 'gizli3', 'postgres://'])
    assert.ok(!out.includes(leak), leak);
  for (const f of ['pwn', 'pwn2'])
    assert.ok(!existsSync(join(wt, f)) && !existsSync(join(dir, f)), f);
  // yeni satırsız son satırdaki DATABASE_URL okundu (aksi hâlde "okunamadı" uyarısı)
  assert.doesNotMatch(out, /DATABASE_URL ana \.env'den okunamadı/);
});

test("docs profili: stage'li ama çalışma ağacında geri alınmış kod reddedilir", (t) => {
  const { dir, git } = tempRepo(t);
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2;\n');
  git('add', 'a.ts');
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n'); // çalışma ağacı = HEAD
  writeFileSync(join(dir, 'docs', 'x.md'), '# x değişti\n');
  const r = gate(['--profile', 'docs'], { cwd: dir });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /reddedildi.*a\.ts/);
});
