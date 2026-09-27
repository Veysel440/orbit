import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { bootStep, createLogger } from '../../src/index.js';

/**
 * BG-15: boot adımı (`assertAppRole`, `assertSessionTimeouts`) hatası top-level await reddi olarak ham
 * `DrizzleQueryError` (`Failed query … params: …`) basmaz; `bootStep(log, label, fn, exit)` hatayı
 * `log.fatal({ err }, 'boot failed: <label>')` ile logger'dan (serializeError maskesi, BL-01) geçirir ve `exit(1)`
 * çağırır. Kaynak taraması: api `server.ts` ve worker `main.ts` bu adımları yalnızca `bootStep(` içinde çağırır.
 */

// Maskeleme değerden bağımsız; yer tutucu içeren değer commit-guard'ın secret taramasına takılmaz (BG-58).
const SECRET = 'change-me-secret';

/** drizzle-orm/errors.js `DrizzleQueryError` ile birebir (`name` atanmaz; `params` enumerable). */
class DrizzleQueryError extends Error {
  query: string;
  params: unknown[];
  constructor(query: string, params: unknown[], cause?: unknown) {
    super(`Failed query: ${query}\nparams: ${params}`);
    this.query = query;
    this.params = params;
    this.cause = cause;
  }
}

/** `exit` `never` döner: stub çağrıyı kaydeder ve akışı bu işaretle keser (gerçek süreç çıkışı yok). */
class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
  }
}

function captureApiLogger(): {
  log: ReturnType<typeof createLogger>;
  lines(): Array<Record<string, unknown>>;
  text(): string;
} {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const log = createLogger({ level: 'info', name: 'api', destination });
  return {
    log,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    text: () => chunks.join(''),
  };
}

function exitStub(): { exit: (code: number) => never; codes: number[] } {
  const codes: number[] = [];
  return {
    codes,
    exit: (code: number): never => {
      codes.push(code);
      throw new ExitSignal(code);
    },
  };
}

describe('bootStep (BG-15)', () => {
  it('logs a masked fatal line "boot failed: <label>" and exits with 1 when the step rejects with a driver error', async () => {
    // Arrange
    const out = captureApiLogger();
    const { exit, codes } = exitStub();
    const failure = new DrizzleQueryError('select rolbypassrls from pg_roles where rolname = $1', [
      SECRET,
      42,
    ]);

    // Act
    const attempt = bootStep(out.log, 'assertAppRole', () => Promise.reject(failure), exit);

    // Assert
    await expect(attempt).rejects.toBeInstanceOf(ExitSignal);
    const lines = out.lines();
    const err = lines[0]?.['err'] as Record<string, unknown> | undefined;
    expect(codes).toEqual([1]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 60, name: 'api', msg: 'boot failed: assertAppRole' });
    expect(String(err?.['message'])).toContain('Failed query');
    expect(failure.message).toContain(SECRET); // pozitif kontrol: ham hata değeri taşıyor, maske gerçekten siliyor
    expect(out.text()).not.toContain(SECRET);
  });

  it('returns the step value and does not exit when the step resolves', async () => {
    // Arrange
    const out = captureApiLogger();
    const { exit, codes } = exitStub();

    // Act
    const value = await bootStep(out.log, 'assertSessionTimeouts', () => Promise.resolve(42), exit);

    // Assert
    expect(value).toBe(42);
    expect(codes).toEqual([]);
    expect(out.lines().filter((l) => l['level'] === 60)).toEqual([]);
  });
});

describe('api/worker boot steps run inside bootStep (source scan)', () => {
  const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
  /**
   * Dosya başına bootStep içinde olması gereken top-level await çağrıları: rol/GUC denetimleri + A5a review
   * (security LOW) — api `buildApp(` (plugin/route kaydı hata verirse ham hata), worker `upsertJobScheduler(`
   * (Redis/BullMQ hatası ham `params`/`args` taşıyabilir).
   */
  const targets = [
    {
      rel: 'apps/api/src/server.ts',
      steps: ['assertAppRole', 'assertSessionTimeouts', 'buildApp'],
    },
    {
      rel: 'apps/worker/src/main.ts',
      steps: ['assertAppRole', 'assertSessionTimeouts', 'upsertJobScheduler'],
    },
  ];

  function stepCallRe(steps: readonly string[]): RegExp {
    return new RegExp(`\\b(${steps.join('|')})\\(`, 'g');
  }

  /** Her adım çağrısı için: öncesindeki son `bootStep(` açık mı (parantez dengesi > 0)? */
  function bareCalls(text: string, steps: readonly string[]): string[] {
    const offenders: string[] = [];
    for (const match of text.matchAll(stepCallRe(steps))) {
      const at = match.index;
      const open = text.lastIndexOf('bootStep(', at);
      let depth = 0;
      if (open !== -1) {
        for (const ch of text.slice(open + 'bootStep'.length, at)) {
          if (ch === '(') depth += 1;
          else if (ch === ')') depth -= 1;
        }
      }
      if (depth <= 0) offenders.push(`${match[1]}@${text.slice(0, at).split('\n').length}`);
    }
    return offenders;
  }

  it('detects a bare call (also a method call) and accepts a wrapped one (positive control)', () => {
    // Arrange
    const steps = ['assertAppRole', 'upsertJobScheduler'];
    const bare = 'await assertAppRole(db);\nawait queue.upsertJobScheduler(id, {});';
    const wrapped =
      "await bootStep(log, 'role', () => assertAppRole(db));\n" +
      "await bootStep(log, 'jobs', () => queue.upsertJobScheduler(id, {}));";

    // Assert
    expect(bareCalls(bare, steps)).toEqual(['assertAppRole@1', 'upsertJobScheduler@2']);
    expect(bareCalls(wrapped, steps)).toEqual([]);
  });

  it.each(targets)('$rel calls $steps only inside bootStep(', ({ rel, steps }) => {
    // Arrange
    const text = readFileSync(join(repoRoot, ...rel.split('/')), 'utf8');
    const called = [...text.matchAll(stepCallRe(steps))].map((m) => m[1]);

    // Act
    const offenders = bareCalls(text, steps);

    // Assert
    expect(new Set(called)).toEqual(new Set(steps)); // tarama boş değil: her adım dosyada çağrılıyor
    expect(offenders).toEqual([]);
  });
});
