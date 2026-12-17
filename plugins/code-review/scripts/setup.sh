#!/usr/bin/env bash
# setup.sh — 幂等安装 code-review 插件锁定的 AST 运行时（web-tree-sitter + tree-sitter-wasm）。
# 只用 package-lock.json 锁定版本；--ignore-scripts 不执行任何安装脚本，除 npm 包外不下载其他资源。
# 跳过条件（三者全部满足）：Node >= engines.node 下限、两个包已安装且为精确锁定版本、关键 .wasm 可读且魔数正确。
# 用法: bash scripts/setup.sh [--force]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FORCE=0
case "${1:-}" in
  --force) FORCE=1 ;;
  -h|--help) echo "用法: bash scripts/setup.sh [--force]"; exit 0 ;;
  "") ;;
  *) echo "错误: 未知参数 $1" >&2; exit 2 ;;
esac

command -v node >/dev/null 2>&1 || { echo "错误: 需要 Node.js >= 22.18.0（未找到 node）" >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "错误: 需要 npm（未找到 npm）" >&2; exit 1; }
[[ -f "$ROOT/package-lock.json" ]] || { echo "错误: 找不到 $ROOT/package-lock.json" >&2; exit 1; }

# 1. Node 版本下限：读取 package.json engines.node（与 src/types.ts 的 MIN_NODE_VERSION 保持一致）
#   Node >= 22.18.0 默认启用 type stripping，src/*.ts 可由 node 直接执行。
PLUGIN_ROOT="$ROOT" node --input-type=commonjs - <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const pkg = JSON.parse(fs.readFileSync(path.join(process.env.PLUGIN_ROOT, "package.json"), "utf8"));
const spec = String((pkg.engines || {}).node || "");
const match = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(spec);
if (!match) {
  console.error(`错误: package.json engines.node 格式不受支持: "${spec}"`);
  process.exit(2);
}
const need = match.slice(1).map(Number);
const cur = process.versions.node.split(".").map(Number);
const ok =
  cur[0] > need[0] ||
  (cur[0] === need[0] && (cur[1] > need[1] || (cur[1] === need[1] && cur[2] >= need[2])));
if (!ok) {
  console.error(`错误: 需要 Node.js ${spec}（type stripping 下限），当前 ${process.versions.node}`);
  process.exit(1);
}
NODE

# 2. 依赖健康检查：退出码 0 表示可跳过安装（--force 时跳过本检查）
dependencies_ready() {
  PLUGIN_ROOT="$ROOT" node --input-type=commonjs - <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.PLUGIN_ROOT;
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const deps = pkg.dependencies || {};
const expected = { "web-tree-sitter": deps["web-tree-sitter"], "tree-sitter-wasm": deps["tree-sitter-wasm"] };
const problems = [];
for (const [name, spec] of Object.entries(expected)) {
  if (!/^\d+\.\d+\.\d+$/.test(String(spec || ""))) {
    console.error(`错误: ${name} 必须精确锁定版本（当前 "${spec}"），不允许 ^/~ 范围`);
    process.exit(2);
  }
}
for (const name of Object.keys(expected)) {
  try {
    const dir = path.join(root, "node_modules", name);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    if (manifest.version !== expected[name]) problems.push(`${name} 已安装 ${manifest.version}，期望 ${expected[name]}`);
  } catch {
    problems.push(`${name} 未安装`);
  }
}
// 运行时入口：ast.ts 经 createRequire 走 web-tree-sitter 的 CJS 入口 web-tree-sitter.cjs（ESM 入口为 web-tree-sitter.js，同一份代码）；
// tree-sitter-wasm 为纯 wasm 包（入口 index.js 仅导出清单，无运行时逻辑）
const entries = [
  "node_modules/web-tree-sitter/web-tree-sitter.cjs",
  "node_modules/web-tree-sitter/web-tree-sitter.js",
];
for (const rel of entries) {
  try {
    fs.accessSync(path.join(root, rel), fs.constants.R_OK);
  } catch {
    problems.push(`${rel} 不可读`);
  }
}
// tree-sitter-wasm@2.x 的文法布局为 out/<lang>/tree-sitter-<lang>.wasm；入口缺失视为未安装
const wasmManifest = path.join(root, "node_modules", "tree-sitter-wasm", "out");
try {
  if (!fs.statSync(wasmManifest).isDirectory()) problems.push("node_modules/tree-sitter-wasm/out 不是目录");
} catch {
  problems.push("node_modules/tree-sitter-wasm/out 不存在");
}
// 关键 .wasm：tree-sitter 核心 + 采样语言文法（web-tree-sitter@0.27.3 自带核心；语法 ABI 15），须可读且为合法 WebAssembly（魔数 \0asm）
const wasms = [
  "node_modules/web-tree-sitter/web-tree-sitter.wasm",
  "node_modules/tree-sitter-wasm/out/typescript/tree-sitter-typescript.wasm",
  "node_modules/tree-sitter-wasm/out/objc/tree-sitter-objc.wasm",
  "node_modules/tree-sitter-wasm/out/dart/tree-sitter-dart.wasm",
  "node_modules/tree-sitter-wasm/out/bash/tree-sitter-bash.wasm",
  "node_modules/tree-sitter-wasm/out/groovy/tree-sitter-groovy.wasm",
  "node_modules/tree-sitter-wasm/out/vue/tree-sitter-vue.wasm",
];
for (const rel of wasms) {
  const file = path.join(root, rel);
  try {
    if (!fs.statSync(file).isFile()) {
      problems.push(`${rel} 不是常规文件`);
      continue;
    }
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(4);
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    if (head.readUInt32BE(0) !== 0x0061736d) problems.push(`${rel} 不是合法 WebAssembly（魔数错误）`);
  } catch {
    problems.push(`${rel} 不可读`);
  }
}
if (problems.length > 0) {
  for (const problem of problems) console.error(`依赖检查: ${problem}`);
  process.exit(1);
}
NODE
}

if [[ "$FORCE" == 0 ]] && dependencies_ready; then
  echo "code-review 依赖已就绪，跳过安装: $ROOT/node_modules"
  exit 0
fi

cd "$ROOT"
npm ci --ignore-scripts --no-audit --no-fund
VERSIONS="$(PLUGIN_ROOT="$ROOT" node --input-type=commonjs -e 'const deps = require(process.env.PLUGIN_ROOT + "/package.json").dependencies; console.log(`web-tree-sitter@${deps["web-tree-sitter"]} + tree-sitter-wasm@${deps["tree-sitter-wasm"]}`)')"
echo "code-review 依赖已安装: $ROOT/node_modules（${VERSIONS}，已忽略安装脚本）"
