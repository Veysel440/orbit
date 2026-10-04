import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { MIGRATION_LOCK_KEY, loadMigrations } from '../../src/migrations/runner.js';
import { MIGRATIONS_DIR } from '../../src/paths.js';

/**
 * A7a review (sec LOW-2): runner'ın checksum'ı yalnızca uzun ömürlü DB'deki kayıtla karşılaştırır; taze DB'ler (CI,
 * `createTestDatabase`, yeni ortam) düzenlenmiş dosyayı sessizce uygular. `migrations/checksums.json` her dosyanın
 * sha256'sını sabitler → uygulanmış migration'ın düzenlenmesi PR'da, bu testte kırmızıdır. Yeni migration eklenince
 * kilit dosyasına satırı eklenir (README "Checksum"); istisna prosedürü kilit satırını da günceller.
 */
const LOCK_FILE = join(MIGRATIONS_DIR, 'checksums.json');

/**
 * İki durum ayrı mesajla (A7a delta, sec notu 1): kilitli dosyanın değişmesi ile yeni dosyanın kilitlenmemesi aynı
 * düzeltmeyi istemez — ilkinde kilit GÜNCELLENMEZ (dosya geri alınır, yeni migration yazılır).
 */
describe('migrations/checksums.json pins every migration file (BL-177)', () => {
  const readLock = () => JSON.parse(readFileSync(LOCK_FILE, 'utf8')) as Record<string, string>;
  const readFiles = async () =>
    Object.fromEntries((await loadMigrations(MIGRATIONS_DIR)).map((m) => [m.fileName, m.checksum]));

  it('no pinned migration file changed', async () => {
    // Arrange
    const lock = readLock();
    const files = await readFiles();

    // Act
    const changed = Object.keys(lock).filter((name) => name in files && files[name] !== lock[name]);

    // Assert
    expect(
      changed,
      "Kilitli (uygulanmış) migration DEĞİŞTİ: checksums.json'u GÜNCELLEME — dosyayı geri al ve değişikliği yeni " +
        'migration olarak yaz; zorunlu istisna için packages/db/migrations/README.md "Uygulanmış migration\'ın zorunlu ' +
        'düzeltilmesi"',
    ).toEqual([]);
  });

  it('every migration file has a pin and every pin has a file', async () => {
    // Arrange
    const lock = readLock();
    const files = await readFiles();

    // Act
    const unpinned = Object.keys(files).filter((name) => !(name in lock));
    const stale = Object.keys(lock).filter((name) => !(name in files));

    // Assert
    expect(
      { unpinned, stale },
      'Yeni migration kilitlenmedi → checksums.json\'a satırını ekle (değer: aşağıdaki "files" çıktısı); dosyası ' +
        'olmayan satır → sil (README "Checksum")',
    ).toEqual({ unpinned: [], stale: [] });
  });
});

describe('README exception procedure uses the runner lock key (A7a review, arch NIT-3)', () => {
  it('the approved compare-and-set SQL takes pg_advisory_xact_lock(MIGRATION_LOCK_KEY)', () => {
    // Arrange
    const readme = readFileSync(join(MIGRATIONS_DIR, 'README.md'), 'utf8');

    // Assert — README sabiti elle yazılı; anahtar değişirse istisna prosedürü yanlış kilidi almasın
    expect(readme).toContain(`pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`);
  });
});
