#!/usr/bin/env bash
set -euo pipefail
ROOT="${HOME_CONNECT_ROOT:-${SKILL_ROOT_OVERRIDE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}}"
CONFIG="$ROOT/config/lan.env"
ROUTE_BIN="${ROUTE_BIN:-/sbin/route}"
IPCONFIG_BIN="${IPCONFIG_BIN:-/usr/sbin/ipconfig}"
IP_BIN="${IP_BIN:-$(command -v ip 2>/dev/null || true)}"
NC_BIN="${NC_BIN:-$(command -v nc 2>/dev/null || true)}"
UNAME_S="${LAN_UNAME_S:-$(uname -s)}"
[[ -f "$CONFIG" ]] || { echo 'home-connect LAN config is missing' >&2; exit 1; }
# shellcheck disable=SC1090
source "$CONFIG"
# 可选：探测主机覆盖。linux 通道按 Native Ubuntu 自身地址探测（同一台机器启动为 Native Ubuntu 时
# Windows 的 22222 端口不监听，但 22 可达）；未设置时仍探测 lan.env 的 LAN_HOST。
if [[ -n "${LAN_PROBE_HOST:-}" ]]; then LAN_HOST="$LAN_PROBE_HOST"; fi
for v in LAN_HOST LAN_CIDR LAN_WINDOWS_SSH_PORT; do [[ -n "${!v:-}" ]] || { echo "missing $v" >&2; exit 1; }; done
[[ "$LAN_WINDOWS_SSH_PORT" =~ ^[0-9]+$ ]]
chmod 600 "$CONFIG"

tcp_probe() {
  local host="$1" port="$2"
  if [[ -n "$NC_BIN" && -x "$NC_BIN" ]]; then
    if [[ "$UNAME_S" == Darwin ]]; then
      "$NC_BIN" -z -G 3 "$host" "$port" >/dev/null 2>&1
    else
      "$NC_BIN" -z -w 3 "$host" "$port" >/dev/null 2>&1
    fi
    return "$?"
  fi
  python3 - "$host" "$port" <<'PY' >/dev/null 2>&1
import socket, sys
s = socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=3)
s.close()
PY
}

probe() {
  local port="$1" route_info iface local_ip
  if [[ "$UNAME_S" == Darwin ]]; then
    route_info="$($ROUTE_BIN -n get "$LAN_HOST" 2>/dev/null)" || return 1
    iface="$(awk '/interface:/{print $2;exit}' <<<"$route_info")"
    [[ "$iface" =~ ^en[0-9]+$ ]] || return 1
    local_ip="$($IPCONFIG_BIN getifaddr "$iface" 2>/dev/null)" || return 1
  else
    [[ -n "$IP_BIN" && -x "$IP_BIN" ]] || return 1
    route_info="$("$IP_BIN" -4 route get "$LAN_HOST" 2>/dev/null | head -1)" || return 1
    # 必须是二层直连路由（不经过网关 via），且排除回环/隧道/容器网卡
    [[ " $route_info " != *" via "* ]] || return 1
    iface="$(awk '{for(i=1;i<NF;i++) if($i=="dev"){print $(i+1); exit}}' <<<"$route_info")"
    local_ip="$(awk '{for(i=1;i<NF;i++) if($i=="src"){print $(i+1); exit}}' <<<"$route_info")"
    [[ -n "$iface" && -n "$local_ip" ]] || return 1
    [[ ! "$iface" =~ ^(lo|tun|tap|utun|tailscale|wg|docker|br-|veth) ]] || return 1
  fi
  python3 - "$local_ip" "$LAN_HOST" "$LAN_CIDR" <<'PY' >/dev/null
import ipaddress,sys
local=ipaddress.ip_address(sys.argv[1]); host=ipaddress.ip_address(sys.argv[2]); net=ipaddress.ip_network(sys.argv[3],strict=False)
raise SystemExit(0 if local in net and host in net else 1)
PY
  [[ $? -eq 0 ]] || return 1
  tcp_probe "$LAN_HOST" "$port"
}

case "${1:-status}" in
  status)
    if probe "$LAN_WINDOWS_SSH_PORT"; then echo 'lan=available'; else echo 'lan=unproven'; fi
    ;;
  require)
    probe "$LAN_WINDOWS_SSH_PORT" || { echo 'lan=unproven' >&2; exit 4; }
    echo 'lan=available'
    ;;
  tcp-check)
    port="${2:-}"
    [[ "$port" =~ ^[0-9]+$ ]] || { echo 'Usage: connect.sh tcp-check <port>' >&2; exit 2; }
    probe "$port" || { echo 'tcp=blocked' >&2; exit 5; }
    echo 'tcp=reachable'
    ;;
  *) echo 'Usage: connect.sh [status|require|tcp-check PORT]' >&2; exit 2;;
esac
