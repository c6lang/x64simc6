#!/usr/bin/env node
/* tools/check_wss_gateway.js —— 用合成 SLIP 包验收公网 wss 网关。
 *
 *   node tools/check_wss_gateway.js [wss://wss.ersunfu.cn/ws]
 *
 * 链路：本脚本 <-> TLS/nginx <-> build/sim --serve（NAT）<-> 合成 ICMP。
 * 覆盖：TLS 握手、/ws Upgrade、SLIP 编解码、NAT 的 10.0.2.2 echo reply，
 * 以及 /health 和 /fw/c6os-sh.bin 是否可下载。不引导 guest，几秒完成。
 *
 * 这个脚本也是部署后的冒烟测试：页面（GitHub Pages）连的就是这个地址。
 */
const DEFAULT_URL = process.env.C6_WSS_URL || 'wss://wss.ersunfu.cn/ws';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function ck16(b) {
  let s = 0;
  for (let i = 0; i + 1 < b.length; i += 2) s += b.readUInt16BE(i);
  if (b.length & 1) s += b[b.length - 1] << 8;
  while (s >> 16) s = (s & 0xffff) + (s >> 16);
  return (~s) & 0xffff;
}
function ip4(s) { return Buffer.from(s.split('.').map(Number)); }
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
function icmpEcho(seq) {
  const b = Buffer.alloc(24);
  b[0] = 8;
  b[1] = 0;
  b.writeUInt16BE(0x1234, 4);
  b.writeUInt16BE(seq, 6);
  for (let i = 8; i < 24; i++) b[i] = i;
  b.writeUInt16BE(ck16(b), 2);
  return b;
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

class Feed {
  constructor() { this.buf = Buffer.alloc(0); this.pkts = []; }
  push(d) {
    this.buf = Buffer.concat([this.buf, Buffer.from(d)]);
    for (;;) {
      const a = this.buf.indexOf(0xc0);
      if (a < 0) return;
      const b = this.buf.indexOf(0xc0, a + 1);
      if (b < 0) return;
      const body = this.buf.subarray(a + 1, b);
      this.buf = this.buf.subarray(b);
      if (body.length) this.pkts.push(unslip(body));
    }
  }
  find(fn) { return this.pkts.find(fn); }
}

(async () => {
  const url = process.argv[2] || DEFAULT_URL;
  /* wss:// → https://、ws:// → http://，用来探测 /health 和 /fw/ */
  const base = url.replace(/^ws/, 'http').replace(/\/ws$/, '');
  let pass = 0, fail = 0;
  const check = (name, ok, extra) => {
    if (ok) { pass++; console.log('PASS ' + name); }
    else { fail++; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
  };

  try {
    console.log('[check] gateway =', url);
    if (base !== url) {
      const h = await fetch(base + '/health', { signal: AbortSignal.timeout(10000) });
      check('/health 200', h.status === 200, 'status=' + h.status);
      const f = await fetch(base + '/fw/c6os-sh.bin', { method: 'HEAD',
                                                        signal: AbortSignal.timeout(30000) });
      const len = Number(f.headers.get('content-length') || 0);
      check('/fw/c6os-sh.bin 可下载', f.status === 200 && len > 10 * 1024 * 1024,
            'status=' + f.status + ' len=' + len);
    }

    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS 握手超时')), 10000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = () => { clearTimeout(t); reject(new Error('WS 握手失败（TLS/nginx/Origin？）')); };
    });
    check('WebSocket over TLS 握手', true);

    const feed = new Feed();
    ws.onmessage = (ev) => feed.push(Buffer.from(ev.data));

    const frame = slip(ipPacket(1, '10.0.2.15', '10.0.2.2', icmpEcho(1)));
    ws.send(new Uint8Array(frame.subarray(0, 9)));
    await sleep(30);
    ws.send(new Uint8Array(frame.subarray(9)));

    let reply = null;
    for (let i = 0; i < 100 && !reply; i++) {
      reply = feed.find(p => p.length > 20 && p[9] === 1 && p[20] === 0);
      if (!reply) await sleep(50);
    }
    check('SLIP → NAT 收到 ICMP echo reply', !!reply);
    if (reply) {
      check('reply 源地址 10.0.2.2', [...reply.subarray(12, 16)].join('.') === '10.0.2.2',
            [...reply.subarray(12, 16)].join('.'));
      check('reply 目的地址 10.0.2.15', [...reply.subarray(16, 20)].join('.') === '10.0.2.15',
            [...reply.subarray(16, 20)].join('.'));
      check('reply id/seq 与请求一致', reply[24] === 0x12 && reply[25] === 0x34 &&
            reply.readUInt16BE(26) === 1);
    }

    try { ws.close(); } catch (e) {}
    console.log(`check_wss_gateway: ${pass} passed, ${fail} failed`);
    if (fail) process.exitCode = 1;
  } catch (e) {
    console.error('check_wss_gateway FAILED:', e.message);
    process.exitCode = 1;
  }
})();
