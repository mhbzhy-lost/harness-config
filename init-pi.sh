#!/usr/bin/env bash
# init-pi.sh — 将仓库中的 Pi 专属配置、全局指令、扩展、快捷键、shell 包装与跨运行时插件同步到本机：
#   0. 按 pi/version.json 精确锁定对齐本机 Pi 主版本（npm install -g <package>@<version>；--skip-install / PI_SKIP_INSTALL=1 跳过，
#      安装源强制为官方 https://registry.npmjs.org、不继承本机 npm 配置，阿里/镜像源直接报错退出；PI_NPM_REGISTRY 仅可覆盖为非阿里合规源）
#   1. pi/settings.json 深度合并进 ~/.pi/agent/settings.json，按序注入仓内 pi/extensions/* 与 skills/（保留本机配置与其他扩展）
#      并对共用状态目录 ~/.qwen/cliproxyapi/config.yaml 增量补齐 Antigravity 防风控基线（manager.py sync-config）
#   2. pi/keybindings.json 软链接为 ~/.pi/agent/keybindings.json
#   3. pi/GLOBAL.md 软链接为 ~/.pi/agent/AGENTS.md（全局指令，跨机同步）
#   3b. pi/agents/*.md 逐文件软链接进 ~/.pi/agent/agents/（自定义 subagent 角色，如只读 harness-evaluator）
#   4. plugins/* 逐插件软链接进 ~/.agents/plugins/（复用 lib-plugins.sh）
#   5. pi/shell.zsh 注册 source 进 ~/.zshrc（标记块，幂等；接入 session-owner launcher）
#   6. 探测本机 @earendil-works/pi-coding-agent 包路径，软链接 docs/examples/schemas/README.md 到 .agents/skills/pi-docs/
#   7. 幂等清理旧版遗留的 ~/.pi/agent/bin/apply_patch（apply_patch 已改为纯 TS 扩展，fd/rg 由 Pi 原生管理）
# 模型/提供商/认证/密钥均为 per-machine 配置，不在同步范围。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/pi/settings.json"
KEYBINDINGS_SRC="$SCRIPT_DIR/pi/keybindings.json"
GLOBAL_MD_SRC="$SCRIPT_DIR/pi/GLOBAL.md"
SHELL_SNIPPET="$SCRIPT_DIR/pi/shell.zsh"
EXTENSIONS_SRC="$SCRIPT_DIR/pi/extensions"
AGENTS_SRC="$SCRIPT_DIR/pi/agents"
SKILLS_SRC="$SCRIPT_DIR/skills"
PLUGINS_SRC="$SCRIPT_DIR/plugins"

AGENT_DIR="${PI_AGENT_DIR:-${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}}"
SETTINGS_TARGET="${PI_SETTINGS_PATH:-$AGENT_DIR/settings.json}"
KEYBINDINGS_TARGET="${PI_KEYBINDINGS_PATH:-$AGENT_DIR/keybindings.json}"
GLOBAL_MD_TARGET="${PI_GLOBAL_MD:-$AGENT_DIR/AGENTS.md}"
AGENTS_DIR="${PI_AGENTS_DIR:-$AGENT_DIR/agents}"
APPLY_PATCH_TARGET="$AGENT_DIR/bin/apply_patch"
PI_PLUGINS_TARGET="${PI_PLUGINS_DIR:-$HOME/.agents/plugins}"
SHELL_RC="${PI_SHELL_RC:-$HOME/.zshrc}"
PI_DOCS_SKILL_TARGET="${PI_DOCS_SKILL_DIR:-$SCRIPT_DIR/.agents/skills/pi-docs}"
VERSION_LOCK_SRC="$SCRIPT_DIR/pi/version.json"
DETECT_PI_PKG="$SCRIPT_DIR/pi/scripts/detect-pi-package.py"
DRY_RUN=0
SKIP_INSTALL="${PI_SKIP_INSTALL:-0}"

# Pi 依赖严格走官方 npm 源：不继承本机 ~/.npmrc 的默认阿里源；PI_NPM_REGISTRY 仅允许覆盖为非阿里/非镜像的 http(s) 合规源（见下方校验）
PI_OFFICIAL_NPM_REGISTRY="https://registry.npmjs.org"
EFFECTIVE_PI_NPM_REGISTRY="${PI_NPM_REGISTRY:-$PI_OFFICIAL_NPM_REGISTRY}"

usage() {
  cat <<EOF
用法: ./init-pi.sh [--dry-run] [--skip-install]

将仓库中的 Pi 设置模板、全局指令、扩展、快捷键、subagent 角色、shell 包装与跨运行时插件同步到本机，
并按 pi/version.json 自动对齐本机 Pi 主版本（精确锁版）。
  --dry-run       只预览将发生的变更，不写入
  --skip-install  跳过 Pi 本体版本对齐（仅同步配置，不调用 npm）
  -h, --help      显示本帮助

环境变量:
  PI_AGENT_DIR        覆盖 Pi 配置根目录（默认 \$PI_CODING_AGENT_DIR 或 ~/.pi/agent）
  PI_SETTINGS_PATH    覆盖 settings.json 路径（默认 \$PI_AGENT_DIR/settings.json）
  PI_KEYBINDINGS_PATH 覆盖 keybindings.json 路径（默认 \$PI_AGENT_DIR/keybindings.json）
  PI_GLOBAL_MD        覆盖全局 AGENTS.md 链接目标（默认 \$PI_AGENT_DIR/AGENTS.md）
  PI_AGENTS_DIR       覆盖 subagent 角色定义链接目录（默认 \$PI_AGENT_DIR/agents）
  PI_PLUGINS_DIR      覆盖跨运行时插件链接目录（默认 ~/.agents/plugins）
  PI_SHELL_RC         覆盖 shell 注册目标（默认 ~/.zshrc）
  PI_PACKAGE_DIR      指定本机 @earendil-works/pi-coding-agent 包目录（默认自动探测）
  PI_DOCS_SKILL_DIR   覆盖 pi-docs 文档软链落点（默认 <仓库根>/.agents/skills/pi-docs）
  PI_SKIP_INSTALL     设为 1 时等效 --skip-install，跳过 Pi 本体版本对齐
  PI_NPM_REGISTRY     可选覆盖 npm registry（仅接受 http/https 的非阿里/非镜像合规源；默认强制官方 https://registry.npmjs.org，传入阿里/镜像源直接报错退出）
  CLIPROXYAPI_STATE_DIR 覆盖 cliproxyapi 状态目录（默认 ~/.qwen/cliproxyapi；其 config.yaml 存在时增量补齐基线段）
EOF
}

die() { printf '错误: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --skip-install) SKIP_INSTALL=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "未知参数: $1" ;;
  esac
  shift
done

command -v python3 >/dev/null 2>&1 || die "需要 python3"
[[ -f "$TEMPLATE" ]] || die "找不到 Pi 设置模板: $TEMPLATE"
[[ -f "$KEYBINDINGS_SRC" ]] || die "找不到 Pi 快捷键模板: $KEYBINDINGS_SRC"
[[ -f "$GLOBAL_MD_SRC" ]] || die "找不到 Pi 全局指令文件: $GLOBAL_MD_SRC"
[[ -f "$SHELL_SNIPPET" ]] || die "找不到 Pi shell 片段: $SHELL_SNIPPET"
[[ -f "$VERSION_LOCK_SRC" ]] || die "找不到 Pi 版本锁定文件: $VERSION_LOCK_SRC"
[[ -f "$DETECT_PI_PKG" ]] || die "找不到 Pi 包探测脚本: $DETECT_PI_PKG"

# 严格解析 pi/version.json：package 为非空字符串，version 为精确 semver（禁止范围/浮动 tag）
VERSION_LOCK_OUT="$(python3 - "$VERSION_LOCK_SRC" "$EFFECTIVE_PI_NPM_REGISTRY" <<'PY'
import json, re, sys
from urllib.parse import urlsplit

path, registry = sys.argv[1], sys.argv[2]
try:
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
except Exception as e:
    sys.exit(f"错误: 解析 Pi 版本锁定文件失败: {path}: {e}")
if not isinstance(data, dict):
    sys.exit(f"错误: {path} 顶层不是 JSON 对象")
pkg = data.get("package")
ver = data.get("version")
if not isinstance(pkg, str) or not pkg.strip():
    sys.exit(f"错误: {path} 的 package 必须是非空字符串")
if not isinstance(ver, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*", ver):
    sys.exit(f"错误: {path} 的 version 必须是精确 semver（如 1.7.0，禁止 ^/~ 范围或 latest 等浮动 tag）: {ver!r}")

# Pi 依赖严格走官方 npm 源：无论 --dry-run / --skip-install / 本机已锁定版本，只要 PI_NPM_REGISTRY 指向阿里或镜像源就立即拒绝
OFFICIAL_NPM_REGISTRY = "https://registry.npmjs.org"
FORBIDDEN_REGISTRY_HOSTS = ("alibaba-inc.com", "npmmirror.com", "taobao.org", "aliyun.com", "alibabacloud.com")
try:
    parts = urlsplit(registry)
    host = (parts.hostname or "").lower()
except ValueError as e:
    sys.exit(f"错误: PI_NPM_REGISTRY 不是合法 URL（须为 http/https 且含主机名）: {registry!r}: {e}")
if parts.scheme not in ("http", "https") or not host:
    sys.exit(f"错误: PI_NPM_REGISTRY 必须是含 http/https scheme 与主机名的 URL: {registry!r}")
if any(host == d or host.endswith("." + d) for d in FORBIDDEN_REGISTRY_HOSTS):
    sys.exit(f"错误: Pi 依赖严格要求走官方 npm 源（{OFFICIAL_NPM_REGISTRY}），禁止使用阿里或镜像源: {registry}")
print(pkg)
print(ver)
PY
)" || die "Pi 版本锁定文件校验失败，或 PI_NPM_REGISTRY 不合规（Pi 依赖严格走官方源 https://registry.npmjs.org，禁止阿里/镜像源）"
{ IFS= read -r PI_LOCKED_PACKAGE; IFS= read -r PI_LOCKED_VERSION; } <<< "$VERSION_LOCK_OUT"

# 探测本机 Pi 包：输出 root/name/version 三行到全局变量（未找到时置空）
PI_PKG_ROOT=""
PI_PKG_NAME=""
PI_PKG_VERSION=""
probe_pi_package() {
  local out
  out="$(python3 "$DETECT_PI_PKG" "${PI_PACKAGE_DIR:-}" "$PI_LOCKED_PACKAGE")"
  PI_PKG_ROOT=""; PI_PKG_NAME=""; PI_PKG_VERSION=""
  if [[ -n "$out" ]]; then
    { IFS= read -r PI_PKG_ROOT; IFS= read -r PI_PKG_NAME; IFS= read -r PI_PKG_VERSION; } <<< "$out"
  fi
}

# --- 0. 对齐 Pi 本体锁定版本（pi/version.json；幂等，已锁定时零联网） ---
if [[ "$SKIP_INSTALL" == "1" ]]; then
  echo "Pi 本体：已跳过版本对齐（--skip-install / PI_SKIP_INSTALL=1）"
  probe_pi_package
else
  probe_pi_package
  if [[ "$PI_PKG_NAME" == "$PI_LOCKED_PACKAGE" && "$PI_PKG_VERSION" == "$PI_LOCKED_VERSION" ]]; then
    echo "Pi 本体：已锁定为 ${PI_LOCKED_PACKAGE}@${PI_LOCKED_VERSION}，无需安装"
  else
    # 始终显式传 --registry 且置于 --no-audit --no-fund 之后（保持 args[2] 为 <pkg>@<ver>），不继承本机 npm 配置的阿里源
    INSTALL_CMD=(npm install -g "${PI_LOCKED_PACKAGE}@${PI_LOCKED_VERSION}" --no-audit --no-fund --registry "$EFFECTIVE_PI_NPM_REGISTRY")
    CURRENT_DESC="未安装"
    if [[ -n "$PI_PKG_ROOT" ]]; then
      CURRENT_DESC="${PI_PKG_NAME}@${PI_PKG_VERSION}（${PI_PKG_ROOT}）"
    fi
    if [[ "$DRY_RUN" == 1 ]]; then
      echo "[dry-run] Pi 本体：当前 ${CURRENT_DESC}，目标 ${PI_LOCKED_PACKAGE}@${PI_LOCKED_VERSION}；将运行: ${INSTALL_CMD[*]}"
    else
      command -v npm >/dev/null 2>&1 || die "需要 npm 以安装 ${PI_LOCKED_PACKAGE}@${PI_LOCKED_VERSION}（可用 --skip-install 仅同步配置）"
      echo "Pi 本体：安装 ${PI_LOCKED_PACKAGE}@${PI_LOCKED_VERSION}（当前 ${CURRENT_DESC}；安装源 ${EFFECTIVE_PI_NPM_REGISTRY}）"
      if ! "${INSTALL_CMD[@]}"; then
        printf '错误: 从 %s 安装 %s@%s 失败。Pi 依赖严格走官方 npm 源（禁止阿里源），请检查到 https://registry.npmjs.org 的网络/代理连通性；或通过 PI_NPM_REGISTRY 指定非阿里合规代理源重试；或用 --skip-install（或 PI_SKIP_INSTALL=1）仅同步配置。\n' \
          "$EFFECTIVE_PI_NPM_REGISTRY" "$PI_LOCKED_PACKAGE" "$PI_LOCKED_VERSION" >&2
        exit 1
      fi
      probe_pi_package
      if [[ "$PI_PKG_NAME" == "$PI_LOCKED_PACKAGE" && "$PI_PKG_VERSION" == "$PI_LOCKED_VERSION" ]]; then
        echo "Pi 本体：已对齐到 ${PI_LOCKED_PACKAGE}@${PI_LOCKED_VERSION}（${PI_PKG_ROOT}）"
      elif [[ -n "$PI_PKG_ROOT" ]]; then
        printf '警告: 安装完成后探测到的 Pi 包仍为 %s@%s（路径 %s），不是目标 %s@%s；可能 PATH 中存在更高优先级的旧 pi 二进制，或 PI_PACKAGE_DIR 指向旧包，请检查。\n' \
          "$PI_PKG_NAME" "$PI_PKG_VERSION" "$PI_PKG_ROOT" "$PI_LOCKED_PACKAGE" "$PI_LOCKED_VERSION" >&2
      else
        printf '警告: 安装完成后仍未探测到 Pi 包（目标 %s@%s）；请检查 npm 全局 bin 是否在 PATH 中，或传 PI_PACKAGE_DIR=<包目录>。\n' \
          "$PI_LOCKED_PACKAGE" "$PI_LOCKED_VERSION" >&2
      fi
    fi
  fi
fi

# --- 1. 合并 pi/settings.json + 注入受管 pi/extensions/* 与 skills/ ---
PI_SYNC_DRY_RUN="$DRY_RUN" python3 - "$TEMPLATE" "$SETTINGS_TARGET" "$EXTENSIONS_SRC" "$SKILLS_SRC" <<'PY'
import copy, json, os, sys, tempfile
from datetime import datetime

template_path, target_path, extensions_dir, skills_dir = sys.argv[1:5]
dry_run = os.environ.get("PI_SYNC_DRY_RUN") == "1"

# 受管扩展加载顺序：ask-user-question / dcp / subagents 位于 compact-tools 之前，确保自定义渲染器优先于通用兜底。
MANAGED_EXTENSIONS = [
    "agent-plugins",
    "cliproxyapi",
    "ask-user-question",
    "dcp",
    "subagents",
    "compact-tools",
    "output-guard",
    "apply-patch",
    "bash-cwd",
    "bash-async",
    "endpoint-fallback",
    "network-recovery",
    "security-gates",
    "session-owner",
    "tool-timing",
    "tui-lite",
]

# 已退役的受管扩展：仓内不再提供，重跑脚本时按路径后缀从本机 settings 中剔除，保留其余非受管条目
RETIRED_EXTENSIONS = [
    "openai-proxy",
]

# 已退役的默认工具：重跑脚本时从本机 defaultTools 剔除，同时保留用户自定义条目
RETIRED_DEFAULT_TOOLS = ["+tool_search"]

managed_entries = []
managed_suffixes = []
for name in MANAGED_EXTENSIONS:
    entry = os.path.join(extensions_dir, name, f"{name}.ts")
    if not os.path.isfile(entry):
        sys.exit(f"错误: 缺少受管扩展入口文件（须与扩展名一致）: {entry}")
    managed_entries.append(entry)
    managed_suffixes.append(f"/pi/extensions/{name}/{name}.ts")
retired_suffixes = [f"/pi/extensions/{name}/{name}.ts" for name in RETIRED_EXTENSIONS]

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
            sys.exit(f"错误: 现有配置 {target_path} 不是标准 JSON: {e}")
    if not isinstance(existing, dict):
        sys.exit(f"错误: {target_path} 顶层不是 JSON 对象")

PACKAGE_ALIASES = {
    ("git", "github.com/mhbzhy-lost/pi-dcp-migrate"): ("git", "github.com/mhbzhy-lost/pi-dcp"),
}

def package_identity(spec):
    if not isinstance(spec, str):
        return None
    if spec.startswith("npm:"):
        body = spec[4:]
        if not body:
            return None
        if body.startswith("@"):
            slash = body.find("/")
            if slash == -1:
                return None
            at = body.find("@", slash + 1)
            ident = ("npm", body[:at] if at != -1 else body)
            return PACKAGE_ALIASES.get(ident, ident)
        at = body.find("@")
        ident = ("npm", body[:at] if at != -1 else body)
        return PACKAGE_ALIASES.get(ident, ident)
    if spec.startswith("git:") or spec.startswith("https://") or spec.startswith("http://"):
        body = spec
        for prefix in ("git:", "https://", "http://"):
            if body.startswith(prefix):
                body = body[len(prefix):]
                break
        if body.startswith("git@"):
            body = body[4:].replace(":", "/", 1)
        at = body.rfind("@")
        slash = body.rfind("/")
        if at > slash:
            body = body[:at]
        if "#" in body:
            body = body.split("#", 1)[0]
        body = body.rstrip("/")
        if body.endswith(".git"):
            body = body[:-4]
        if not body:
            return None
        ident = ("git", body.lower())
        return PACKAGE_ALIASES.get(ident, ident)
    return None

def merge_packages(base_list, template_list):
    if not isinstance(base_list, list):
        sys.exit(f"错误: 现有配置 {target_path} 的 packages 字段不是数组，无法合并")
    out = copy.deepcopy(base_list)
    for item in template_list:
        src = item.get("source") if isinstance(item, dict) else item
        pkg_id = package_identity(src)
        matched = False
        keep_idx = None
        for i, existing_item in enumerate(out):
            if existing_item == item:
                matched = True
                keep_idx = i
                break
            existing_src = existing_item.get("source") if isinstance(existing_item, dict) else existing_item
            if pkg_id and package_identity(existing_src) == pkg_id:
                if isinstance(existing_item, dict) and isinstance(item, dict):
                    updated_item = dict(existing_item)
                    updated_item.update(copy.deepcopy(item))
                    out[i] = updated_item
                elif isinstance(existing_item, dict) and isinstance(src, str):
                    updated_item = dict(existing_item)
                    updated_item["source"] = src
                    out[i] = updated_item
                else:
                    out[i] = copy.deepcopy(item)
                matched = True
                keep_idx = i
                break
        if matched and pkg_id:
            out = [
                el for j, el in enumerate(out)
                if j == keep_idx or package_identity(el.get("source") if isinstance(el, dict) else el) != pkg_id
            ]
        elif not matched:
            out.append(copy.deepcopy(item))
    return out

def merge(base, override):
    out = dict(base)
    for k, v in override.items():
        if k == "defaultTools" and isinstance(v, list):
            current = [
                item for item in (out.get(k) if isinstance(out.get(k), list) else [])
                if item not in RETIRED_DEFAULT_TOOLS
            ]
            for item in v:
                if item not in current:
                    current.append(item)
            out[k] = current
        elif k == "packages" and isinstance(v, list):
            out[k] = merge_packages(out.get(k, []), v)
        elif isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = merge(out[k], v)
        else:
            out[k] = v
    return out

merged = merge(copy.deepcopy(existing), template)

# 合并 extensions：保留本机已有非受管扩展与内置 selector，替换旧路径受管条目并按固定顺序注入本仓扩展。
existing_exts = merged.get("extensions", [])
if not isinstance(existing_exts, list):
    sys.exit(f"错误: 现有配置 {target_path} 的 extensions 字段不是数组，无法注入")

def is_managed_ext(item):
    if not isinstance(item, str):
        return False
    normalized = item.replace("\\", "/")
    return (normalized in managed_entries
            or any(normalized.endswith(s) for s in managed_suffixes)
            or any(normalized.endswith(s) for s in retired_suffixes))

preserved = [item for item in existing_exts if not is_managed_ext(item)]
merged["extensions"] = preserved + managed_entries

# 合并 skills：确保包含仓库 skills/ 绝对路径，保留本机已有其他条目
existing_skills = merged.get("skills", [])
if not isinstance(existing_skills, list):
    sys.exit(f"错误: 现有配置 {target_path} 的 skills 字段不是数组，无法注入")
if skills_dir not in existing_skills:
    existing_skills = list(existing_skills) + [skills_dir]
merged["skills"] = existing_skills

changed = sorted(k for k in merged if existing.get(k) != merged[k])

if merged == existing and os.path.exists(target_path):
    print(f"Pi 设置已与模板一致，无需写入: {target_path}")
    sys.exit(0)

if dry_run:
    print(f"[dry-run] Pi 设置目标: {target_path}")
    print(f"[dry-run] 将变更的顶层键: {', '.join(changed) or '（无变更）'}")
    print(f"[dry-run] 将确保 extensions 含 {len(managed_entries)} 个仓内扩展（保留既有本机扩展）")
    print(f"[dry-run] 将确保 skills 含 {skills_dir}")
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

print(f"Pi 设置已写入: {target_path}（权限 600）")
if backup_path:
    print(f"已备份: {backup_path}")
print(f"同步的顶层键: {', '.join(changed) or '（无变更）'}")
PY

# --- 1b. 增量补齐 cliproxyapi config.yaml 跨机安全基线（与 Qwen 共用状态目录；幂等，无 config.yaml 时静默 no-op） ---
# 遵循 CLIPROXYAPI_STATE_DIR（默认 ~/.qwen/cliproxyapi），与 pi/extensions/cliproxyapi 扩展保持一致
CLIPROXYAPI_STATE_DIR="${CLIPROXYAPI_STATE_DIR:-$HOME/.qwen/cliproxyapi}" python3 \
  "$SCRIPT_DIR/qwen/extensions/cliproxyapi/scripts/manager.py" sync-config $([[ "$DRY_RUN" == 1 ]] && echo "--dry-run")

# --- 2. 软链接 pi/keybindings.json ---
if [[ -L "$KEYBINDINGS_TARGET" ]]; then
  if [[ "$(readlink "$KEYBINDINGS_TARGET")" == "$KEYBINDINGS_SRC" ]]; then
    echo "Pi 快捷键：链接已正确"
  elif [[ "$DRY_RUN" == 1 ]]; then
    echo "[dry-run] Pi 快捷键：重指链接 → $KEYBINDINGS_SRC"
  else
    ln -sfn "$KEYBINDINGS_SRC" "$KEYBINDINGS_TARGET"
    echo "Pi 快捷键：链接已重指 → $KEYBINDINGS_SRC"
  fi
elif [[ -e "$KEYBINDINGS_TARGET" ]]; then
  echo "警告: $KEYBINDINGS_TARGET 已存在且不是软链接，跳过（请手动处理）" >&2
elif [[ "$DRY_RUN" == 1 ]]; then
  echo "[dry-run] Pi 快捷键：新建链接 → $KEYBINDINGS_SRC"
else
  mkdir -p "$(dirname "$KEYBINDINGS_TARGET")"
  ln -s "$KEYBINDINGS_SRC" "$KEYBINDINGS_TARGET"
  echo "Pi 快捷键：已链接 → $KEYBINDINGS_SRC"
fi

# --- 3. 软链接 pi/GLOBAL.md → ~/.pi/agent/AGENTS.md ---
if [[ -L "$GLOBAL_MD_TARGET" ]]; then
  if [[ "$(readlink "$GLOBAL_MD_TARGET")" == "$GLOBAL_MD_SRC" ]]; then
    echo "Pi 全局指令：链接已正确"
  elif [[ "$DRY_RUN" == 1 ]]; then
    echo "[dry-run] Pi 全局指令：重指链接 → $GLOBAL_MD_SRC"
  else
    ln -sfn "$GLOBAL_MD_SRC" "$GLOBAL_MD_TARGET"
    echo "Pi 全局指令：链接已重指 → $GLOBAL_MD_SRC"
  fi
elif [[ -e "$GLOBAL_MD_TARGET" ]]; then
  echo "警告: $GLOBAL_MD_TARGET 已存在且不是软链接，跳过（请手动处理）" >&2
elif [[ "$DRY_RUN" == 1 ]]; then
  echo "[dry-run] Pi 全局指令：新建链接 → $GLOBAL_MD_SRC"
else
  mkdir -p "$(dirname "$GLOBAL_MD_TARGET")"
  ln -s "$GLOBAL_MD_SRC" "$GLOBAL_MD_TARGET"
  echo "Pi 全局指令：已链接 → $GLOBAL_MD_SRC"
fi

# --- 3b. pi/agents/*.md 逐文件软链接 → ~/.pi/agent/agents/（自定义 subagent 角色；pi-subagents 原生跟随软链扫描 *.md） ---
# 严格沿用 init-agy.sh 的逐文件写法：不启用 nullglob（避免改变全局 shell 状态），目录为空时跳过；
# --dry-run 零写入（不创建目录）；同名真实文件告警跳过不覆盖；不触碰 pi/settings.json。
if [[ -d "$AGENTS_SRC" ]]; then
  [[ "$DRY_RUN" == 1 ]] || mkdir -p "$AGENTS_DIR"
  for agent_file in "$AGENTS_SRC"/*.md; do
    [[ -f "$agent_file" ]] || continue
    name="$(basename "$agent_file")"
    link="$AGENTS_DIR/$name"
    if [[ -L "$link" ]]; then
      if [[ "$(readlink "$link")" == "$agent_file" ]]; then
        echo "Pi agent ${name}：链接已正确"
      elif [[ "$DRY_RUN" == 1 ]]; then
        echo "[dry-run] Pi agent ${name}：重指链接 → $agent_file"
      else
        ln -sfn "$agent_file" "$link"
        echo "Pi agent ${name}：链接已重指 → $agent_file"
      fi
    elif [[ -e "$link" ]]; then
      echo "警告: $link 已存在且不是软链接，跳过（请手动处理）" >&2
    elif [[ "$DRY_RUN" == 1 ]]; then
      echo "[dry-run] Pi agent ${name}：新建链接 → $agent_file"
    else
      ln -s "$agent_file" "$link"
      echo "Pi agent ${name}：已链接 → $agent_file"
    fi
  done
else
  echo "（无 pi/agents/ 目录，跳过 Pi agent 链接）"
fi

# --- 4. 跨运行时插件软链接（~/.agents/plugins，排除 pi-worker） ---
# 遗留整目录软链接：指向本仓 plugins/ → 升级为逐插件链接；指向别处 → 不动
if [[ -L "$PI_PLUGINS_TARGET" ]]; then
  if [[ "$(readlink "$PI_PLUGINS_TARGET")" != "$PLUGINS_SRC" ]]; then
    die "$PI_PLUGINS_TARGET 是指向别处的软链接（$(readlink "$PI_PLUGINS_TARGET")），请手动处理"
  fi
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "[dry-run] ${PI_PLUGINS_TARGET}：整目录链接升级为真实目录，并逐插件链接："
    for d in "$PLUGINS_SRC"/*/; do
      [[ -f "${d}plugin.json" ]] && echo "[dry-run]   $(basename "${d%/}") → ${d%/}"
    done
  else
    rm "$PI_PLUGINS_TARGET"
    mkdir -p "$PI_PLUGINS_TARGET"
    echo "${PI_PLUGINS_TARGET}：整目录链接已升级为逐插件链接"
  fi
fi

if [[ ! -L "$PI_PLUGINS_TARGET" ]]; then
  source "$SCRIPT_DIR/lib-plugins.sh"
  link_plugins "$PLUGINS_SRC" "$PI_PLUGINS_TARGET" "$DRY_RUN" "pi-worker"
fi

# --- 5. 注册 pi/shell.zsh 进 ~/.zshrc ---
PI_SYNC_DRY_RUN="$DRY_RUN" python3 - "$SHELL_RC" "$SHELL_SNIPPET" <<'PY'
import os, re, sys, tempfile
from datetime import datetime

rc_path, snippet_path = sys.argv[1:3]
dry_run = os.environ.get("PI_SYNC_DRY_RUN") == "1"

start_marker = "# >>> harness-config pi >>>"
end_marker = "# <<< harness-config pi <<<"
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
    print(f"Pi shell 注册已是最新，无需写入: {rc_path}")
    sys.exit(0)

if dry_run:
    print(f"[dry-run] Pi shell 注册目标: {rc_path}")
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

print(f"Pi shell 注册已写入: {rc_path}")
if backup_path:
    print(f"已备份: {backup_path}")
PY

# --- 6. 软链接本机 @earendil-works/pi-coding-agent 文档到 .agents/skills/pi-docs/ ---
# 复用 Step 0 的探测结果（若刚完成安装，则为重新探测后的最新包路径）
if [[ -n "$PI_PKG_ROOT" ]]; then
  [[ "$DRY_RUN" == 1 ]] || mkdir -p "$PI_DOCS_SKILL_TARGET"
  for asset in docs examples schemas README.md; do
    src="$PI_PKG_ROOT/$asset"
    [[ -e "$src" ]] || continue
    dst="$PI_DOCS_SKILL_TARGET/$asset"
    if [[ -L "$dst" ]]; then
      if [[ "$(readlink "$dst")" == "$src" ]]; then
        echo "Pi 文档 ${asset}：链接已正确"
      elif [[ "$DRY_RUN" == 1 ]]; then
        echo "[dry-run] Pi 文档 ${asset}：重指链接 → $src"
      else
        ln -sfn "$src" "$dst"
        echo "Pi 文档 ${asset}：链接已重指 → $src"
      fi
    elif [[ -e "$dst" ]]; then
      echo "警告: $dst 已存在且不是软链接，跳过（请手动处理）" >&2
    elif [[ "$DRY_RUN" == 1 ]]; then
      echo "[dry-run] Pi 文档 ${asset}：新建链接 → $src"
    else
      ln -s "$src" "$dst"
      echo "Pi 文档 ${asset}：已链接 → $src"
    fi
  done
else
  echo "提示: 未找到本机 @earendil-works/pi-coding-agent 包，跳过 ${PI_DOCS_SKILL_TARGET} 文档软链（安装 pi 后重跑 ./init-pi.sh 或传 PI_PACKAGE_DIR=<包目录> 即可）"
fi

# --- 7. 幂等清理旧版遗留的 ~/.pi/agent/bin/apply_patch（仅清理普通文件，保留用户自定义软链/目录） ---
# apply_patch 已由 pi/extensions/apply-patch 以纯 TS 实现，不再依赖任何二进制。
if [[ -L "$APPLY_PATCH_TARGET" || -d "$APPLY_PATCH_TARGET" ]]; then
  echo "警告: $APPLY_PATCH_TARGET 不是受管遗留普通文件，跳过清理（请手动处理）" >&2
elif [[ -f "$APPLY_PATCH_TARGET" ]]; then
  if [[ "$DRY_RUN" == 1 ]]; then
    echo "[dry-run] 清理遗留 Pi 工具 apply_patch：$APPLY_PATCH_TARGET"
  else
    rm -f "$APPLY_PATCH_TARGET"
    echo "已清理遗留 Pi 工具 apply_patch：$APPLY_PATCH_TARGET"
  fi
fi

if [[ "$DRY_RUN" == 1 ]]; then
  echo "预览完成，未做任何写入。"
else
  echo "完成。新开终端（或 source ${SHELL_RC}）使 Pi shell 包装生效，重启 pi 加载设置、全局指令、扩展、subagent 角色、快捷键与插件。"
fi
