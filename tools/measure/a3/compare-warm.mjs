// Önce/sonra sıcak yol (M1-warm: cold / L1 / L2) yan yana, medyan [aralık]:
//   node tools/measure/a3/compare-warm.mjs <önce> <sonra>
// <önce>/<sonra>: etiket (sonuç dizinindeki tüm koşuları) ya da virgülle ayrılmış dosya.json listesi.
import { loadRuns, print } from './lib.mjs';

if (process.argv.length < 4) throw new Error('kullanım: compare-warm.mjs <önce> <sonra>');
const A = loadRuns(process.argv[2]);
const B = loadRuns(process.argv[3]);
const finite = (xs) => xs.filter((x) => x !== null && Number.isFinite(x));
const med = (xs) => {
  const s = finite(xs).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};
const f = (xs) => {
  const s = finite(xs);
  return s.length ? `${med(xs)} [${Math.min(...s)}-${Math.max(...s)}]` : '— (tx yok)';
};
const cols = [
  ['p50', (x) => x.latencyMs.p50],
  ['p99', (x) => x.latencyMs.p99],
  ['SQL/istek', (x) => x.sqlStatementsPerReq],
  ['tx/istek', (x) => x.txPerReq],
  ['route tx ifade p50', (x) => x.routeTxStmts.p50],
  ['route tx süre p50', (x) => x.routeTxDurMs.p50],
  ['Redis cmd/istek', (x) => x.redisCmdsPerReq],
  ['Redis burst/istek', (x) => x.redisBurstsPerReq],
];
print(`önce: ${A.length} koşu, sonra: ${B.length} koşu\n`);
print(`| RTT | yol | ${cols.map((c) => c[0]).join(' | ')} |`);
print(`|---|---|${cols.map(() => '---').join('|')}|`);
for (let i = 0; i < A[0].m1warm.length; i += 1) {
  for (const k of ['cold', 'l1Hit', 'l2Hit']) {
    const a = A.map((r) => r.m1warm[i][k]);
    const b = B.map((r) => r.m1warm[i][k]);
    print(
      `| ${A[0].m1warm[i].rttTargetMs} | ${k} | ${cols.map(([, g]) => `${f(a.map(g))} → ${f(b.map(g))}`).join(' | ')} |`,
    );
  }
}
