// node --test scripts/test/gate-unlock.test.mjs — kapı kilidini açma betiği (K1.1 BL-243).
// Betik yalnızca kullanıcının kendi terminalinden çalışır: stdin ve stdout TTY + elle yazılan onay; en fazla 15 dk.
// I/O enjekte edilir (gerçek işaret yazılmaz).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { run } from '../gate-unlock.mjs';

const T0 = Date.parse('2026-10-17T12:00:00Z');
function io(over = {}) {
  const s = { written: [], removed: [], out: '' };
  return {
    s,
    io: {
      stdinTTY: over.tty ?? true,
      stdoutTTY: over.tty ?? true,
      prompt: async () => over.answer ?? 'KİLİDİ AÇ',
      marker: '/h/.orbit-gate/unlock',
      now: () => T0,
      mkdir: () => {},
      writeFile: (p, body) => s.written.push({ p, body }),
      birthtime: () => over.born ?? T0,
      remove: (p) => s.removed.push(p),
      log: (x) => (s.out += `${x}\n`),
    },
  };
}

test("gate-unlock: TTY yoksa (Claude'un Bash'i) reddeder, işaret yazmaz", async () => {
  const { s, io: i } = io({ tty: false });
  assert.notEqual(await run(['10'], i), 0);
  assert.deepEqual(s.written, []);
});

test('gate-unlock: onay ifadesi yanlışsa reddeder; 15 dk üstü süre reddedilir', async () => {
  const wrong = io({ answer: 'evet' });
  assert.notEqual(await run(['10'], wrong.io), 0);
  assert.deepEqual(wrong.s.written, []);
  const tooLong = io();
  assert.notEqual(await run(['20'], tooLong.io), 0);
  assert.deepEqual(tooLong.s.written, []);
});

test('gate-unlock: geçerli açma — expires = oluşturma zamanı + N dk (≤ 15); --lock işareti siler', async () => {
  const { s, io: i } = io({ born: T0 + 1000 });
  assert.equal(await run(['10'], i), 0);
  const last = JSON.parse(s.written.at(-1).body);
  assert.equal(Date.parse(last.expires), T0 + 1000 + 10 * 60_000);
  assert.equal(s.written.at(-1).p, '/h/.orbit-gate/unlock');
  const def = io();
  assert.equal(await run([], def.io), 0, 'varsayılan süre');
  assert.ok(Date.parse(JSON.parse(def.s.written.at(-1).body).expires) - T0 <= 15 * 60_000);
  const lock = io();
  assert.equal(await run(['--lock'], lock.io), 0);
  assert.deepEqual(lock.s.removed, ['/h/.orbit-gate/unlock']);
});
