# x64simc6 v1.3

用 C6 语言实现的 x86-64 模拟器，可在 native 与浏览器 wasm 两种形态运行；浏览器端通过真实 `fetch()` + Cache Storage + IndexedDB 提供网络与“页面存储当文件系统”。

**当前状态（v1.3）**：原生 Alpine Linux 固件在 native、wasm（Node 驱动）和
headless Chromium 三条路径上都已引导到 `(none) login:`，自动输入 `root` 后
执行 `uname -m` 得到 `x86_64`；native 版还能通过 COM2 上的 **SLIP + 用户态
NAT** 真正访问外网（DNS / TCP / HTTP / HTTPS / ICMP，见下文「外网访问」）；
wasm 后端改用 `clang -O2` 后，浏览器里登录 Alpine 也从 18 分钟降到 **约 1
分钟**。发布说明见 [`docs/RELEASE.md`](docs/RELEASE.md)。

## 快速开始

```sh
./build.sh all        # native build/sim + web/sim.wasm
./build.sh test       # native payload、单元测试、wasm payload 冒烟
./build.sh jit        # JIT=1 构建 wasm，跑 POC 与直线块对拍
./tests/smoke.sh      # 上面的全部检查 + headless Chromium 端到端
```

native 默认走快速构建：`c6c --emit-ctu` 把每个 TU 降成 C，再交给系统
`cc -O2` 编（宿主 cc 有寄存器分配，整机引导到 `login:` 从 20 分钟降到 1 分钟）。
没有系统 cc 时自动退回 c6c 自举；也可以用 `C6_PURE=1 ./build.sh native`
强制自举路径。详细差异见 `docs/DESIGN.md` §84。

wasm 也走同一条思路：`c6c --emit-ctu -D C6_WASM=1` 出 C，`clang -O2` 编成
wasm32，`wasm-ld` 链上 c6 的 wasm 运行时（`libtcc1-wasm32.a`）。整机引导比
原来的 tcc-c6 出码快 15～22 倍，浏览器里登录 Alpine 从 18 分钟降到约 1 分钟。
没有 clang/wasm-ld 时自动退回 tcc-c6，也可以 `WASM_BACKEND=tcc ./build.sh wasm`
强制。见 `docs/DESIGN.md` §97。

另有一个实验性的 wasm JIT（`JIT=1` / `./build.sh jit`）：把热直线块现场
编译成动态 wasm 模块，与主模块共享线性内存；标志位不在生成代码里重算，
而是调用主模块导出的 `jit_flags_*`，保证与解释器逐位一致。它已经接入
wasm 的 `machine_run`（块缓存、热块阈值、SMC 页写代数、内核 text 窗口、
64 位/jcc、LEA/MOVZX）；900M 引导开/关的指令数和串口逐字节一致，但每条
块都有 wasm↔JS 切换；只编译 >=9 条的长块（MIN_N=9）后，900M 引导的
JIT 覆盖 25.3%，固定 1/17 对拍模式下约 1–3% 快于解释器，串口/指令数一致
链式（测试 harness）的分叉已修（内存块不进批），但仍慢于单块；默认
单块（DESIGN §100）。默认构建仍是 JIT=0，不链接。

运行手汇编 payload：

```sh
./build/sim --payload build/hello64.bin
```

浏览器端（必须 HTTP 服务，不能 `file://`）：

```sh
cd web && python3 -m http.server 8000
# 打开 http://localhost:8000/
```

页面里的串口是一个**真终端**（xterm.js）：光标闪烁、ANSI 颜色、5000 行
滚动历史、选择复制都和终端一致；点一下终端后键盘直接输入，Ctrl-C 原样送
guest。`tests/browser_tty_login.js` 会从页面点「加载固件」「启动」，在 xterm
里等到 `login:`、输入 `root` 和 `uname -m`，验证整条 UI + 键盘 + 串口链路。

「固件与网络」里还有**清空缓存并重载**：清掉 `c6sim-*` 的 Cache Storage
（缓存的 wasm/固件），保留页面存储里的文件；`sim.wasm` 按版本号 URL
（`sim.wasm?v=…`）取，换构建时 bump 版本即可避免用到旧缓存。

wasm 的空闲快进也按墙钟节流（页面每帧把宿主毫秒传给 `sim_set_host_ms`）；
否则 guest 钟在等待网络时会跑快，`ping bing.com` 的解析器超时提前到、
报 `bad address`，ping 的回复也会一阵一阵地出（DESIGN §102）。交互/wasm
模式还会按实测指令速率校准 TSC 分频，让 guest 时间≈墙钟——`top` 默认
5s 的刷新间隔不会被拉长成“看起来不刷新”。

要注意的两点（也是“点了没反应”的常见原因）：

- **先点一下终端再打字**（终端里出现光标），键盘才会进 guest；页面启动后
  会自动聚焦，但点过按钮/别处后焦点会丢。
- 点「启动」后，内核解压阶段大约 **20 秒没有串口输出**（第一条日志大约在
  3 亿条指令之后），状态栏会显示已执行的指令数，属正常现象。
- 必须用 HTTP 服务打开，`file://` 下 wasm/firmware 拉不下来（状态栏会提示）。

也可以托管到 GitHub Pages（`sim.wasm` / `firmware.bin` 是构建产物，不在 git
里，所以 Pages workflow 直接从 release 资产取）：仓库 Settings → Pages →
Source 选「GitHub Actions」，手动跑一次 `pages` workflow（之后每次 release
也会自动触发）。它会把**该 release 的** `sim.wasm`、`firmware.bin` 与
`web/` 组装成站点，打开 <https://c6lang.github.io/x64simc6/> 即可。固件
34 MB，首次加载后会存进 Cache Storage。

Pages 站点的 c6os 固件（`c6os.bin` / `c6os-sh.bin`，各约 21 MB）同样在
`_site` 里：workflow 优先用 release `firmware.tar.gz` 里带的，没有就从
<https://wss.ersunfu.cn/fw/> 取（见 `tools/wss_gateway/`）。所以下拉框里
的 c6os 选项在 Pages 上也能直接加载，不用先下载再选文件。

想在**终端**里跑 wasm 版（而不是浏览器）：`node tools/wasm_tty.js`（默认
`--wasm web/sim.wasm --fw build/firmware.bin`）。它和 native 一样切 raw、
Ctrl-C 送 guest、Ctrl-] 退出，并自己应答 ash 的 `ESC[6n` 光标查询。

### 浏览器里真上网（WebSocket SLIP 代理）

wasm 里没有宿主 socket；guest 的上网走“第二串口 + WebSocket 代理”，
宿主侧有两种跑法。

**推荐：单进程（页面 + WS 网关 + NAT 都在 build/sim 里，不需要 Node）**

```sh
./build.sh native
./build/sim --serve                  # 打开 http://127.0.0.1:8787/
```

`--serve` 把 `web/` 当静态站，并在同一端口接 `/ws`；页面通过
`/__c6sim` 探测到网关后会自动把「网络代理」地址填成同源 `ws://…/ws`，
点「连接」「加载固件」「启动」即可。`--rate=51200` 给每条 WS 连接
上下行各限 50 KiB/s（0/不写=不限，本机默认不限；深圳网关用这个值）。

注意 `--serve` 本身**不引导 guest**：guest 仍然是页面里的 wasm，串口输出
在页面终端（xterm），跑 `--serve` 的宿主终端只打印网关事件（WS 连接/断开）。
要看 native 的启动日志就直接 `./build/sim build/c6os.bin`（或
`build/firmware.bin`），不要带 `--serve`。

**GitHub Pages / 公网 HTTPS：wss 网关（深圳服务器）**

HTTPS 页面连 `ws://127.0.0.1:8787` 属于混合内容，Chrome 等浏览器会拦；
`web/app.js` 在 HTTPS 下默认把网关填成 `wss://wss.ersunfu.cn/ws`。这个
网关跑在深圳服务器上：nginx 用 `*.ersunfu.cn` 通配符证书终止 TLS，
把 `/ws` 反代到本机 8 个 `build/sim --serve` 实例（每个实例一次只服务
一个 WebSocket，`max_conns=1` + `least_conn` 分散并发）。页面里的 c6os
或 Linux guest 都走同一条 `sim_net_rx/tx ↔ WebSocket ↔ NAT` 链路。

- 部署/配置文件：`tools/wss_gateway/`（`nginx.conf`、systemd 模板、
  `deploy.sh`）；固件也在同一台机器的 `/fw/` 下。
- 页面覆盖：`?gateway=wss://自己的网关/ws` 换地址，`?gateway=off`
  保留手填的本地地址；同源 `--serve` 的自动探测优先级最高。
- 冒烟测试：`node tools/check_wss_gateway.js wss://wss.ersunfu.cn/ws`
  （TLS + Upgrade + SLIP ICMP + `/health` + 固件下载，7 项）。
- 限制：公开网关没有账号认证，只靠 Origin 白名单
  （`https://c6lang.github.io`、`localhost`）；每条 WebSocket 上下行
  各限 **50 KiB/s**，每个 IP 最多 **2 条**（所以单 IP 峰值约
  100 KiB/s），进程池默认 8 个并发。超限的握手会被 nginx 拒绝。
  要私用就把 `nginx.conf` 的 origin 改成自己的域名，或只在本机
  `--serve`。

**或者：页面用别的静态服务器，网关单独跑**

```sh
cd web && python3 -m http.server 8000 --bind 127.0.0.1
node tools/ws_slip_proxy.js          # 默认 ws://127.0.0.1:8787
```

页面「网络代理」填 `ws://127.0.0.1:8787`，点「连接」，再「加载固件」「启动」。
guest 里照常 `ping 10.0.2.2`、`wget http://example.com/`，地址仍是
10.0.2.15 / 10.0.2.2 / 10.0.2.3。链路是：

```
wasm guest ttyS1(SLIP) <-> sim_net_rx/tx <-> WebSocket（本地 ws:// 或公网 wss://）
  <-> build/sim --serve 里的 NAT（或 tools/ws_slip_proxy.js <-> build/sim --netshim）
  <-> 宿主 socket / 上游代理
```

c6os 的 e1000 也复用这条链路：`src/e1000.c6` 把 IP 帧编成 COM2 SLIP，
所以 Pages 上 c6os 的 ifconfig/ping/DNS 和 Linux guest 一样能过 wss 网关
（DESIGN §111/§112）。

浏览器不能直接连 hiddify 的 mixed 端口：页面只有 fetch/WebSocket，没有裸
TCP，SOCKS5/HTTP CONNECT 是隧道协议，WS 的 Upgrade 握手它也不认；SLIP↔
宿主 socket 的转接必须在宿主进程里。`--serve` 只是把这一层并进模拟器，
少一个 Node 依赖，转接逻辑本身仍在宿主。

`--netshim` 不跑 guest，只把 stdin/stdout 上的 SLIP 帧接到 `src/net.c6` 里
**和 native 完全相同的用户态 NAT**（DNS/TCP/UDP/ICMP），所以 wasm 和 native
的上网行为一致。`node tests/wasm_net_proxy.js` 会把这条链路完整跑一遍
（登录 + ping + wget http）。HTTPS 走同一条 TCP 中继，但 wasm guest 目前
实测会被 CDN 边缘关闭连接（native 的 HTTPS 正常），见 DESIGN §101 的已知问题。

**上游代理（可选）**：NAT 可以先把代理连上再中继，页面「上游代理」「DNS」
两栏对应 `--proxy=` / `--dns=`（native 直接
`build/sim --proxy=… --dns=… build/firmware.bin`）：

| 写法 | 行为 |
| --- | --- |
| `http://127.0.0.1:2334` | HTTP `CONNECT`，可带 `user:pass@`（Basic 认证）|
| `socks5://127.0.0.1:1080` | SOCKS5，含用户名密码认证 |
| `socks4://127.0.0.1:1080` | SOCKS4 |
| `127.0.0.1:2334` | 不带协议：首次连接自动识别（先发 SOCKS5 问候看首字节）|

`--dns=127.0.0.1:6450` 把 guest 的 DNS 指到指定解析器：`resolv.conf` 写不出
端口，而 hiddify 这类工具的本地 DNS 不在 53。UDP/ICMP 仍直连，只有 TCP 走
代理。`node tests/netshim_proxy.js` 用合成 SLIP 包在几秒内把这些行为
（含认证/失败/自动识别）覆盖一遍，不需要真的引导 Linux。

注意：`--netshim` 把宿主的网络能力开放给 guest（默认只绑 127.0.0.1，
不要暴露到公网）；GitHub Pages 是 HTTPS，浏览器对 `ws://127.0.0.1` 的
混合内容策略各版本不同，本地 `http://localhost` 页面最稳。Pages 上的
`sim.wasm` 来自 release 资产，需要 v1.4+ 的构建才带 `sim_net_rx/tx`。

构建 Alpine 固件（需要联网；Alpine 3.20 CDN）：

```sh
./build.sh fw --kernel build/alpine/boot/vmlinuz-lts \
  --initrd build/alpine/minirootfs.tar.gz --out build/firmware.bin
./build/sim build/firmware.bin
```

### c6os + Alpine（C6FW v2）

如果 `~/rtos-c6` 已经 `make x86-alpine`，也可以把 c6os 的 x86-64 内核和
Alpine initramfs 打成 v2 固件：

```sh
./build.sh c6os          # 默认取 ~/rtos-c6/build/x86/{iso/stage2.bin,alpine/full.cpio,alpine/data.img}
./build/sim build/c6os.bin
```

页面「固件」下拉里现在有三项：

| 选项 | 行为 |
| --- | --- |
| `firmware.bin` | Linux 6.6（默认）|
| `c6os.bin` | c6os + Alpine，开机跑 busybox 全量自检，`bx-sweep-done` 后停机 |
| `c6os-sh.bin` | c6os + Alpine，**交互 shell**，提示符 `/ #`，可以敲命令 |

也可以选本地 `.bin`（任何 C6FW v1/v2），文件只读进 wasm 线性内存，不上传。
`c6os.bin` 是自检镜像，自检结束会 `[lx] 所有进程都已退出` 停机，所以敲键
没人读；要输入就用 `c6os-sh.bin`。两个镜像的差别只是编译内核时的
`-DC6OS_ALPINE_BUSYBOX` / `-DC6OS_ALPINE_INTERACTIVE`：

```sh
make -C ~/rtos-c6 x86-alpine-busybox                    # 自检版
make -C ~/rtos-c6 x86-alpine ALPINE_INTERACTIVE=1       # 交互版
python3 tools/mkc6os.py --kernel ~/rtos-c6/build/x86/iso/stage2.bin -o build/c6os-sh.bin
```

> 注意：当前 `~/rtos-c6` main 的 stage2 在 sim 里还有一处启动回归（起来后
> 静默）。本仓库的 `build/c6os.bin` / `build/c6os-sh.bin` 是用能跑的
> 11/27 源码状态（`6c92e8e`）+ console 的 CRLF 修复编的；等 main 修好再
> 按上面的命令重编。

c6os 的 `/data` 是一块模拟的 ATA PIO 盘（8MiB FAT16，随固件打包），写操作
落在客户机 RAM 里，刷新页面即丢。

**c6os 的网络（e1000）**：sim 在 C6FW v2 引导时把一块 Intel 82540EM
（`8086:100E`，BAR0 = `0xfe000000`）挂到 PCI bus0/dev1/fn0，实现
CTRL/STATUS/EECD/RAR、RX/TX 描述符环和 ARP 应答（DESIGN §111）。c6os 的
`port/x86_64/e1000.c` 是纯轮询驱动，正好对得上。网络后端分两条：

- native：e1000 的 IP 帧直接交给 `src/net.c6` 的用户态 NAT（TCP 中继 /
  UDP / ICMP / DNS），NAT 回包注入 RX 环；
- wasm：没有 socket，IP 帧按 RFC 1055 编成 SLIP 写进 COM2 的输出环，
  由 `sim_net_tx` → WebSocket → 宿主 `--netshim` 的 NAT；回包由
  `sim_net_rx` → `serial2_feed` → e1000 解帧后进 RX 环。c6os 和 Linux
  guest 因此共用页面上同一个「网络代理」连接。

验收可以用 c6os 的 net 镜像（`ifconfig` / 环回 / 网关 / DNS / 外网 ping）：

```sh
make -C ~/rtos-c6 x86-alpine-net
python3 tools/mkc6os.py --kernel ~/rtos-c6/build/x86/iso/stage2.bin -o build/c6os-net.bin
./build/sim build/c6os-net.bin        # 应看到 net-ping-gw-ok / net-dns-ok / net-ping-ext-ok
node tests/wasm_c6os_net.js           # wasm + WebSocket 代理全链路
```

`tests/wasm_c6os_net.js` 会拉起 `tools/ws_slip_proxy.js`，检查
`net-iface-ok`…`net-ping-ext-ok` 全部标记，并确认代理侧 rx/tx 字节数非零；
没有 `build/c6os-net.bin` 时自动 SKIP。

在真实终端里跑时模拟器会把终端切到 raw：输入不会显示两遍，`Ctrl-C` 原样
送给 guest，**`Ctrl-]` 退出**。约 1 分钟出现 `(none) login:`，输入 `root`
回车进 shell（启动日志里不再有 `PCI: Fatal` / `can't run '/sbin/openrc'`
这两类报错，见 DESIGN §103）；`/root` 是空的（`ls` 自然没有输出），可以试 `ls /`、
`cat /etc/os-release`、`uname -a`、`df -h`、`top -b -n1`（v1.1 补上了 SSE 浮点，
x87 FPU 也整套实现了：`awk 'BEGIN{print 22/7, sqrt(2)}'`、`printf "%.17g"`
这类十进制转换与真机逐位一致，`top` 的 `Load average` 等 `%f` 输出正常）。
交互下 `top`（不带 `-n`）会自动刷新，`q` 退出；提示符和长命令行的
行编辑都正常（模拟器自己模拟了一个最小终端，代真实终端回答 ash 的
`ESC[6n` 光标查询，见 `docs/DESIGN.md` §91）。
遇到不认识的指令可以用 `--udtrace` 打印 RIP 和指令字节。

## 外网访问（SLIP + 用户态 NAT）

native 版可以让 guest 真正上外网：模拟器在 **COM2（0x2f8 / IRQ3，/dev/ttyS1）**
上再挂一个 16550A，guest 用内核自带的 `slip` 模块 + `slattach` 跑 SLIP
（RFC 1055），宿主侧 `src/net.c6` 实现一个最小用户态 NAT。**不需要 tap、
不需要 root、不依赖 libslirp。**

![登录后用 ping 和 wget 访问外网](docs/img/net-demo.gif)

*登录后依次执行 `ifconfig sl0`、`ping -c3 qq.com`、`wget -O /dev/null
https://qq.com/`（HTTPS 证书校验通过）；GIF 由 `tools/make_demo_gif.py` 录制。*

地址约定与 QEMU user networking 一致（方便记）：

| | 地址 |
| --- | --- |
| guest | `10.0.2.15` |
| 网关 / peer | `10.0.2.2`（本地回 ping） |
| DNS | `10.0.2.3`（宿主 `/etc/resolv.conf` 的第一个服务器，兜底 1.1.1.1） |

`10.0.2.2` 在宿主侧映射到 **127.0.0.1**（QEMU user net 的约定）：可以在宿主上
跑一个 HTTP 代理（例如 tinyproxy/squid 监听 3128），guest 里
`export http_proxy=http://10.0.2.2:3128` 后 `wget http://example.com/` 就走
代理（实测通过）。busybox wget 对 https 是向代理发 `GET https://…` 而不是
`CONNECT`，需要代理支持这种 TLS 终结请求；原生直连的 HTTPS 不受影响。
UDP/ICMP 不走 HTTP 代理，DNS 仍由宿主解析。

构建带网络的固件（需要 linux-lts 的模块树，默认在 `build/alpine/lib`，
也可以 `--modules` 指到 `lib` / `lib/modules` / `lib/modules/<kver>`）：

```sh
./build.sh fw --kernel build/alpine/boot/vmlinuz-lts \
  --initrd build/alpine/minirootfs.tar.gz \
  --cmdline "console=ttyS0,115200 earlycon=uart8250,io,0x3f8,115200 loglevel=7 tsc=unstable panic=-1 acpi=off noapic nolapic pci=conf1" \
  --out build/firmware.bin
# 没有模块树时自动退回“无网络”固件；等价的显式写法：
python3 tools/mkfw.py --modules build/alpine/lib ...
```

（`--cmdline` 带 `earlycon` 让内核在正式 8250 console 注册前就开始往 ttyS0 打印，`loglevel=7` 不抑制 info 级日志；`pci=conf1` 显式走 type-1 配置访问，启动日志里不再有 `PCI: Fatal`（DESIGN §103）；`tsc=unstable` 是有意的：模拟的 TSC 真的按 2.4GHz 跑（CPUID 0x16），`/proc/cpuinfo` 显示 2400.000、BogoMIPS 4801，但时钟源走 refined-jiffies/PIT，避开 tsc-early watchdog 的 101ms epoch 误判（DESIGN §104）。不带它时 mkfw 也默认用这一组参数。）

mkfw 会把 `slip.ko` / `slhc.ko` 解压进 initrd，并在 `/init` 里自动执行：
`insmod` 两个模块 → `slattach -p slip -s 115200 /dev/ttyS1` →
`ifconfig sl0 10.0.2.15 pointopoint 10.0.2.2 mtu 1500 up` → 默认路由 →
`nameserver 10.0.2.3`。所以引导到 login 时 `sl0` 已经可用，guest 里直接：

```sh
ifconfig sl0
ping -c1 10.0.2.2          # 本地网关，3ms 左右
ping -c1 10.0.2.3          # DNS，本地回
wget -O /dev/null http://example.com/   # DNS + TCP/HTTP 真外网
wget -O /dev/null https://example.com/  # HTTPS：证书校验依赖 RTC 对时
```

如果 `ifconfig sl0` 报 `Device not found`，说明**固件没带 SLIP 模块**，
不是启动参数的问题。在 guest 里依次确认：

```sh
cat /init                                   # 应该有 insmod/slattach/ifconfig sl0 段
ls /lib/modules/$(uname -r)/kernel/drivers/net/slip/   # slip.ko slhc.ko
ls -l /dev/ttyS1                            # COM2 设备节点
dmesg | grep -iE 'slip|slhc'                # insmod 失败会打印 invalid module format
```

最常见的原因是固件是用旧命令（没有 `--modules`/`build/alpine/lib`）打的：
`mkfw` 会打印「未指定 --modules，guest 将没有外网」。重新按上面命令生成
`build/firmware.bin` 即可（成功时会打印「注入 SLIP 模块：build/alpine/lib」）。
浏览器/wasm 版没有真实 socket，永远没有 `sl0`。

guest 的时钟由模拟的 CMOS RTC（0x70/0x71，mc146818 布局）从宿主 UTC 时间
初始化，所以 `date -u` 与宿主一致、HTTPS 证书校验能过（DESIGN §96）；guest
里 `date -s` 只改内核时钟，不会回写 RTC。

宿主侧的行为：IP 层自己封/解（含校验和、>1480 的分片），TCP 每条连接用一个
非阻塞宿主 socket 中继（最大 16 条），UDP 逐流转发（16 条，DNS 自动改写目标到
宿主 DNS 并把回包源地址改回 10.0.2.3），ICMP echo 走宿主 **ping socket**
（`SOCK_DGRAM/IPPROTO_ICMP`，`ping_group_range` 允许非 root 时可用）。TCP/UDP/
ICMP 的缓冲都在 `net_tick()` 里推进，`dev_tick()` 负责把 COM2 的 RX/THRE 电平
中断投给 PIC。实现细节和踩过的坑见 `docs/DESIGN.md` §93–§95。

限制：只支持 IPv4（SLIP 上没配 IPv6），没有 DHCP（地址是 initrd 里写死的），
不做 TCP 窗口缩放/拥塞控制（窗口固定、MSS 1460），UDP 是逐流的、不是严格
无状态 NAT；宿主必须能访问 DNS 返回的地址（例如某些环境给 example.com 解析到
不可达的内网段时，guest 里也会连不上）。

调试：`--nettrace` 打印前 800 条 SLIP/IP/TCP/UDP/ICMP 收发摘要（不改变行为）；
`--rspcheck` 在 RSP 掉进模块区/非法栈时打印最近 64 条 RIP/RSP 并停机，
`--udtrace` 打印未实现指令。三个开关都只在显式打开时才工作。

## 验证

```sh
./build.sh test                                   # 5 项：payload/单元/CPL3/C6SIM64/wasm 冒烟
./build.sh jit                                    # wasm JIT POC + 12 条直线块对拍
SIM=build/sim python3 tools/difftest/difftest.py  # 1236 条指令级差分用例
node tests/browser_e2e.js                         # 上述 + 本地 .bin 选择；有 build/c6os.bin 时还测 c6os 引导
node tests/browser_alpine.js                      # 浏览器里跑到 login 并自动登录
node tests/wasm_login.js                          # wasm 里跑到 login 并自动登录
```

## 发布

发布说明从提交文本自动生成，产物由同一套脚本打包（本地和 CI 共用）：

```sh
git tag -a vX.Y -m "vX.Y: …"
python3 tools/release.py --tag vX.Y                 # 先跑 ./build.sh test，再出三件产物
python3 tools/release.py --tag vX.Y --notes-only    # 只预览自动生成的说明
```

产物在 `build/release/vX.Y/`：`RELEASE_NOTES.md`（Release 正文：`docs/RELEASE.md`
的概述 + `<上一个 tag>..<tag>` 的提交按 feat/fix/perf/docs/... 分组）、
`x64simc6-X.Y-{src,dist,firmware}.tar.gz`、`SHA256SUMS`。固件需要 `build/alpine`，
新机器先跑 `python3 tools/fetch_alpine.py`。

推 tag 后 `.github/workflows/release.yml` 在带 C6 工具链的自托管 runner 上跑同一
脚本并创建 GitHub Release；仓库内 skill `.claude/skills/release/SKILL.md` 记录了
完整发版流程、验收闸门和回滚办法。演示 GIF 可重新录制：

```sh
python3 tools/make_demo_gif.py --out docs/img/net-demo.gif
```

## 已知限制

- 到 `login:` 约需 9 亿～12 亿条 guest 指令：native（`cc -O2`）约 1 分钟，
  `C6_PURE=1` 自举约 17 分钟；wasm（`clang -O2`）约 1 分钟，tcc-c6 回退约
  18 分钟。
- wasm 路径禁用 `interface` / `err` / `f-string` 与自定义 import；64 位一律用
  `unsigned long long`（详见 `docs/DESIGN.md` §13）。
- SSE 浮点覆盖 `add/sub/mul/div/sqrt`、`min/max`、`cmp*`、shuffle/unpack、
  `movmsk`、整/浮转换（含打包 `cvtdq2ps/cvtps2dq/cvttps2dq`）、`cvtss2sd`
  一族与 `rcp/rsqrt`：MXCSR、FXSAVE、`sqrt` 的末位和 `0x2d` 的舍入模式不
  建模，够 `printf`/`top` 用。`rcpps/rsqrtps` 给精确值，不是硬件的 12 位近似
  （SDM 只要求误差 ≤ 1.5·2⁻¹²，精确值满足）。
- x87 的精度取决于构建路径：默认构建（`--emit-ctu` + 宿主 `cc`）的
  `fpu_real` 是宿主的 `long double`（真 80 位、64 位尾数），`C6_PURE=1`
  自举和 wasm 路径的 `long double` 只是 `double`，x87 最后 1～2 位有效数字
  可能与真机不同（十进制解析/格式化的末位会差；`docs/DESIGN.md` §89）。
- 浏览器 virtio-net / c6blk 是 MMIO 寄存器桩；真正的网络与文件系统走
  `hostfs` 桥（`fetch()` / Cache Storage / IndexedDB），已由 `browser_e2e` 验证。
- c6os 固件要求内核整体落在 `0x11000..0xA0000`；`/data` 固定 8MiB FAT16，
  写不持久化。c6os 的 e1000 已模拟（native 接 NAT、wasm 接 COM2 SLIP/WS，
  见 DESIGN §111），`x86-alpine-net` 镜像的 ifconfig/ping/DNS 都能过；但
  当前 `~/rtos-c6` main 的 busybox 全量 sweep 仍有一处与本模拟器无关的
  `#PF` 回归（停在 `cp-content` 之后），全量 300 多个 applet 跑完还要几分钟。

## 性能

native 有两条构建路径，源码完全相同：

- **默认快速路径**（`./build.sh native`）：c6c 只做前端（`--emit-ctu`），
  代码生成交给系统 `cc -O2`。c6c 不做内联、不做寄存器分配，每个局部变量都落
  栈槽；宿主 cc 接手后解释器主循环的指令数降一个数量级。
- **自举路径**（`C6_PURE=1 ./build.sh native`）：c6c 直接出码，用来验证
  C6 源码本身的可移植性与正确性。

宿主指令数（`taskset` 固定核 + `perf stat -e instructions:u`，与负载无关）：

| 负载 | v1.0.2（c6c） | v1.1 自举（c6c） | v1.1 默认（cc -O2） |
| --- | --- | --- | --- |
| 20M 条整机引导（含启动） | 121.9G | 72.4G（1.68×） | 6.41G（19.0×） |
| 100M 条整机引导（稳态） | 640.9G | 444.8G（1.44×） | 36.6G（17.5×） |

20M 那行的自举比例比稳态高，是因为 v1.1 把每次启动都要付的
「逐字节清 128MiB RAM + 逐字节搬 34MiB 固件」（约 12G 条宿主指令）去掉了；
进程启动从 6.4G 条降到 390 万条。

到 `login:`（900M 条 guest 指令，串口 309 字节、irq4=181）的墙钟，
同一台机器上顺序实测：

| v1.0.2 | v1.1 自举 | v1.1 默认 |
| --- | --- | --- |
| 20.1 分钟 | 16.6 分钟 | **46–68 秒**（中位约 57 秒） |

（这台机器多人共享，墙钟随负载波动；指令数和串口输出不受影响。
三种构建的 900M 串口输出逐字节一致，默认构建 300.8G 条宿主指令。）

wasm 也从 tcc-c6 换成了同一套「ctu + `clang -O2` + `wasm-ld`」：20M 条整机引导
**15.85s → 1.04s（15.2×）**，5M 条 6.55s → 0.29s（22.6×），产物 1.6 MiB →
116 KiB；headless Chromium 里登录 Alpine 并执行 `uname -m` 从 **1062s 降到
62s**（Node 里 59s），寄存器/RAM 在 50M 条处与 native MATCH。

2026-11 的宿主内联改动（DESIGN §98a）：200M 条整机引导的宿主指令
**74.6G → 70.7G（-5.3%）**，best-of-3 墙钟 10.8s → 9.6–9.7s，串口输出
逐字节一致。计数摊销与惰性取指窗口两个反例（宿主指令更少/更多、墙钟
都没赢）记在 §98b；实验性的 wasm JIT 见 §98d。

随后的 P1 快通道扩展（DESIGN §99）：补 MOV 立即数、ALU reg,reg、TEST 和
Jcc rel32，200M 条宿主指令再降到 **66.4G（-6.1%）**，配对墙钟 9.60s →
9.33s；difftest 1252/1252、wasm_cmp 50M MATCH、boot_login 全过。
细节见 `docs/DESIGN.md` §97。

> **启动/对拍注意**：固件默认 cmdline 是 `console=ttyS0,115200 earlycon=... loglevel=7 ... acpi=off pci=conf1`；
> `machine_boot` 会在 guest cmdline 里剥掉 `noapic/nolapic` 并追加 `tsc=unstable`
> （否则 clocksource watchdog 停掉时间基，900M 条也到不了 login）。对拍时两端要用
> `--rtc=SECS` / `sim_set_rtc(SECS)` 固定 RTC，否则开机路径读 RTC 会随机分叉（DESIGN §104）。
