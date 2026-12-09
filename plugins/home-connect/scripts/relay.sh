#!/usr/bin/env bash
# 杭州中继兜底通道：跳板机 + 末端反向隧道两跳。按 profile 服务两个末端，互不替代：
#   relay.sh [wsl] <op>    WSL2（缺省 profile；兼容既有 connect.sh wsl → relay.sh <op> 调用，含 wake）
#   relay.sh linux <op>    Native Ubuntu（5090D）：不做 wake；配置优先 linux 专属、缺失回退 wsl
# 入口：[wsl|linux] [wake|--check|status|sh|exec <本地脚本>|get <远程> <本地>|put <本地> <远程>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${HOME_CONNECT_ROOT:-$(cd "${SCRIPT_DIR}/.." && pwd)}"
MAC_CONFIG="${ROOT}/config/mac-tunnel.env"
RELAY_CONFIG="${ROOT}/config/relay.env"

PROFILE=wsl
case "${1:-}" in
  wsl|linux) PROFILE="$1"; shift ;;
esac

# 末端配置（linux profile 逐项回退，向后兼容尚未迁移 config 的机器）：
#   env 文件 config/linux.env → config/wsl.env；指纹 config/linux-known-hosts → config/wsl-known-hosts；
#   中继端口 LINUX_RELAY_PORT → WSL_RELAY_PORT。指纹别名跟随所选文件（StrictHostKeyChecking=yes 必须命中
#   文件内已有条目）：专属文件用 linux-relay-home，回退 wsl 指纹文件时沿用 wsl-relay-home。
TARGET_CONFIG="${ROOT}/config/wsl.env"
KNOWN="${ROOT}/config/wsl-known-hosts"
HOST_KEY_ALIAS=wsl-relay-home
if [[ "$PROFILE" == linux ]]; then
  if [[ -f "${ROOT}/config/linux.env" ]]; then TARGET_CONFIG="${ROOT}/config/linux.env"; fi
  if [[ -f "${ROOT}/config/linux-known-hosts" ]]; then
    KNOWN="${ROOT}/config/linux-known-hosts"
    HOST_KEY_ALIAS=linux-relay-home
  fi
fi
for path in "$MAC_CONFIG" "$TARGET_CONFIG" "$RELAY_CONFIG" "$KNOWN"; do
  [[ -f "$path" ]] || { echo "$PROFILE relay configuration is incomplete" >&2; exit 1; }
done
# These are existing local, private configuration files, not model input.
# shellcheck source=/dev/null
source "$MAC_CONFIG"
# shellcheck source=/dev/null
source "$TARGET_CONFIG"
# shellcheck source=/dev/null
source "$RELAY_CONFIG"
[[ "${RELAY_HOST:-}" =~ ^[A-Za-z0-9_.:-]+$ ]] || { echo 'invalid relay host' >&2; exit 1; }
[[ "${RELAY_ADMIN_USER:-}" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo 'invalid relay user' >&2; exit 1; }
if [[ "$PROFILE" == linux ]]; then
  TARGET_USER="${LINUX_USER:-${WSL_USER:-}}"
  TARGET_PORT="${LINUX_RELAY_PORT:-${WSL_RELAY_PORT:-}}"
  TARGET_IDENTITY="${LINUX_IDENTITY-${WSL_IDENTITY:-}}"
  ALLOW_TRANSFER="${LINUX_RELAY_ALLOW_TRANSFER:-${WSL_RELAY_ALLOW_TRANSFER:-}}"
  USER_LABEL=linux
  TRANSFER_VAR=LINUX_RELAY_ALLOW_TRANSFER
else
  TARGET_USER="${WSL_USER:-}"
  TARGET_PORT="${WSL_RELAY_PORT:-}"
  TARGET_IDENTITY="${WSL_IDENTITY:-}"
  ALLOW_TRANSFER="${WSL_RELAY_ALLOW_TRANSFER:-}"
  USER_LABEL=WSL
  TRANSFER_VAR=WSL_RELAY_ALLOW_TRANSFER
fi
TAG="$PROFILE"
HOP_ALIAS="${TAG}-relay-hop"
TARGET_ALIAS="${TAG}-relay-target"
[[ "$TARGET_USER" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "invalid $USER_LABEL user" >&2; exit 1; }
[[ "$TARGET_PORT" =~ ^[0-9]+$ ]] && (( TARGET_PORT >= 1 && TARGET_PORT <= 65535 )) || { echo 'invalid relay port' >&2; exit 1; }
case "${RELAY_IDENTITY:-}" in
  '~/'*) RELAY_IDENTITY="${HOME}/${RELAY_IDENTITY#\~/}" ;;
  /*) ;;
  '') ;;
  *) RELAY_IDENTITY="${ROOT}/${RELAY_IDENTITY#./}" ;;
esac

# 可选：中继末端（WSL / Native Ubuntu）的身份密钥。未配置或文件缺失时不写 IdentityFile，坐回默认身份。
TARGET_IDENTITY_FILE=""
if [[ -n "$TARGET_IDENTITY" ]]; then
  case "$TARGET_IDENTITY" in
    '~/'*) cand="${HOME}/${TARGET_IDENTITY#\~/}" ;;
    /*) cand="$TARGET_IDENTITY" ;;
    *) cand="${ROOT}/${TARGET_IDENTITY#./}" ;;
  esac
  if [[ -f "$cand" ]]; then TARGET_IDENTITY_FILE="$cand"; fi
fi
TARGET_IDENTITY_LINE=""
if [[ -n "$TARGET_IDENTITY_FILE" ]]; then
  TARGET_IDENTITY_LINE="$(printf '  IdentityFile "%s"\n  IdentitiesOnly yes' "$TARGET_IDENTITY_FILE")"
fi
[[ -f "${RELAY_IDENTITY:-}" && "$RELAY_IDENTITY" != *$'\n'* && "$RELAY_IDENTITY" != *'"'* ]] || { echo 'relay identity is unavailable' >&2; exit 1; }
[[ "$KNOWN" != *$'\n'* && "$KNOWN" != *'"'* ]] || { echo 'invalid known-hosts path' >&2; exit 1; }

config="$(mktemp "${TMPDIR:-/tmp}/${TAG}-relay-ssh.XXXXXXXX")"
trap 'rm -f "$config"' EXIT
chmod 600 "$config"

# 连接复用（ControlMaster）：跳板+末端两跳都能免重复握手
CM_DIR="/tmp/home-connect-cm-$(id -u)"
mkdir -p "$CM_DIR" 2>/dev/null || true
chmod 700 "$CM_DIR" 2>/dev/null || true

# 服务端 post-quantum KEX 警告过滤（与 windows-ssh.sh / wsl.sh 同款）
pq_filter() {
  grep -a -vE '^\*\* (WARNING: connection is not using a post-quantum key exchange algorithm|This session may be vulnerable to "store now, decrypt later" attacks\.|The server may need to be upgraded\. See https://openssh\.com/pq\.html)' || true
}
ssh_run() {
  local rc=0 errtmp
  errtmp="$(mktemp "${TMPDIR:-/tmp}/${TAG}-relay-err.XXXXXXXX")"
  ssh -F "$config" "$@" 2>"$errtmp" || rc=$?
  pq_filter <"$errtmp" >&2
  rm -f "$errtmp"
  if (( rc != 0 )) && [[ "$PROFILE" == wsl ]]; then
    echo "提示：WSL2 约 60 秒无活动会自动关机（sshd 与反向隧道随之消失）；可跑 wake 子命令经 Windows 唤醒后重试" >&2
  fi
  return "$rc"
}

# WSL2 idle ~60s 自动关机的自愈（仅 wsl profile）：经 Windows 通道拉起 Ubuntu + sshd，反向隧道的
# systemd 用户服务随 WSL 启动自动恢复，再轮询中继末端就绪。探测不用 ssh_run，避免提示刷屏。
# Native Ubuntu 没有这个问题，linux profile 不提供 wake。
wake() {
  local distro="${WSL_DISTRO:-Ubuntu}" i werr
  echo "经 Windows 通道唤醒 ${distro}（systemctl start ssh.service），随后等反向隧道恢复..." >&2
  # wsl.exe 的 stderr 常带 UTF-16 警告噪音，成功时丢弃、失败时才回放（与 wsl.sh wake 同款）
  werr="$(mktemp "${TMPDIR:-/tmp}/wsl-relay-wake-err.XXXXXXXX")"
  if ! "$SCRIPT_DIR/windows.sh" win-sh "wsl -d $distro -u root -- systemctl start ssh.service" >/dev/null 2>"$werr"; then
    cat "$werr" >&2
    rm -f "$werr"
    echo '唤醒失败：Windows 通道执行 wsl 命令出错（上方为原始错误）' >&2
    return 1
  fi
  rm -f "$werr"
  for i in $(seq 1 15); do
    if ssh -F "$config" -o ConnectTimeout=3 wsl-relay-target 'true' 2>/dev/null; then
      echo 'WSL 中继已就绪（wsl-relay-target 可达）' >&2
      return 0
    fi
    sleep 2
  done
  echo '唤醒超时：中继末端仍不可达。检查 Windows 侧唤醒输出与反向隧道 systemd 服务' >&2
  return 1
}

cat > "$config" <<CFG
Host ${HOP_ALIAS}
  HostName ${RELAY_HOST}
  User ${RELAY_ADMIN_USER}
  IdentityFile "${RELAY_IDENTITY}"
  IdentitiesOnly yes
  BatchMode yes
  ConnectTimeout 10
  StrictHostKeyChecking accept-new
  ControlMaster auto
  ControlPath ${CM_DIR}/%C
  ControlPersist 600

Host ${TARGET_ALIAS}
  HostName 127.0.0.1
  Port ${TARGET_PORT}
  User ${TARGET_USER}
  HostKeyAlias ${HOST_KEY_ALIAS}
  UserKnownHostsFile "${KNOWN}"
  StrictHostKeyChecking yes
  BatchMode yes
  ConnectTimeout 10
  ServerAliveInterval 30
  ServerAliveCountMax 3
${TARGET_IDENTITY_LINE}
  ControlMaster auto
  ControlPath ${CM_DIR}/%C
  ControlPersist 600
  ProxyJump ${HOP_ALIAS}
CFG

case "${1:---check}" in
  wake)
    if [[ "$PROFILE" == linux ]]; then
      echo 'linux 通道无需唤醒：Native Ubuntu 没有 WSL2 的 idle 自动关机；WSL 唤醒请走 wsl / wsl-relay / wslwin' >&2
      exit 2
    fi
    wake
    ;;
  --check)
    ssh_run "$TARGET_ALIAS" 'id -un' >/dev/null
    echo "${TAG}_relay=ok"
    ;;
  status)
    ssh_run "$TARGET_ALIAS" "printf \"${TAG}_relay=ok\n\"; whoami; uptime -p; nvidia-smi --query-gpu=name,utilization.gpu,memory.used --format=csv,noheader 2>/dev/null || true"
    ;;
  sh)
    shift
    # 用法一（推荐）：relay.sh sh <<'EOF' —— stdin/heredoc 直通，任意引号零转义
    # 用法二：relay.sh sh '<单行命令>' —— 本地单引号包裹，脚本内不能再出现单引号
    if [[ $# -eq 0 || ( $# -eq 1 && "$1" == "-" ) ]]; then
      if [[ -t 0 ]]; then
        echo "$TAG-relay sh: stdin 是终端；用 heredoc（<<'EOF'）或管道提供脚本" >&2
        exit 2
      fi
      ssh_run "$TARGET_ALIAS" 'bash -s'
    else
      [[ $# -eq 1 ]] || { echo "Usage: connect.sh sh '<命令>'（或 heredoc 走 stdin）" >&2; exit 2; }
      payload="$(printf '%s' "$1" | base64 | tr -d '\n')"
      ssh_run "$TARGET_ALIAS" "printf %s '$payload' | base64 -d | /bin/bash"
    fi
    ;;
  exec)
    shift
    [[ $# -eq 1 && -f "$1" ]] || { echo 'Usage: connect.sh exec <local-script>' >&2; exit 2; }
    ssh_run "$TARGET_ALIAS" 'bash -s' < "$1"
    ;;
  get|put)
    operation="$1"
    shift
    [[ "$ALLOW_TRANSFER" == 1 ]] || { echo "relay transfer requires explicit approval: set ${TRANSFER_VAR}=1" >&2; exit 2; }
    [[ $# -eq 2 ]] || { echo "Usage: connect.sh $operation <source> <destination>" >&2; exit 2; }
    rc=0
    if [[ "$operation" == get ]]; then
      [[ "$1" == /* ]] || { echo 'remote path must be absolute' >&2; exit 2; }
      errtmp="$(mktemp "${TMPDIR:-/tmp}/${TAG}-relay-scp.XXXXXXXX")"
      scp -F "$config" "${TARGET_ALIAS}:$1" "$2" 2>"$errtmp" || rc=$?
      pq_filter <"$errtmp" >&2; rm -f "$errtmp"; exit "$rc"
    else
      [[ "$2" == /* ]] || { echo 'remote path must be absolute' >&2; exit 2; }
      errtmp="$(mktemp "${TMPDIR:-/tmp}/${TAG}-relay-scp.XXXXXXXX")"
      scp -F "$config" "$1" "${TARGET_ALIAS}:$2" 2>"$errtmp" || rc=$?
      pq_filter <"$errtmp" >&2; rm -f "$errtmp"; exit "$rc"
    fi
    ;;
  *) echo "Usage: relay.sh [wsl|linux] [wake|--check|status|sh <command>|exec <local-script>|get <remote> <local>|put <local> <remote>]" >&2; exit 2 ;;
esac
