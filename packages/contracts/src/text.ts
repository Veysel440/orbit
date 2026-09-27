import type { z } from 'zod';

/**
 * Serbest metin kuralları (BL-176, BL-160 / K-44, BL-195). Postgres'in saklayamadığı ya da okuyanı yanıltan karakterler
 * sözleşmede durur (422), sürücüye ulaşıp 500'e dönüşmez:
 *  - NUL: `text` sütununda 22021, `jsonb`'de (outbox payload, grant koşulu, tenant settings) 22P05.
 *  - Eşsiz surrogate: `jsonb` kaçışını reddeder (22P02 — ölçüldü, PG 16.15); `text`'e postgres.js U+FFFD yazar (sessiz bozulma).
 *  - Diğer kontrol karakterleri (ESC, C1, …): terminal/log enjeksiyonu; JSON'da 6 bayta kaçar (cursor uzunluğu, A7-1).
 * `multiline` yalnızca açıklama gibi çok satırlı alanlarda `\t \n \r`'ye izin verir (K1).
 */

// Kaçışlar string'te kurulur: ham görünmez karakter kaynak dosyada durmasın (no-irregular-whitespace, göz denetimi).
/** `u` bayrağında eşli surrogate tek kod noktasıdır; `\p{Cs}` yalnızca eşsizi yakalar (`isWellFormed()` ES2024, lib ES2023). */
const LONE_SURROGATE_RE = /\p{Cs}/u;
const CONTROL_RE = /\p{Cc}/u;
const CONTROL_EXCEPT_WHITESPACE_RE = /(?![\t\n\r])\p{Cc}/u;
/** K-44: bidi gömme/override (U+202A–202E), izolatlar (U+2066–2069), ZWSP, LRM/RLM, BOM. ZWJ/ZWNJ serbest. */
const BIDI_AND_ZERO_WIDTH_RE = new RegExp(
  '[\\u202A-\\u202E\\u2066-\\u2069\\u200B\\u200E\\u200F\\uFEFF]',
  'u',
);

export interface SafeTextOptions {
  /** `\t \n \r` serbest (açıklama); varsayılan: tüm kontrol karakterleri reddedilir. */
  multiline?: boolean;
  /** Bidi override/izolat ve sıfır genişlikli karakterleri de reddet (görünen ad sahteciliği, K-44). */
  rejectInvisible?: boolean;
}

/** Metin Postgres'e ve JSON'a güvenle yazılabilir mi (kontrol karakteri + eşsiz surrogate); `options` K1/K-44. */
export function isSafeText(value: string, options: SafeTextOptions = {}): boolean {
  if (LONE_SURROGATE_RE.test(value)) return false;
  if ((options.multiline ? CONTROL_EXCEPT_WHITESPACE_RE : CONTROL_RE).test(value)) return false;
  return !(options.rejectInvisible && BIDI_AND_ZERO_WIDTH_RE.test(value));
}

/** `z.string()` üzerine kontrol karakteri / eşsiz surrogate (/ görünmez karakter) reddi. */
export function safeText<T extends z.ZodType<string>>(schema: T, options: SafeTextOptions = {}): T {
  const message = options.rejectInvisible
    ? 'Metin kontrol, yön (bidi) ya da sıfır genişlikli karakter içeremez'
    : 'Metin kontrol karakteri ya da geçersiz Unicode içeremez';
  return schema.refine((value) => isSafeText(value, options), { message });
}
