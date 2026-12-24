/**
 * 内容嗅探器：对扩展名歧义的后缀按文件内容判定语言。
 *
 * - `.m`：Objective-C（iOS 工程常态）或 MATLAB / Octave；
 * - `.h`：C、C++ 或 Objective-C 头文件；
 * - 其余后缀不歧义，`sniffLanguageFromContent` 返回 null。
 *
 * 嗅探只看前 `SNIFF_LINES` 行，剥离 UTF-8 BOM，不依赖运行时，可在任何解析前零成本调用。
 */

export type SniffedLanguage = "objc" | "matlab" | "cpp" | "c";

/** 参与嗅探的行数。 */
const SNIFF_LINES = 64;

const AMBIGUOUS_EXTENSIONS: ReadonlySet<string> = new Set(["m", "h"]);

/** 以 `#` 起始但不是 ObjC / C 预处理指令的行：Octave 注释。 */
const OCTAVE_COMMENT = /^\s*#(?![a-zA-Z_])/;
/** ObjC / C 预处理与注释起始（首行判定用）；裸 `#` 不计入。 */
const OBJC_PREFIX =
  /^\s*(?:#(?:import|include|pragma|if|ifdef|ifndef|define|else|elif|endif|error|undef|line)\b|@import\b|@interface\b|@implementation\b|@class\b|@protocol\b|\/\/|\/\*)/;
/** ObjC 强先验：出现即判 objc，优先于任何 MATLAB 特征。 */
const OBJC_PRIOR =
  /(?:\btypedef\s+NS_(?:ENUM|OPTIONS)\b|\bstatic\s+NSString\s*\*\s*const\b|\b__attribute__\s*\(\(|\bNS_ASSUME_NONNULL\b|\bFOUNDATION_EXPORT\b|@interface\b|@implementation\b|@protocol\b|#import\b|@import\b|\bIBOutlet\b|\bIBAction\b|\bNSError\s*\*\s*\w*\s*\)?|@property\b|@\w+\s*\(|@"[^"\n]*"\s*@?[,\)\s;])/;
/** MATLAB / Octave 特征：函数定义、`%` 注释、独立 `end`、Octave 裸 `#` 注释。 */
const MATLAB_MARKER = /^\s*(?:function\b|%|end\s*$)/;
const MATLAB_FUNCTION = /^\s*function\b/;

const OBJC_HEADER_MARKER =
  /@(?:interface|protocol|property|class|end|optional|required)\b|@import\b|#import\b|\bNS_ASSUME_NONNULL\b|\bFOUNDATION_EXPORT\b|\bUIKIT_EXTERN\b|\bIBOutlet\b|\bNSString\s*\*|\bNSNotification\b|\bSEL\b|\bYES\b|\bnil\b/;
const CPP_HEADER_MARKER =
  /\bnamespace\b|\btemplate\s*<|\bclass\s+\w+|\bstd::|\btypename\b|\bconstexpr\b|\bnullptr\b|\boperator\s*\w+|::\w+|#include\s*<(?:iostream|vector|string|memory|map|unordered_map|optional|variant|algorithm|functional)>\b|\b(?:public|private|protected)\s*:/;

function extensionOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** 该路径的后缀是否歧义（`.m` / `.h`，大小写不敏感）。 */
export function isAmbiguousExtension(filePath: string): boolean {
  return AMBIGUOUS_EXTENSIONS.has(extensionOf(filePath));
}

/** 嗅探窗口：剥离 UTF-8 BOM、统一换行后的前 N 行。 */
function sniffLines(content: string): string[] {
  const stripped = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return stripped.split(/\r?\n|\r/).slice(0, SNIFF_LINES);
}

function sniffM(lines: string[]): SniffedLanguage {
  if (lines.every((line) => line.trim() === "")) return "matlab";
  // 1) ObjC 先验：出现即 objc，不被 `typedef`/`__attribute__`/行内 `%`/`#` 误导
  if (lines.some((line) => OBJC_PRIOR.test(line))) return "objc";
  // 2) Octave 裸 `#` 注释（非预处理指令）是 MATLAB 的强信号
  if (lines.some((line) => OCTAVE_COMMENT.test(line))) return "matlab";
  // 3) 首个非空行以 ObjC / C 预处理或注释起始 → objc
  const first = lines.find((line) => line.trim() !== "");
  if (first !== undefined && OBJC_PREFIX.test(first)) {
    // 预处理头之后若紧跟 MATLAB 函数体，仍按 MATLAB 处理
    return lines.some((line) => MATLAB_FUNCTION.test(line)) ? "matlab" : "objc";
  }
  // 4) MATLAB 特征
  if (lines.some((line) => MATLAB_MARKER.test(line))) return "matlab";
  // 5) 默认 objc（.m 在 iOS 工程中更常见）
  return "objc";
}

function sniffH(lines: string[]): SniffedLanguage {
  if (lines.some((line) => OBJC_HEADER_MARKER.test(line))) return "objc";
  if (lines.some((line) => CPP_HEADER_MARKER.test(line))) return "cpp";
  return "c";
}

/** 按内容判定歧义后缀文件的语言；非歧义后缀返回 null。 */
export function sniffLanguageFromContent(filePath: string, content: string): SniffedLanguage | null {
  if (!isAmbiguousExtension(filePath)) return null;
  const lines = sniffLines(content);
  return extensionOf(filePath) === "m" ? sniffM(lines) : sniffH(lines);
}
