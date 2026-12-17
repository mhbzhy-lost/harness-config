/**
 * deepseek-search 输出整形层（纯函数，便于单测；AGY 与 Pi 两端宿主同时受益）。
 * - 紧凑 JSON 序列化（去 2 空格缩进，不改字段语义）。
 * - web_search：对 results / data.results / items 每条的长文本字段设单条上限（needContent 时 1800，否则 800 字符），
 *   整包仍超总预算时按结果尾端优先继续收紧，绝不丢 title/url；实际截断时在顶层标记 _outputTruncated。
 * - web_fetch：顶层正文（content/text/markdown/body）超过 8000 字符时截断并标记 _truncated/_originalChars，对齐 Exa 与 DeepSeek 通道上限。
 * 只做保守无损整形：不改写 URL/标题，不制造引用。
 */

export const SEARCH_TOTAL_BUDGET = 10_000;
export const FETCH_TEXT_BUDGET = 8_000;
const ITEM_TEXT_CAP = 800;
const ITEM_TEXT_CAP_NEED_CONTENT = 1_800;
const MIN_ITEM_CAP = 100;
const TIGHTEN_FACTOR = 0.7;
const ITEM_TEXT_FIELDS = ["snippet", "summary", "content", "text", "highlights"] as const;
const FETCH_TEXT_FIELDS = ["content", "text", "markdown", "body"] as const;

export interface ShapeOptions {
  /** 与 web_search 入参 needContent 对齐：为 true 时放宽单条正文上限。 */
  needContent?: boolean;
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
  for (const [holder, key] of [[root, "results"], [root, "items"], [data, "results"]] as const) {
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

function shapeFetch(root: Json): Json {
  const single = Array.isArray(root.results) && root.results.length === 1 && isRecord(root.results[0]) ? root.results[0] : undefined;
  const holder = FETCH_TEXT_FIELDS.some((field) => typeof root[field] === "string") ? root : single;
  if (!holder) return root;
  const field = FETCH_TEXT_FIELDS.find((key) => typeof holder[key] === "string" && (holder[key] as string).length > FETCH_TEXT_BUDGET);
  if (!field) return root;
  const original = holder[field] as string;
  const next = { ...holder, [field]: original.slice(0, FETCH_TEXT_BUDGET), _truncated: true, _originalChars: original.length };
  return holder === root ? next : { ...root, results: [next, ...root.results.slice(1)] };
}

/** 按工具名对供应商返回的 JSON 做整形；未触发任何截断时原样返回同一对象。 */
export function shapeToolPayload(toolName: string, payload: unknown, options: ShapeOptions = {}): unknown {
  if (!isRecord(payload)) return payload;
  if (toolName === "web_search") return shapeSearch(payload, options.needContent === true);
  if (toolName === "web_fetch") return shapeFetch(payload);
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
