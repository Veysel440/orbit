/**
 * `db:reset` çekirdeği (BL-22, K-10; BG-42) — saf guard'lar + bağlantı üzerinden hedef doğrulaması; `reset.ts` yalnızca
 * giriş. Guard sırası: ortam (bağlanmadan önce de) → bağlantının GERÇEK hedefi (`current_database()`; URL'deki ad
 * `PGDATABASE` / `database` seçeneği / URL parametreleriyle değişebilir) → yıkıcı DDL.
 */
import { ForbiddenError, ValidationError } from '@orbit/core';
import type { Redis } from 'ioredis';
import type { Sql } from 'postgres';

import { migrateUp, type MigrationLogger } from '../migrations/runner.js';
import { MIGRATIONS_DIR } from '../paths.js';

/** db CLI logger'ı: migration satırları + uyarı (Redis temizliği atlandığında). */
export interface CliLogger extends MigrationLogger {
  warn(message: string): void;
}

/** Yalnızca dev/test DB'leri: `orbit_dev`, `orbit_test` ve tek parça son ekli yalıtılmış kopyaları (`orbit_test_reset1`). */
export const RESET_DB_NAME_RE = /^orbit_(dev|test)(_[a-z0-9]+)?$/;

export interface ResetEnv {
  NODE_ENV?: string | undefined;
  ORBIT_CONFIRM_RESET?: string | undefined;
}

/** `NODE_ENV` izin listesi (fail-closed): tanımsız, `development`, `test` — `Production`, `prod`, `staging` ret. */
const RESET_NODE_ENVS = new Set(['development', 'test']);

/**
 * Production (ve tanınmayan her NODE_ENV) her durumda ret; onay `ORBIT_CONFIRM_RESET=yes` (birebir) — çağıran onayı
 * `.env` yüklenmeden ÖNCE kabuk ortamından okur (kalıcı onay yok). Bağlanmadan önce çağrılabilir. Ret
 * `ForbiddenError`: mesaj operatöre yöneliktir, maskeli CLI çıktısında da görünür (K-46 `describeError`).
 */
export function assertResetEnv(env: ResetEnv): void {
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
  if (nodeEnv !== undefined && !RESET_NODE_ENVS.has(nodeEnv)) {
    throw new ForbiddenError(
      `db:reset yalnızca NODE_ENV development/test ile çalışır (NODE_ENV=${JSON.stringify(env.NODE_ENV)})`,
    );
  }
  if (env.ORBIT_CONFIRM_RESET !== 'yes') {
    throw new ForbiddenError(
      'db:reset yıkıcıdır; onaylamak için ORBIT_CONFIRM_RESET=yes ile çalıştır',
    );
  }
}

export function assertResetDatabase(name: string): void {
  if (!RESET_DB_NAME_RE.test(name)) {
    throw new ForbiddenError(
      `db:reset yalnızca dev/test DB'sinde çalışır (${RESET_DB_NAME_RE.source}); bağlanılan DB: ${name}`,
    );
  }
}

/** Açık bir oturum tablolardan birini tutuyorsa `DROP SCHEMA … CASCADE` (ACCESS EXCLUSIVE) sonsuza dek beklemesin. */
const RESET_LOCK_TIMEOUT = '5s';
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Şemayı sıfırlar ve migration'ları uygular. Hedef kontrolü ve yıkıcı DDL **aynı tx'te** (aynı oturum; şema önekli
 * `pg_catalog.current_database()` — `search_path` gölgelemesi yok); guard reddederse hiçbir DDL çalışmaz, kilit
 * beklemesi `lock_timeout` ile sınırlı (55P03 → operatöre yönelik hata, şema yerinde). USAGE yalnızca `orbit_app`'e
 * (PUBLIC'e değil — yeni volume / test DB ACL'i farklı, hizalama BG-50).
 */
export async function resetDatabase(sql: Sql, env: ResetEnv, log: MigrationLogger): Promise<void> {
  assertResetEnv(env);
  let target = '';
  try {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '${RESET_LOCK_TIMEOUT}'`);
      const [row] = await tx<{ name: string }[]>`SELECT pg_catalog.current_database() AS name`;
      target = row?.name ?? '';
      assertResetDatabase(target);
      await tx.unsafe(
        'DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO orbit_app;',
      );
    });
  } catch (error) {
    if ((error as { code?: unknown }).code === LOCK_NOT_AVAILABLE) {
      throw new ValidationError(
        `db:reset ${RESET_LOCK_TIMEOUT} içinde şema kilidini alamadı — pnpm dev ve açık DB oturumlarını kapat`,
        [],
        { cause: error },
      );
    }
    throw error;
  }
  // yalnızca tx commit'lendikten sonra: kilit zaman aşımında (geri alma) şema yerindeyken "DROP" satırı basılmasın
  log.info(`DROP SCHEMA public CASCADE (${target}) — şema yeniden kuruldu`);
  await migrateUp(sql, { dir: MIGRATIONS_DIR, logger: log });
}

const LOCAL_REDIS_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'redis']);

/**
 * Redis temizliği yalnızca yerel dev Redis'ine (security review, BG-42): DB guard'ı Postgres hedefine bakar,
 * `REDIS_URL` başka bir ortamı (paylaşımlı staging, uzak Redis) gösterebilir ve `orbit:*` event stream'ini / DLQ'yu
 * da kapsar. `null` = temizlenebilir; string = atlama gerekçesi (URL'den yalnızca host adı yazılır — parola asla).
 * Host eşleşmesi birebir (`LOCALHOST`, `0.0.0.0`, `127.0.0.1.nip.io` yerel sayılmaz). **Varsayım:** çıplak `redis`
 * yalnızca geliştiricinin compose ağında yereldir — `db:reset`'i bir container/k8s pod'u içinde (DNS arama alanında
 * `redis` başka bir Redis'e çözülebilir) çalıştırma.
 */
export function resetRedisSkipReason(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return 'REDIS_URL tanımlı değil';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'REDIS_URL çözümlenemedi';
  }
  if (url.protocol === 'rediss:') return 'TLS Redis yerel dev değil';
  if (url.username !== '' || url.password !== '') return 'kimlik bilgili Redis yerel dev değil';
  if (url.protocol !== 'redis:') return 'REDIS_URL redis:// değil';
  if (!LOCAL_REDIS_HOSTS.has(url.hostname)) return `yerel olmayan Redis host'u: ${url.hostname}`;
  return null;
}

/** Reset'in temizlediği Redis anahtarları: yalnızca uygulamanın öneki (authz cache, rate limit, relay). */
export const ORBIT_REDIS_KEY_PATTERN = 'orbit:*';
const SCAN_COUNT = 500;

/**
 * BG-42: `REDIS_URL` DB'sinde `orbit:*` anahtarlarını `SCAN` + `UNLINK` ile siler (KEYS değil — büyük keyspace'te
 * sunucuyu bloklamaz). Yalnızca `resetDatabase` başarıyla bittikten sonra çağrılır (K-10 guard'ının arkasında).
 * Redis erişilemezse FIRLATMAZ (kullanıcı kararı: reset uyarıyla geçer) — elle temizleme komutunu önerir.
 */
export async function clearOrbitRedisKeys(
  redis: Redis,
  log: CliLogger,
): Promise<{ deleted: number } | { skipped: string }> {
  try {
    let cursor = '0';
    let deleted = 0;
    do {
      const [next, keys] = await redis.scan(
        cursor,
        'MATCH',
        ORBIT_REDIS_KEY_PATTERN,
        'COUNT',
        SCAN_COUNT,
      );
      cursor = next;
      if (keys.length > 0) deleted += await redis.unlink(...keys);
    } while (cursor !== '0');
    log.info(`Redis: ${deleted} ${ORBIT_REDIS_KEY_PATTERN} anahtarı silindi`);
    return { deleted };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(
      `Redis temizlenemedi (${reason}); DB sıfırlandı. Elle: docker exec orbit-redis sh -c ` +
        `"redis-cli --scan --pattern '${ORBIT_REDIS_KEY_PATTERN}' | xargs -r redis-cli unlink"`,
    );
    return { skipped: reason };
  }
}
