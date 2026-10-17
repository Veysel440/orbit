#!/usr/bin/env node
// scripts/gate-unlock.mjs — kapı kilidini KULLANICI açar (K1.1 BL-243).
//
// Hook `ask` auto modda soru çıkarmadığı için file-guard korunan yollara (.claude/hooks/, settings, kapı betikleri…)
// yazmayı kilit kapalıyken ENGELLER. Hook üzerinde çalışılacaksa kilidi kendi terminalinden aç:
//   node scripts/gate-unlock.mjs        # 15 dk
//   node scripts/gate-unlock.mjs 5      # 5 dk (1–15)
//   node scripts/gate-unlock.mjs --lock # erken kapat
// Yalnızca etkileşimli terminalde (stdin + stdout TTY) ve elle yazılan onayla çalışır — Claude'un Bash'inde TTY yoktur;
// ayrıca file-guard bu betiği çalıştıran/değiştiren her komutu ve işaret dizinine her yazmayı kilitten bağımsız engeller.
// İşaret: guard.config.json gateLock.marker (kullanıcı dizini); expires = oluşturma zamanı + N dk (içerik düzenlenip
// uzatılamaz: file-guard `expires − birthtime ≤ 15 dk` arar). Testler: scripts/test/gate-unlock.test.mjs.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const PHRASE = 'KİLİDİ AÇ';
const MAX_MINUTES = 15;

/** argv + I/O → çıkış kodu (0 = tamam). I/O enjekte edilir (testler gerçek işaret yazmaz). */
export async function run(argv, io) {
  if (argv[0] === '--lock') {
    io.remove(io.marker);
    io.log('Kapı kilidi kapatıldı.');
    return 0;
  }
  if (!io.stdinTTY || !io.stdoutTTY) {
    io.log(
      'Reddedildi: yalnızca etkileşimli terminalde (TTY) çalışır — kilidi kullanıcı kendi terminalinden açar.',
    );
    return 2;
  }
  const minutes = argv[0] === undefined ? MAX_MINUTES : Number(argv[0]);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) {
    io.log(`Reddedildi: süre 1–${MAX_MINUTES} dakika olmalı.`);
    return 2;
  }
  const answer = await io.prompt(`Kapı kilidini ${minutes} dk açmak için "${PHRASE}" yaz: `);
  if (String(answer).trim() !== PHRASE) {
    io.log('Reddedildi: onay ifadesi eşleşmedi.');
    return 2;
  }
  io.mkdir(dirname(io.marker));
  io.remove(io.marker); // yeni dosya → yeni oluşturma zamanı
  io.writeFile(io.marker, JSON.stringify({ expires: new Date(io.now()).toISOString() }));
  const expires = new Date(io.birthtime(io.marker) + minutes * 60_000);
  io.writeFile(io.marker, JSON.stringify({ expires: expires.toISOString() }));
  io.log(
    `Kapı kilidi açık: ${expires.toLocaleString()} saatine kadar (${minutes} dk). Erken kapat: --lock`,
  );
  return 0;
}

function realIo() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const gc = JSON.parse(readFileSync(resolve(root, '.claude/hooks/guard.config.json'), 'utf8'));
  const marker = resolve(
    String(gc.gateLock?.marker ?? '{home}/.orbit-gate/unlock').replace('{home}', homedir()),
  );
  return {
    stdinTTY: Boolean(process.stdin.isTTY),
    stdoutTTY: Boolean(process.stdout.isTTY),
    prompt: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(q);
      } finally {
        rl.close();
      }
    },
    marker,
    now: () => Date.now(),
    mkdir: (d) => mkdirSync(d, { recursive: true }),
    writeFile: (p, body) => writeFileSync(p, body, { mode: 0o600 }),
    birthtime: (p) => statSync(p).birthtimeMs || statSync(p).ctimeMs,
    remove: (p) => rmSync(p, { force: true }),
    log: (x) => console.log(x),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await run(process.argv.slice(2), realIo());
