/**
 * GCRA (Generic Cell Rate Algorithm) — rate limit çekirdeği (ADR-0006, katalog A6).
 *
 * Saf: I/O yok, `nowMs` çağırandan gelir (Clock port'u), rastgelelik yok. Anahtar başına tek durum
 * saklanır: **TAT** (theoretical arrival time, epoch ms). Token bucket'la (kapasite `burst`, dolum
 * `rate / periodMs`) matematiksel olarak aynı davranış:
 *
 *   T   = ceil(periodMs / rate)      emisyon aralığı — TAM SAYI ms (aşağıya bak)
 *   τ   = (burst − 1) · T            tolerans: boş kovadan art arda tam `burst` istek geçer
 *   izin ⇔ now ≥ tat − τ
 *   newTat = max(tat, now) + T       (yalnızca izinde; redde TAT değişmez → `retryAfterMs` kesindir)
 *
 * Neden tam sayı T: `newTat` T'lerin art arda toplamı, τ ise tek çarpım; kesirli T'de kayan nokta farkı
 * `now < tat − τ` karşılaştırmasını ε kadar bozar ve boş kovadan `burst − 1` istek geçer. Tam sayı ms
 * aritmetiği (< 2^53) bu hatayı tamamen kaldırır; bedeli, `periodMs`'i bölmeyen hızlarda etkin hızın
 * en çok bir ms/T oranında düşük olmasıdır (ör. 9/dk → T 6667 ms → 8,9996/dk).
 *
 * Adaptörler (Redis Lua, in-memory) aynı formülü uygular; bu dosya referans ve unit test hedefidir.
 */

export interface GcraPolicy {
  /** `periodMs` başına sürdürülebilir istek sayısı (> 0). */
  readonly rate: number;
  /** Pencere uzunluğu (ms, > 0). */
  readonly periodMs: number;
  /** Boş kovadan art arda geçebilecek en fazla istek (tam sayı, ≥ 1). */
  readonly burst: number;
}

export interface GcraDecision {
  readonly allowed: boolean;
  /** İzin verildiyse saklanacak yeni TAT; reddedildiyse mevcut TAT (değişmez). */
  readonly newTat: number;
  /** Reddedildiyse bir sonraki izne kalan süre (ms, tam sayı ≥ 1); izinde 0. */
  readonly retryAfterMs: number;
  /** Bu andan itibaren (zaman ilerlemeden) art arda geçebilecek ek istek sayısı; redde 0. */
  readonly remaining: number;
  /** Kova tamamen boşalana (tam `burst` yeniden kullanılabilir olana) kadar ms (tam sayı ≥ 0). */
  readonly resetMs: number;
}

/** Politikayı doğrular; geçersiz değer programlama/yapılandırma hatasıdır (AppError değil). */
export function gcraPolicy(input: GcraPolicy): GcraPolicy {
  const { rate, periodMs, burst } = input;
  if (!Number.isFinite(rate) || rate <= 0) throw new RangeError(`gcra: rate > 0 olmalı (${rate})`);
  if (!Number.isFinite(periodMs) || periodMs <= 0) {
    throw new RangeError(`gcra: periodMs > 0 olmalı (${periodMs})`);
  }
  if (!Number.isInteger(burst) || burst < 1) {
    throw new RangeError(`gcra: burst tam sayı ve ≥ 1 olmalı (${burst})`);
  }
  return { rate, periodMs, burst };
}

/** T — iki istek arasındaki sürdürülebilir asgari aralık; tam sayı ms (yukarı yuvarlanır, ≥ 1). */
export function emissionIntervalMs(policy: GcraPolicy): number {
  return Math.max(1, Math.ceil(policy.periodMs / policy.rate));
}

/** τ — burst toleransı (ms, tam sayı). `burst = 1` → 0 (katı hız). */
export function toleranceMs(policy: GcraPolicy): number {
  return (policy.burst - 1) * emissionIntervalMs(policy);
}

/**
 * Tek karar. `tat` bilinmiyorsa (anahtar yok) 0 verilir — geçmişte kalan TAT ile aynı anlam (kova boş).
 * Politikanın `gcraPolicy()` ile doğrulanmış olması beklenir; `nowMs` tam sayı epoch ms.
 */
export function decide(tat: number, nowMs: number, policy: GcraPolicy): GcraDecision {
  const T = emissionIntervalMs(policy);
  const tau = toleranceMs(policy);
  const current = Number.isFinite(tat) && tat > 0 ? tat : 0;

  if (nowMs < current - tau) {
    return {
      allowed: false,
      newTat: current,
      retryAfterMs: Math.max(1, Math.ceil(current - tau - nowMs)),
      remaining: 0,
      resetMs: Math.max(0, Math.ceil(current - nowMs)),
    };
  }

  const newTat = Math.max(current, nowMs) + T;
  return {
    allowed: true,
    newTat,
    retryAfterMs: 0,
    remaining: Math.max(0, Math.floor((nowMs + tau - newTat) / T) + 1),
    resetMs: Math.max(0, Math.ceil(newTat - nowMs)),
  };
}
