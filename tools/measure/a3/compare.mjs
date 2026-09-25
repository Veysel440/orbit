// Önce/sonra M1 soğuk yük yan yana, medyan [aralık]:
//   node tools/measure/a3/compare.mjs <önce> <sonra> [sütun1,sütun2,...]
// <önce>/<sonra>: etiket (sonuç dizinindeki tüm koşuları) ya da virgülle ayrılmış dosya.json listesi.
import { loadRuns, print } from './lib.mjs';

if (process.argv.length < 4) throw new Error('kullanım: compare.mjs <önce> <sonra> [sütunlar]');
const A = loadRuns(process.argv[2]);
const B = loadRuns(process.argv[3]);
const finite = (xs) => xs.filter((x) => x !== null && Number.isFinite(x));
const med = (xs) => {
  const s = finite(xs).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const rng = (xs) => {
  const s = finite(xs);
  return s.length ? `${Math.min(...s)}-${Math.max(...s)}` : '-';
};
const f = (xs) => `${med(xs)} [${rng(xs)}]`;
const pair = (runsA, runsB, get) => `${f(runsA.map(get))} → ${f(runsB.map(get))}`;
const cols = [
  ['p50', (c) => c.latencyMs.p50],
  ['p99', (c) => c.latencyMs.p99],
  ['rps', (c) => c.throughputRps],
  ['route tx sure p50', (c) => c.authzTx.durMs.p50],
  ['route tx sure p99', (c) => c.authzTx.durMs.p99],
  ['tx ici idle p50', (c) => c.authzTx.idleInTxMs.p50],
  ['idle payi', (c) => c.authzTx.idleShare],
  ['havuz dolu %', (c) => Math.round(c.pgStatActivity.poolSaturatedShare * 100)],
  ['pg idle-in-tx ort', (c) => c.pgStatActivity.idleInTxMean],
  ['route tx kuyruk p50', (c) => c.routeTxOpenWaitMs.p50],
  ['route tx kuyruk p99', (c) => c.routeTxOpenWaitMs.p99],
  ['tum tx kuyruk p99', (c) => c.txOpenWaitMs.p99],
  ['route tx tutma p99', (c) => c.routeTxHoldMs.p99],
  ['SQL/istek', (c) => c.perRequest.sqlStatements],
  ['route tx ifade', (c) => c.authzTx.stmts.p50],
  ['Redis cmd/istek', (c) => c.perRequest.redisCommands],
  ['cacheErrors', (c) => c.loader?.cacheErrors ?? 0],
  ['WARN', (c) => Object.values(c.warns).reduce((a, b) => a + b, 0)],
  ['anahtar sonrasi', (c) => c.redisKeysAfter],
];
// Sütun adları ASCII kalır: 3. argümanla seçilirken kabukta yazılabilsin (ör. "p50,havuz dolu %").
const which = process.argv[4] ? process.argv[4].split(',') : cols.map((c) => c[0]);
const sel = cols.filter((c) => which.includes(c[0]));
print(`önce: ${A.length} koşu, sonra: ${B.length} koşu\n`);
print(`| RTT | c | proje | ${sel.map((c) => c[0]).join(' | ')} |`);
print(`|---|---|---|${sel.map(() => '---').join('|')}|`);
for (let i = 0; i < A[0].m1.length; i += 1) {
  const c0 = A[0].m1[i];
  const ra = A.map((r) => r.m1[i]);
  const rb = B.map((r) =>
    r.m1.find(
      (x) =>
        x.rttTargetMs === c0.rttTargetMs && x.concurrency === c0.concurrency && x.kind === c0.kind,
    ),
  );
  print(
    `| ${c0.rttTargetMs} | ${c0.concurrency} | ${c0.kind} | ${sel.map(([, g]) => pair(ra, rb, g)).join(' | ')} |`,
  );
}
