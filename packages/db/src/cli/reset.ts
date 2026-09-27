/**
 * pnpm db:reset → `public` şemasını sıfırdan kurar, tüm migration'ları uygular ve yerel dev Redis'inde `orbit:*`
 * anahtarlarını siler (authz cache, rate limit, **worker event stream + consumer group'ları** — çalışan worker'ı
 * reset sonrası yeniden başlat; BG-52).
 *
 * YIKICI. CLAUDE.md gereği onaysız çalıştırılmaz: `ORBIT_CONFIRM_RESET=yes` **kabuk ortamından** şart (`.env`'deki
 * değer onay sayılmaz), NODE_ENV yalnızca development/test, hedef bağlantının gerçek `current_database()`'i dev/test
 * deseninde olmalı — guard'lar `reset-core.ts`'te (K-10).
 */
import { loadDotEnv } from '@orbit/core';
// yalnızca tip (derlemede silinir); çalışma anı yüklemesi aşağıda dinamik
import type { Redis as RedisClient } from 'ioredis';

import {
  assertResetEnv,
  clearOrbitRedisKeys,
  resetDatabase,
  resetRedisSkipReason,
  type ResetEnv,
} from './reset-core.js';
import { cliLogger, fail, withMigratorConnection } from './shared.js';

// onay yalnızca kabuk ortamından: `.env` yüklenmeden ÖNCE okunur (dosyaya yazılan satır kalıcı onay olmasın)
const shellConfirm = process.env['ORBIT_CONFIRM_RESET'];
loadDotEnv();
const env: ResetEnv = { NODE_ENV: process.env['NODE_ENV'], ORBIT_CONFIRM_RESET: shellConfirm };

try {
  // bağlanmadan önce: NODE_ENV / onay (bağlantı sonrası hedef adı `resetDatabase` doğrular)
  assertResetEnv(env);
  await withMigratorConnection((sql) => resetDatabase(sql, env, cliLogger));
} catch (error) {
  fail(error);
}

// BG-42: DB sıfırlandıktan sonra (guard geçildi) — yalnızca yerel dev Redis; Redis hatası reset'i başarısız saymaz
const redisUrl = process.env['REDIS_URL'];
const skip = resetRedisSkipReason(redisUrl);
if (skip !== null || redisUrl === undefined) {
  // `redisUrl === undefined` yalnızca tip daraltması: tanımsız URL'de `skip` zaten gerekçe taşır
  cliLogger.info(`Redis temizliği atlandı (${skip})`);
} else {
  // `ioredis` yalnızca devDependency: guard + DB reset'i geçtikten sonra dinamik yüklenir — prod kurulumunda (`--prod`)
  // guard mesajı "module not found"un arkasında kalmasın; modül yoksa Redis temizliği uyarıyla atlanır
  let Redis: typeof RedisClient | null = null;
  try {
    ({ Redis } = await import('ioredis'));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    cliLogger.warn(`Redis temizliği atlandı: ioredis yüklenemedi (${reason})`);
  }
  if (Redis !== null) {
    const redis = new Redis(redisUrl, {
      lazyConnect: true,
      connectTimeout: 2_000,
      commandTimeout: 5_000,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    redis.on('error', () => undefined);
    await clearOrbitRedisKeys(redis, cliLogger);
    redis.disconnect();
  }
}
