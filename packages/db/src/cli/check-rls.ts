/**
 * pnpm db:check-rls → public şemasındaki her tenant tablosunun RLS sözleşmesine uyduğunu denetler
 * (tenant_id + ENABLE + FORCE + tenant_isolation policy + orbit_app sahibi değil + SELECT hakkı var;
 * APPEND_ONLY_TABLES'taki defterlerde orbit_app'in UPDATE/DELETE/TRIGGER'ı ve cascade FK yok — BL-18;
 * MIGRATOR_ONLY_TABLES'ta orbit_app'in hiçbir hakkı yok — BL-177 defteri).
 * İzin listesindeki tablolar (DEFAULT_RLS_ALLOWLIST) ihlal sayılmaz ama SESSİZCE de geçmez:
 * "izinli" satırı olarak gerekçesiyle basılır. İhlal varsa 1 ile çıkar (CI adımı — M7 kabul kriteri).
 * Katalog okuması: uygulama rolüyle çalışır.
 */
import { ValidationError } from '@orbit/core';
import { checkRlsCoverage, rlsViolations } from '../rls.js';
import { cliLogger, fail, withAppConnection } from './shared.js';

try {
  await withAppConnection(async (sql) => {
    const reports = await checkRlsCoverage(sql);
    let allowlisted = 0;
    for (const report of reports) {
      // izinli dalda da basılır (bugün izinli + yalnızca-ekleme tablo yok; A7a review NIT-4)
      // kural adı; durumu problemler söyler (FAIL satırında "UPDATE yok" yazmasın)
      const appendOnly = report.appendOnly ? ' — yalnızca-ekleme defteri' : '';
      if (report.allowlisted) {
        allowlisted += 1;
        const status = report.problems.length === 0 ? 'izinli' : 'FAIL  ';
        cliLogger.info(
          `${status} ${report.table} (owner: ${report.owner})${appendOnly} — RLS yok, gerekçe:`,
        );
        cliLogger.info(`         ${report.allowlisted.reason}`);
      } else {
        const status = report.problems.length === 0 ? 'ok    ' : 'FAIL  ';
        cliLogger.info(`${status} ${report.table} (owner: ${report.owner})${appendOnly}`);
      }
      for (const problem of report.problems) cliLogger.info(`         - ${problem}`);
    }
    const violations = rlsViolations(reports);
    if (violations.length > 0) {
      throw new ValidationError(`${violations.length} tablo RLS sözleşmesini ihlal ediyor`);
    }
    cliLogger.info(
      `${reports.length} tablo denetlendi (${allowlisted} izinli istisna, gerekçeli), ihlal yok`,
    );
  });
} catch (error) {
  fail(error);
}
