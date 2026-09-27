import { z } from 'zod';

/**
 * Kanonik UUID (BG-39, BG-29): HTTP/komut/event sınırında küçük harfe çevrilir. Postgres `uuid` karşılaştırması harf
 * duyarsız ve çıktısı küçük harf; ama JS tarafındaki metin karşılaştırmaları (diff, `Set`, `includes`), cache anahtarları
 * (BL-187), event payload'ları ve audit izi harf varyantını ayrı değer sayar. Sözleşmedeki her uuid alanı bunu kullanır
 * (kaynak taraması: contracts ve modül `src`'inde çıplak `z.uuid()` yok — `packages/contracts/test/unit/uuid-schema.test.ts`,
 * `apps/api/test/unit/uuid-schema-scan.test.ts`). `apps/worker` zarf şemaları kapsam dışı: değerler outbox'un `uuid`
 * sütunlarından gelir (zaten küçük harf).
 */
export const UuidSchema = z.uuid().transform((value) => value.toLowerCase());
