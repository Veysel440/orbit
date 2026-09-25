// Birden çok koşunun medyanı ve aralığı: node tools/measure/a3/agg.mjs <etiket | dosya.json[,dosya.json]> ...
// Etiket = sonuç dizinindeki o etiketin tüm koşuları (ör. `agg.mjs sonra`).
import { loadRuns, print } from './lib.mjs';

const args = process.argv.slice(2);
if (args.length === 0) throw new Error('kullanım: agg.mjs <etiket | dosya.json> ...');
const runs = args.flatMap(loadRuns);
const med = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};
const fmt = (xs) => `${med(xs)} [${Math.min(...xs)}-${Math.max(...xs)}]`;
print(`koşu sayısı: ${runs.length}\n`);
print(
  '| RTT | c | proje | p50 ms | p99 ms | rps | route tx p50 ms | route tx p99 ms | idle-in-tx p50 ms | havuz dolu % | cacheErrors |',
);
print('|---|---|---|---|---|---|---|---|---|---|---|');
for (let i = 0; i < runs[0].m1.length; i += 1) {
  const cs = runs.map((r) => r.m1[i]);
  const c0 = cs[0];
  print(
    `| ${c0.rttTargetMs} | ${c0.concurrency} | ${c0.kind} | ${fmt(cs.map((c) => c.latencyMs.p50))} | ${fmt(cs.map((c) => c.latencyMs.p99))} | ${fmt(cs.map((c) => c.throughputRps))} | ${fmt(cs.map((c) => c.authzTx.durMs.p50))} | ${fmt(cs.map((c) => c.authzTx.durMs.p99))} | ${fmt(cs.map((c) => c.authzTx.idleInTxMs.p50))} | ${fmt(cs.map((c) => Math.round(c.pgStatActivity.poolSaturatedShare * 100)))} | ${fmt(cs.map((c) => c.loader?.cacheErrors ?? 0))} |`,
  );
}
print('\nwarm:');
for (let i = 0; i < runs[0].m1warm.length; i += 1) {
  for (const k of ['cold', 'l1Hit', 'l2Hit']) {
    const xs = runs.map((r) => r.m1warm[i][k]);
    print(
      `rtt=${runs[0].m1warm[i].rttTargetMs} ${k}: p50 ${fmt(xs.map((x) => x.latencyMs.p50))} routeTx p50 ${fmt(xs.map((x) => x.routeTxDurMs.p50))} sql ${fmt(xs.map((x) => x.sqlStatementsPerReq))} tx ${fmt(xs.map((x) => x.txPerReq))} redis ${fmt(xs.map((x) => x.redisCmdsPerReq))}`,
    );
  }
}
if (runs.every((r) => r.m2)) {
  const m2 = runs
    .map(
      (r) =>
        `p50=${r.m2.latencyMs.p50} p99=${r.m2.latencyMs.p99} keys=${r.m2.keysAfter} memDelta=${r.m2.usedMemoryDeltaBytes} routeTx p50=${r.m2.routeTx.durMs.p50}`,
    )
    .join(' | ');
  print(`\nm2: ${m2}`);
}
