import { inspect } from 'node:util';

import { describeError } from './errors.js';

/**
 * CLI hata çıktısı (K-46, BL-162): varsayılan tek satır `describeError` (maskeli — sürücü `params:` terminal/CI loguna
 * düşmez; operatöre yönelik 4xx `AppError` mesajı görünür). Tam hata (stack + bağlı değerler) yalnızca
 * `ORBIT_CLI_DEBUG=1` (birebir) ile ek satır(lar) olarak — çağıran hepsini stderr'e yazar.
 */
export function cliFailureLines(
  prefix: string,
  error: unknown,
  env: { ORBIT_CLI_DEBUG?: string | undefined },
): { stderr: string[] } {
  const stderr = [`${prefix} HATA: ${describeError(error)}`];
  if (env.ORBIT_CLI_DEBUG === '1') {
    stderr.push(`${prefix} ORBIT_CLI_DEBUG=1 — tam hata:`, inspect(error, { depth: 8 }));
  }
  return { stderr };
}
