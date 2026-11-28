# wss 网关（深圳服务器）

GitHub Pages 是 HTTPS，浏览器不能从页面里连 `ws://127.0.0.1:8787`
（混合内容）；这里用 nginx 终止 TLS，把
`wss://wss.ersunfu.cn/ws` 反代到本机的 `build/sim --serve` 进程池，
页面里的 Linux/c6os guest 就能走和本地完全一样的 SLIP/NAT 链路。

```
浏览器(HTTPS 页面) ── wss ──> nginx :443 (*.ersunfu.cn 证书)
                                └─ /ws ──> 127.0.0.1:8801..8808
                                             build/sim --serve（各 1 个 WS）
                                               └─ src/net.c6 NAT ──> 外网
```

## 文件

| 文件 | 用途 |
| --- | --- |
| `nginx.conf` | 站点/证书、Origin 白名单、`/ws` 反代、`/fw/` 固件、`/health` |
| `c6sim-gateway@.service` | systemd 模板，`@8801` 就是该端口的实例 |
| `deploy.sh` | 幂等部署：构建 native、传 sim/c6os 固件、装 systemd+nginx、自检 |
| `../check_wss_gateway.js` | 公网冒烟：TLS + WS + SLIP ICMP + 固件下载 |

## 部署

```sh
# 本机能免密 ssh/scp 到 sz.ersunfu.cn，远端有 sudo/nginx/systemd
./tools/wss_gateway/deploy.sh
```

默认行为：

- 本机 `./build.sh native`，把 `build/sim` 装到 `/opt/c6sim/bin/sim`；
- `build/c6os.bin`、`build/c6os-sh.bin` 装到 `/opt/c6sim/fw/`；
- 建 `c6sim` 系统用户，装并启动 `c6sim-gateway@8801..8808`；
- 写 `/etc/nginx/conf.d/wss.ersunfu.cn.conf`，`nginx -t` 后 reload；
- 自检 `https://wss.ersunfu.cn/health` 和 `/fw/c6os-sh.bin`。

可用环境变量覆盖：`SZ_HOST`、`GW_DOMAIN`、`PREFIX`、`START_PORT`、
`CERT_DIR`、`FORCE_BUILD=1`。实例数固定 8（nginx upstream 和
`START_PORT..+7` 必须一致）；要改就同时改 `nginx.conf`。

## 验证

```sh
node tools/check_wss_gateway.js wss://wss.ersunfu.cn/ws
# 7/7：/health、固件可下载、TLS+Upgrade、合成 SLIP ICMP 源/目的/id/seq

# 真正的 c6os wasm 直连公网网关（不起本地 ws_slip_proxy）
C6_WSS_URL=wss://wss.ersunfu.cn/ws node tests/wasm_c6os_net.js
```

页面覆盖网关地址：`https://c6lang.github.io/x64simc6/?gateway=wss://…/ws`；
`?gateway=off` 保留本地手填地址。同源 `--serve` 的自动探测优先级最高。

## 安全/限制

- 公开网关**没有账号鉴权**，只靠 `Origin` 白名单
  （`https://c6lang.github.io`、`localhost`、`127.0.0.1`、无 Origin 的
  CLI 测试）+ 每 IP 2 条连接限制；它不是匿名代理，但也不适合大规模公开。
- 8 个 `--serve` 实例 = 最多 8 个并发 WS；每个实例仍然一次只服务一个
  页面（NAT 状态只有一份），第 9 个会排队/失败。
- nginx 只绑 443/80，`sim --serve` 只绑 127.0.0.1；不要把 8801..8808
  暴露到公网。
- `/opt/c6sim/fw/` 的固件带 CORS 和 1 天缓存；更新固件后跑一次
  `deploy.sh`，Pages 下次部署会重新取。
- 服务器重启后 systemd 会自动拉起 8 个实例；nginx 配置在
  `/etc/nginx/conf.d/`，证书到期前照常续 `*.ersunfu.cn`。
