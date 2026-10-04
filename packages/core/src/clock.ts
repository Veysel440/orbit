/**
 * Zaman kaynağı soyutlaması. Domain/application kodu `Date.now()` / `new Date()` çağırmaz;
 * `Clock` enjekte edilir ki testler deterministik olsun (ilke #11: her yerde UTC).
 */
export interface Clock {
  /** Şu anki zaman (UTC). Her çağrıda yeni bir `Date` örneği döner. */
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** Test/simülasyon için elle ilerletilen saat. */
export class FixedClock implements Clock {
  private currentMs: number;

  constructor(initial: Date | number | string = '2026-01-01T00:00:00.000Z') {
    this.currentMs = FixedClock.toMs(initial);
  }

  now(): Date {
    return new Date(this.currentMs);
  }

  set(value: Date | number | string): void {
    this.currentMs = FixedClock.toMs(value);
  }

  /** Saati `ms` kadar ileri alır (negatif değer geri alır). */
  advance(ms: number): void {
    this.currentMs += ms;
  }

  private static toMs(value: Date | number | string): number {
    const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
    if (Number.isNaN(ms)) throw new TypeError(`FixedClock: invalid date ${String(value)}`);
    return ms;
  }
}

/** ISO-8601 UTC string (`timestamptz` sütunlarına yazarken kullanılan kanonik format). */
export function toIsoUtc(date: Date): string {
  return date.toISOString();
}

/**
 * Veritabanı saatinden gelen an, µs hassasiyetli kanonik UTC metni (`YYYY-MM-DDTHH:MI:SS.ffffffZ`; A7b S2). Uygulama
 * saatinden (`Clock`) üretilemez — marka, `clock.now().toISOString()`'un sınır olarak sızmasını derlemede engeller.
 * Yalnızca DB okuması (`to_char(… AT TIME ZONE 'UTC', …)`) ya da test sahtesi `asDbInstant` ile oluşur; karşılaştırma
 * SQL'de yapılır (`created_at < $1::text::timestamptz`) — JS `Date` ms'e kırpar.
 */
export type DbInstant = string & { readonly __brand: 'DbInstant' };

/**
 * Uzlaştırma sınırı: bir `DbInstant` ya da `'tx_start'` (SQL `now()` — bunu çalıştıran tx'in başlangıcı). `'tx_start'`
 * yalnızca tetikleyicinin commit'inden SONRA açılan tx'te anlamlıdır (event consumer'ı); tetikleyiciyle aynı tx'te
 * (senkron yol) kullanılmaz — orada sınır okumanın `statement_timestamp()`'inden alınmalı (A7b security delta LOW-2).
 */
export type DbBound = DbInstant | 'tx_start';

/** Sahteler / testler için: değeri doğrulamaz, yalnızca markalar (üretimde yalnızca `src/testing/**` — kaynak taraması). */
export function asDbInstant(value: string): DbInstant {
  return value as DbInstant;
}
