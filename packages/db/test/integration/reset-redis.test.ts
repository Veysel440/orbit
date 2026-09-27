import { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { clearOrbitRedisKeys } from '../../src/cli/reset-core.js';
import { resolveTestRedisUrl } from './env.js';

/**
 * BG-42: `db:reset` sonunda `REDIS_URL` DB'sindeki yalnızca `orbit:*` anahtarları `SCAN … MATCH orbit:* COUNT 500`
 * döngüsü + `UNLINK` ile silinir (KEYS değil); Redis erişilemezse FIRLATMAZ — `warn` ile elle komut önerir ve
 * `{ skipped }` döner. Gerçek Redis, izole DB index 15 (diğer paketlerin DB 0 anahtarlarına dokunulmaz); 600+
 * anahtar SCAN'in birden çok tur döndüğünü sınar.
 */
const ISOLATED_DB = 15;
const BULK = 600;

function isolatedRedisUrl(): string {
  const url = new URL(resolveTestRedisUrl());
  url.pathname = `/${ISOLATED_DB}`;
  return url.toString();
}

interface RecordingLog {
  info(message: string): void;
  warn(message: string): void;
  infos: string[];
  warns: string[];
}

function recordingLog(): RecordingLog {
  const infos: string[] = [];
  const warns: string[] = [];
  return {
    infos,
    warns,
    info: (message) => void infos.push(message),
    warn: (message) => void warns.push(message),
  };
}

describe('clearOrbitRedisKeys (BG-42, real Redis db 15)', () => {
  let redis: Redis;

  beforeEach(async () => {
    redis = new Redis(isolatedRedisUrl(), { lazyConnect: true });
    await redis.connect();
    await redis.flushdb(); // yalnızca izole DB 15
  });

  afterEach(async () => {
    await redis.flushdb();
    await redis.quit();
  });

  it('unlinks every orbit:* key across multiple SCAN pages and keeps other:* and orbitx:* keys', async () => {
    // Arrange
    const pipeline = redis.pipeline();
    pipeline.set('orbit:a', '1');
    pipeline.set('orbit:x:y', '1');
    for (let i = 0; i < BULK; i += 1) pipeline.set(`orbit:bulk:${i}`, '1');
    pipeline.set('other:z', '1');
    pipeline.set('orbitx:w', '1');
    await pipeline.exec();
    const log = recordingLog();

    // Act
    const result = await clearOrbitRedisKeys(redis, log);

    // Assert
    expect(result).toEqual({ deleted: BULK + 2 });
    expect((await redis.keys('*')).sort()).toEqual(['orbitx:w', 'other:z']);
    expect(log.warns).toEqual([]);
  });

  it('returns deleted 0 and leaves foreign keys when no orbit:* key exists', async () => {
    // Arrange
    await redis.set('other:z', '1');
    const log = recordingLog();

    // Act
    const result = await clearOrbitRedisKeys(redis, log);

    // Assert
    expect(result).toEqual({ deleted: 0 });
    expect(await redis.keys('*')).toEqual(['other:z']);
  });
});

describe('clearOrbitRedisKeys with unreachable Redis (BG-42)', () => {
  it('does not throw, returns skipped and emits exactly one warning with the manual orbit:* command', async () => {
    // Arrange
    const unreachable = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      connectTimeout: 200,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    unreachable.on('error', () => undefined); // bağlantı hatası olayı test çıktısını kirletmesin
    const log = recordingLog();

    try {
      // Act
      const result = await clearOrbitRedisKeys(unreachable, log);

      // Assert
      expect(result).toEqual({ skipped: expect.any(String) });
      expect(log.warns).toHaveLength(1);
      expect(log.warns[0]).toContain('orbit:*');
    } finally {
      unreachable.disconnect();
    }
  });
});
