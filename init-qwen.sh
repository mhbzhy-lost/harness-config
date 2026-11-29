#!/usr/bin/env bash
# init-qwen.sh — 将仓库中的 Qwen Code 配置与插件同步到本机：
#   0. 调用本机 qwen update 更新 Qwen Code 本体（自动启用 NODE_USE_ENV_PROXY=1，
#      无终端代理时探测 127.0.0.1:7897 临时注入；--skip-update / QWEN_SKIP_UPDATE=1 跳过）
#   1. qwen/settings.json 深度合并进 ~/.qwen/settings.json，注入 env.HARNESS_CONFIG_ROOT=仓库根，
#      确保 skills.directories 含 <仓库根>/skills，注入 cliproxyapi 懒加载 SessionStart hook，
#      清理 comfyui-draw 旧版 classic hooks（已迁 Mods）与旧版 codex-proxy / cliproxyapi SessionEnd hooks，
#      迁移旧状态目录 ~/.qwen/codex-proxy → ~/.qwen/cliproxyapi（均为 per-machine 绝对路径），
#      并对已有 config.yaml 增量补齐 Antigravity 防风控清洗与冷却/重试基线（manager.py sync-config）
#   2. plugins/* 软链接进 ~/.qwen/extensions/
#   3. qwen/shell.zsh 注册 source 进 ~/.zshrc（标记块，幂等；qwen 主题随系统明暗）
#   4. qwen/QWEN.md 软链接为 ~/.qwen/QWEN.md（全局指令，跨机同步）
#   5. qwen/agents/*.md 软链接进 ~/.qwen/agents/（subagent 定义，含 review-agent 重模型覆盖）
#   6. qwen/extensions/* 软链接进 ~/.qwen/extensions/（原生 extension：cliproxyapi 命令等；清理旧版 codex-proxy 断链）
# 模型/提供商/认证/密钥均为 per-machine 配置，不在同步范围。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/qwen/settings.json"
PLUGINS_SRC="$SCRIPT_DIR/plugins"
TARGET="${QWEN_SETTINGS_PATH:-$HOME/.qwen/settings.json}"
EXT_DIR="${QWEN_EXTENSIONS_DIR:-$HOME/.qwen/extensions}"
SHELL_RC="${QWEN_SHELL_RC:-$HOME/.zshrc}"
SHELL_SNIPPET="$SCRIPT_DIR/qwen/shell.zsh"
GLOBAL_MD_SRC="$SCRIPT_DIR/qwen/QWEN.md"
GLOBAL_MD_TARGET="${QWEN_GLOBAL_MD:-$HOME/.qwen/QWEN.md}"
AGENTS_SRC="$SCRIPT_DIR/qwen/agents"
AGENTS_DIR="${QWEN_AGENTS_DIR:-$HOME/.qwen/agents}"
NATIVE_EXT_SRC="$SCRIPT_DIR/qwen/extensions"
DRY_RUN=0
SKIP_UPDATE="${QWEN_SKIP_UPDATE:-0}"

usage() {
  cat <<EOF
用法: ./init-qwen.sh [--dry-run] [--skip-update]

  --dry-run      只预览将发生的变更，不写入
  --skip-update  跳过 Step 0（qwen update 更新 Qwen Code 本体），仅同步配置
  -h, --help     显示本帮助

环境变量:
  QWEN_SKIP_UPDATE      设为 1 跳过 qwen update（等价 --skip-update）
  QWEN_UPDATE_PROXY     更新用代理 URL；off/none 禁用；未设且终端无代理时
                        探测 ${QWEN_UPDATE_PROXY_HOST:-127.0.0.1}:${QWEN_UPDATE_PROXY_PORT:-7897}，仅监听时临时注入
  QWEN_BIN              覆盖 qwen 可执行文件路径（默认 command -v qwen，回退 ~/.local/bin/qwen）
  QWEN_SETTINGS_PATH    覆盖目标配置路径（默认 ~/.qwen/settings.json）
  QWEN_EXTENSIONS_DIR   覆盖插件链接目录（默认 ~/.qwen/extensions）
  QWEN_SHELL_RC         覆盖 shell 注册目标（默认 ~/.zshrc）
  QWEN_GLOBAL_MD        覆盖全局 QWEN.md 链接目标（默认 ~/.qwen/QWEN.md）
  QWEN_AGENTS_DIR       覆盖 agent 定义链接目录（默认 ~/.qwen/agents）

脚本会先运行本机 qwen update 更新 Qwen Code 本体（自动启用 NODE_USE_ENV_PROXY=1，
无终端代理时按需探测本地代理端口；未找到 qwen 时提示跳过，不报错），
再向目标设置的 env 注入 HARNESS_CONFIG_ROOT（本仓库绝对路径），
确保 skills.directories 含本仓 skills/ 目录（保留其他已有条目），
注入 cliproxyapi 懒加载 SessionStart hook（按 name 幂等管理，保留其他 hooks；代理由 Qwen Code 与 Pi 共用，
退出不自动回收，手动 manager.py stop 停止），
清理 comfyui-draw 旧版 classic hooks（/draw 已迁 Mods，由扩展自带 hooks/register.js 实现）
与旧版 codex-proxy-start/codex-proxy-end、cliproxyapi-end hooks（SessionEnd 回收已退役），
迁移旧状态目录 ~/.qwen/codex-proxy → ~/.qwen/cliproxyapi（存在时），
对已有 ~/.qwen/cliproxyapi/config.yaml 增量补齐 routing / oauth.providers.antigravity 基线段（不覆盖手改内容），
把 qwen/shell.zsh 的 source 行注册进 ~/.zshrc（标记块，幂等），
把 qwen/QWEN.md 软链接为全局 QWEN.md（真实文件则警告跳过，不破坏），
把 qwen/agents/*.md 逐文件软链接进 ~/.qwen/agents/（同语义），
并把 qwen/extensions/* 软链接进 ~/.qwen/extensions/（同语义）。
EOF
}

die() { printf '错误: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --skip-update) SKIP_UPDATE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "未知参数: $1" ;;
  esac
  shift
done

command -v python3 >/dev/null 2>&1 || die "需要 python3"
[[ -f "$TEMPLATE" ]] || die "找不到模板: $TEMPLATE"
[[ -f "$SHELL_SNIPPET" ]] || die "找不到 shell 片段: $SHELL_SNIPPET"
[[ -f "$GLOBAL_MD_SRC" ]] || die "找不到全局指令文件: $GLOBAL_MD_SRC"

# --- 0. 更新 Qwen Code 本体（qwen update；自动启用 NODE_USE_ENV_PROXY=1，无终端代理时按需探测本地代理端口） ---
if [[ "$SKIP_UPDATE" == 1 ]]; then
  echo "Qwen Code 本体：已跳过更新（--skip-update / QWEN_SKIP_UPDATE=1）"
else
  QWEN_BIN_PATH=""
  if [[ -n "${QWEN_BIN:-}" ]]; then
    if [[ -x "$QWEN_BIN" ]]; then
      QWEN_BIN_PATH="$QWEN_BIN"
    else
      echo "提示: QWEN_BIN=$QWEN_BIN 不可执行，跳过更新"
    fi
  elif QWEN_BIN_PATH="$(command -v qwen 2>/dev/null)"; then
    :
  elif [[ -x "$HOME/.local/bin/qwen" ]]; then
    QWEN_BIN_PATH="$HOME/.local/bin/qwen"
  else
    QWEN_BIN_PATH=""
  fi

  if [[ -z "$QWEN_BIN_PATH" ]]; then
    [[ -n "${QWEN_BIN:-}" ]] || echo "提示: 未找到本机 qwen 可执行文件，跳过更新"
  else
    UPDATE_PROXY=""
    if [[ "${QWEN_UPDATE_PROXY:-}" == "off" || "${QWEN_UPDATE_PROXY:-}" == "none" ]]; then
      UPDATE_PROXY=""
    elif [[ -n "${QWEN_UPDATE_PROXY:-}" ]]; then
      UPDATE_PROXY="$QWEN_UPDATE_PROXY"
    elif [[ -z "${https_proxy:-}${HTTPS_PROXY:-}${http_proxy:-}${HTTP_PROXY:-}" ]]; then
      probe_host="${QWEN_UPDATE_PROXY_HOST:-127.0.0.1}"
      probe_port="${QWEN_UPDATE_PROXY_PORT:-7897}"
      if python3 - "$probe_host" "$probe_port" <<'PY' 2>/dev/null
import socket, sys
try:
    with socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=0.5):
        pass
except OSError:
    sys.exit(1)
PY
      then
        UPDATE_PROXY="http://${probe_host}:${probe_port}"
      fi
    fi

    if [[ "$DRY_RUN" == 1 ]]; then
      if [[ -n "$UPDATE_PROXY" ]]; then
        echo "[dry-run] Qwen Code 本体：将运行 NODE_USE_ENV_PROXY=${NODE_USE_ENV_PROXY:-1} http_proxy/https_proxy=$UPDATE_PROXY $QWEN_BIN_PATH update"
      else
        echo "[dry-run] Qwen Code 本体：将运行 NODE_USE_ENV_PROXY=${NODE_USE_ENV_PROXY:-1} $QWEN_BIN_PATH update（不注入代理）"
      fi
    else
      echo "Qwen Code 本体：运行 $QWEN_BIN_PATH update（NODE_USE_ENV_PROXY=${NODE_USE_ENV_PROXY:-1}${UPDATE_PROXY:+，代理 $UPDATE_PROXY}）"
      update_ok=0
      if [[ -n "$UPDATE_PROXY" ]]; then
        NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" \
          http_proxy="$UPDATE_PROXY" https_proxy="$UPDATE_PROXY" \
          HTTP_PROXY="$UPDATE_PROXY" HTTPS_PROXY="$UPDATE_PROXY" \
          NO_PROXY="${NO_PROXY:-localhost,127.0.0.1,::1}" \
          no_proxy="${no_proxy:-localhost,127.0.0.1,::1}" \
          "$QWEN_BIN_PATH" update && update_ok=1
      else
        NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" "$QWEN_BIN_PATH" update && update_ok=1
      fi
      if [[ "$update_ok" != 1 ]]; then
        printf '错误: qwen update 失败。可用 QWEN_UPDATE_PROXY=<url> 覆盖代理（off 禁用），或 --skip-update / QWEN_SKIP_UPDATE=1 跳过更新仅同步配置。\n' >&2
        exit 1
      fi
    fi
  fi
fi

# --- 1. 合并设置 + 注入 HARNESS_CONFIG_ROOT ---
QWEN_SYNC_DRY_RUN="$DRY_RUN" python3 - "$TEMPLATE" "$TARGET" "$SCRIPT_DIR" <<'PY'
import copy, json, os, sys, tempfile
from datetime import datetime

template_path, target_path, repo_root = sys.argv[1:4]
dry_run = os.environ.get("QWEN_SYNC_DRY_RUN") == "1"

with open(template_path, encoding="utf-8") as f:
    template = json.load(f)

existing = {}
if os.path.exists(target_path):
    with open(target_path, encoding="utf-8") as f:
        text = f.read()
    if text.strip():
        try:
            existing = json.loads(text)
        except json.JSONDecodeError as e:
            sys.exit(f"错误: 现有配置 {target_path} 不是标准 JSON（若手写了 // 注释请先移除）: {e}")
    if not isinstance(existing, dict):
        sys.exit(f"错误: {target_path} 顶层不是 JSON 对象")

def merge(base, override):
    out = dict(base)
    for k, v in override.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = merge(out[k], v)
        else:
            out[k] = v
    return out

# 深拷贝，避免合并结果与 existing 共享子对象导致变更检测失效
merged = merge(copy.deepcopy(existing), template)
env = merged.setdefault("env", {})
if not isinstance(env, dict):
    sys.exit("错误: 现有配置的 env 字段不是对象，无法注入 HARNESS_CONFIG_ROOT")
env["HARNESS_CONFIG_ROOT"] = repo_root

# skills.directories 注入仓库 skills/ 绝对路径（保留用户已有的其他目录）
skills_dir = os.path.join(repo_root, "skills")
skills = merged.setdefault("skills", {})
if not isinstance(skills, dict):
    sys.exit("错误: 现有配置的 skills 字段不是对象，无法注入 skills.directories")
dirs = skills.setdefault("directories", [])
if not isinstance(dirs, list):
    sys.exit("错误: 现有配置的 skills.directories 不是数组，无法注入")
if skills_dir not in dirs:
    dirs.append(skills_dir)

# cliproxyapi 懒加载 hook：按 name 管理自有条目，保留其他 hooks。
hooks = merged.setdefault("hooks", {})
if not isinstance(hooks, dict):
    sys.exit("错误: 现有配置的 hooks 字段不是对象，无法注入 cliproxyapi hooks")
hook_script = os.path.join(repo_root, "qwen", "extensions", "cliproxyapi", "scripts", "hook.sh")

def drop_named_hook(event, *names):
    groups = hooks.setdefault(event, [])
    if not isinstance(groups, list):
        sys.exit(f"错误: 现有配置的 hooks.{event} 不是数组")
    for g in groups:
        if isinstance(g, dict) and isinstance(g.get("hooks"), list):
            g["hooks"] = [h for h in g["hooks"] if not (isinstance(h, dict) and h.get("name") in names)]
    groups[:] = [g for g in groups if isinstance(g, dict) and g.get("hooks")]

# 代理改为懒加载、Qwen/Pi 共用且退出不自动回收：只保留 SessionStart 拉起；
# 按名清理旧版 codex-proxy-* hooks 与旧的 SessionEnd cliproxyapi-end（防止 Qwen 退出杀掉 Pi 正在使用的代理）
for event in ("SessionStart", "SessionEnd"):
    drop_named_hook(event, "codex-proxy-start", "codex-proxy-end", "cliproxyapi-end")

hook_cmd = f'bash "{hook_script}"'
drop_named_hook("SessionStart", "cliproxyapi-start")
groups = hooks.setdefault("SessionStart", [])
groups.append({"hooks": [{"type": "command", "name": "cliproxyapi-start", "command": hook_cmd + " start"}]})

# comfyui-draw /draw 已迁 Mods（扩展自带 hooks/register.js，需 experimental.mods）：
# 这里只清理旧版按名注入的 classic hooks（comfyui-draw-*），不再注入新条目
for event in ("UserPromptExpansion", "PreToolUse"):
    groups = hooks.setdefault(event, [])
    if isinstance(groups, list):
        for g in groups:
            if isinstance(g, dict) and isinstance(g.get("hooks"), list):
                g["hooks"] = [h for h in g["hooks"] if not (isinstance(h, dict) and isinstance(h.get("name"), str) and h["name"].startswith("comfyui-draw-"))]
        groups[:] = [g for g in groups if isinstance(g, dict) and g.get("hooks")]

changed = sorted(k for k in merged if existing.get(k) != merged[k])

if dry_run:
    print(f"[dry-run] 设置目标: {target_path}")
    print(f"[dry-run] 将变更的顶层键: {', '.join(changed) or '（无变更）'}")
    print(f"[dry-run] 将注入 env.HARNESS_CONFIG_ROOT = {repo_root}")
    print(f"[dry-run] 将确保 skills.directories 含 {skills_dir}")
    print(f"[dry-run] 将注入 cliproxyapi 懒加载 SessionStart hook（退出不回收），清理旧版 codex-proxy / cliproxyapi-end hooks")
    print(f"[dry-run] 将清理 comfyui-draw 旧版 classic hooks（已迁 Mods）")
    sys.exit(0)

if merged == existing:
    print(f"设置已与模板一致，无需写入: {target_path}")
    sys.exit(0)

target_dir = os.path.dirname(target_path) or "."
os.makedirs(target_dir, exist_ok=True)

backup_path = None
if os.path.exists(target_path):
    backup_path = f"{target_path}.bak.{datetime.now():%Y%m%d-%H%M%S}"
    with open(target_path, "rb") as src, open(backup_path, "wb") as dst:
        dst.write(src.read())
    os.chmod(backup_path, 0o600)

fd, tmp_path = tempfile.mkstemp(dir=target_dir, prefix=".settings-", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(merged, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, target_path)
except BaseException:
    os.unlink(tmp_path)
    raise

print(f"设置已写入: {target_path}（权限 600）")
if backup_path:
    print(f"已备份: {backup_path}")
print(f"同步的顶层键: {', '.join(changed) or '（无变更）'}")
PY

# --- 1b. 迁移旧状态目录 codex-proxy → cliproxyapi（扩展改名；幂等，仅在旧目录存在且新目录不存在时执行） ---
QWEN_SYNC_DRY_RUN="$DRY_RUN" python3 - "$NATIVE_EXT_SRC" "$(dirname "$TARGET")" <<'PY'
import importlib.util, os, sys

ext_src, state_base = sys.argv[1:3]
dry_run = os.environ.get("QWEN_SYNC_DRY_RUN") == "1"
old_dir = os.path.join(state_base, "codex-proxy")
new_dir = os.path.join(state_base, "cliproxyapi")

# 旧目录必须是真实目录（不跟随软链，不碰用户自建链接）
if not os.path.isdir(old_dir) or os.path.islink(old_dir):
    sys.exit(0)
if os.path.lexists(new_dir):
    print(f"跳过状态目录迁移：{new_dir} 已存在（旧目录 {old_dir} 保留，请手动处理）")
    sys.exit(0)

if dry_run:
    print(f"[dry-run] 状态目录：{old_dir} → {new_dir}（含停止运行中的旧 proxy、改写 config.yaml 的 auth-dir）")
    sys.exit(0)

# 复用 manager.py 的进程指纹验证 / SIGKILL 升级逻辑，温和停止旧目录下运行中的 proxy
spec = importlib.util.spec_from_file_location(
    "cliproxyapi_manager", os.path.join(ext_src, "cliproxyapi", "scripts", "manager.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m.STATE = old_dir
m.LOCK = os.path.join(old_dir, "lock")
m.PROXY_PID = os.path.join(old_dir, "proxy.pid")
m.WATCHDOG_PID = os.path.join(old_dir, "watchdog.pid")
try:
    m.locked(m.stop_proxy)
except Exception as e:
    print(f"警告: 停止旧 proxy 失败（继续迁移）: {e}", file=sys.stderr)

os.rename(old_dir, new_dir)
print(f"状态目录已迁移: {old_dir} → {new_dir}")

# config.yaml 中的 oauth.auth-dir 若仍指向旧路径，原子替换为新路径（其余配置如 server-id 保持不变）
config = os.path.join(new_dir, "config.yaml")
try:
    with open(config, encoding="utf-8") as f:
        text = f.read()
except OSError:
    text = None
if text is not None:
    old_auth = os.path.join(old_dir, "auth")
    new_auth = os.path.join(new_dir, "auth")
    if old_auth in text:
        m._atomic_write_text(config, text.replace(old_auth, new_auth))
        print(f"config.yaml 的 auth-dir 已改写: {old_auth} → {new_auth}")
PY

# --- 1c. 增量补齐 cliproxyapi config.yaml 的跨机安全基线（旧机器；幂等，无缺失项时零变更） ---
# state 目录锚定 settings.json 所在目录（与 1b 的迁移目标一致）；config.yaml 不存在时 manager.py 静默 no-op
CLIPROXYAPI_STATE_DIR="$(dirname "$TARGET")/cliproxyapi" python3 "$NATIVE_EXT_SRC/cliproxyapi/scripts/manager.py" sync-config \
  $([[ "$DRY_RUN" == 1 ]] && echo "--dry-run")

# --- 2. 插件软链接 ---
source "$SCRIPT_DIR/lib-plugins.sh"
link_plugins "$PLUGINS_SRC" "$EXT_DIR" "$DRY_RUN" "pi-worker"

# --- 3. 注册 qwen shell 片段进 ~/.zshrc ---
QWEN_SYNC_DRY_RUN="$DRY_RUN" python3 - "$SHELL_RC" "$SHELL_SNIPPET" <<'PY'
import os, re, sys, tempfile
from datetime import datetime

rc_path, snippet_path = sys.argv[1:3]
dry_run = os.environ.get("QWEN_SYNC_DRY_RUN") == "1"

start_marker = "# >>> harness-config qwen >>>"
end_marker = "# <<< harness-config qwen <<<"
line = f"[[ -f '{snippet_path}' ]] && source '{snippet_path}'"
block = f"{start_marker}\n{line}\n{end_marker}"

existing = ""
if os.path.exists(rc_path):
    with open(rc_path, encoding="utf-8") as f:
        existing = f.read()

pattern = re.compile(re.escape(start_marker) + r".*?" + re.escape(end_marker), re.DOTALL)
if pattern.search(existing):
    updated = pattern.sub(lambda m: block, existing, count=1)
else:
    sep = "" if (not existing or existing.endswith("\n")) else "\n"
    updated = existing + sep + "\n" + block + "\n"

if updated == existing:
    print(f"shell 注册已是最新，无需写入: {rc_path}")
    sys.exit(0)

if dry_run:
    print(f"[dry-run] shell 注册目标: {rc_path}")
    print(f"[dry-run] 将写入/更新标记块，source: {snippet_path}")
    sys.exit(0)

backup_path = None
if os.path.exists(rc_path):
    backup_path = f"{rc_path}.bak.{datetime.now():%Y%m%d-%H%M%S}"
    with open(rc_path, "rb") as src, open(backup_path, "wb") as dst:
        dst.write(src.read())

rc_dir = os.path.dirname(rc_path) or "."
os.makedirs(rc_dir, exist_ok=True)
fd, tmp_path = tempfile.mkstemp(dir=rc_dir, prefix=".zshrc-", suffix=".tmp")
try:
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(updated)
    if os.path.exists(rc_path):
        os.chmod(tmp_path, os.stat(rc_path).st_mode & 0o777)
    os.replace(tmp_path, rc_path)
except BaseException:
    os.unlink(tmp_path)
    raise

print(f"shell 注册已写入: {rc_path}")
if backup_path:
    print(f"已备份: {backup_path}")
PY

# --- 4. 全局 QWEN.md 软链接 ---
if [[ -L "$GLOBAL_MD_TARGET" ]]; then
  if [[ "$(readlink "$GLOBAL_MD_TARGET")" == "$GLOBAL_MD_SRC" ]]; then
    echo "全局 QWEN.md：链接已正确"
  elif [[ "$DRY_RUN" == 1 ]]; then
    echo "[dry-run] 全局 QWEN.md：重指链接 → $GLOBAL_MD_SRC"
  else
    ln -sfn "$GLOBAL_MD_SRC" "$GLOBAL_MD_TARGET"
    echo "全局 QWEN.md：链接已重指 → $GLOBAL_MD_SRC"
  fi
elif [[ -e "$GLOBAL_MD_TARGET" ]]; then
  echo "警告: $GLOBAL_MD_TARGET 已存在且不是软链接，跳过（请手动处理）" >&2
elif [[ "$DRY_RUN" == 1 ]]; then
  echo "[dry-run] 全局 QWEN.md：新建链接 → $GLOBAL_MD_SRC"
else
  mkdir -p "$(dirname "$GLOBAL_MD_TARGET")"
  ln -s "$GLOBAL_MD_SRC" "$GLOBAL_MD_TARGET"
  echo "全局 QWEN.md：已链接 → $GLOBAL_MD_SRC"
fi

# --- 5. subagent 定义软链接 ---
if [[ -d "$AGENTS_SRC" ]]; then
  [[ "$DRY_RUN" == 1 ]] || mkdir -p "$AGENTS_DIR"
  for agent_file in "$AGENTS_SRC"/*.md; do
    [[ -f "$agent_file" ]] || continue
    name="$(basename "$agent_file")"
    link="$AGENTS_DIR/$name"
    if [[ -L "$link" ]]; then
      if [[ "$(readlink "$link")" == "$agent_file" ]]; then
        echo "agent ${name}：链接已正确"
      elif [[ "$DRY_RUN" == 1 ]]; then
        echo "[dry-run] agent ${name}：重指链接 → $agent_file"
      else
        ln -sfn "$agent_file" "$link"
        echo "agent ${name}：链接已重指 → $agent_file"
      fi
    elif [[ -e "$link" ]]; then
      echo "警告: $link 已存在且不是软链接，跳过（请手动处理）" >&2
    elif [[ "$DRY_RUN" == 1 ]]; then
      echo "[dry-run] agent ${name}：新建链接 → $agent_file"
    else
      ln -s "$agent_file" "$link"
      echo "agent ${name}：已链接 → $agent_file"
    fi
  done
else
  echo "（无 qwen/agents/ 目录，跳过 agent 链接）"
fi

# --- 6. 原生 extension 软链接 ---
if [[ -d "$NATIVE_EXT_SRC" ]]; then
  [[ "$DRY_RUN" == 1 ]] || mkdir -p "$EXT_DIR"
  for ext_path in "$NATIVE_EXT_SRC"/*/; do
    ext_path="${ext_path%/}"
    [[ -d "$ext_path" ]] || continue
    name="$(basename "$ext_path")"
    if [[ ! -f "$ext_path/qwen-extension.json" ]]; then
      echo "跳过 ${name}：缺少 qwen-extension.json"
      continue
    fi
    link="$EXT_DIR/$name"
    if [[ -L "$link" ]]; then
      if [[ "$(readlink "$link")" == "$ext_path" ]]; then
        echo "extension ${name}：链接已正确"
      elif [[ "$DRY_RUN" == 1 ]]; then
        echo "[dry-run] extension ${name}：重指链接 → $ext_path"
      else
        ln -sfn "$ext_path" "$link"
        echo "extension ${name}：链接已重指 → $ext_path"
      fi
    elif [[ -e "$link" ]]; then
      echo "警告: $link 已存在且不是软链接，跳过（请手动处理）" >&2
    elif [[ "$DRY_RUN" == 1 ]]; then
      echo "[dry-run] extension ${name}：新建链接 → $ext_path"
    else
      ln -s "$ext_path" "$link"
      echo "extension ${name}：已链接 → $ext_path"
    fi
  done
else
  echo "（无 qwen/extensions/ 目录，跳过原生 extension 链接）"
fi

# --- 7. 清理旧版 codex-proxy extension 软链 ---
# 扩展已改名为 cliproxyapi；仅移除指向仓内旧路径的软链（含断链），真实目录或指向他处的链接不动
legacy_link="$EXT_DIR/codex-proxy"
legacy_target="$NATIVE_EXT_SRC/codex-proxy"
if [[ -L "$legacy_link" && "$(readlink "$legacy_link")" == "$legacy_target" ]]; then
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "[dry-run] extension codex-proxy：清理旧软链 ${legacy_link}（已改名 cliproxyapi）"
  else
    rm "$legacy_link"
    echo "extension codex-proxy：已清理旧软链（已改名 cliproxyapi）"
  fi
fi

if [[ "$DRY_RUN" == 1 ]]; then
  echo "预览完成，未做任何写入。"
else
  echo "完成。重启 Qwen Code（或 /reload-plugins）使设置/插件变更生效；新开终端使 qwen 主题包装生效；全局 QWEN.md 与 agent 定义新会话即加载。"
fi
