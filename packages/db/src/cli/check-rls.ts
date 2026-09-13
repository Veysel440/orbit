/**
 * pnpm db:check-rls → public şemasındaki her tenant tablosunun RLS sözleşmesine uyduğunu denetler
 * (ENABLE + FORCE + tenant_isolation policy + orbit_app sahibi değil + SELECT hakkı var).
 * İhlal varsa 1 ile çıkar (CI adımı — M7 kabul kriteri). Katalog okuması: uygulama rolüyle çalışır.
 *
 * İzin listesi: RLS'siz global tablolar buraya değil, `DEFAULT_RLS_ALLOWLIST`'e (packages/db/src/rls.ts) eklenir
 * ve ADR-0002'de gerekçelendirilir.
 */
import { checkRlsCoverage, rlsViolations } from '../rls.js';
import { cliLogger, fail, withAppConnection } from './shared.js';

try {
  await withAppConnection(async (sql) => {
    const reports = await checkRlsCoverage(sql);
    for (const report of reports) {
      const status = report.problems.length === 0 ? 'ok  ' : 'FAIL';
      cliLogger.info(`${status} ${report.table} (owner: ${report.owner})`);
      for (const problem of report.problems) cliLogger.info(`       - ${problem}`);
    }
    const violations = rlsViolations(reports);
    if (violations.length > 0) {
      throw new Error(`${violations.length} tablo RLS sözleşmesini ihlal ediyor`);
    }
    cliLogger.info(`${reports.length} tablo denetlendi, ihlal yok`);
  });
} catch (error) {
  fail(error);
}
