// node --test scripts/test/measure-gate.test.mjs — BL-113: assert'siz ölçüm testleri yalnızca ORBIT_MEASURE=1 ile koşar.
// Kaynak taraması: başlığında "measurement only" geçen her test/describe, ±3 satır içinde tek kanonik kapıyı taşır;
// ORBIT_MEASURE'ın başka biçimde okunması (ör. `!process.env['ORBIT_MEASURE']` → `=0` da ölçümü açar) yasak.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const GATE = "it.skipIf(process.env['ORBIT_MEASURE'] !== '1')";

function testFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(path, out);
    else if (/\.ts$/.test(entry.name) && /[\\/]test[\\/]/.test(path)) out.push(path);
  }
  return out;
}

const files = [...testFiles(join(ROOT, 'apps')), ...testFiles(join(ROOT, 'packages'))].map(
  (path) => ({
    rel: relative(ROOT, path).replace(/\\/g, '/'),
    lines: readFileSync(path, 'utf8').split(/\r?\n/),
  }),
);

test('her "measurement only" testi kanonik ORBIT_MEASURE kapısını taşır', () => {
  const found = [];
  const ungated = [];
  for (const { rel, lines } of files)
    lines.forEach((line, i) => {
      if (!/measurement only/i.test(line)) return;
      found.push(`${rel}:${i + 1}`);
      const window = lines.slice(Math.max(0, i - 3), i + 4).join('\n');
      if (!window.includes(GATE)) ungated.push(`${rel}:${i + 1}`);
    });
  // pozitif kontrol: tarama bilinen üç ölçümü buluyor (authz #10, rate-limit (g), identity (m))
  assert.ok(found.length >= 3, `beklenenden az ölçüm testi: ${found.join(', ')}`);
  assert.deepEqual(ungated, [], `kapısız ölçüm testi: ${ungated.join(', ')}`);
});

test("ölçüm DB öneki orbit_test_m_ testlere / globalSetup'lara ayrılmamış (test:int ölçüm DB'sini düşürmez)", () => {
  const testDbNames = [];
  const reserved = [];
  for (const { rel, lines } of files)
    lines.forEach((line, i) => {
      for (const m of line.matchAll(/orbit_test_[a-z0-9_]*/g)) {
        testDbNames.push(m[0]);
        if (m[0].startsWith('orbit_test_m_')) reserved.push(`${rel}:${i + 1}: ${m[0]}`);
      }
    });
  // pozitif kontrol: tarama test DB adlarını görüyor (paket globalSetup'ları, runner/roundtrip fikstürleri)
  assert.ok(testDbNames.length >= 4, `test DB adı bulunamadı: ${testDbNames.length}`);
  assert.deepEqual(reserved, []);
});

test("ORBIT_MEASURE yalnızca kanonik biçimde okunur (=== '1')", () => {
  const other = [];
  let canonical = 0;
  for (const { rel, lines } of files)
    lines.forEach((line, i) => {
      if (!line.includes('ORBIT_MEASURE') || /^\s*(\/\/|\*)/.test(line)) return;
      if (line.includes(GATE)) canonical += 1;
      else other.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  assert.ok(canonical >= 3, `kanonik kapı sayısı: ${canonical}`);
  assert.deepEqual(other, []);
});
