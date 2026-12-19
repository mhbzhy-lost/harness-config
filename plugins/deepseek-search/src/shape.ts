/**
 * deepseek-search 输出整形层（纯函数，便于单测；AGY 与 Pi 两端宿主同时受益）。
 * - 紧凑 JSON 序列化（去 2 空格缩进，不改字段语义）。
 * - web_search：对 results / data.results / items / data.items 每条的长文本字段设单条上限（needContent 时 1800，否则 800 字符），
 *   整包仍超总预算时按结果尾端优先继续收紧，绝不丢 title/url；实际截断时在顶层标记 _outputTruncated。
 * - web_fetch：正文容器兼容顶层 / data 包装 / (data.)results[0]，所有超长正文字段按 offset/maxChars 切片，
 *   以最长正文为准标记 _truncated/_originalChars/_nextOffset（续读用）；转义或多字段使整包仍超 11,500 字符时继续收紧最长正文，稳定低于 12,000。
 * 只做保守无损整形：不改写 URL/标题，不制造引用。
 */

export const SEARCH_TOTAL_BUDGET = 10_000;
export const FETCH_TEXT_BUDGET = 8_000;
/** web_fetch 单次正文下限：maxChars 夹紧区间为 [FETCH_MIN_CHARS, FETCH_TEXT_BUDGET]。 */
export const FETCH_MIN_CHARS = 500;
/** web_fetch 整包序列化软上限：超过即继续收紧正文，确保稳定低于 harness-eval 的 12k 大输出红线。 */
export const FETCH_SERIALIZE_SOFT_CAP = 11_500;
const ITEM_TEXT_CAP = 800;
const ITEM_TEXT_CAP_NEED_CONTENT = 1_800;
const MIN_ITEM_CAP = 100;
const TIGHTEN_FACTOR = 0.7;
const FETCH_TIGHTEN_MAX_PASSES = 64;
const ITEM_TEXT_FIELDS = ["snippet", "summary", "content", "text", "highlights", "markdown", "body", "raw_content"] as const;
const FETCH_TEXT_FIELDS = ["content", "text", "markdown", "body"] as const;

export interface ShapeOptions {
  /** 与 web_search 入参 needContent 对齐：为 true 时放宽单条正文上限。 */
  needContent?: boolean;
  /** web_fetch 续读偏移：从正文第 offset 个字符起切片，配合上次返回的 _nextOffset；默认 0。 */
  offset?: number;
  /** web_fetch 单次正文上限，夹紧到 [FETCH_MIN_CHARS, FETCH_TEXT_BUDGET]；默认 FETCH_TEXT_BUDGET。 */
  maxChars?: number;
}

export interface ToolTextResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capText(value: string, cap: number): string | undefined {
  if (value.length <= cap) return undefined;
  return cap <= 1 ? "" : `${value.slice(0, cap - 1)}…`;
}

function capField(value: unknown, cap: number): { value?: unknown; truncated: boolean } {
  if (typeof value === "string") {
    const capped = capText(value, cap);
    return capped === undefined ? { truncated: false } : { value: capped, truncated: true };
  }
  if (Array.isArray(value)) {
    let truncated = false;
    const next = value.map((element) => {
      if (typeof element !== "string") return element;
      const capped = capText(element, cap);
      if (capped === undefined) return element;
      truncated = true;
      return capped;
    });
    return truncated ? { value: next, truncated: true } : { truncated: false };
  }
  return { truncated: false };
}

/** 单条结果整形：仅超长字段被替换并打 _truncated，未截断时返回原对象。 */
function shapeItem(item: unknown, cap: number): { item: unknown; truncated: boolean } {
  if (!isRecord(item)) return { item, truncated: false };
  let next: Json | undefined;
  for (const field of ITEM_TEXT_FIELDS) {
    const result = capField(item[field], cap);
    if (!result.truncated) continue;
    next ??= { ...item };
    next[field] = result.value;
  }
  if (!next) return { item, truncated: false };
  next._truncated = true;
  return { item: next, truncated: true };
}

interface ResultsContainer {
  root: Json;
  holder: Json;
  key: string;
  items: unknown[];
}

function findResultsContainer(root: Json): ResultsContainer | undefined {
  const data = root.data;
  for (const [holder, key] of [[root, "results"], [root, "items"], [data, "results"], [data, "items"]] as const) {
    if (isRecord(holder) && Array.isArray(holder[key])) return { root, holder, key, items: holder[key] as unknown[] };
  }
  return undefined;
}

function withItems(found: ResultsContainer, items: unknown[]): Json {
  const holder = { ...found.holder, [found.key]: items };
  return found.holder === found.root ? holder : { ...found.root, data: holder };
}

/** 尾端一半收紧更快，保证靠前结果保留更多上下文。 */
function itemCap(base: number, index: number, count: number): number {
  return Math.max(MIN_ITEM_CAP, index >= count / 2 ? Math.floor(base / 2) : base);
}

function serializedLength(payload: unknown): number {
  return JSON.stringify(payload).length;
}

/** 兜底：仍超预算时从尾端起清空正文类字段，只保留 title/url 等元数据。 */
function clearItemText(item: unknown): unknown {
  if (!isRecord(item)) return item;
  const next: Json = { ...item };
  for (const field of ITEM_TEXT_FIELDS) {
    if (typeof next[field] === "string") next[field] = "";
    else if (Array.isArray(next[field])) next[field] = [];
  }
  next._truncated = true;
  return next;
}

function shapeSearch(root: Json, needContent: boolean): Json {
  const found = findResultsContainer(root);
  if (!found) return root;
  const items = (payload: Json): unknown[] => ((found.holder === found.root ? payload : (payload.data as Json)) ?? found.holder)[found.key] as unknown[];

  // 预算按最终输出（含顶层 _outputTruncated 标记）计算，避免标记本身把整包顶出预算
  let anyTruncated = false;
  const finalize = (candidate: Json): Json => (anyTruncated ? { ...candidate, _outputTruncated: true } : candidate);
  let payload = root;
  for (let base = needContent ? ITEM_TEXT_CAP_NEED_CONTENT : ITEM_TEXT_CAP; ; base = Math.max(MIN_ITEM_CAP, Math.floor(base * TIGHTEN_FACTOR))) {
    const shaped = found.items.map((item, index) => shapeItem(item, itemCap(base, index, found.items.length)));
    anyTruncated = shaped.some((entry) => entry.truncated);
    payload = anyTruncated ? withItems(found, shaped.map((entry) => entry.item)) : root;
    if (base <= MIN_ITEM_CAP || serializedLength(finalize(payload)) <= SEARCH_TOTAL_BUDGET) break;
  }
  if (!anyTruncated) return root;
  // 兜底：仍超预算时从尾端起清空正文类字段，只保留 title/url 等元数据
  let current = items(payload);
  for (let index = current.length - 1; index >= 0 && serializedLength(finalize(payload)) > SEARCH_TOTAL_BUDGET; index--) {
    current = current.map((item, i) => (i === index ? clearItemText(item) : item));
    payload = withItems(found, current);
  }
  return finalize(payload);
}

interface FetchHolder {
  holder: Json;
  /** 用整形后的容器重建整包。 */
  wrap: (next: Json) => Json;
}

function hasFetchText(holder: Json): boolean {
  return FETCH_TEXT_FIELDS.some((field) => typeof holder[field] === "string");
}

/** 正文容器候选依次为顶层、data 包装及各自的 results[0]，保持既有优先级。 */
function findFetchHolder(root: Json): FetchHolder | undefined {
  const scopes: FetchHolder[] = [{ holder: root, wrap: (next) => next }];
  const data = root.data;
  if (isRecord(data)) scopes.push({ holder: data, wrap: (next) => ({ ...root, data: next }) });
  for (const scope of scopes) {
    if (hasFetchText(scope.holder)) return scope;
    const { results } = scope.holder;
    const single = Array.isArray(results) && results.length === 1 && isRecord(results[0]) ? results[0] : undefined;
    if (single && hasFetchText(single)) {
      return { holder: single, wrap: (next) => scope.wrap({ ...scope.holder, results: [next, ...results.slice(1)] }) };
    }
  }
  return undefined;
}

function resolveOffset(value: number | undefined): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function resolveMaxChars(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return FETCH_TEXT_BUDGET;
  return Math.min(FETCH_TEXT_BUDGET, Math.max(FETCH_MIN_CHARS, Math.floor(value)));
}

/** 以主正文（最长字段）当前切片为准打标记：仍有后续内容给出 _truncated/_nextOffset，续读到末尾则只标记 _offset/_truncated:false。 */
function markFetch(holder: Json, lead: readonly [string, string], offset: number): Json {
  const sliced = (holder[lead[0]] as string).length;
  const next: Json = { ...holder, _originalChars: lead[1].length };
  if (offset > 0) next._offset = offset;
  if (offset + sliced < lead[1].length) {
    next._truncated = true;
    next._nextOffset = offset + sliced;
  } else if (offset > 0) {
    next._truncated = false;
  }
  return next;
}

/** 收紧序列化后最长的正文：按平均转义开销估算切除量；主正文至少保留 1 字符，保证 _nextOffset 前进。 */
function tightenLongestText(holder: Json, leadField: string, overshoot: number): Json | undefined {
  let target: string | undefined;
  let size = 0;
  for (const field of FETCH_TEXT_FIELDS) {
    const value = holder[field];
    if (typeof value !== "string" || value.length <= (field === leadField ? 1 : 0)) continue;
    const candidate = JSON.stringify(value).length;
    if (candidate > size) {
      target = field;
      size = candidate;
    }
  }
  if (!target) return undefined;
  const value = holder[target] as string;
  const floor = target === leadField ? 1 : 0;
  const cut = Math.max(1, Math.ceil((overshoot * value.length) / size));
  return { ...holder, [target]: value.slice(0, Math.max(floor, value.length - cut)) };
}

function shapeFetch(root: Json, options: ShapeOptions): Json {
  const found = findFetchHolder(root);
  if (!found) return root;
  const offset = resolveOffset(options.offset);
  const maxChars = resolveMaxChars(options.maxChars);
  let lead: [string, string] | undefined;
  let next: Json | undefined;
  for (const field of FETCH_TEXT_FIELDS) {
    const value = found.holder[field];
    if (typeof value !== "string") continue;
    if (!lead || value.length > lead[1].length) lead = [field, value];
    const slice = value.slice(offset, offset + maxChars);
    if (slice === value) continue;
    next ??= { ...found.holder };
    next[field] = slice;
  }
  if (!lead) return root;
  // 零修改直接返回原对象：offset 为 0、正文都在 maxChars 内且整包未超软上限
  if (!next && offset === 0 && serializedLength(root) <= FETCH_SERIALIZE_SOFT_CAP) return root;
  let current = markFetch(next ?? { ...found.holder }, lead, offset);
  let payload = found.wrap(current);
  for (let pass = 0; serializedLength(payload) > FETCH_SERIALIZE_SOFT_CAP && pass < FETCH_TIGHTEN_MAX_PASSES; pass++) {
    const tightened = tightenLongestText(current, lead[0], serializedLength(payload) - FETCH_SERIALIZE_SOFT_CAP);
    if (!tightened) break;
    current = markFetch(tightened, lead, offset);
    payload = found.wrap(current);
  }
  return payload;
}

/** 按工具名对供应商返回的 JSON 做整形；未触发任何截断时原样返回同一对象。 */
export function shapeToolPayload(toolName: string, payload: unknown, options: ShapeOptions = {}): unknown {
  if (!isRecord(payload)) return payload;
  if (toolName === "web_search") return shapeSearch(payload, options.needContent === true);
  if (toolName === "web_fetch") return shapeFetch(payload, options);
  return payload;
}

/** MCP 文本结果：紧凑 JSON，structuredContent 与文本共用同一份整形后数据。 */
export function formatToolResult(data: unknown, isError = false): ToolTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
    ...(isError ? { isError: true } : {}),
  };
}
