// node --test scripts/test/turbo-cache.test.mjs — BL-204: test görevleri turbo önbelleğine alınmaz.
// turbo `test` hash'i yalnızca paketin kendi dosyalarını kapsar (`dependencies: []`): bağımlı paket (core, db,
// contracts) ya da depo taraması testlerinin okuduğu dosyalar (docs/, packages/modules/*) değişince eski yeşil
// önbellekten döner. Karar S1 (a): `test` ve `test:int` her koşuda çalışır.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const TEST_TASKS = ['test', 'test:int', 'test:tools'];

test('turbo.json: test, test:int ve kök //#test:tools önbelleksiz', () => {
  const turbo = JSON.parse(readFileSync(join(ROOT, 'turbo.json'), 'utf8'));
  for (const name of ['test', 'test:int', '//#test:tools']) {
    assert.ok(turbo.tasks[name], `turbo.json'da ${name} görevi yok`);
    assert.equal(turbo.tasks[name].cache, false, `${name}.cache false olmalı`);
  }
});

test('kök pnpm test araç testlerini turbo görevi olarak koşar (--filter iki göreve de uygulanır)', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'turbo run test test:tools');
  assert.match(pkg.scripts['test:tools'], /^node --test --test-reporter=tap /);
});

test("turbo.json: test:int ORBIT_MEASURE'ı geçirir (katı env modu listede olmayanı düşürür — BL-113)", () => {
  const turbo = JSON.parse(readFileSync(join(ROOT, 'turbo.json'), 'utf8'));
  assert.ok(turbo.tasks['test:int'].env.includes('ORBIT_MEASURE'));
});

test("turbo --dry=json: çözülmüş her test görevi önbelleksiz (paket override'ı dahil)", () => {
  const bin = join(ROOT, 'node_modules', 'turbo', 'bin', 'turbo');
  assert.ok(existsSync(bin), `turbo bulunamadı: ${bin}`);
  const out = execFileSync(process.execPath, [bin, 'run', ...TEST_TASKS, '--dry=json'], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 32 * 1024 * 1024,
  });
  const tasks = JSON.parse(out).tasks.filter((t) => TEST_TASKS.includes(t.task));
  // pozitif kontrol: süzgeç gerçekten görev buluyor (unit 9 paket + int 5 paket + kök araç testleri bugün)
  assert.ok(tasks.length >= 8, `beklenenden az test görevi: ${tasks.length}`);
  assert.ok(
    tasks.some((t) => t.taskId === '//#test:tools'),
    'kök //#test:tools görevi çözülmedi',
  );
  const cached = tasks
    .filter((t) => t.resolvedTaskDefinition?.cache !== false)
    .map((t) => `${t.taskId} (cache: ${t.resolvedTaskDefinition?.cache})`);
  assert.deepEqual(cached, [], `önbelleğe alınan test görevleri: ${cached.join(', ')}`);
});
