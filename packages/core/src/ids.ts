import { randomBytes } from 'node:crypto';

/**
 * UUIDv7 (RFC 9562): 48-bit Unix ms zaman damgası + 12-bit monoton sayaç + 62-bit rastgele.
 *
 * Zaman sıralı olduğu için btree index'e ardışık yazar (UUIDv4'ün rastgele sayfa dağılımı yok)
 * ve outbox/history satırlarında `ORDER BY id` = kronolojik sıra anlamına gelir.
 *
 * Aynı process içinde aynı milisaniyede üretilen id'ler `rand_a` alanındaki sayaç ile
 * kesin artan sırada kalır (RFC 9562 §6.2 "Method 1"). Sayaç taşarsa bir sonraki ms'e geçilir.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SEQ_MAX = 0x0fff; // 12 bit
const SEQ_RANDOM_MASK = 0x07ff; // sayaç rastgele başlar; en anlamlı bit boş bırakılır ki artışa yer kalsın

let lastMs = -1;
let seq = 0;

function randomSeq(): number {
  return randomBytes(2).readUInt16BE(0) & SEQ_RANDOM_MASK;
}

function format(buf: Buffer): string {
  const hex = buf.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Yeni bir UUIDv7 üretir. `now` yalnızca test için enjekte edilir; normalde `Date.now()`.
 * Saat geri giderse (NTP düzeltmesi) son görülen ms korunur → monotonluk bozulmaz.
 */
export function uuidv7(now: number = Date.now()): string {
  let ms = Math.max(0, Math.floor(now));

  if (ms <= lastMs) {
    ms = lastMs;
    seq += 1;
    if (seq > SEQ_MAX) {
      ms = lastMs + 1;
      seq = randomSeq();
    }
  } else {
    seq = randomSeq();
  }
  lastMs = ms;

  const buf = randomBytes(16);
  buf.writeUIntBE(ms, 0, 6); // unix_ts_ms (48 bit)
  buf.writeUInt16BE(0x7000 | (seq & SEQ_MAX), 6); // ver (0111) + rand_a = sayaç
  buf.writeUInt8((buf.readUInt8(8) & 0x3f) | 0x80, 8); // var (10) + rand_b
  return format(buf);
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isUuidV7(value: unknown): value is string {
  return typeof value === 'string' && UUID_V7_RE.test(value);
}

/** UUIDv7 içindeki Unix ms zaman damgasını döner; v7 değilse `null`. */
export function uuidv7Timestamp(id: string): number | null {
  if (!isUuidV7(id)) return null;
  const hex = id.replace(/-/g, '').slice(0, 12);
  return Number.parseInt(hex, 16);
}

/**
 * Yalnızca test için: process içi monoton sayaç durumunu sıfırlar.
 * @internal
 */
export function _resetUuidv7State(): void {
  lastMs = -1;
  seq = 0;
}
