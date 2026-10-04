/**
 * `pnpm db:migrate status`'un saf çekirdeği (reset-core emsali; A7a review): satırlar ve çıkış kararı giriş betiğinde
 * değil burada, DB'siz test edilir (`test/unit/migrate-status.test.ts`).
 */
import { MigrationChecksumError } from '../migrations/parse.js';
import type { MigrationStatus } from '../migrations/runner.js';

export interface RenderedStatus {
  lines: string[];
  /** Uygulandıktan sonra değişmiş dosya varsa up/down ile aynı hata → CLI 1 ile çıkar (BL-177). */
  error: MigrationChecksumError | null;
}

export function renderStatus(status: MigrationStatus): RenderedStatus {
  const drifted = new Map(status.drifted.map((d) => [d.version, d]));
  const unrecorded = new Set(status.unrecorded.map((m) => m.version));
  const lines: string[] = [];
  for (const m of status.applied) {
    const drift = drifted.get(m.version);
    if (drift) {
      lines.push(
        `applied  ${m.fileName}  DEĞİŞTİ`,
        `           kayıtlı sha256 ${drift.recorded}`,
        `           dosya   sha256 ${drift.actual}`,
      );
    } else if (unrecorded.has(m.version)) {
      lines.push(`applied  ${m.fileName}  (checksum yok — sonraki up/down kaydeder)`);
    } else lines.push(`applied  ${m.fileName}`);
  }
  for (const m of status.pending) lines.push(`pending  ${m.fileName}`);
  lines.push(`${status.applied.length} applied, ${status.pending.length} pending`);
  return {
    lines,
    error: status.drifted.length > 0 ? new MigrationChecksumError(status.drifted) : null,
  };
}
