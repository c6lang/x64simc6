#!/bin/sh
# tools/wss_gateway/deploy.sh —— 把 build/sim 部署成深圳服务器上的 wss 网关。
#
#   ./tools/wss_gateway/deploy.sh              # 默认 sz.ersunfu.cn / wss.ersunfu.cn
#   SZ_HOST=sz.ersunfu.cn GW_DOMAIN=wss.ersunfu.cn ./tools/wss_gateway/deploy.sh
#
# 做四件事（可重复执行）：
#   1) 本机 ./build.sh native，把 build/sim 传到 /opt/c6sim/bin/sim；
#   2) 建 c6sim 系统用户和 /opt/c6sim/{bin,web,fw}，把 c6os*.bin 传到 fw/；
#   3) 安装 systemd 模板并启动 8801..8808 八个实例（每个一次一个 WS）；
#   4) 安装 nginx 配置（TLS 终止 + /ws 反代 + /fw 固件），reload。
#
# 依赖：本机能 ssh/scp 到 SZ_HOST（BatchMode，免密），远端有 sudo、nginx、
# systemd；证书 /etc/nginx/certs/ersunfu.cn/ 已存在（*.ersunfu.cn 通配符）。
set -e

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT"

SZ_HOST=${SZ_HOST:-sz.ersunfu.cn}
GW_DOMAIN=${GW_DOMAIN:-wss.ersunfu.cn}
PREFIX=${PREFIX:-/opt/c6sim}
START_PORT=${START_PORT:-8801}
INSTANCES=${INSTANCES:-8}
SSH=${SSH:-ssh -o BatchMode=yes -o ConnectTimeout=15}
SCP=${SCP:-scp -q}
CERT_DIR=${CERT_DIR:-/etc/nginx/certs/ersunfu.cn}

say() { printf '\033[1;36m[deploy]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[deploy]\033[0m %s\n' "$*" >&2; exit 1; }

if [ "$INSTANCES" != "8" ]; then
    die "nginx.conf 里固定了 8 个 upstream；要改实例数请同时改 tools/wss_gateway/nginx.conf"
fi

if [ ! -x build/sim ] || [ "${FORCE_BUILD:-0}" = "1" ]; then
    say "构建 native sim"
    ./build.sh native
fi
[ -x build/sim ] || die "没有 build/sim"

say "准备远端目录 / 用户"
$SSH "$SZ_HOST" "
set -e
sudo mkdir -p '$PREFIX/bin' '$PREFIX/web' '$PREFIX/fw'
if ! id c6sim >/dev/null 2>&1; then
    sudo useradd -r -s /sbin/nologin -d '$PREFIX' c6sim
fi
sudo chown -R c6sim:c6sim '$PREFIX'
sudo chmod 755 '$PREFIX' '$PREFIX/bin' '$PREFIX/web' '$PREFIX/fw'
"

say "上传 build/sim"
$SCP build/sim "$SZ_HOST:/tmp/c6sim-sim.$$"
$SSH "$SZ_HOST" "sudo install -o root -g root -m 755 /tmp/c6sim-sim.$$ '$PREFIX/bin/sim' && rm -f /tmp/c6sim-sim.$$"

for f in c6os.bin c6os-sh.bin; do
    if [ -f "build/$f" ]; then
        say "上传 build/$f（$(du -h "build/$f" | cut -f1)）"
        $SCP "build/$f" "$SZ_HOST:/tmp/c6sim-$f.$$"
        $SSH "$SZ_HOST" "sudo install -o c6sim -g c6sim -m 644 /tmp/c6sim-$f.$$ '$PREFIX/fw/$f' && rm -f /tmp/c6sim-$f.$$"
    else
        say "警告：没有 build/$f，跳过（Pages 上该固件会缺）"
    fi
done

say "写最小 web 目录与 systemd 模板"
$SSH "$SZ_HOST" "cat > /tmp/c6sim-index.html.$$ <<'EOF'
<!doctype html><meta charset=utf-8><title>c6sim wss gateway</title>
<h1>c6sim wss gateway</h1><p>WebSocket: <code>/ws</code></p>
EOF
sudo install -o c6sim -g c6sim -m 644 /tmp/c6sim-index.html.$$ '$PREFIX/web/index.html'
rm -f /tmp/c6sim-index.html.$$"

$SCP tools/wss_gateway/c6sim-gateway@.service "$SZ_HOST:/tmp/c6sim-gateway@.service.$$"
$SSH "$SZ_HOST" "sudo install -o root -g root -m 644 /tmp/c6sim-gateway@.service.$$ /etc/systemd/system/c6sim-gateway@.service && rm -f /tmp/c6sim-gateway@.service.$$ && sudo systemctl daemon-reload"

say "启动 8 个 gateway 实例（端口 $START_PORT..$((START_PORT + INSTANCES - 1))）"
$SSH "$SZ_HOST" "
set -e
i=0
while [ \$i -lt $INSTANCES ]; do
    p=\$(( $START_PORT + i ))
    sudo systemctl enable --now c6sim-gateway@\$p >/dev/null
    sudo systemctl restart c6sim-gateway@\$p
    i=\$((i + 1))
done
sleep 1
for p in \$(seq $START_PORT $((START_PORT + INSTANCES - 1))); do
    sudo systemctl is-active --quiet c6sim-gateway@\$p || {
        echo \"instance \$p 没起来\" >&2
        sudo journalctl -u c6sim-gateway@\$p -n 20 --no-pager >&2
        exit 1
    }
done
"

say "安装 nginx 配置（$GW_DOMAIN）"
sed "s/wss\.ersunfu\.cn/$GW_DOMAIN/g; s#/etc/nginx/certs/ersunfu\.cn#$CERT_DIR#g" \
    tools/wss_gateway/nginx.conf > /tmp/c6sim-nginx.conf.$$
$SCP /tmp/c6sim-nginx.conf.$$ "$SZ_HOST:/tmp/c6sim-nginx.conf.$$"
rm -f /tmp/c6sim-nginx.conf.$$
$SSH "$SZ_HOST" "
set -e
sudo install -o root -g root -m 644 /tmp/c6sim-nginx.conf.$$ /etc/nginx/conf.d/$GW_DOMAIN.conf
rm -f /tmp/c6sim-nginx.conf.$$
sudo nginx -t
sudo systemctl reload nginx
"

say "自检"
$SSH "$SZ_HOST" "
set -e
curl -fsS --max-time 10 --resolve '$GW_DOMAIN:443:127.0.0.1' 'https://$GW_DOMAIN/health'
curl -fsSI --max-time 30 --resolve '$GW_DOMAIN:443:127.0.0.1' 'https://$GW_DOMAIN/fw/c6os-sh.bin' | head -3
"

say "完成。浏览器页面默认网关：wss://$GW_DOMAIN/ws"
say "端到端验证：node tools/check_wss_gateway.js wss://$GW_DOMAIN/ws"
say "或者：C6_WSS_URL=wss://$GW_DOMAIN/ws node tests/wasm_c6os_net.js"
