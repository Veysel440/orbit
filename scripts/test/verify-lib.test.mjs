// node --test scripts/test/verify-lib.test.mjs — scripts/verify/lib.sh duman testi (bash; sunucusuz, DB'siz).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bashPath } from './bash.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

test('lib.sh duman testi: check/özet/çıkış kodu, trap temizliği, alt kabuk, korumalar, PGW/PGA, curl yalıtımı, js', () => {
  const r = spawnSync(bashPath(), [join(ROOT, 'scripts', 'test', 'verify-lib.smoke.sh')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /# fail 0/);
  // pozitif kontrol: vakalar gerçekten koştu
  assert.ok(Number(/# pass (\d+)/.exec(r.stdout)?.[1] ?? 0) >= 27, r.stdout);
});
