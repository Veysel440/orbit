// Sonuç tablosu: node tools/measure/a3/table.mjs once [sonra]  (her etiketin en son koşusu, sonuç dizininden)
import { labelFiles, loadRun, OUT_DIR, print } from './lib.mjs';

const load = (label) => {
  const f = labelFiles(label).pop();
  if (!f) throw new Error(`sonuç yok: ${label} (${OUT_DIR})`);
  return loadRun(f);
};
const labels = process.argv.slice(2);
if (labels.length === 0) labels.push('once');
for (const label of labels) {
  const r = load(label);
  print(`\n## ${label} (${r.at}) env=${JSON.stringify(r.env)}\n`);
  print('### M1 soğuk yük');
  print(
    '| RTT hedef/ölçülen p50 | c | proje | N | kodlar | p50 | p99 | rps | route tx süre p50/p99 | idle-in-tx p50/p99 | route tx açılış bekleme p50/p99 | route tx tutma p50/p99 | SQL/istek (tx içi route) | tx/istek | Redis cmd/istek (burst) | komutlar | pg_stat idle-in-tx maks/ort | havuz dolu % | WARN | cacheErrors |',
  );
  print('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of r.m1) {
    const w = Object.values(c.warns).reduce((a, b) => a + b, 0);
    const cmds = Object.entries(c.perRequest.redisByCommand)
      .map(([k, v]) => `${k}:${v}`)
      .join(' ');
    print(
      `| ${c.rttTargetMs}/${c.rttMeasured.p50} | ${c.concurrency} | ${c.kind} | ${c.n} | ${JSON.stringify(c.codes)} | ${c.latencyMs.p50} | ${c.latencyMs.p99} | ${c.throughputRps} | ${c.authzTx.durMs.p50}/${c.authzTx.durMs.p99} | ${c.authzTx.idleInTxMs.p50}/${c.authzTx.idleInTxMs.p99} | ${c.routeTxOpenWaitMs.p50}/${c.routeTxOpenWaitMs.p99} | ${c.routeTxHoldMs.p50}/${c.routeTxHoldMs.p99} | ${c.perRequest.sqlStatements} (${c.authzTx.stmts.p50}) | ${c.perRequest.txBegins} | ${c.perRequest.redisCommands} (${c.perRequest.redisBursts}) | ${cmds} | ${c.pgStatActivity.idleInTxMax}/${c.pgStatActivity.idleInTxMean} | ${Math.round(c.pgStatActivity.poolSaturatedShare * 100)} | ${w} | ${c.loader?.cacheErrors ?? '-'} |`,
    );
  }
  print('\n### M1 sıcak (ardışık aynı çift)');
  print(
    '| RTT | yol | N | p50 | p99 | SQL/istek | tx/istek | route tx ifade p50 | route tx süre p50 | Redis cmd/istek |',
  );
  print('|---|---|---|---|---|---|---|---|---|---|');
  for (const w of r.m1warm) {
    for (const k of ['cold', 'l1Hit', 'l2Hit']) {
      const x = w[k];
      print(
        `| ${w.rttTargetMs} | ${k} | ${x.n} | ${x.latencyMs.p50} | ${x.latencyMs.p99} | ${x.sqlStatementsPerReq} | ${x.txPerReq} | ${x.routeTxStmts.p50} | ${x.routeTxDurMs.p50} | ${x.redisCmdsPerReq} |`,
      );
    }
  }
  if (r.m2) {
    const m = r.m2;
    print(`\n### M2 rastgele projectId (N=${m.n}, c=${m.concurrency}, ${m.auth})`);
    print(
      `kodlar=${JSON.stringify(m.codes)} p50=${m.latencyMs.p50} p99=${m.latencyMs.p99} anahtar ${m.keysBefore}->${m.keysAfter} used_memory delta=${m.usedMemoryDeltaBytes} B WARN=${JSON.stringify(m.warns)}`,
    );
    print(
      `istek başına: SQL=${m.perRequest.sqlStatements} tx=${m.perRequest.txBegins} Redis=${m.perRequest.redisCommands} ${JSON.stringify(m.perRequest.redisByCommand)}; route tx süre p50/p99=${m.routeTx.durMs.p50}/${m.routeTx.durMs.p99}`,
    );
    print(
      '| tür | adet | istek başına | TTL s min/med/max | MEMORY USAGE ort B | yeni anahtar/gün/hesap | kararlı anahtar/hesap | MiB/hesap | MiB/tenant tavanı |',
    );
    print('|---|---|---|---|---|---|---|---|---|');
    for (const [t, e] of Object.entries(m.types)) {
      const p = e.projection;
      const ps =
        typeof p === 'string'
          ? [p, '-', '-', '-']
          : [
              p.newKeysPerDayPerAccount,
              p.steadyStateKeysPerAccount,
              p.steadyStateMiBPerAccount,
              p.steadyStateMiBPerTenantCap,
            ];
      print(
        `| ${t} | ${e.count} | ${e.perRequest} | ${e.ttlSec.min}/${e.ttlSec.median}/${e.ttlSec.max} | ${e.memoryUsageBytes.avg} | ${ps.join(' | ')} |`,
      );
    }
    if (m.warnsSuppressed) print(`WARN suppressed=${JSON.stringify(m.warnsSuppressed)}`);
  }
  if (r.m2case) {
    const x = r.m2case;
    print(
      `\n### M2-EK harf varyantları (proje ${x.base}): varyant=${x.variants} küçük-harf-tekil=${x.distinctAfterLowercase} kodlar=${JSON.stringify(x.codes)} anahtar önce=${JSON.stringify(x.keysBefore)} sonra=${JSON.stringify(x.keysAfter)} gen:p=${x.genPKeys.length} eff=${x.effKeys.length} used_memory delta=${x.usedMemoryDeltaBytes} B loader=${JSON.stringify(x.loader)}`,
    );
  }
}
