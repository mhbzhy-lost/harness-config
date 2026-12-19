// harness-eval/scripts/lib/ir.mjs
// 统一 IR 基础工具：Token 估算、命令摘要、脱敏、只读文件/JSONL/zstd/SQLite 访问、CLI 参数解析。
// 零外部依赖，仅使用 Node.js >= 22 内置模块（ESM）。

import {
  readFileSync, openSync, readSync, closeSync, statSync, existsSync, mkdtempSync, copyFileSync, rmSync,
  readdirSync, realpathSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createRequire } from 'node:module';

/** 评测脚本支持的六大 Harness（固定顺序）。 */
export const SUPPORTED_HARNESSES = Object.freeze(['agy', 'pi', 'qwen', 'claude', 'codex', 'opencode']);
/** 子进程 stdout/stderr 上限（zstd / sqlite3 回退）。 */
export const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const SQLITE_TMP_PREFIX = 'harness-eval-sqlite-';
const READ_CHUNK_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// Token 估算
// ---------------------------------------------------------------------------
function isCjk(cp) {
  return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x3040 && cp <= 0x30ff)
    || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef)
    || (cp >= 0xf900 && cp <= 0xfaff);
}

/**
 * 粗略 Token 估算：ASCII 0.25 token/字符，CJK 0.67 token/字符，其他 0.5，向上取整。
 * @param {string|null|undefined} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (text === null || text === undefined) return 0;
  const s = typeof text === 'string' ? text : String(text);
  if (!s) return 0;
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) ascii += 1;
    else if (isCjk(cp)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(ascii * 0.25 + cjk * 0.67 + other * 0.5);
}

// ---------------------------------------------------------------------------
// 命令摘要与文本清洗
// ---------------------------------------------------------------------------
/** 按空白切分命令字符串，支持单双引号。 */
export function tokenizeCommand(str) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < str.length) cur += str[i += 1];
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function baseNameOf(token) {
  const parts = token.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : token;
}

/**
 * 命令仅输出 `<basename> (<N> args)`，绝不携带任何参数正文。
 * @param {string|string[]|null|undefined} cmd
 * @returns {string|null}
 */
export function summarizeCommand(cmd) {
  let items = [];
  if (Array.isArray(cmd)) items = cmd.filter((x) => x !== null && x !== undefined).map((x) => String(x));
  else if (typeof cmd === 'string') items = tokenizeCommand(cmd);
  if (!items.length) return null;
  return `${baseNameOf(items[0])} (${items.length - 1} args)`;
}

/** 移除 ANSI 转义与控制字符（保留 \n、\t）。 */
export function sanitizeText(text) {
  if (text === null || text === undefined) return '';
  const s = typeof text === 'string' ? text : String(text);
  return s
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B./g, '')
    .replace(/\r\n/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');
}

// ---------------------------------------------------------------------------
// 脱敏与泄露断言
// ---------------------------------------------------------------------------
const SENSITIVE_KEY_RE = /(apikey|token|password|passwd|secret|cookie|authorization|credential|privatekey|accesskey|sessionkey|refreshtoken|bearer|clientsecret|signingkey|apitoken)/;
const KEY_WHITELIST = new Set(['tokensource', 'schematokens']);
/** [规则名, 正则]：字符串内敏感模式（全局匹配）。 */
const SENSITIVE_PATTERNS = [
  ['openai-style-key', /\bsk-[A-Za-z0-9_-]{8,}/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi],
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{20,}\b/g],
  ['hf-token', /\bhf_[A-Za-z0-9]{20,}\b/g],
  ['key-value', /\b(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|access[_-]?key|client[_-]?secret|key)\b["']?\s*[=:]\s*["']?[^\s"',;}<>{[\]]{8,}/gi],
];

function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 键名是否指向敏感字段（仅影响字符串值）。 */
export function isSensitiveKey(key) {
  const k = normalizeKey(key);
  if (KEY_WHITELIST.has(k)) return false;
  return SENSITIVE_KEY_RE.test(k);
}

function redactString(s) {
  let out = s;
  for (const [, re] of SENSITIVE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

/**
 * 深度脱敏：敏感键名（apiKey/token/password/secret/cookie/authorization…）的字符串值整体替换为 `[REDACTED]`，
 * 其余字符串仅替换其中的敏感模式子串；数值（如 inputTokens）保持不变；不修改原对象。
 * @template T
 * @param {T} value
 * @param {WeakSet} [seen]
 * @returns {T}
 */
export function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    return value.map((v) => redactDeep(v, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return value;
    seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = typeof v === 'string' && isSensitiveKey(k) ? '[REDACTED]' : redactDeep(v, seen);
    }
    return out;
  }
  return value;
}

/**
 * 断言文本不含密钥模式与金丝雀串；失败时抛错，错误信息仅含规则名与偏移，不回显秘密。
 * @param {string} text
 * @param {string[]} [canaries]
 */
export function assertNoSecrets(text, canaries = []) {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (canaries && canaries.length) {
    for (let i = 0; i < canaries.length; i += 1) {
      const c = canaries[i];
      if (typeof c === 'string' && c && s.includes(c)) {
        throw new Error(`检测到金丝雀敏感串（canary #${i}，长度 ${c.length}）：输出包含禁读正文或密钥`);
      }
    }
  }
  for (const [name, re] of SENSITIVE_PATTERNS) {
    const probe = new RegExp(re.source, re.flags.replace('g', ''));
    const m = probe.exec(s);
    if (m) throw new Error(`检测到疑似敏感内容（规则 ${name}，偏移 ${m.index}），请先脱敏后再输出`);
  }
}

const SECRET_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.oci', '.gcloud', '.boto']);
const SECRET_BASENAME_RES = [
  /^auth\.json$/i,
  /^\.env(\.|$)/i,
  /^\.envrc$/i,
  /^service(-account)?\.json$/i,
  /^credentials?(\.|$)/i,
  /^cookies?(\.|$)/i,
  /\.(pem|key|p12|pfx|keystore|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^\.git-credentials$/i,
  /^\.htpasswd$/i,
  /^\.pgpass$/i,
  /^secrets?\.(json|ya?ml|toml|txt)$/i,
  /^tokens?\.(json|ya?ml|toml|txt)$/i,
];

/** 路径是否为凭据/私密文件（适配器一律不读取）。 */
export function isSecretPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const segs = p.split(/[\\/]/).filter(Boolean);
  const base = segs[segs.length - 1] || '';
  if (segs.some((s) => SECRET_DIR_SEGMENTS.has(s.toLowerCase()))) return true;
  return SECRET_BASENAME_RES.some((re) => re.test(base));
}

// ---------------------------------------------------------------------------
// 工具分类
// ---------------------------------------------------------------------------
const TOOL_SETS = [
  ['ask', new Set(['askuserquestion', 'askuser', 'askuserquestiontool', 'requestuserinput', 'question', 'questions', 'exitplanmode', 'requestpermissions', 'askfollowupquestion', 'askuserquestiontool'])],
  ['subagent', new Set(['task', 'subagent', 'spawnagent', 'runsubagent', 'agent', 'agenttask', 'launchagent', 'swarm', 'subagenttask', 'tasktool', 'runagent'])],
  ['shell', new Set(['bash', 'bashtool', 'shell', 'sh', 'zsh', 'runshellcommand', 'execute', 'executecommand', 'executecommandtool', 'powershell', 'cmd', 'terminal', 'runcommand', 'shellcommand', 'computer'])],
  ['file', new Set(['read', 'readfile', 'readfilecontent', 'view', 'viewfile', 'cat', 'write', 'writefile', 'edit', 'editfile', 'multiedit', 'multiedittool', 'applypatch', 'patch', 'applydiff', 'notebookedit', 'create', 'createfile', 'insert', 'insertcontent', 'strreplace', 'strreplaceeditor', 'strreplacebasededittool', 'replacefilecontent', 'deletefile', 'delete', 'movefile', 'move', 'renamefile', 'rename', 'filesystem', 'readfiletool'])],
  ['web', new Set(['webfetch', 'webfetchtool', 'fetch', 'http', 'curl', 'browser', 'browser tool', 'openurl', 'webrequest'])],
  ['search', new Set(['grep', 'glob', 'search', 'find', 'ls', 'dir', 'list', 'websearch', 'websearchtool', 'codesearch', 'ripgrep', 'searchfiles', 'listdirectory', 'listdir', 'directorylist', 'filesearch', 'grepsearch', 'grepfile', 'toolsearch', 'searchtools', 'listfiles', 'codebaseretrieval', 'findfile', 'lsgrep', 'listcodeusages', 'searchtext'])],
];

/**
 * 工具名归一分类：file / shell / search / web / mcp / subagent / ask / other。
 * @param {string|null} name
 * @returns {'file'|'shell'|'search'|'web'|'mcp'|'subagent'|'ask'|'other'}
 */
export function classifyToolCategory(name) {
  if (typeof name !== 'string' || !name) return 'other';
  // AGY 懒加载 MCP 调用 `call_mcp_tool`：server/tool 来自调用参数而非工具名，归类仍为 mcp
  if (parseMcpToolName(name) || name.toLowerCase() === 'call_mcp_tool') return 'mcp';
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (n.startsWith('todo')) return 'other';
  for (const [cat, set] of TOOL_SETS) if (set.has(n)) return cat;
  if (n.includes('askuser') || n.includes('askfollowup') || n.includes('requestuserinput') || n === 'ask' || n.endsWith('ask')) return 'ask';
  if (n.includes('subagent') || n.includes('spawnagent')) return 'subagent';
  if (n.includes('fetch') || n.startsWith('web') && !n.includes('search')) return 'web';
  if (n.includes('search') || n.includes('grep') || n.includes('glob') || n.startsWith('find') || n.startsWith('list')) return 'search';
  if (n.includes('shell') || n.includes('terminal') || n.includes('execute') || n.includes('command')) return 'shell';
  if (n.includes('edit') || n.includes('patch') || n.includes('write') || n.includes('read')) return 'file';
  return 'other';
}

/**
 * 解析 MCP 工具名：
 * - `mcp__<server>__<tool>`（Pi / Claude / Codex / OpenCode）；
 * - AGY 原生 `mcp_<plugin>_<server>_<tool>`（plugin 与 server 同名时折叠为 `mcp_<X>_<X>_<tool>`；仅两段时视为 `mcp_<server>_<tool>`）。
 * @param {string|null} name
 * @returns {{server: string, tool: string}|null}
 */
export function parseMcpToolName(name) {
  if (typeof name !== 'string') return null;
  const m = /^mcp__([A-Za-z0-9._-]+?)__(.+)$/.exec(name);
  if (m) return { server: m[1], tool: m[2] };
  if (!/^mcp_[A-Za-z0-9._-]/.test(name)) return null;
  const segs = name.slice(4).split('_');
  if (!segs[0]) return null;
  if (segs.length >= 3 && segs[0] === segs[1]) return { server: segs[0], tool: segs.slice(2).join('_') };
  if (segs.length >= 3 && segs[1]) return { server: segs[1], tool: segs.slice(2).join('_') };
  if (segs.length === 2 && segs[1]) return { server: segs[0], tool: segs[1] };
  return null;
}

const IDENTIFIER_RE = /^[A-Za-z0-9._-]+$/;

/** 真实轨迹中 `call_mcp_tool` 的标识符参数常被模型写成 JSON 引号字符串（如 `"home_exec"`）：仅解一层合法 JSON 字符串引号，其余形态返回 null。 */
function unwrapJsonString(s) {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const v = JSON.parse(s);
      return typeof v === 'string' ? v : null;
    } catch {
      return null;
    }
  }
  return s;
}

/**
 * AGY 懒加载 `call_mcp_tool` 的 `args.ServerName` 形如 `<plugin>_<server>`（单服务器插件亦重复插件名，如 `code-review_code-review`），
 * 仅提取 server 名；兼容 JSON 引号包裹；非标识符形态（含空白、路径、疑似凭据）一律返回 null。
 * @param {unknown} serverName
 * @returns {string|null}
 */
export function parseAgyLazyMcpServer(serverName) {
  if (typeof serverName !== 'string') return null;
  const s = unwrapJsonString(serverName.trim());
  if (!s || s.length > 128 || !/^[A-Za-z0-9._-]+(?:_[A-Za-z0-9._-]+)*$/.test(s) || redactString(s) !== s) return null;
  const i = s.indexOf('_');
  return i === -1 ? s : s.slice(i + 1);
}

/** 受限标识符字段（工具名 / 事件名等）：仅接受短标识符（兼容 JSON 引号包裹），且命中敏感模式（如密钥形态）一律拒绝，防止把正文 / 凭据误当作标识符写入 IR。 */
export function asIdentifier(v, maxLen = 128) {
  if (typeof v !== 'string') return null;
  const s = unwrapJsonString(v.trim());
  if (!s || s.length === 0 || s.length > maxLen || !IDENTIFIER_RE.test(s)) return null;
  return redactString(s) === s ? s : null;
}

/** 构造 toolCall IR 条目（不含任何参数正文）。 */
export function makeToolCall(name, extra = {}) {
  const mcp = parseMcpToolName(name);
  return {
    name: typeof name === 'string' ? name : String(name ?? ''),
    category: classifyToolCategory(name),
    mcpServer: mcp ? mcp.server : null,
    mcpTool: mcp ? mcp.tool : null,
    durationMs: null,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Frontmatter（agents / skills 的 Markdown 元数据）
// ---------------------------------------------------------------------------
function splitList(s) {
  return String(s).split(',').map((x) => x.trim()).filter(Boolean);
}

function stripQuotes(s) {
  return s.replace(/^["']|["']$/g, '').trim();
}

/**
 * 解析 Markdown frontmatter（`key: value`、`key: [a, b]`、块列表），并派生 `tools` 数组。
 * @returns {{frontmatter: Record<string, any>, body: string, tools: string[]}}
 */
export function parseFrontmatter(text) {
  const s = typeof text === 'string' ? text : '';
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(s);
  if (!m) return { frontmatter: {}, body: s, tools: [] };
  const frontmatter = {};
  let listKey = null;
  for (const rawLine of m[1].split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const lm = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (lm) {
      const key = lm[1];
      const val = lm[2].trim();
      if (val.startsWith('[') && val.endsWith(']')) { frontmatter[key] = splitList(val.slice(1, -1)); listKey = null; }
      else if (val === '') { frontmatter[key] = []; listKey = key; }
      else { frontmatter[key] = stripQuotes(val); listKey = null; }
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(rawLine);
    if (item && listKey) frontmatter[listKey].push(stripQuotes(item[1]));
  }
  const toolsRaw = frontmatter.tools;
  const tools = Array.isArray(toolsRaw) ? toolsRaw : typeof toolsRaw === 'string' ? splitList(toolsRaw) : [];
  return { frontmatter, body: s.slice(m[0].length), tools: tools.map((t) => String(t).trim()).filter(Boolean) };
}

// ---------------------------------------------------------------------------
// 主模块判定（兼容软链与 macOS /tmp → /private/tmp）
// ---------------------------------------------------------------------------
/**
 * 判断 `url` 是否为当前进程入口模块。
 * @param {string} url 模块 URL（通常为 import.meta.url）
 * @param {string|undefined} [argv1] 入口路径（默认 process.argv[1]）
 */
export function isMainModule(url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    const modulePath = typeof url === 'string' && url.startsWith('file:') ? fileURLToPath(url) : resolve(String(url));
    return realpathSync(modulePath) === realpathSync(resolve(argv1));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 文件系统辅助
// ---------------------------------------------------------------------------
/** 安全 stat：不存在或不可访问时返回 null；成功时返回 fs.Stats（含 isDirectory()/isFile()）。 */
export function statSafe(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** 安全列目录（排序），不存在时返回 []。 */
export function listDirSafe(path) {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}

/** 展开 `~/` 前缀。 */
export function expandHome(p, homeDir = homedir()) {
  if (typeof p !== 'string' || !p) return p;
  if (p === '~') return homeDir;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homeDir, p.slice(2));
  return p;
}

/**
 * 解析 Harness 根目录：传入 `homeDir`（`--home`）时严格忽略环境变量，否则尊重环境变量，最后回退 `~`。
 * `relUnderEnv` 用于环境变量指向父级目录的场景（如 `XDG_CONFIG_HOME/opencode`），为空则环境变量即根目录。
 * @param {string|null|undefined} homeDir
 * @param {string|null} envVar
 * @param {string} relUnderHome
 * @param {string} [relUnderEnv]
 */
export function resolveRootDir(homeDir, envVar, relUnderHome, relUnderEnv = '') {
  if (homeDir) return join(homeDir, relUnderHome);
  const env = envVar ? process.env[envVar] : undefined;
  if (env) return relUnderEnv ? join(env, relUnderEnv) : env;
  return join(homedir(), relUnderHome);
}

/** 读取文本；私密路径或读取失败返回 null。 */
export function readTextSafe(path) {
  if (isSecretPath(path)) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** 读取 JSON；私密路径、缺失或解析失败返回 null。 */
export function readJsonSafe(path) {
  const text = readTextSafe(path);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 去除 JSONC 注释与尾随逗号后解析 JSON。 */
export function readJsoncSafe(path) {
  const text = readTextSafe(path);
  if (text === null) return null;
  try {
    return JSON.parse(stripJsonc(text));
  } catch {
    return null;
  }
}

/** 从 `from` 起跳过空白与注释，返回下一个有效字符的下标（找不到返回 -1）。 */
function nextSignificant(s, from) {
  let i = from;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) i += 1;
    else if (ch === '/' && s[i + 1] === '/') { const j = s.indexOf('\n', i); i = j === -1 ? s.length : j + 1; }
    else if (ch === '/' && s[i + 1] === '*') { const j = s.indexOf('*/', i + 2); i = j === -1 ? s.length : j + 2; }
    else return i;
  }
  return -1;
}

/** 去除行注释、块注释与尾随逗号（字符串内内容保持不变）。 */
export function stripJsonc(text) {
  let out = '';
  let i = 0;
  const s = String(text);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === '\\') j += 1;
        j += 1;
      }
      out += s.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') {
      const j = s.indexOf('\n', i);
      i = j === -1 ? s.length : j;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const j = s.indexOf('*/', i + 2);
      i = j === -1 ? s.length : j + 2;
      continue;
    }
    if (ch === ',') {
      const k = nextSignificant(s, i + 1);
      if (k !== -1 && (s[k] === '}' || s[k] === ']')) { i += 1; continue; }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseJsonLine(line, lineNo, label, onRecord, records, warnings) {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const obj = JSON.parse(trimmed);
    if (onRecord) onRecord(obj, lineNo);
    else records.push(obj);
  } catch {
    // 固定安全文案：绝不拼入 e.message（V8 会附带坏行开头的正文片段，redactDeep 无法剥离）
    warnings.push(`${label}: line ${lineNo} 不是合法 JSON，已跳过`);
  }
}

/**
 * 流式读取 JSONL（不一次性载入）；坏行记入 warnings。
 * @param {string} path
 * @param {{onRecord?: (obj: any, lineNo: number) => void, label?: string}} [opts] `label` 用于警告中显示的名字（默认 basename(path)）
 * @returns {{records: any[], warnings: string[]}}
 */
export function readJsonlSafe(path, opts = {}) {
  const records = [];
  const warnings = [];
  const label = typeof opts.label === 'string' && opts.label ? opts.label : basename(path);
  if (isSecretPath(path)) return { records, warnings: [`${label}: 私密路径，拒绝读取`] };
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return { records, warnings: [`${label}: 无法打开`] };
  }
  try {
    const decoder = new StringDecoder('utf8');
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pending = '';
    let lineNo = 0;
    let first = true;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let chunk = decoder.write(buf.subarray(0, n));
      if (first) { chunk = chunk.replace(/^\uFEFF/, ''); first = false; }
      pending += chunk;
      let idx = pending.indexOf('\n');
      while (idx !== -1) {
        lineNo += 1;
        parseJsonLine(pending.slice(0, idx), lineNo, label, opts.onRecord, records, warnings);
        pending = pending.slice(idx + 1);
        idx = pending.indexOf('\n');
      }
    }
    pending += decoder.end();
    if (pending.trim()) {
      lineNo += 1;
      parseJsonLine(pending, lineNo, label, opts.onRecord, records, warnings);
    }
  } finally {
    closeSync(fd);
  }
  return { records, warnings };
}

/** 在 PATH 中查找可执行文件；含路径分隔符时直接检查存在性。 */
export function findExecutable(name) {
  if (!name) return null;
  if (name.includes('/') || name.includes('\\')) return existsSync(name) ? name : null;
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const p = join(dir, name);
    const st = statSafe(p);
    if (st && st.isFile()) return p;
  }
  return null;
}

/**
 * 经 `zstd -dc` 解压后流式解析 JSONL。
 * stdout 直接重定向到临时文件（不经 spawnSync 缓冲区，避免 >64MiB 触发 ENOBUFS 整文件降级），
 * 再用 readJsonlSafe 流式解析；finally 清理临时目录。
 * zstd 不可用、解压失败或文件缺失时返回确定性 warning（仅含文件名与退出码/错误码，绝不拼入 stderr 原文），绝不抛错。
 * @param {string} path
 * @param {{bin?: string, onRecord?: (obj: any, lineNo: number) => void}} [opts]
 * @returns {{records: any[], warnings: string[]}}
 */
export function readZstdJsonlSafe(path, opts = {}) {
  const records = [];
  const warnings = [];
  const label = basename(path);
  if (isSecretPath(path)) return { records, warnings: [`${label}: 私密路径，拒绝读取`] };
  if (!existsSync(path)) return { records, warnings: [`${label}: 文件不存在`] };
  const bin = opts.bin || 'zstd';
  const resolved = findExecutable(bin);
  if (!resolved) return { records, warnings: [`${label}: zstd 不可用（${bin}），已跳过`] };
  const tmpDir = mkdtempSync(join(tmpdir(), 'harness-eval-zst-'));
  const tmpPath = join(tmpDir, 'decompressed.jsonl');
  let fd;
  try {
    fd = openSync(tmpPath, 'w');
    const r = spawnSync(resolved, ['-dc', path], { stdio: ['ignore', fd, 'pipe'], maxBuffer: MAX_BUFFER_BYTES });
    closeSync(fd);
    fd = undefined;
    if (r.error) return { records, warnings: [`${label}: zstd 执行失败（${r.error.code ?? 'unknown'}），已跳过`] };
    if (r.status !== 0) return { records, warnings: [`${label}: zstd 解压失败（exit code ${r.status}），已跳过`] };
    return readJsonlSafe(tmpPath, { onRecord: opts.onRecord, label });
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* 已关闭 */ } }
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
}

// ---------------------------------------------------------------------------
// SQLite 只读访问：先复制 .db（及 -wal）到临时目录，再以只读方式打开，finally 清理
// ---------------------------------------------------------------------------
const nodeRequire = createRequire(import.meta.url);
let nodeSqliteModule;
const READONLY_PRAGMAS = new Set(['table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'database_list', 'schema_version', 'user_version', 'page_count', 'freelist_count', 'encoding', 'journal_mode', 'compile_options']);

function loadNodeSqlite() {
  if (nodeSqliteModule !== undefined) return nodeSqliteModule;
  try {
    nodeSqliteModule = nodeRequire('node:sqlite');
  } catch {
    nodeSqliteModule = null;
  }
  return nodeSqliteModule;
}

/** 校验单条只读 SQL（SELECT / WITH / 只读 PRAGMA），返回去掉尾随分号的语句。 */
export function assertReadOnlySql(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('只读 SQL 不能为空');
  const body = sql.trim().replace(/;+\s*$/, '');
  if (body.includes(';')) throw new Error('只读 SQL 仅接受单条语句');
  const kw = /^([A-Za-z]+)/.exec(body)?.[1]?.toUpperCase() || '';
  if (kw === 'SELECT' || kw === 'WITH') return body;
  if (kw === 'PRAGMA') {
    if (body.includes('=')) throw new Error('只读 PRAGMA 不允许赋值');
    const name = /^PRAGMA\s+(?:[A-Za-z_]+\.)?([A-Za-z_]+)/i.exec(body)?.[1]?.toLowerCase();
    if (!name || !READONLY_PRAGMAS.has(name)) throw new Error(`不允许的 PRAGMA: ${name || body.slice(0, 20)}`);
    return body;
  }
  throw new Error(`仅允许只读 SQL（SELECT / WITH / PRAGMA），拒绝: ${kw || body.slice(0, 20)}`);
}

function queryWithNodeSqlite(dbFile, sql) {
  const mod = loadNodeSqlite();
  if (!mod || typeof mod.DatabaseSync !== 'function') throw new Error('node:sqlite 不可用');
  const db = new mod.DatabaseSync(dbFile, { readOnly: true });
  try {
    const stmt = db.prepare(sql);
    const rows = stmt.all();
    let columns = [];
    if (typeof stmt.columns === 'function') columns = stmt.columns().map((c) => c.name);
    else if (rows.length) columns = Object.keys(rows[0]);
    return { columns, rows: rows.map((r) => columns.map((c) => (r[c] === undefined ? null : r[c]))) };
  } finally {
    db.close();
  }
}

function queryWithSqliteCli(dbFile, sql, bin) {
  const attempts = [['-readonly', '-json'], ['-json']];
  let lastErr = '';
  for (const flags of attempts) {
    const r = spawnSync(bin, [...flags, dbFile, sql], { encoding: 'utf8', maxBuffer: MAX_BUFFER_BYTES });
    if (r.error) { lastErr = r.error.message; continue; }
    const errText = String(r.stderr || '').trim();
    if (r.status !== 0 || /CANTOPEN|unable to open/i.test(errText)) { lastErr = `exit ${r.status}: ${errText}`; continue; }
    const out = String(r.stdout || '').trim();
    if (!out) return { columns: [], rows: [] };
    let parsed;
    try {
      parsed = JSON.parse(out);
    } catch (e) {
      lastErr = `sqlite3 -json 输出无法解析: ${e.message}`;
      continue;
    }
    const objs = Array.isArray(parsed) ? parsed : [parsed];
    const columns = objs.length ? Object.keys(objs[0]) : [];
    return { columns, rows: objs.map((o) => columns.map((c) => (o[c] === undefined ? null : o[c]))) };
  }
  throw new Error(`sqlite3 CLI 查询失败: ${lastErr}`);
}

/**
 * 只读查询 SQLite：复制目标 `.db`（及同目录 `-wal`）到 OS 临时目录后只读打开，`finally` 清理。
 * 优先 `node:sqlite`（`readOnly: true`），失败或 `forceCli` 时回退 `sqlite3` CLI（`maxBuffer` 64 MiB）。
 * @param {string} dbPath
 * @param {string} sql 单条 SELECT / WITH / 只读 PRAGMA
 * @param {{bin?: string, forceCli?: boolean}} [opts] `bin` 注入 sqlite3 路径，`forceCli` 强制 CLI 路径
 * @returns {{columns: string[], rows: any[][]}}
 */
export function querySqliteReadOnly(dbPath, sql, opts = {}) {
  const body = assertReadOnlySql(sql);
  const label = basename(dbPath);
  if (isSecretPath(dbPath)) throw new Error(`拒绝读取私密路径: ${label}`);
  if (!existsSync(dbPath)) throw new Error(`SQLite 数据库不存在: ${label}`);
  const tmpDir = mkdtempSync(join(tmpdir(), SQLITE_TMP_PREFIX));
  try {
    const tmpDb = join(tmpDir, label);
    copyFileSync(dbPath, tmpDb);
    if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${tmpDb}-wal`);
    const errors = [];
    if (!opts.forceCli) {
      try {
        return queryWithNodeSqlite(tmpDb, body);
      } catch (e) {
        errors.push(`node:sqlite: ${e.message}`);
      }
    }
    const bin = opts.bin || findExecutable('sqlite3');
    if (!bin) errors.push('sqlite3 CLI 不可用');
    else {
      try {
        return queryWithSqliteCli(tmpDb, body, bin);
      } catch (e) {
        errors.push(e.message);
      }
    }
    throw new Error(`SQLite 只读查询失败 (${label}): ${errors.join('; ')}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// IR 构造辅助（配置快照 / 轨迹会话）
// ---------------------------------------------------------------------------
/** @returns {{model: null, fastModel: null, reasoningEffort: null, subagentTiers: never[]}} */
function emptyRouting() {
  return { model: null, fastModel: null, reasoningEffort: null, subagentTiers: [] };
}

/** @returns {Record<string, null>} */
function emptyResilience() {
  return { hasAutoCompaction: null, hasOnDemandRecall: null, hasSubagentIsolation: null, hasPermissionGate: null, hasHookGuard: null, hasRecovery: null };
}

/** 空的 ConfigSnapshot（availability = missing）。 */
export function createEmptyConfigSnapshot(harness) {
  return {
    harness,
    availability: 'missing',
    rootDir: null,
    instructions: [],
    skills: [],
    mcpServers: [],
    hooks: [],
    agents: [],
    routing: emptyRouting(),
    resilience: emptyResilience(),
    warnings: [],
  };
}

/** 空的 TrajectorySession。 */
export function createEmptySession(harness, sessionId, overrides = {}) {
  return {
    harness,
    sessionId,
    parentSessionId: null,
    agentRole: 'main',
    startedAt: null,
    endedAt: null,
    sourcePath: null,
    tokenSource: 'provider',
    model: null,
    turns: [],
    compactions: [],
    skillInvocations: [],
    mcpInvocations: [],
    warnings: [],
    ...overrides,
  };
}

/** 构造单轮 turn IR；缺省字段为 null，字符计数缺省为 0。 */
export function makeTurn(fields = {}) {
  return {
    index: 0,
    at: null,
    inputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    reasoningTokens: null,
    tokenSource: 'estimated',
    userVisibleChars: 0,
    userWriteChars: 0,
    assistantVisibleChars: 0,
    toolCalls: [],
    hadApprovalOrAsk: false,
    model: null,
    ...fields,
  };
}

/** 有限非负整数化；无效返回 null。 */
export function toCount(v) {
  if (typeof v === 'bigint') v = Number(v);
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return Math.round(v);
}

/** 时间戳归一为毫秒：ISO 字符串 / 毫秒 / 秒；无效返回 null。 */
export function toMillis(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v) {
    const asNum = Number(v);
    if (Number.isFinite(asNum) && v.trim() !== '') return toMillis(asNum);
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.getTime();
  return null;
}

/** 根据 turns 的 tokenSource 汇总会话级 tokenSource，并回填 startedAt / endedAt。 */
export function finalizeSession(session) {
  const sources = new Set(session.turns.map((t) => t.tokenSource));
  if (!session.turns.length) session.tokenSource = 'provider';
  else if (sources.size === 1) [session.tokenSource] = sources;
  else session.tokenSource = 'mixed';
  const times = session.turns.map((t) => t.at).filter((t) => typeof t === 'number');
  if (session.startedAt === null && times.length) session.startedAt = Math.min(...times);
  if (session.endedAt === null && times.length) session.endedAt = Math.max(...times);
  session.turns.forEach((t, i) => { t.index = i; });
  return session;
}

/** 文本清洗后的可见字符数（null/undefined/非字符串安全）。 */
export function visibleChars(text) {
  if (typeof text !== 'string') return 0;
  return sanitizeText(text).length;
}

/** 计算会话时间窗口与数量上限：`sinceMs` 优先，否则按 `days`（默认 30）回推。 */
export function normalizeWindow(opts = {}) {
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 30;
  const sinceMs = Number.isFinite(opts.sinceMs) ? Math.round(opts.sinceMs) : Math.round(Date.now() - days * 86_400_000);
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : 200;
  return { sinceMs, maxSessions };
}

/** 按 startedAt 倒序（无时间戳者靠后）排序并截断到 maxSessions。 */
export function sliceSessions(sessions, maxSessions) {
  const sorted = [...sessions].sort((a, b) => {
    const ta = typeof a.startedAt === 'number' ? a.startedAt : -Infinity;
    const tb = typeof b.startedAt === 'number' ? b.startedAt : -Infinity;
    return tb - ta;
  });
  return Number.isInteger(maxSessions) && maxSessions > 0 ? sorted.slice(0, maxSessions) : sorted;
}

/** SQL 字符串字面量（单引号翻倍），仅供静态只读 SQL 拼接。 */
export function sqlStringLiteral(v) {
  return `'${String(v).replaceAll("'", "''")}'`;
}

/** 会话是否落在时间窗口内（无 startedAt 时保留）。 */
export function inWindow(session, sinceMs) {
  return typeof session.startedAt !== 'number' || session.startedAt >= sinceMs;
}

// ---------------------------------------------------------------------------
// 配置快照描述符（跨 Harness 共用）
// ---------------------------------------------------------------------------
/** @returns {{path: string, scope: 'global'|'config', exists: boolean, bytes: number, estimatedTokens: number}} */
export function describeInstruction(path, scope) {
  const st = statSafe(path);
  if (!st || !st.isFile()) return { path, scope, exists: false, bytes: 0, estimatedTokens: 0 };
  const text = readTextSafe(path) ?? '';
  return { path, scope, exists: true, bytes: st.size, estimatedTokens: estimateTokens(text) };
}

/** 技能条目：`input` 可为技能目录、SKILL.md 文件或仅目录名。 */
export function describeSkill(input, overrides = {}) {
  const st = statSafe(input);
  let dir = input;
  let file = null;
  if (st?.isFile()) { file = input; dir = dirname(input); }
  else if (st?.isDirectory()) file = join(input, 'SKILL.md');
  const text = file && statSafe(file)?.isFile() ? (readTextSafe(file) ?? '') : '';
  const fm = text ? parseFrontmatter(text).frontmatter : {};
  const name = overrides.name || (typeof fm.name === 'string' && fm.name) || basename(dir);
  const description = typeof fm.description === 'string' ? fm.description : '';
  // estimatedTokens 是全文上界（正文按需加载）；descriptionTokens 才是每请求常驻前缀的描述税
  return { name, path: dir, enabled: overrides.enabled ?? true, estimatedTokens: estimateTokens(text), descriptionTokens: estimateTokens(`${name}\n${description}`) };
}

/** 评测套件私有目录：绝不能被任何 harness 当作技能扫描。 */
const FORBIDDEN_SKILL_SEGMENT_RE = /(^|[/\\])harness-eval([/\\]|$)/;

/**
 * 解析技能路径（可为 `~/` 相对、绝对路径或 SKILL.md 文件）：
 * - `dir/SKILL.md` 存在 → 单个技能；`dir` 为 SKILL.md 文件 → 单个技能；
 * - 否则视为技能容器目录，仅展开一级子目录中含 `SKILL.md` 的技能（不递归）；
 * - `homeDir` 给定时 `~` 严格在该目录下展开（保持 `--home` 隔离）；`harness-eval/` 路径段永不进入结果。
 * @param {unknown} dir
 * @param {{homeDir?: string|null, enabled?: boolean}} [opts]
 * @returns {ReturnType<typeof describeSkill>[]}
 */
export function describeSkillPath(dir, opts = {}) {
  if (typeof dir !== 'string' || !dir.trim()) return [];
  const homeDir = opts && typeof opts.homeDir === 'string' && opts.homeDir ? opts.homeDir : undefined;
  const enabled = opts?.enabled ?? true;
  const full = expandHome(dir, homeDir);
  if (FORBIDDEN_SKILL_SEGMENT_RE.test(full)) return [];
  const st = statSafe(full);
  if (!st) return [];
  if (st.isFile()) return /^SKILL\.md$/i.test(basename(full)) ? [describeSkill(full, { enabled })] : [];
  if (existsSync(join(full, 'SKILL.md'))) return [describeSkill(full, { enabled })];
  const out = [];
  for (const name of listDirSafe(full)) {
    const sub = join(full, name);
    if (FORBIDDEN_SKILL_SEGMENT_RE.test(sub)) continue;
    if (statSafe(sub)?.isDirectory() && existsSync(join(sub, 'SKILL.md'))) out.push(describeSkill(sub, { enabled }));
  }
  return out;
}

/** 技能路径去重键：解析软链后的真实路径（失败时回退原路径），仅供去重，绝不进入 IR。 */
export function pathDedupKey(p) {
  try { return realpathSync(p); } catch { return p; }
}

/** 子代理定义文件（Markdown + frontmatter）。 */
export function describeAgentFile(path) {
  const text = readTextSafe(path) ?? '';
  const { frontmatter, tools } = parseFrontmatter(text);
  const name = (typeof frontmatter.name === 'string' && frontmatter.name) || basename(path).replace(/\.(md|markdown|yaml|yml)$/i, '');
  return {
    name,
    path,
    model: typeof frontmatter.model === 'string' && frontmatter.model ? frontmatter.model : null,
    toolsCount: tools.length,
    estimatedTokens: estimateTokens(text),
  };
}

/** URL 仅保留 host（含端口），绝不保留 userinfo / 路径 / 查询串。 */
export function urlHost(u) {
  try {
    return new URL(u).host || null;
  } catch {
    return null;
  }
}

/** MCP server 描述符：stdio 仅存命令摘要，http/sse 仅存 host；凭据字段一律不进入 IR。 */
export function describeMcpServer(name, cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const cmd = c.command ?? c.commands ?? c.cmd ?? null;
  const args = Array.isArray(c.args) ? c.args : [];
  const url = typeof c.url === 'string' && c.url ? c.url : null;
  const items = cmd === null ? [...args] : Array.isArray(cmd) ? [...cmd, ...args] : [cmd, ...args];
  const type = String(c.type ?? '').toLowerCase();
  let transport = 'stdio';
  if (url || ['http', 'sse', 'streamable-http', 'streamable_http', 'remote', 'websocket', 'ws'].includes(type)) transport = 'http';
  else if (!items.length && type) transport = type;
  return {
    name: String(name),
    transport,
    commandSummary: items.length ? summarizeCommand(items) : null,
    urlHost: url ? urlHost(url) : null,
    enabled: c.enabled !== false && c.disabled !== true,
  };
}

/** Hook 描述符：命令仅存摘要。 */
export function describeHook(event, hook, source) {
  const h = hook && typeof hook === 'object' ? hook : {};
  const timeout = toCount(h.timeout ?? h.timeoutMs);
  return {
    event: String(event),
    commandSummary: summarizeCommand(h.command ?? h.commands ?? h.shell ?? null),
    timeoutMs: timeout,
    enabled: h.enabled !== false && h.type !== 'disabled',
    source: String(source),
  };
}

/** 展平 `{ Event: [ { matcher, hooks: [...] } ] }` 形式的 hooks 配置。 */
export function collectHooks(hooksObj, source) {
  const out = [];
  if (!hooksObj || typeof hooksObj !== 'object') return out;
  for (const [event, groups] of Object.entries(hooksObj)) {
    const list = Array.isArray(groups) ? groups : [];
    for (const group of list) {
      const inner = Array.isArray(group?.hooks) ? group.hooks : Array.isArray(group) ? group : [];
      for (const hook of inner) if (hook && typeof hook === 'object') out.push(describeHook(event, hook, source));
    }
  }
  return out;
}

const MCP_SERVER_SHAPE_KEYS = ['command', 'commands', 'cmd', 'url', 'type', 'args', 'serverUrl', 'httpUrl'];

/**
 * 从 MCP 配置对象中取 server 表：优先 `{ mcpServers: { <name>: {...} } }`；缺失时回退为直接映射，
 * 且直接映射仅收录“长得像 server 定义”（含 command / url / type / args 等键）的对象值，避免把 tools / env 等顶层键误认为 server。
 * @param {unknown} obj
 * @returns {Record<string, object>}
 */
export function mcpServersOf(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const declared = obj.mcpServers;
  const useDeclared = declared && typeof declared === 'object' && !Array.isArray(declared);
  const src = useDeclared ? declared : obj;
  const out = {};
  for (const [name, cfg] of Object.entries(src)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    if (!useDeclared && !MCP_SERVER_SHAPE_KEYS.some((k) => k in cfg)) continue;
    out[name] = cfg;
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI 参数解析
// ---------------------------------------------------------------------------
/** @template T @typedef {{harness: string[], home: string|null, homeExplicit: boolean, days: number, maxSessions: number, format: 'json'|'markdown', extra: Record<string, any>}} CliArgs */

/**
 * 解析各评测脚本共用参数：`--harness <a|a,b|all>`（可重复）、`--home <dir>`、`--days <n>`、
 * `--max-sessions <n>`、`--format json|markdown|md`（或 `--json` / `--markdown`）；其余参数进 `extra`。
 * @param {string[]} argv
 * @param {{days?: number, maxSessions?: number, format?: 'json'|'markdown'}} [defaults]
 * @returns {CliArgs}
 */
export function parseCommonCliArgs(argv, defaults = {}) {
  const out = {
    harness: [],
    home: null,
    homeExplicit: false,
    days: defaults.days ?? 30,
    maxSessions: defaults.maxSessions ?? 200,
    format: defaults.format ?? 'json',
    extra: {},
  };
  const toInt = (v) => (/^-?\d+$/.test(String(v ?? '').trim()) ? Number(v) : NaN);
  const setFormat = (v) => {
    const f = String(v).toLowerCase();
    if (f === 'json') out.format = 'json';
    else if (f === 'markdown' || f === 'md') out.format = 'markdown';
    else throw new Error(`不支持的 --format: ${v}（可选 json | markdown）`);
  };
  const addHarness = (v) => {
    for (const raw of String(v).split(',')) {
      const h = raw.trim().toLowerCase();
      if (!h) continue;
      if (h === 'all') { for (const s of SUPPORTED_HARNESSES) if (!out.harness.includes(s)) out.harness.push(s); continue; }
      if (!SUPPORTED_HARNESSES.includes(h)) throw new Error(`不支持的 harness: ${h}（可选 ${SUPPORTED_HARNESSES.join(' | ')} | all）`);
      if (!out.harness.includes(h)) out.harness.push(h);
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let key = arg;
    let inline;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq !== -1) { key = arg.slice(0, eq); inline = arg.slice(eq + 1); }
    const next = () => { if (inline !== undefined) return inline; i += 1; return argv[i]; };
    switch (key) {
      case '--harness': addHarness(next()); break;
      case '--home': {
        const v = next();
        if (typeof v === 'string' && v.trim()) { out.home = v; out.homeExplicit = true; }
        break;
      }
      case '--days': {
        const n = toInt(next());
        if (Number.isInteger(n) && n > 0) out.days = n;
        break;
      }
      case '--max-sessions': {
        const n = toInt(next());
        if (Number.isInteger(n) && n > 0) out.maxSessions = n;
        break;
      }
      case '--format': setFormat(next()); break;
      case '--json': out.format = 'json'; break;
      case '--markdown': case '--md': out.format = 'markdown'; break;
      default: {
        if (arg.startsWith('--')) {
          const k = key.slice(2);
          if (inline !== undefined) out.extra[k] = inline;
          else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) out.extra[k] = argv[++i];
          else out.extra[k] = true;
        } else {
          (out.extra._ ??= []).push(arg);
        }
      }
    }
  }
  return out;
}
