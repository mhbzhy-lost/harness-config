#!/usr/bin/env bash
# 家中 Native Ubuntu（5090D，原生 Ubuntu）通道。与 wsl.sh（Windows 内的 WSL2）并列、互不替代：
# 没有 WSL2 的 idle 自动关机，因而不提供 wake、也不做唤醒重试；主机指纹与中继端口和 WSL 分开维护。
# 选路顺序固定：① LAN 直连 → ② Tailscale 直连（默认对端 ubuntu-5090d）→ ③ 杭州中继兜底（relay.sh linux）。
# 入口：--check|status|sh ['<命令>'|-]|exec <本地脚本>|get <远程> <本地>|put <本地> <远程>
# 强制选路：LINUX_FORCE_TS=1 / LINUX_FORCE_RELAY=1（对应 connect.sh linux-ts / linux-relay）。
# 配置：优先 config/linux.env，缺失时整份回退 config/wsl.env；变量级同样 LINUX_* 优先、回退 WSL_*。
# 依赖：本机默认 SSH 身份（或 LINUX_IDENTITY / WSL_IDENTITY）；agent 沙箱禁止触碰 ~/.ssh。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${HOME_CONNECT_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
LAN="$SCRIPT_DIR/lan.sh"
TS="$SCRIPT_DIR/tailscale.sh"
RELAY="$SCRIPT_DIR/relay.sh"
NC_BIN="${NC_BIN:-$(command -v nc)}"
for s in "$LAN" "$RELAY"; do [[ -x "$s" ]] || { echo "missing dependency: $s" >&2; exit 1; }; done

usage() {
  echo "Usage: linux.sh [--check|status|sh '<命令>'|exec <本地脚本>|get <远程> <本地>|put <本地> <远程>]" >&2
}

# 配置文件：优先 linux 专属；缺失时整份回退 wsl（向后兼容：未迁移 config 的机器上 linux 通道即可用）
if [[ -f "$ROOT/config/linux.env" ]]; then
  CONFIG="$ROOT/config/linux.env"
elif [[ -f "$ROOT/config/wsl.env" ]]; then
  CONFIG="$ROOT/config/wsl.env"
else
  echo "missing config: $ROOT/config/linux.env (或回退的 config/wsl.env)" >&2
  exit 1
fi
# These are existing local, private configuration files, not model input.
# shellcheck source=/dev/null
source "$CONFIG"

# 变量级回退：LINUX_* 未设置时沿用 WSL_*（未迁移时的缺省事实相同）
HOST="${LINUX_HOST:-${WSL_HOST:-192.168.31.25}}"
PORT="${LINUX_PORT:-${WSL_PORT:-22}}"
USER_NAME="${LINUX_USER:-${WSL_USER:-mhbzhy}}"
TS_NAME="${LINUX_TS_NAME:-ubuntu-5090d}"
IDENTITY="${LINUX_IDENTITY-${WSL_IDENTITY:-}}"
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT >= 1 && PORT <= 65535 )) || { echo 'invalid LINUX_PORT' >&2; exit 1; }
[[ "$USER_NAME" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo 'invalid LINUX_USER' >&2; exit 1; }

# 连接复用（ControlMaster）：重复调用免重新握手；socket 目录按 uid 隔离
CM_DIR="/tmp/home-connect-cm-$(id -u)"
mkdir -p "$CM_DIR" 2>/dev/null || true
chmod 700 "$CM_DIR" 2>/dev/null || true
SSH_OPTS=(-p "$PORT" -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new
  -o ControlMaster=auto -o "ControlPath=$CM_DIR/%C" -o ControlPersist=600)
# scp 用 -P 传端口；身份选项必须与 ssh 同源，否则 put/get 会丢专用密钥被拒
SCP_OPTS=(-P "$PORT" -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new
  -o ControlMaster=auto -o "ControlPath=$CM_DIR/%C" -o ControlPersist=600)
# 直连主机指纹别名：与 ~/.ssh/known_hosts 里同 IP 的 WSL 指纹条目隔离，
# 机器在 Windows+WSL / Native Ubuntu 之间切换启动时不会因指纹变化被拒（换系统后 ssh-keygen -R linux-home）
SSH_OPTS+=(-o HostKeyAlias=linux-home)
SCP_OPTS+=(-o HostKeyAlias=linux-home)

# 可选：Linux 专用身份密钥。未配置时坐回默认身份（不改变其它机器已有行为）。
# 值为 ~/... 或相对插件根的路径。
if [[ -n "$IDENTITY" ]]; then
  case "$IDENTITY" in
    '~/'*) linux_key="${HOME}/${IDENTITY#\~/}" ;;
    /*) linux_key="$IDENTITY" ;;
    *) linux_key="$ROOT/${IDENTITY#./}" ;;
  esac
  if [[ -f "$linux_key" ]]; then
    SSH_OPTS+=(-i "$linux_key" -o IdentitiesOnly=yes)
    SCP_OPTS+=(-i "$linux_key" -o IdentitiesOnly=yes)
  else
    echo "linux identity not found, falling back to default: $linux_key" >&2
  fi
fi

# 服务端 post-quantum KEX 警告过滤：stderr 先落盘再精确剔除三行回放，
# 真实错误与退出码原样透传（与 wsl.sh 同款）
pq_filter() {
  grep -a -vE '^\*\* (WARNING: connection is not using a post-quantum key exchange algorithm|This session may be vulnerable to "store now, decrypt later" attacks\.|The server may need to be upgraded\. See https://openssh\.com/pq\.html)' || true
}
ssh_run() {
  local rc=0 errtmp
  errtmp="$(mktemp "${TMPDIR:-/tmp}/linux-ssh-err.XXXXXXXX")"
  ssh "${SSH_OPTS[@]}" "$USER_NAME@$HOST" "$@" 2>"$errtmp" || rc=$?
  pq_filter <"$errtmp" >&2
  rm -f "$errtmp"
  return "$rc"
}
scp_run() {
  local rc=0 errtmp
  errtmp="$(mktemp "${TMPDIR:-/tmp}/linux-scp-err.XXXXXXXX")"
  scp "${SCP_OPTS[@]}" "$@" 2>"$errtmp" || rc=$?
  pq_filter <"$errtmp" >&2
  rm -f "$errtmp"
  return "$rc"
}

tcp_reachable() {
  local host="$1" port="$2"
  if [[ "$(uname -s)" == Darwin ]]; then
    "$NC_BIN" -z -G 3 "$host" "$port" >/dev/null 2>&1
  else
    "$NC_BIN" -z -w 3 "$host" "$port" >/dev/null 2>&1
  fi
}

# LAN 直连判定：在家庭网段内（lan.sh 的 route/CIDR 判定）且 Native Ubuntu 自身 SSH 端口可达。
# 不沿用 HOME_CONNECT_LAN_STATE：那是 lan.sh 对 Windows 22222 端口的结论，同一台机器启动为
# Native Ubuntu 时该端口不监听，会把「在家」误判成「不在家」。LINUX_HOST 非字面 IP 时按 lan.env 的 LAN_HOST 探测。
lan_direct_ok() {
  local probe_host=""
  if [[ "$HOST" =~ ^[0-9.]+$ ]]; then probe_host="$HOST"; fi
  LAN_PROBE_HOST="$probe_host" "$LAN" tcp-check "$PORT" >/dev/null 2>&1
}

# Tailscale 对端地址：仅对端在线才有值（tailscale.sh ip 只匹配在线 peer；CLI 缺失/未运行一律回空）
tailscale_peer_ip() {
  [[ -x "$TS" ]] || return 0
  "$TS" ip "$TS_NAME" 2>/dev/null || true
}

# 选路：① LAN 直连 → ② Tailscale 直连 → ③ 杭州中继兜底；结果写入 LINUX_SELECTED_PATH，Tailscale 一跳改写 HOST
network_check() {
  local ts_ip=""
  LINUX_SELECTED_PATH=relay
  if [[ "${LINUX_FORCE_RELAY:-0}" == "1" ]]; then return 0; fi
  if [[ "${LINUX_FORCE_TS:-0}" == "1" ]]; then
    ts_ip="$(tailscale_peer_ip)"
    [[ -n "$ts_ip" ]] || { echo "Tailscale peer $TS_NAME is not online" >&2; exit 1; }
    HOST="$ts_ip"
    LINUX_SELECTED_PATH=tailscale
    return 0
  fi
  if lan_direct_ok; then
    LINUX_SELECTED_PATH=lan
    return 0
  fi
  ts_ip="$(tailscale_peer_ip)"
  if [[ -n "$ts_ip" ]] && tcp_reachable "$ts_ip" "$PORT"; then
    HOST="$ts_ip"
    LINUX_SELECTED_PATH=tailscale
    return 0
  fi
}

case "${1:---check}" in
  wake)
    echo 'linux 通道无需唤醒：Native Ubuntu 没有 WSL2 的 idle 自动关机；WSL 唤醒请走 wsl / wsl-relay / wslwin' >&2
    exit 2
    ;;
  --check|status|sh|exec|get|put)
    operation="$1"
    network_check
    # 第三顺位：交给 relay.sh 的 linux profile（配置/指纹/端口同样 linux 优先、回退 wsl）
    if [[ "$LINUX_SELECTED_PATH" == relay ]]; then
      shift
      exec "$RELAY" linux "$operation" "$@"
    fi
    ;;
  *) usage; exit 2 ;;
esac

case "$operation" in
  --check)
    ssh_run 'true'
    echo 'linux=ok'
    echo "path=$LINUX_SELECTED_PATH"
    ;;
  status)
    echo "path=$LINUX_SELECTED_PATH"
    ssh_run 'echo linux-direct=ok; whoami; hostname; uptime -p; nvidia-smi --query-gpu=name,utilization.gpu,memory.used --format=csv,noheader 2>/dev/null || echo gpu=不可见; df -h / | tail -1'
    ;;
  sh)
    shift
    # 用法一（推荐）：linux.sh sh <<'EOF' —— stdin/heredoc 直通，任意引号零转义
    # 用法二：linux.sh sh '<单行命令>' —— 本地单引号包裹，脚本内不能再出现单引号
    if [[ $# -eq 0 || ( $# -eq 1 && "$1" == "-" ) ]]; then
      if [[ -t 0 ]]; then
        echo "linux sh: stdin 是终端；用 heredoc（<<'EOF'）或管道提供脚本" >&2
        exit 2
      fi
      ssh_run 'bash -s'
    else
      [[ $# -eq 1 ]] || { echo "Usage: linux.sh sh '<命令>'（或 heredoc 走 stdin）" >&2; exit 2; }
      # base64 载荷：本地零转义、远程零转义（载荷只有 [A-Za-z0-9+/=]）
      payload="$(printf '%s' "$1" | base64 | tr -d '\n')"
      ssh_run "printf %s '$payload' | base64 -d | /bin/bash"
    fi
    ;;
  exec)
    shift
    [[ $# -eq 1 && -f "$1" ]] || { usage; exit 1; }
    # stdin 整体执行：任意内容（引号/中文/$/反引号）零转义，无大小限制；与 sh 的 stdin 模式等价
    ssh_run 'bash -s' < "$1"
    ;;
  get)
    shift
    [[ $# -eq 2 ]] || { usage; exit 1; }
    scp_run "$USER_NAME@$HOST:$1" "$2"
    ;;
  put)
    shift
    [[ $# -eq 2 ]] || { usage; exit 1; }
    scp_run "$1" "$USER_NAME@$HOST:$2"
    ;;
esac
