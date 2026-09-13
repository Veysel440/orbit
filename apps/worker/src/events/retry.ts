/**
 * Consumer retry politikası (ADR-0003 uygulama notu): denemeler runner içinde, deterministik backoff;
 * `maxAttempts` sonunda DLQ. Çökme durumunda Redis PEL + XAUTOCLAIM mesajı yeniden teslim eder (at-least-once).
 */
export interface RetryPolicy {
  /** Toplam deneme sayısı (ilk deneme dahil). ≥ 1. */
  maxAttempts: number;
  /** `attempt` (1'den başlar) başarısız olduktan sonra beklenecek süre (ms). */
  backoffMs(attempt: number): number;
}

export interface ExponentialBackoffOptions {
  baseMs?: number;
  factor?: number;
  maxMs?: number;
  /** 0..1 — ± oran; çakışan retry'ları dağıtır. */
  jitter?: number;
  /** Test için deterministik rastgelelik. */
  random?: () => number;
}

export function exponentialBackoff(
  options: ExponentialBackoffOptions = {},
): (attempt: number) => number {
  const base = options.baseMs ?? 200;
  const factor = options.factor ?? 4;
  const max = options.maxMs ?? 60_000;
  const jitter = options.jitter ?? 0.2;
  const random = options.random ?? Math.random;
  if (jitter < 0 || jitter > 1) throw new RangeError('jitter must be within [0, 1]');

  return (attempt: number): number => {
    if (!Number.isInteger(attempt) || attempt < 1)
      throw new RangeError(`attempt must be ≥ 1, got ${attempt}`);
    const raw = Math.min(max, base * factor ** (attempt - 1));
    const spread = raw * jitter;
    return Math.round(raw - spread + random() * 2 * spread);
  };
}

export function createRetryPolicy(
  maxAttempts = 5,
  backoff: (attempt: number) => number = exponentialBackoff(),
): RetryPolicy {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${String(maxAttempts)}`);
  }
  return { maxAttempts, backoffMs: backoff };
}

/** Test/hızlı ortam: bekleme yok. */
export const noBackoff = (): number => 0;
