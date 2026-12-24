# AGY shell 包装（兼容 zsh / bash，按平台自动适配 macOS / Linux）：
# 通过本机代理启动或重启 Antigravity / Antigravity IDE。
# 由 init-agy.sh 注册 source 到 ~/.zshrc 或 ~/.bashrc；默认代理地址可通过环境变量覆盖：
#   AGY_HTTP_PROXY  (默认 http://127.0.0.1:7897)
#   AGY_SOCKS_PROXY (默认 socks5://127.0.0.1:7897)
#   AGY_NO_PROXY    (默认 localhost,127.0.0.1,::1)

_agy_launch_with_proxy() {
  local app_name="$1"
  local proc_pattern="$2"
  shift 2

  local http_proxy_url="${AGY_HTTP_PROXY:-http://127.0.0.1:7897}"
  local socks_proxy_url="${AGY_SOCKS_PROXY:-socks5://127.0.0.1:7897}"
  local no_proxy_list="${AGY_NO_PROXY:-localhost,127.0.0.1,::1}"
  local os_name
  os_name="$(uname -s)"

  if [[ "$os_name" == "Darwin" ]]; then
    if pgrep -fq "$proc_pattern"; then
      echo "Restarting $app_name with proxy..."
      osascript -e "quit app \"$app_name\"" >/dev/null 2>&1
      local waited=0
      while pgrep -fq "$proc_pattern"; do
        if (( waited >= 50 )); then
          echo "$app_name did not quit gracefully, sending SIGTERM..." >&2
          pkill -f "$proc_pattern"
          local kill_waited=0
          while pgrep -fq "$proc_pattern" && (( kill_waited < 15 )); do
            sleep 0.2
            (( kill_waited++ ))
          done
          break
        fi
        sleep 0.2
        (( waited++ ))
      done
      if pgrep -fq "$proc_pattern"; then
        echo "Failed to stop $app_name — quit it manually and retry." >&2
        return 1
      fi
      sleep 0.3
    fi

    open -a "$app_name" \
      --env "http_proxy=$http_proxy_url" \
      --env "https_proxy=$http_proxy_url" \
      --env "HTTP_PROXY=$http_proxy_url" \
      --env "HTTPS_PROXY=$http_proxy_url" \
      --env "all_proxy=$socks_proxy_url" \
      --env "ALL_PROXY=$socks_proxy_url" \
      --env "no_proxy=$no_proxy_list" \
      --env "NO_PROXY=$no_proxy_list" \
      "$@"
    return $?
  fi

  if [[ "$os_name" == "Linux" ]]; then
    local bin_path
    bin_path="$(command -v "$app_name" 2>/dev/null || true)"
    if [[ -z "$bin_path" ]]; then
      echo "找不到可执行文件: $app_name" >&2
      return 1
    fi

    if [[ -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" ]]; then
      echo "No graphical session detected (WAYLAND_DISPLAY and DISPLAY are unset). Run inside a desktop/compositor." >&2
      return 1
    fi

    if pgrep -fq "$proc_pattern"; then
      echo "Restarting $app_name with proxy..."
      pkill -f "$proc_pattern" >/dev/null 2>&1 || true
      local waited=0
      while pgrep -fq "$proc_pattern" && (( waited < 25 )); do
        sleep 0.2
        (( waited++ ))
      done
    fi

    local extra_args=(
      "--proxy-server=$http_proxy_url"
      "--proxy-bypass-list=localhost;127.0.0.1;<local>"
    )
    if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
      local has_ozone=0
      local arg
      for arg in "$@"; do
        if [[ "$arg" == --ozone-platform* ]]; then
          has_ozone=1
          break
        fi
      done
      if (( has_ozone == 0 )); then
        extra_args+=(--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3)
      fi
    fi

    nohup env \
      "http_proxy=$http_proxy_url" \
      "https_proxy=$http_proxy_url" \
      "HTTP_PROXY=$http_proxy_url" \
      "HTTPS_PROXY=$http_proxy_url" \
      "all_proxy=$socks_proxy_url" \
      "ALL_PROXY=$socks_proxy_url" \
      "no_proxy=$no_proxy_list" \
      "NO_PROXY=$no_proxy_list" \
      "$bin_path" "${extra_args[@]}" "$@" >/dev/null 2>&1 &
    return 0
  fi

  echo "不支持的平台: $os_name" >&2
  return 1
}

_agy_find_external_cmd() {
  local name="$1"
  if [[ -n "${ZSH_VERSION:-}" ]]; then
    whence -p "$name" 2>/dev/null || true
  else
    type -P "$name" 2>/dev/null || true
  fi
}

agyui() {
  if [[ "$(uname -s)" == "Darwin" ]]; then
    _agy_launch_with_proxy "Antigravity" 'Antigravity\.app/Contents/MacOS/Antigravity' "$@"
  else
    if [[ -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" ]]; then
      local ext_bin
      ext_bin="$(_agy_find_external_cmd agyui)"
      if [[ -n "$ext_bin" && -x "$ext_bin" ]]; then
        "$ext_bin" "$@"
        return $?
      fi
    fi
    _agy_launch_with_proxy "antigravity-app" '/opt/Antigravity/antigravity-app' "$@"
  fi
}

agyide() {
  if [[ "$(uname -s)" == "Darwin" ]]; then
    _agy_launch_with_proxy "Antigravity IDE" 'Antigravity IDE\.app/Contents/MacOS/Electron' "$@"
  else
    _agy_launch_with_proxy "antigravity" '/antigravity($| )' "$@"
  fi
}
