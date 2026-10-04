import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDb, type DbConnection } from '../../src/client.js';
import { resolveTestDbUrls } from './env.js';

/**
 * A7b db delta (Düşük): postgres.js timestamptz'yi yalnızca ISO metinden doğru okur — `SQL, DMY` oturumunda 10 Nisan
 * 2026-10-04'e, `German`'da 9 Mayıs'a döner, `Postgres`'te Invalid Date. `createDb` DateStyle'ı bağlantı açılışında
 * sabitler; DB/rol ya da URL düzeyinde farklı bir varsayılan (burada URL `options` ile `SQL, DMY`) geçersiz kalır.
 */
describe('createDb pins DateStyle to ISO so timestamptz values parse correctly', () => {
  const urls = resolveTestDbUrls();
  let db: DbConnection;

  beforeAll(() => {
    const url = new URL(urls.app);
    url.searchParams.set('options', '-c DateStyle=SQL,DMY'); // sunucu/rol varsayılanı ISO değilmiş gibi
    db = createDb({ url: url.toString(), max: 1, applicationName: 'orbit-db-int-datestyle' });
  });

  afterAll(async () => {
    await db.close();
  });

  it('the session DateStyle is ISO and a timestamptz reads back as the same instant', async () => {
    // Act
    // Drizzle postgres.js ayrıştırıcısını kapatır, timestamptz metnini kendisi `new Date(metin)` ile çevirir — aynısı
    const [row] = await db.sql<{ style: string; at: string }[]>`
      SELECT current_setting('DateStyle') AS style,
             '2026-04-10 01:02:03.004+00'::timestamptz AS at`;

    // Assert
    expect({ style: row?.style, at: new Date(String(row?.at)).toISOString() }).toEqual({
      style: 'ISO, MDY',
      at: '2026-04-10T01:02:03.004Z',
    });
  });
});
