#!/usr/bin/env zsh
# pi/lite.zsh — 纯净聊天 + DeepSeek Search 模式（pilite）：
# 仅加载 Pi 本体、内置 MCP 与仓内 deepseek-search（direct 暴露 web_search / web_fetch），
# 禁用全部内置编码工具、扩展、packages 资源、skills、prompt templates、AGENTS.md 与项目本地配置。
emulate -LR zsh
setopt err_return no_unset pipe_fail

pi_root=${${(%):-%N}:A:h}
launcher_path=${(%):-%N:A}
search_ext="$pi_root/extensions/pilite-search/pilite-search.ts"
[[ -f "$search_ext" ]] || { print -u2 -- "错误: 找不到 pilite 搜索扩展: $search_ext"; exit 1; }

node_bin=${PI_HOST_NODE:-$(whence -p node 2>/dev/null || true)}
[[ "$node_bin" == /* && -f "$node_bin" && -x "$node_bin" ]] || { print -u2 -- "错误: 未找到可用 Node.js（需要 Node >= 22.19.0）"; exit 1; }
node_bin=${node_bin:A}

# 解析真实 pi 可执行文件：优先 PI_REAL_BIN，其次 PATH 中的物理 pi
real_bin="${PI_REAL_BIN:-}"
if [[ -z "$real_bin" ]]; then
  real_bin="$(whence -p pi 2>/dev/null || true)"
fi
if [[ -z "$real_bin" || ! -e "$real_bin" || "${real_bin:A}" == "$launcher_path" || "${real_bin:A}" == "$pi_root/launcher.zsh" ]]; then
  print -u2 -- "错误: 未找到 pi 可执行文件。请先安装 @earendil-works/pi-coding-agent，或通过 PI_REAL_BIN 指定路径。"
  exit 1
fi
real_bin=${real_bin:A}

# 检查用户是否显式传入了 --system-prompt（在 `--` 之前）
has_system_prompt=0
for arg in "$@"; do
  [[ "$arg" == -- ]] && break
  if [[ "$arg" == --system-prompt ]]; then
    has_system_prompt=1
    break
  fi
done

# 仅放行 pi 本体 + builtin:mcp + pilite-search（direct 暴露 web_search / web_fetch）
local -a lite_flags=(
  --no-extensions
  -e builtin:mcp
  -e "$search_ext"
  --no-builtin-tools
  --tools 'mcp__deepseek_search__*'
  --no-skills
  --no-prompt-templates
  --no-context-files
  --no-approve
)

if (( ! has_system_prompt )); then
  lite_flags+=(--system-prompt "You are a helpful assistant.")
fi

# 显式清理可能继承自外层的 session-owner 环境变量
unset PI_SESSION_OWNER_ID PI_SESSION_OWNER_REGISTRY

case "$real_bin" in
  *.js|*.mjs|*.cjs) exec "$node_bin" "$real_bin" "${lite_flags[@]}" "$@" ;;
  *)
    local first_line=""
    IFS= read -r first_line < "$real_bin" || true
    if [[ "$first_line" == '#!'*node* ]]; then
      exec "$node_bin" "$real_bin" "${lite_flags[@]}" "$@"
    fi
    exec "$real_bin" "${lite_flags[@]}" "$@"
    ;;
esac
