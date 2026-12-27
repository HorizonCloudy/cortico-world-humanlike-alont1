#!/usr/bin/env bash
# 只接受两个本地 tgz。在独立网络与临时 HOME 里依次跑默认链路和作用域复核。
set -euo pipefail
umask 077
ulimit -c 0
fail() { echo "$*" >&2; exit 2; }
[[ $# == 4 ]] || fail '用法：bash scripts/coopanion-smoke/run.sh <Coopanion 目录> <壳.tgz> <工坊.tgz> <新结果目录>'
[[ $(uname -sm) == 'Linux x86_64' ]] || fail '此脚本仅验证过 Linux x64'
for tool in node bwrap timeout sha256sum realpath tar; do
  command -v "$tool" >/dev/null || fail "缺少依赖 $tool"
done
root=$(dirname "$(realpath "$0")")
host=$(realpath -e -- "$1") || fail '找不到 Coopanion 目录'
remake=$(realpath -e -- "$2") || fail '找不到壳 tgz'
workshop=$(realpath -e -- "$3") || fail '找不到工坊 tgz'
out=$4
node=$(realpath -e "$(command -v node)")
xvfb=${XVFB_BIN:-$(command -v Xvfb || true)}
[[ -f "$xvfb" && -x "$xvfb" ]] || fail '找不到 Xvfb，可设置 XVFB_BIN'
[[ -x "$host/coopanion" && -f "$host/resources/app/core/builtin-packages.ts" ]] || fail '请传入含 coopanion 和 resources 的安装目录'
[[ -f "$remake" && -f "$workshop" ]] || fail '两个输入都必须是普通文件'
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || fail '请用 Node 24 运行验收脚本'
version=$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1])).version' "$host/resources/app/package.json")
[[ $version == 0.2.30 ]] || fail "需要 Coopanion 0.2.30，实际为 $version"

# 只挂载依赖。Node 可能装在个人目录里，不能把整个上级目录映射进去。
mounts=(--ro-bind /usr /usr --ro-bind "$node" /rt/bin/node --ro-bind "$xvfb" /rt/bin/Xvfb)
npm=$(dirname "$(dirname "$node")")/lib/node_modules/npm
if [[ -f "$npm/bin/npm-cli.js" ]]; then
  mounts+=(--ro-bind "$npm" /rt/lib/node_modules/npm --symlink ../lib/node_modules/npm/bin/npm-cli.js /rt/bin/npm)
fi
for f in /bin /sbin /lib /lib64; do
  if [[ -L "$f" ]]; then mounts+=(--symlink "$(readlink "$f")" "$f")
  elif [[ -d "$f" ]]; then mounts+=(--ro-bind "$f" "$f"); fi
done
for f in /etc/{fonts,nsswitch.conf,localtime,hosts,ld.so.cache,mime.types,os-release,protocols,services}; do
  if [[ -e "$f" ]]; then mounts+=(--ro-bind "$f" "$f"); fi
done

mkdir -m 700 -- "$out" || fail '请指定一个不存在的结果目录，父目录需已创建'
{
  node "$root/../deployment-facts.mjs" "$host"
  echo "Node=$(node -v)"
  echo "remake=$(sha256sum < "$remake" | cut -d' ' -f1)"
  echo "workshop=$(sha256sum < "$workshop" | cut -d' ' -f1)"
} | tee "$out/inputs.txt"

for mode in default scopes; do
  status=0
  timeout --kill-after=5s 600s bwrap --die-with-parent --new-session --unshare-all --cap-drop ALL --clearenv \
    "${mounts[@]}" --dev /dev --proc /proc --tmpfs /tmp --tmpfs /run --tmpfs /dev/shm --tmpfs /lab \
    --ro-bind "$host" /opt/Coopanion --ro-bind "$root" /smoke \
    --ro-bind "$remake" /remake.tgz --ro-bind "$workshop" /workshop.tgz \
    --setenv HOME /lab/home --setenv CORTICO_COMPANION_DATA /lab/profile \
    --setenv TMPDIR /tmp --setenv XDG_RUNTIME_DIR /tmp/runtime --setenv DISPLAY :94 \
    --setenv LANG C.UTF-8 --setenv TZ Asia/Shanghai --setenv PATH /rt/bin:/usr/bin:/bin \
    --setenv COOPANION_TELEMETRY_URL http://127.0.0.1:4481/telemetry \
    --setenv npm_config_update_notifier false --setenv npm_config_fetch_retries 0 \
    --chdir /lab /bin/bash -c '
      set -euo pipefail
      mkdir -m 700 home /tmp/runtime
      mkdir -m 1777 /tmp/.X11-unix
      for pkg in remake workshop; do
        mkdir "$pkg"
        tar -xzf "/$pkg.tgz" --no-same-owner --strip-components=1 -C "$pkg"
      done
      export LIBGL_ALWAYS_SOFTWARE=1
      Xvfb :94 -extension GLX -screen 0 1366x900x24 -nolisten tcp >/tmp/display.log 2>&1 &
      for i in {1..100}; do [[ ! -S /tmp/.X11-unix/X94 ]] || break; sleep 0.05; done
      [[ -S /tmp/.X11-unix/X94 ]] || { cat /tmp/display.log; exit 1; }
      exec node /smoke/smoke.mjs "$1"
    ' _ "$mode" > "$out/$mode.log" 2>&1 || status=$?
  echo "$mode exit=$status" | tee -a "$out/status.txt"
  tail -n 20 "$out/$mode.log" | tee "$out/$mode.tail20.txt"
  if (( status != 0 )); then exit "$status"; fi
done
