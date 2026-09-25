// A3 ölçüm proxy'leri (worker thread; uygulamanın event loop'unu etkilemesin).
//  - Redis proxy: her yöne sabit gecikme = RTT/2 (hassas zamanlayıcı: setTimeout + son 20 ms setImmediate spin),
//    RESP komut sayacı (ad bazında) ve istemci->sunucu "burst" (~RTT) sayacı.
//  - PG proxy: gecikmesiz; frontend mesajlarını ayrıştırır: ifade sayısı (Q + Parse), BEGIN->COMMIT tx süresi,
//    tx içi ifade sayısı, tx içi "idle in transaction" süresi (sunucu ReadyForQuery 'T' -> istemcinin sonraki mesajı).
// Kontrol mesajları (ana iş parçacığından): delay {oneWayMs} | reset | stats | close; her biri `id` ile yanıtlanır.
import net from 'node:net';
import { parentPort, workerData } from 'node:worker_threads';

const now = () => Number(process.hrtime.bigint()) / 1e6;
let oneWayDelayMs = 0;

// ---------------- hassas gecikme kuyruğu ----------------
const queue = [];
let pumping = false;
function pump() {
  pumping = false;
  const t = now();
  while (queue.length && queue[0].due <= t) {
    const item = queue.shift();
    if (!item.sock.destroyed) item.sock.write(item.chunk);
  }
  if (!queue.length) return;
  pumping = true;
  const wait = queue[0].due - now();
  if (wait > 20) setTimeout(pump, wait - 18);
  else setImmediate(pump);
}
function send(sock, chunk) {
  if (oneWayDelayMs <= 0 && queue.length === 0) return void sock.write(chunk);
  queue.push({ due: now() + oneWayDelayMs, sock, chunk });
  if (!pumping) {
    pumping = true;
    setImmediate(pump);
  }
}

// ---------------- Redis ----------------
const redisStats = () => ({ commands: {}, totalCommands: 0, bursts: 0, connections: 0 });
let rs = redisStats();
const CRLF = Buffer.from([13, 10]);
function respCounter() {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length === 0) return;
      if (buf[0] !== 0x2a) {
        const nl = buf.indexOf(CRLF);
        if (nl < 0) return;
        buf = buf.subarray(nl + 2);
        continue;
      }
      let pos = 0;
      const readLine = () => {
        const nl = buf.indexOf(CRLF, pos);
        if (nl < 0) return null;
        const line = buf.toString('latin1', pos, nl);
        pos = nl + 2;
        return line;
      };
      const head = readLine();
      if (head === null) return;
      const n = Number(head.slice(1));
      const args = [];
      let complete = true;
      for (let i = 0; i < n; i += 1) {
        const lenLine = readLine();
        if (lenLine === null) {
          complete = false;
          break;
        }
        const len = Number(lenLine.slice(1));
        if (buf.length < pos + len + 2) {
          complete = false;
          break;
        }
        args.push(buf.toString('utf8', pos, Math.min(pos + len, pos + 24)));
        pos += len + 2;
      }
      if (!complete) return;
      buf = buf.subarray(pos);
      let name = String(args[0] || 'unknown').toUpperCase();
      if (name === 'SET' && args.slice(3).some((a) => a.toUpperCase() === 'NX')) name = 'SET_NX';
      rs.commands[name] = (rs.commands[name] || 0) + 1;
      rs.totalCommands += 1;
    }
  };
}
const redisServer = net.createServer((client) => {
  rs.connections += 1;
  client.setNoDelay(true);
  const upstream = net.connect({ host: '127.0.0.1', port: workerData.redisPort });
  upstream.setNoDelay(true);
  const count = respCounter();
  client.on('data', (chunk) => {
    rs.bursts += 1;
    count(chunk);
    send(upstream, chunk);
  });
  upstream.on('data', (chunk) => send(client, chunk));
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', close);
  upstream.on('error', close);
  client.on('close', close);
  upstream.on('close', close);
});

// ---------------- Postgres ----------------
const pgStats = () => ({
  statements: 0,
  outsideTx: 0,
  begins: 0,
  commits: 0,
  rollbacks: 0,
  txs: [],
  texts: {},
});
let ps = pgStats();
const kindOf = (text) => {
  const t = text.trim().toLowerCase();
  if (t.startsWith('begin') || t.startsWith('start transaction')) return 'begin';
  if (t.startsWith('commit')) return 'commit';
  if (t.startsWith('rollback')) return 'rollback';
  return 'stmt';
};
const tagOf = (text) => {
  const t = text.toLowerCase();
  if (/permission_grants|project_scheme|permission_schemes|project_role/.test(t)) return 'authz';
  if (/"sessions"|"api_tokens"/.test(t)) return 'auth';
  return null;
};
const pgServer = net.createServer((client) => {
  client.setNoDelay(true);
  const upstream = net.connect({ host: '127.0.0.1', port: workerData.pgPort });
  upstream.setNoDelay(true);
  const conn = {
    started: false,
    inTx: false,
    tx: null,
    outstanding: 0,
    lastReadyAt: 0,
    lastReady: 'I',
  };
  let cbuf = Buffer.alloc(0);
  let sbuf = Buffer.alloc(0);
  const onStatement = (text) => {
    const t = now();
    const kind = kindOf(text);
    ps.statements += 1;
    const key = text.replace(/\s+/g, ' ').slice(0, 70);
    ps.texts[key] = (ps.texts[key] || 0) + 1;
    if (kind === 'begin') {
      ps.begins += 1;
      conn.inTx = true;
      conn.tx = { start: t, stmts: 1, idleMs: 0, tags: new Set() };
      return;
    }
    if (!conn.inTx) {
      ps.outsideTx += 1;
      return;
    }
    conn.tx.stmts += 1;
    if (kind === 'commit' || kind === 'rollback') {
      if (kind === 'commit') ps.commits += 1;
      else ps.rollbacks += 1;
      const tx = conn.tx;
      ps.txs.push({
        durMs: t - tx.start,
        stmts: tx.stmts,
        idleMs: tx.idleMs,
        tags: [...tx.tags],
        end: kind,
      });
      conn.inTx = false;
      conn.tx = null;
      return;
    }
    const tag = tagOf(text);
    if (tag) conn.tx.tags.add(tag);
  };
  const onClientMessage = (type, body) => {
    if (conn.inTx && conn.tx && conn.outstanding === 0 && conn.lastReady === 'T') {
      conn.tx.idleMs += now() - conn.lastReadyAt;
      conn.lastReady = 'busy';
    }
    if (type === 0x51) {
      conn.outstanding += 1;
      onStatement(body.toString('utf8', 0, body.length - 1));
    } else if (type === 0x50) {
      const z1 = body.indexOf(0);
      const z2 = body.indexOf(0, z1 + 1);
      onStatement(body.toString('utf8', z1 + 1, z2));
    } else if (type === 0x53) {
      conn.outstanding += 1;
    }
  };
  client.on('data', (chunk) => {
    cbuf = Buffer.concat([cbuf, chunk]);
    for (;;) {
      if (!conn.started) {
        if (cbuf.length < 8) break;
        const len = cbuf.readInt32BE(0);
        if (cbuf.length < len) break;
        const code = cbuf.readInt32BE(4);
        cbuf = cbuf.subarray(len);
        if (code === 196608) conn.started = true;
        continue;
      }
      if (cbuf.length < 5) break;
      const len = cbuf.readInt32BE(1);
      if (cbuf.length < 1 + len) break;
      onClientMessage(cbuf[0], cbuf.subarray(5, 1 + len));
      cbuf = cbuf.subarray(1 + len);
    }
    upstream.write(chunk);
  });
  upstream.on('data', (chunk) => {
    sbuf = Buffer.concat([sbuf, chunk]);
    for (;;) {
      if (sbuf.length < 5) break;
      const len = sbuf.readInt32BE(1);
      if (sbuf.length < 1 + len) break;
      if (sbuf[0] === 0x5a) {
        conn.outstanding = Math.max(0, conn.outstanding - 1);
        conn.lastReady = String.fromCharCode(sbuf[5]);
        conn.lastReadyAt = now();
      }
      sbuf = sbuf.subarray(1 + len);
    }
    client.write(chunk);
  });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', close);
  upstream.on('error', close);
  client.on('close', close);
  upstream.on('close', close);
});

redisServer.listen(0, '127.0.0.1', () => {
  pgServer.listen(0, '127.0.0.1', () => {
    parentPort.postMessage({
      type: 'ready',
      redisProxyPort: redisServer.address().port,
      pgProxyPort: pgServer.address().port,
    });
  });
});

parentPort.on('message', (msg) => {
  if (msg.type === 'delay') {
    oneWayDelayMs = msg.oneWayMs;
    parentPort.postMessage({ type: 'ok', id: msg.id });
  } else if (msg.type === 'reset') {
    rs = redisStats();
    ps = pgStats();
    parentPort.postMessage({ type: 'ok', id: msg.id });
  } else if (msg.type === 'stats') {
    parentPort.postMessage({ type: 'stats', id: msg.id, redis: rs, pg: ps });
  } else if (msg.type === 'close') {
    redisServer.close();
    pgServer.close();
    parentPort.postMessage({ type: 'ok', id: msg.id });
    setTimeout(() => process.exit(0), 10);
  }
});
