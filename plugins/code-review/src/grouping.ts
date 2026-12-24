/**
 * 大变更语义亲和分组（Plan Task 4）：对超阈值文件集按封闭 `AffinityReason` 词表打分连边，
 * 以确定性 Kruskal 并查集合并为 `ReviewFileGroup[]`，每组受文件数与 token 预算约束。
 *
 * 边权（同分按两端 key 与原因字典序稳定排序）：
 * - `header_source` 85 / `test_source` 85 / `i18n_variant` 75：要求同 repo + 同目录；
 * - `shared_symbol` 55：changedSymbols 有交集；
 * - `same_directory` 30：同 repo + 同目录。
 * 两文件间取可成立的最高分原因。完全确定性：与输入顺序无关，组按组内最小 key 排序编号 `group-1..N`；
 * 输出构成输入的精确划分（无边的文件自成一组）。
 */

import type { AffinityReason, ReviewFileGroup } from "./types.ts";

export interface GroupableFile {
  key: string;
  repo: string;
  path: string;
  sliceIds: string[];
  estimatedTokens: number;
  changedSymbols?: readonly string[];
}

export interface BuildSemanticGroupsOptions {
  /** 每组文件数上限，默认 10。 */
  maxFilesPerGroup?: number;
  /** 每组 token 预算，默认 60000。 */
  maxGroupTokens?: number;
  /** 文件数不超过该值时不分组（返回 []），默认 10。 */
  minFilesToSplit?: number;
}

const DEFAULT_MAX_FILES_PER_GROUP = 10;
const DEFAULT_MAX_GROUP_TOKENS = 60_000;
const DEFAULT_MIN_FILES_TO_SPLIT = 10;

const EDGE_SCORES: Record<AffinityReason, number> = {
  header_source: 85,
  test_source: 85,
  i18n_variant: 75,
  shared_symbol: 55,
  same_directory: 30,
};

const REASON_PRIORITY: readonly AffinityReason[] = ["header_source", "test_source", "i18n_variant", "shared_symbol", "same_directory"];

const HEADER_EXTENSIONS = new Set(["h", "hpp", "hh", "hxx"]);
const SOURCE_EXTENSIONS = new Set(["m", "mm", "c", "cc", "cpp", "cxx"]);
/** 测试文件主干相对被测主干的后缀（不区分大小写）：`bar.test.ts` / `bar_test.go` / `BarTest.java`。 */
const TEST_STEM_SUFFIXES = [".test", ".spec", "_test", "test", "tests", "_spec"];
/** i18n 资源文件扩展名。 */
const I18N_EXTENSIONS = new Set(["properties", "json", "yml", "yaml", "po", "pot", "strings", "xcstrings", "arb"]);
/** 常见语言/地区码（小写，`_` 视同 `-`）。 */
const LOCALE_CODES = new Set([
  "zh", "zh-hans", "zh-hant", "zh-cn", "zh-tw", "zh-hk", "zh-sg", "zh-mo", "zh-cht", "zh-chs",
  "en", "en-us", "en-gb", "en-au", "en-ca", "en-in",
  "ja", "ko", "fr", "de", "es", "it", "pt", "pt-br", "ru", "ar", "tr", "th", "vi", "id", "nl", "pl", "sv", "da",
  "fi", "no", "nb", "cs", "hu", "ro", "el", "he", "hi", "ms", "fil", "uk", "ca", "sk", "bg", "hr", "sr", "lt", "lv", "et", "sl",
]);

interface SplitPath {
  dir: string;
  stem: string;
  ext: string;
}

function splitPath(path: string): SplitPath {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash);
  const base = slash < 0 ? path : path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return { dir, stem: base, ext: "" };
  return { dir, stem: base.slice(0, dot), ext: base.slice(dot + 1).toLowerCase() };
}
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
/** 去掉测试后缀后的主干；非测试文件返回 null。 */
function stripTestSuffix(stem: string): string | null {
  const lower = stem.toLowerCase();
  for (const suffix of TEST_STEM_SUFFIXES) {
    if (lower.length > suffix.length && lower.endsWith(suffix)) {
      const base = stem.slice(0, stem.length - suffix.length).replace(/[._-]+$/, "");
      if (base !== "") return base;
    }
  }
  return null;
}
function isLocaleStem(stem: string): boolean {
  const lower = stem.toLowerCase().replace(/_/g, "-");
  return LOCALE_CODES.has(lower);
}
/** 去掉末尾语言码后的资源主干；非语言码结尾返回 null。 */
function stripLocaleSuffix(stem: string): string | null {
  const match = /^(.*?)(?:[._-])([A-Za-z]{2,3}(?:[-_][A-Za-z]{2,4})*)$/.exec(stem);
  if (match === null) return null;
  if (!isLocaleStem(match[2])) return null;
  return match[1];
}
/** 两个文件间可成立的最高分亲和原因；无则 null。 */
function pairReason(a: GroupableFile, b: GroupableFile): AffinityReason | null {
  if (a.key === b.key) return null;
  const candidates: AffinityReason[] = [];
  if (a.repo === b.repo) {
    const sa = splitPath(a.path);
    const sb = splitPath(b.path);
    if (sa.dir === sb.dir) {
      const headerSource = (sa.stem === sb.stem || sa.stem.toLowerCase() === sb.stem.toLowerCase()) && sa.ext !== sb.ext
        && ((HEADER_EXTENSIONS.has(sa.ext) && SOURCE_EXTENSIONS.has(sb.ext)) || (HEADER_EXTENSIONS.has(sb.ext) && SOURCE_EXTENSIONS.has(sa.ext)));
      if (headerSource) {
        candidates.push("header_source");
      } else {
        const ta = stripTestSuffix(sa.stem);
        const tb = stripTestSuffix(sb.stem);
        const testSource = (ta !== null && tb === null && (sa.ext === sb.ext || isScriptLike(sa.ext, sb.ext)) && ta.toLowerCase() === sb.stem.toLowerCase())
          || (tb !== null && ta === null && (sa.ext === sb.ext || isScriptLike(sa.ext, sb.ext)) && tb.toLowerCase() === sa.stem.toLowerCase());
        if (testSource) {
          candidates.push("test_source");
        } else if (I18N_EXTENSIONS.has(sa.ext) && sa.ext === sb.ext) {
          const baseA = isLocaleStem(sa.stem) ? "" : stripLocaleSuffix(sa.stem);
          const baseB = isLocaleStem(sb.stem) ? "" : stripLocaleSuffix(sb.stem);
          if (baseA !== null && baseB !== null && baseA.toLowerCase() === baseB.toLowerCase()) candidates.push("i18n_variant");
        }
      }
      candidates.push("same_directory");
    }
  }
  if (a.changedSymbols !== undefined && b.changedSymbols !== undefined) {
    const symbols = new Set(a.changedSymbols);
    if (b.changedSymbols.some((s) => symbols.has(s))) candidates.push("shared_symbol");
  }
  if (candidates.length === 0) return null;
  candidates.sort((x, y) => EDGE_SCORES[y] - EDGE_SCORES[x]);
  return candidates[0];
}
/** 测试与被测允许的脚本扩展名族（同一族视为配套）。 */
function isScriptLike(x: string, y: string): boolean {
  const family = (e: string): string => (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(e) ? "js" : e);
  return family(x) === family(y);
}
interface Edge {
  i: number;
  j: number;
  reason: AffinityReason;
  score: number;
}
class UnionFind {
  private readonly parent: number[];
  readonly size: number[];
  readonly tokens: number[];
  readonly reasons: Set<AffinityReason>[];
  constructor(tokens: readonly number[]) {
    const n = tokens.length;
    this.parent = Array.from({ length: n }, (_, i) => i);
    this.size = new Array<number>(n).fill(1);
    this.tokens = [...tokens];
    this.reasons = Array.from({ length: n }, () => new Set<AffinityReason>());
  }
  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[x] !== root) {
      const next = this.parent[x];
      this.parent[x] = root;
      x = next;
    }
    return root;
  }
  /** 合并失败（超文件数或 token 预算）返回 false，不改变任何状态。 */
  union(i: number, j: number, reason: AffinityReason, maxFiles: number, maxTokens: number): boolean {
    const ri = this.find(i);
    const rj = this.find(j);
    if (ri === rj) {
      this.reasons[ri].add(reason);
      return true;
    }
    if (this.size[ri] + this.size[rj] > maxFiles || this.tokens[ri] + this.tokens[rj] > maxTokens) return false;
    // 小根挂大根，同大小按下标，保证结构确定
    const [large, small] = this.size[ri] < this.size[rj] || (this.size[ri] === this.size[rj] && ri > rj) ? [rj, ri] : [ri, rj];
    this.parent[small] = large;
    this.size[large] += this.size[small];
    this.tokens[large] += this.tokens[small];
    for (const r of this.reasons[small]) this.reasons[large].add(r);
    this.reasons[large].add(reason);
    return true;
  }
}
/**
 * 语义亲和分组：文件数 ≤ `minFilesToSplit` 时返回 []；否则输出精确划分，每组 ≤ `maxFilesPerGroup` 且 ≤ `maxGroupTokens`。
 */
export function buildSemanticGroups(files: readonly GroupableFile[], opts: BuildSemanticGroupsOptions = {}): ReviewFileGroup[] {
  if (files.length === 0) return [];
  const maxFiles = Math.max(1, Math.floor(opts.maxFilesPerGroup ?? DEFAULT_MAX_FILES_PER_GROUP));
  const maxTokens = Math.max(0, opts.maxGroupTokens ?? DEFAULT_MAX_GROUP_TOKENS);
  const minToSplit = Math.max(0, Math.floor(opts.minFilesToSplit ?? DEFAULT_MIN_FILES_TO_SPLIT));
  if (files.length <= minToSplit) return [];
  // 以 key 排序去重，保证与输入顺序无关
  const unique = new Map<string, GroupableFile>();
  for (const f of files) if (!unique.has(f.key)) unique.set(f.key, f);
  const nodes = [...unique.values()].sort((a, b) => compareText(a.key, b.key));
  const n = nodes.length;
  if (n <= minToSplit) return [];
  const edges: Edge[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const reason = pairReason(nodes[i]!, nodes[j]!);
      if (reason === null) continue;
      edges.push({ i, j, reason, score: EDGE_SCORES[reason] });
    }
  }
  // 分数降序；同分按 (i, j) 升序（节点已按 key 排序，故稳定）
  edges.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  const uf = new UnionFind(nodes.map((f) => f.estimatedTokens));
  for (const e of edges) uf.union(e.i, e.j, e.reason, maxFiles, maxTokens);
  const groups = new Map<number, { files: string[]; sliceIds: string[]; tokens: number; reasons: Set<AffinityReason>; members: number[] }>();
  for (let i = 0; i < n; i++) {
    const root = uf.find(i);
    let g = groups.get(root);
    if (g === undefined) {
      g = { files: [], sliceIds: [], tokens: 0, reasons: new Set(), members: [] };
      groups.set(root, g);
    }
    g.members.push(i);
  }
  const ordered = [...groups.values()]
    .map((g) => {
      const members = g.members.map((i) => nodes[i]!).sort((a, b) => compareText(a.key, b.key));
      return {
        groupId: "",
        files: members.map((m) => m.key),
        sliceIds: members.flatMap((m) => [...m.sliceIds]),
        estimatedTokens: members.reduce((s, m) => s + m.estimatedTokens, 0),
        // 原因集合挂在并查集根节点上：小树并入大树后 members[0] 未必是根，须按 find 取根索引
        affinityReasons: [...uf.reasons[uf.find(g.members[0]!)]].sort((a, b) => REASON_PRIORITY.indexOf(a) - REASON_PRIORITY.indexOf(b)),
      };
    })
    .sort((a, b) => compareText(a.files[0]!, b.files[0]!));
  ordered.forEach((g, i) => {
    g.groupId = `group-${i + 1}`;
  });
  return ordered;
}
