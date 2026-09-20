import { Writable } from 'node:stream';

import { createLogger } from '../../src/index.js';

type Logger = ReturnType<typeof createLogger>;

export interface Capture {
  log: Logger;
  /** Yazılan JSON satırları (her `log.*` çağrısı senkron olarak bir satır üretir). */
  lines(): Array<Record<string, unknown>>;
  /** Ham çıktı (satır ayraçları dahil) — "değer hiçbir yerde geçmiyor" iddiaları için. */
  text(): string;
}

/** Satırları toplayan senkron hedef: her `log.*` çağrısı hemen JSON satırına dönüşür. */
export function capture(): Capture {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const log = createLogger({ level: 'trace', name: 'test', destination });
  return {
    log,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    text: () => chunks.join(''),
  };
}
