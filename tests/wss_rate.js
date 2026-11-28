#!/usr/bin/env node
/* tests/wss_rate.js —— --serve 的每连接限速（WS 数据绕过 nginx limit_rate）。
 *
 * 启动一个本地 `build/sim --serve --rate=51200`，用合成 TCP guest 从
 * 127.0.0.1 的 HTTP 服务下载 512 KiB，测 5 秒内收到的字节数：
 *   - 限速生效：约 50 KiB/s（首包允许 16 KiB burst）
 *   - 不限速：512 KiB 会在几百毫秒内收完
 *
 * 用法：node tests/wss_rate.js（先 ./build.sh native）
 */
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const GUEST_IP = '10.0.2.15';
const PEER_IP = '10.0.2.2';
const GSEQ = 1000;
const BIG = Buffer.alloc(512 * 1024, 0x41);

function ck16(b) {
  let s = 0;
  for (let i = 0; i + 1 < b.length; i += 2) s += b.readUInt16BE(i);
  if (b.length & 1) s += b[b.length - 1] << 8;
  while (s >> 16) s = (s & 0xffff) + (s >> 16);
  return (~s) & 0xffff;
}
function ip4(s) { return Buffer.from(s.split('.').map(Number)); }
function pseudo(src, dst, proto, len) {
  const p = Buffer.alloc(12);
  ip4(src).copy(p, 0);
  ip4(dst).copy(p, 4);
  p[9] = proto;
  p.writeUInt16BE(len, 10);
  return p;
}
function ipPacket(proto, src, dst, payload) {
  const h = Buffer.alloc(20);
  h[0] = 0x45;
  h.writeUInt16BE(20 + payload.length, 2);
  h.writeUInt16BE(0x1234, 4);
  h.writeUInt16BE(0x4000, 6);
  h[8] = 64;
  h[9] = proto;
  ip4(src).copy(h, 12);
  ip4(dst).copy(h, 16);
  h.writeUInt16BE(ck16(h), 10);
  return Buffer.concat([h, payload]);
}
function tcpPacket(sport, dport, o) {
  const seg = Buffer.alloc(20);
  seg.writeUInt16BE(sport, 0);
  seg.writeUInt16BE(dport, 2);
  seg.writeUInt32BE(o.seq >>> 0, 4);
  seg.writeUInt32BE((o.ack || 0) >>> 0, 8);
  seg[12] = 0x50;
  seg[13] = o.flags;
  seg.writeUInt16BE(o.win === undefined ? 65535 : o.win, 14);
  const body = Buffer.concat([seg, o.payload || Buffer.alloc(0)]);
  body.writeUInt16BE(ck16(Buffer.concat([pseudo(GUEST_IP, PEER_IP, 6, body.length), body])), 16);
  return ipPacket(6, GUEST_IP, PEER_IP, body);
}
function slip(pkt) {
  const out = [0xc0];
  for (const b of pkt) {
    if (b === 0xc0) out.push(0xdb, 0xdc);
    else if (b === 0xdb) out.push(0xdb, 0xdd);
    else out.push(b);
  }
  out.push(0xc0);
  return Buffer.from(out);
}
function unslip(raw) {
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0xdb && i + 1 < raw.length) {
      i++;
      out.push(raw[i] === 0xdc ? 0xc0 : raw[i] === 0xdd ? 0xdb : raw[i]);
    } else {
      out.push(raw[i]);
    }
  }
  return Buffer.from(out);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

class Segs {
  constructor(ws) {
    this.ws = ws;
    this.buf = Buffer.alloc(0);
    this.list = [];
    ws.onmessage = (ev) => this.push(Buffer.from(ev.data));
  }
  push(d) {
    this.buf = Buffer.concat([this.buf, Buffer.from(d)]);
    for (;;) {
      const a = this.buf.indexOf(0xc0);
      if (a < 0) return;
      const b = this.buf.indexOf(0xc0, a + 1);
      if (b < 0) return;
      const pkt = unslip(this.buf.subarray(a + 1, b));
      this.buf = this.buf.subarray(b);
      if (pkt.length < 20 || pkt[9] !== 6) continue;
      const ihl = (pkt[0] & 0x0f) * 4;
      const total = pkt.readUInt16BE(2);
      const end = Math.min(total, pkt.length);
      const t = pkt.subarray(ihl, end);
      if (t.length < 20) continue;
      const off = (t[12] >> 4) * 4;
      this.list.push({
        sport: t.readUInt16BE(0), dport: t.readUInt16BE(2),
        seq: t.readUInt32BE(4) >>> 0, ack: t.readUInt32BE(8) >>> 0,
        flags: t[13], payload: t.subarray(off),
      });
    }
  }
  find(fn) { return this.list.find(fn); }
  take(fn) {
    const i = this.list.findIndex(fn);
    if (i < 0) return null;
    return this.list.splice(i, 1)[0];
  }
}

(async () => {
  let fails = 0;
  const check = (name, ok, extra) => {
    console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : ''));
    if (!ok) fails++;
  };

  const httpPort = await freePort();
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': BIG.length, 'Content-Type': 'application/octet-stream' });
    res.end(BIG);
  });
  await new Promise(r => srv.listen(httpPort, '127.0.0.1', r));

  /* guest -> host 方向：本地 TCP sink 统计收到多少字节 */
  const UP_BYTES = 256 * 1024;
  let upGot = 0;
  let upFirst = 0;
  const upSrv = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.on('data', (d) => {
      if (!upFirst) upFirst = Date.now();
      upGot += d.length;
    });
  });
  const upPort = await freePort();
  await new Promise(r => upSrv.listen(upPort, '127.0.0.1', r));

  const port = await freePort();
  const sim = spawn('build/sim', ['--serve', `--port=${port}`, '--web=web', '--rate=51200'],
                    { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  sim.stderr.on('data', d => { log += d.toString(); });
  for (let i = 0; i < 100 && !log.includes('--serve:'); i++) await sleep(50);
  if (!log.includes('--serve:')) throw new Error('网关没起来: ' + log);

  const sport = 40000;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  ws.binaryType = 'arraybuffer';
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS 握手超时')), 5000);
    ws.onopen = () => { clearTimeout(t); resolve(); };
    ws.onerror = () => { clearTimeout(t); reject(new Error('WS 握手失败')); };
  });
  const segs = new Segs(ws);
  const send = (o) => ws.send(new Uint8Array(slip(tcpPacket(sport, httpPort, o))));

  try {
    /* SYN → SYN-ACK → ACK */
    send({ seq: GSEQ, flags: 0x02, win: 65535 });
    let synack = null;
    for (let i = 0; i < 100 && !synack; i++) {
      synack = segs.take(s => (s.flags & 0x12) === 0x12);
      if (!synack) await sleep(50);
    }
    check('SYN-ACK', !!synack);
    if (!synack) throw new Error('没有 SYN-ACK');
    const srvSeq = synack.seq + 1;
    send({ seq: GSEQ + 1, ack: srvSeq, flags: 0x10, win: 65535 });

    /* GET */
    const req = Buffer.from(`GET / HTTP/1.0\r\nHost: rate.test\r\n\r\n`);
    send({ seq: GSEQ + 1, ack: srvSeq, flags: 0x18, payload: req, win: 65535 });

    let got = 0;
    let ackSeq = srvSeq;
    const t0 = Date.now();
    let firstData = 0;
    while (Date.now() - t0 < 5000) {
      const seg = segs.take(s => (s.flags & 0x10) !== 0 && s.payload.length > 0);
      if (!seg) { await sleep(5); continue; }
      if (!firstData) firstData = Date.now();
      got += seg.payload.length;
      ackSeq = seg.seq + seg.payload.length;
      send({ seq: GSEQ + 1, ack: ackSeq, flags: 0x10, win: 65535 });
      if (got >= BIG.length) break;
    }
    const secs = Math.max((Date.now() - (firstData || t0)) / 1000, 0.001);
    const kbps = (got / 1024) / secs;
    console.log(`[rate] ${got} bytes in ${secs.toFixed(2)}s = ${kbps.toFixed(1)} KiB/s`);
    check('5 秒内明显被限速（< 80 KiB/s）', kbps < 80, kbps.toFixed(1) + ' KiB/s');
    check('限速没有低到不可用（> 30 KiB/s）', got < 64 * 1024 || kbps > 30,
          kbps.toFixed(1) + ' KiB/s');
    check('至少收到 100 KiB', got > 100 * 1024, got + ' bytes');

    /* 上行：新开一条 TCP 连接，把 256 KiB 推给本地 sink，量服务端收包速度 */
    const sport2 = 40001;
    const send2 = (o) => ws.send(new Uint8Array(slip(tcpPacket(sport2, upPort, o))));
    send2({ seq: GSEQ, flags: 0x02, win: 65535 });
    let synack2 = null;
    for (let i = 0; i < 100 && !synack2; i++) {
      synack2 = segs.take(s => s.sport === upPort && s.dport === sport2 &&
                               (s.flags & 0x12) === 0x12);
      if (!synack2) await sleep(50);
    }
    check('上行 SYN-ACK', !!synack2);
    if (!synack2) throw new Error('上行没有 SYN-ACK');
    const upSrvSeq = synack2.seq + 1;
    send2({ seq: GSEQ + 1, ack: upSrvSeq, flags: 0x10, win: 65535 });
    const upStart = Date.now();
    let upSeq = GSEQ + 1;
    const CHUNK = 1400;
    for (let off = 0; off < UP_BYTES; off += CHUNK) {
      const p = BIG.subarray(off, Math.min(off + CHUNK, UP_BYTES));
      send2({ seq: upSeq, ack: upSrvSeq, flags: 0x18, payload: p, win: 65535 });
      upSeq += p.length;
      if ((off / CHUNK) % 16 === 0) await sleep(1);
    }
    for (let i = 0; i < 1000 && upGot < UP_BYTES; i++) await sleep(10);
    const upSecs = Math.max((Date.now() - upStart) / 1000, 0.001);
    const upKbps = (upGot / 1024) / upSecs;
    console.log(`[rate] up ${upGot} bytes in ${upSecs.toFixed(2)}s = ${upKbps.toFixed(1)} KiB/s`);
    check('上行明显被限速（< 80 KiB/s）', upKbps < 80, upKbps.toFixed(1) + ' KiB/s');
    check('上行收到 128 KiB 以上', upGot > 128 * 1024, upGot + ' bytes');
    check('串口日志有限速提示', log.includes('限速 51200 B/s'));
    console.log(fails === 0 ? 'WSS RATE OK' : `WSS RATE: ${fails} failed`);
    process.exitCode = fails === 0 ? 0 : 1;
  } finally {
    try { ws.close(); } catch (e) {}
    sim.kill();
    srv.close();
    upSrv.close();
  }
})().catch(e => { console.error('WSS RATE FAILED:', e.message); process.exit(1); });
