#!/usr/bin/env node
/* tests/wasm_c6os_net.js —— c6os 在 wasm 里通过 e1000 真上网。
 *
 * 链路（和 Linux guest 的 SLIP 路径共用同一条 WebSocket）：
 *
 *   c6os e1000 驱动 <-> src/e1000.c6 <-> COM2 SLIP 编解码
 *     <-> sim_net_rx/sim_net_tx <-> WebSocket
 *     <-> tools/ws_slip_proxy.js <-> build/sim --netshim（src/net.c6 的 NAT）
 *
 * 固件要求：c6os 镜像必须带 e1000 驱动和 net_init（rtos-c6 的
 * `make x86-alpine-net`：C6OS_NET=1 + -DC6OS_ALPINE_NET）。打包：
 *
 *   make -C ~/rtos-c6 x86-alpine-net
 *   python3 tools/mkc6os.py --kernel ~/rtos-c6/build/x86/iso/stage2.bin \
 *                           -o build/c6os-net.bin
 *   node tests/wasm_c6os_net.js
 *
 * 验收脚本（t_iso_alpine.c6 的 C6OS_ALPINE_NET 分支）会依次打印：
 *   net-iface-ok / net-ifaddr-ok / net-ping-loop-ok / net-ping-gw-ok /
 *   net-dns-ok / net-ping-host-ok / net-ping-ext-ok / net-done
 * 任何一步走不通都能从串口看是卡在哪一条。
 *
 * 没有 build/c6os-net.bin 时直接 SKIP（CI 不拉 ~/rtos-c6 的构建产物）。
 */
const fs = require('fs');
const net = require('net');
const { spawn } = require('child_process');

const SCRATCH = 0x0f800000, CAP = 65536;
const NET_RX = SCRATCH + 4 * 0x100000, NET_TX = NET_RX + CAP;
const STAGE = 0x10000000;
const FW = process.env.C6OS_NET_FW || 'build/c6os-net.bin';
const dec = new TextDecoder();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tick = () => new Promise(r => setImmediate(r));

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

(async () => {
  if (!fs.existsSync(FW)) {
    console.log('WASM C6OS NET SKIP：没有 ' + FW + '（先 make -C ~/rtos-c6 x86-alpine-net）');
    return;
  }
  if (!fs.existsSync('web/sim.wasm')) throw new Error('缺少 web/sim.wasm（先 ./build.sh wasm）');

  const px = process.env.C6_TEST_PROXY || '';
  const dn = process.env.C6_TEST_DNS || '';
  const direct = (process.env.C6_WSS_URL || '').trim();
  let proxy = null;
  let proxyErr = '';
  let wsUrl = direct;
  if (direct) {
    /* 直连公网 wss 网关（TLS + nginx + sim --serve），和 GitHub Pages 上
     * 浏览器走的是同一条链路；不再起本地 ws_slip_proxy。 */
    if (px || dn) console.log('[c6os-net] 直连模式下忽略 C6_TEST_PROXY/DNS');
    console.log('[c6os-net] 直连网关 %s', direct);
  } else {
    const PORT = await freePort();
    proxy = spawn('node', ['tools/ws_slip_proxy.js', '--port', String(PORT)],
                  { stdio: ['ignore', 'ignore', 'pipe'] });
    proxy.stderr.on('data', d => { proxyErr += d.toString(); });
    for (let i = 0; i < 100 && !proxyErr.includes('listening'); i++) await sleep(100);
    if (!proxyErr.includes('listening')) throw new Error('代理没起来: ' + proxyErr);
    const qs = new URLSearchParams();
    if (px) qs.set('proxy', px);
    if (dn) qs.set('dns', dn);
    wsUrl = 'ws://127.0.0.1:' + PORT + (qs.toString() ? '?' + qs.toString() : '');
    if (px) console.log('[c6os-net] 上游代理 %s%s', px, dn ? '，DNS ' + dn : '');
  }

  const w = (await WebAssembly.instantiate(
    await WebAssembly.compile(fs.readFileSync('web/sim.wasm')), {})).exports;
  if (w.__wasm_call_ctors) w.__wasm_call_ctors();
  if (w.sim_set_rtc) w.sim_set_rtc(Math.floor(Date.now() / 1000));
  const fw = fs.readFileSync(FW);
  const need = STAGE + fw.length;
  if (need > w.memory.buffer.byteLength)
    w.memory.grow(Math.ceil((need - w.memory.buffer.byteLength) / 65536));
  new Uint8Array(w.memory.buffer, STAGE, fw.length).set(fw);

  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('WebSocket 握手超时: ' + wsUrl)), 15000);
    ws.onopen = () => { clearTimeout(t); res(); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('WebSocket 连接失败: ' + wsUrl)); };
  });
  let rx = 0, tx = 0;
  ws.onmessage = (ev) => {
    const b = new Uint8Array(ev.data);
    new Uint8Array(w.memory.buffer, NET_RX, b.length).set(b);
    w.sim_net_rx(NET_RX, b.length);
    rx += b.length;
  };
  const pump = setInterval(() => {
    const n = w.sim_net_tx(NET_TX, CAP);
    if (n > 0 && ws.readyState === 1) {
      ws.send(new Uint8Array(w.memory.buffer, NET_TX, n).slice());
      tx += n;
    }
  }, 2);

  let text = '';
  function drain() {
    const n = w.sim_serial_out(SCRATCH, CAP);
    if (n > 0) text += dec.decode(new Uint8Array(w.memory.buffer, SCRATCH, n));
  }
  async function runFor(ms, stop) {
    const t = Date.now();
    while (Date.now() - t < ms) {
      if (w.sim_set_host_ms) w.sim_set_host_ms(Date.now() >>> 0);
      w.sim_run(200000);
      drain();
      if (stop && stop()) return true;
      await tick();
    }
    return stop ? stop() : false;
  }

  const marks = [
    'net-iface-ok', 'net-ifaddr-ok', 'net-ping-loop-ok', 'net-ping-gw-ok',
    'net-dns-ok', 'net-ping-host-ok', 'net-ping-ext-ok', 'net-done',
  ];
  let failed = false;
  try {
    if (w.sim_init(STAGE, fw.length) !== 0) throw new Error('sim_init 失败');
    const done = () => marks.filter(m => text.includes(m)).length;
    if (!await runFor(180000, () => failed = /FAIL: alpine|HALT/.test(text) || text.includes('net-done'))) {
      throw new Error('c6os 网络验收没跑完（已过 ' + done() + '/' + marks.length +
                      ' 项，网关 rx/tx=' + rx + '/' + tx + '）');
    }
    console.log('[c6os-net] insns=%d 网关 rx/tx=%d/%d', Number(w.sim_stat_insns()), rx, tx);
    for (const m of marks) {
      if (!text.includes(m)) throw new Error('缺少标记 ' + m);
    }
    if (tx <= 0) throw new Error('wasm 没有向网关发出 SLIP 帧（e1000 TX 没接通）');
    if (rx <= 0) throw new Error('网关没有回包（e1000 RX 没接通）');
    if (!direct && px && !proxyErr.includes('--proxy=' + px))
      throw new Error('netshim 没拿到 --proxy');
    if (!direct && dn && !proxyErr.includes('--dns=' + dn))
      throw new Error('netshim 没拿到 --dns');
    console.log('WASM C6OS E1000 NET OK（网关 rx/tx=%d/%d 字节）', rx, tx);
  } catch (e) {
    failed = true;
    const tail = text.split('\n').filter(Boolean).slice(-12).join('\n');
    console.error('WASM C6OS E1000 NET FAILED:', e.message);
    if (tail) console.error('--- 串口尾部 ---\n' + tail);
    process.exitCode = 1;
  } finally {
    clearInterval(pump);
    try { ws.close(); } catch (e) {}
    if (proxy) proxy.kill();
  }
})().catch(e => { console.error('WASM C6OS E1000 NET FAILED:', e.message); process.exit(1); });
