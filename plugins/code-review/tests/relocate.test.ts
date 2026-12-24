// Task 3：确定性行号校准（relocateLineInContent）与 existingCode / suggestionCode 台账支持
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import {
  MAX_EXISTING_CODE_CHARS,
  MAX_SUGGESTION_CODE_CHARS,
} from "../src/types.ts";
import { relocateLineInContent } from "../src/relocate.ts";
import { createLedger, loadLedger, recordVotes, renderReport, submitCandidates } from "../src/ledger.ts";

// ---------------------------------------------------------------------------
// 固定夹具：每行内容唯一可辨，便于断言校准落点
// ---------------------------------------------------------------------------

function numberedFile(total: number, extra: string[] = []): string {
  const lines: string[] = [];
  for (let i = 1; i <= total; i += 1) lines.push(`  const value${i} = compute(${i});`);
  for (const line of extra) lines.push(line);
  return `${lines.join("\n")}\n`;
}

const FILE = numberedFile(60);
const FILE_LINES = FILE.split("\n"); // 末尾空串不算行
const snippet = (from: number, to: number): string => FILE_LINES.slice(from - 1, to).join("\n");

test("relocate：1. 行号在范围内且无 existingCode → exact", () => {
  const result = relocateLineInContent({ fileContent: FILE, reportedLine: 12 });
  assert.deepEqual(result, { ok: true, line: 12, reason: "exact" });
  const ranged = relocateLineInContent({ fileContent: FILE, reportedLine: 12, reportedEndLine: 14 });
  assert.equal(ranged.ok, true);
  assert.equal(ranged.line, 12);
  assert.equal(ranged.endLine, 14);
  assert.equal(ranged.relocation, undefined);
});

test("relocate：2. 行号偏移 +4，existingCode 在 ±15 窗口内唯一命中 → window", () => {
  const result = relocateLineInContent({ fileContent: FILE, reportedLine: 16, existingCode: snippet(12, 14) });
  assert.deepEqual(result, {
    ok: true,
    line: 12,
    endLine: 14,
    relocation: { originalLine: 16, resolvedLine: 12, resolvedEndLine: 14, strategy: "window" },
    reason: "exact",
  });
  // 偏移到文件末尾之外（越界）同样可被窗口拉回
  const outOfRange = relocateLineInContent({ fileContent: FILE, reportedLine: 70, existingCode: snippet(55, 56) });
  assert.equal(outOfRange.ok, true);
  assert.equal(outOfRange.line, 55);
  assert.equal(outOfRange.relocation?.strategy, "window");
});

test("relocate：existingCode 恰好落在上报行 → 不记录 relocation", () => {
  const result = relocateLineInContent({ fileContent: FILE, reportedLine: 20, existingCode: snippet(20, 21) });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "exact");
  assert.equal(result.line, 20);
  assert.equal(result.endLine, 21);
  assert.equal(result.relocation, undefined);
});

test("relocate：3. existingCode 带 diff +/- 标记与首尾空行也能匹配", () => {
  const marked = `\n- ${FILE_LINES[11]}\n+  ${FILE_LINES[12].trim()}\n- ${FILE_LINES[13]}\n\n`;
  const result = relocateLineInContent({ fileContent: FILE, reportedLine: 30, existingCode: marked });
  assert.equal(result.ok, true);
  assert.equal(result.line, 12);
  assert.equal(result.endLine, 14);
  assert.equal(result.relocation?.strategy, "file_unique");
});

test("relocate：4. existingCode 在 ±15 窗口外但全文唯一 → file_unique", () => {
  const result = relocateLineInContent({ fileContent: FILE, reportedLine: 50, existingCode: snippet(12, 14) });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "exact");
  assert.deepEqual(result.relocation, { originalLine: 50, resolvedLine: 12, resolvedEndLine: 14, strategy: "file_unique" });
  // 窗口边界：偏移恰好 15 行仍属窗口内
  const edge = relocateLineInContent({ fileContent: FILE, reportedLine: 27, existingCode: snippet(12, 12) });
  assert.equal(edge.ok, true);
  assert.equal(edge.relocation?.strategy, "window");
  const edgeOut = relocateLineInContent({ fileContent: FILE, reportedLine: 28, existingCode: snippet(12, 12) });
  assert.equal(edgeOut.ok, true);
  assert.equal(edgeOut.relocation?.strategy, "file_unique");
});

test("relocate：5. 重复代码（return null; 出现两次）→ ambiguous，绝不静默选一处", () => {
  const content = [
    ...FILE_LINES.slice(0, 10),
    "    return null;",
    ...FILE_LINES.slice(10, 19),
    "    return null;",
    ...FILE_LINES.slice(30, 45),
  ].join("\n");
  // 两处相距 10 行，同在 ±15 窗口内 → ambiguous
  const nearBoth = relocateLineInContent({ fileContent: content, reportedLine: 15, existingCode: "return null;" });
  assert.deepEqual(nearBoth, { ok: false, line: 15, reason: "ambiguous" });
  // 一处在窗口内、另一处在窗口外：窗口内唯一 → 按窗口策略校准
  const onlyOneInWindow = relocateLineInContent({ fileContent: content, reportedLine: 13, existingCode: "return null;", windowLines: 3 });
  assert.equal(onlyOneInWindow.ok, true);
  assert.equal(onlyOneInWindow.line, 11);
  assert.equal(onlyOneInWindow.relocation?.strategy, "window");
  // 整文件多处且窗口内无命中：全文扫描为多处 → ambiguous，绝不回退静默选一处
  const noneInWindow = relocateLineInContent({ fileContent: content, reportedLine: 45, existingCode: "return null;", windowLines: 3 });
  assert.equal(noneInWindow.ok, false);
  assert.equal(noneInWindow.reason, "ambiguous");
});

test("relocate：YAML/Markdown 列表项以 `- ` 开头，不剥 +/- 的原文匹配优先，不再 not_found", () => {
  const content = ["steps:", "  - name: build", "    run: echo hi", ""].join("\n");
  const exact = relocateLineInContent({ fileContent: content, reportedLine: 2, existingCode: "- name: build\n  run: echo hi" });
  assert.equal(exact.ok, true);
  assert.equal(exact.line, 2);
  assert.equal(exact.endLine, 3);
  assert.equal(exact.reason, "exact");
  assert.equal(exact.relocation, undefined);
  // 偏移后同样能在窗口内唯一命中
  const shifted = relocateLineInContent({ fileContent: `${"# prep\n".repeat(3)}${content}`, reportedLine: 2, existingCode: "- name: build\n    run: echo hi" });
  assert.equal(shifted.ok, true);
  assert.equal(shifted.line, 5);
  assert.equal(shifted.relocation?.strategy, "window");
  // 带 diff 标记的片段仍回退到剥离 +/- 后匹配
  const diff = relocateLineInContent({ fileContent: content, reportedLine: 1, existingCode: "+- name: build\n+    run: echo hi" });
  assert.equal(diff.ok, true);
  assert.equal(diff.line, 2);
  assert.equal(diff.endLine, 3);
});

test("relocate：上报行恰好匹配 existingCode 时精确短路，不再因窗口内重复误判 ambiguous", () => {
  const content = ["console.log(1);", "return null;", "console.log(1);", "return null;", ""].join("\n");
  const exact = relocateLineInContent({ fileContent: content, reportedLine: 3, existingCode: "console.log(1);" });
  assert.deepEqual(exact, { ok: true, line: 3, endLine: 3, reason: "exact" });
  // 给出结束行时沿用
  const exact2 = relocateLineInContent({ fileContent: content, reportedLine: 4, reportedEndLine: 4, existingCode: "  return null;  " });
  assert.deepEqual(exact2, { ok: true, line: 4, endLine: 4, reason: "exact" });
  // 上报行不匹配且窗口内重复 → 仍 ambiguous（不放宽）
  const ambiguous = relocateLineInContent({ fileContent: content, reportedLine: 1, existingCode: "return null;" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, "ambiguous");
});

test("relocate：全文未命中 → not_found；无 existingCode 且越界 → out_of_range", () => {
  const missing = relocateLineInContent({ fileContent: FILE, reportedLine: 12, existingCode: "doesNotExist()" });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "not_found");
  assert.equal(relocateLineInContent({ fileContent: FILE, reportedLine: 0 }).reason, "out_of_range");
  assert.equal(relocateLineInContent({ fileContent: FILE, reportedLine: 61 }).reason, "out_of_range");
  // 0 字节空文件与台账一致：允许以第 1 行定位
  assert.equal(relocateLineInContent({ fileContent: "", reportedLine: 1 }).reason, "exact");
  assert.equal(relocateLineInContent({ fileContent: "", reportedLine: 2 }).reason, "out_of_range");
});

// ---------------------------------------------------------------------------
// 6. 台账集成（mkdtemp + CODE_REVIEW_STATE_DIR 隔离）
// ---------------------------------------------------------------------------

let root: string;
let repo: string;
let reviewId: string;
const rel = "src/sample.ts";

const baseCandidate = {
  file: rel,
  startLine: 12,
  endLine: 14,
  title: "compute 结果未做空值保护",
  category: "null_safety",
  severity: "high" as const,
  description: "value12 直接解引用。",
  evidence: snippet(12, 14),
  suggestedFix: "先判空再使用。",
};

before(() => {
  root = mkdtempSync(join(tmpdir(), "code-review-relocate-"));
  process.env.CODE_REVIEW_STATE_DIR = join(root, "state");
  repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, rel), FILE);
  reviewId = "relocate-test";
  createLedger({
    reviewId,
    mode: "audit",
    effort: "high",
    repoPath: repo,
    baseRef: "HEAD",
    headCommit: "0".repeat(40),
    isWorkingTree: true,
    maxSliceTokens: 8000,
    repoHeadCommits: {},
    repoSnapshots: {},
    files: [],
    slices: [],
    coverage: [],
    inheritedFindings: [],
  });
});

after(() => {
  delete process.env.CODE_REVIEW_STATE_DIR;
  rmSync(root, { recursive: true, force: true });
});

test("submitCandidates：先校准再去重，跨 pass 行偏移候选合并为单条并持久化代码字段", async () => {
  const pass1 = await submitCandidates(reviewId, {
    passId: "pass-1",
    findings: [
      {
        ...baseCandidate,
        existingCode: snippet(12, 14),
        suggestionCode: "if (value12 == null) return;\nconst safe = value12.value;",
      },
    ],
  });
  assert.equal(pass1.accepted.length, 1);
  const first = pass1.accepted[0];
  assert.equal(first.startLine, 12);
  assert.equal(first.endLine, 14);
  assert.equal(first.relocation, undefined);
  assert.equal(first.existingCode, snippet(12, 14));
  assert.match(first.suggestionCode ?? "", /value12 == null/);

  // pass-2 把同一处报在 18 行（偏移 +6 > DEDUP_LINE_GAP=5），依赖 existingCode 校准回 12-14 才能合并
  const pass2 = await submitCandidates(reviewId, {
    passId: "pass-2",
    findings: [{ ...baseCandidate, startLine: 18, endLine: 20, existingCode: snippet(12, 14) }],
  });
  assert.equal(pass2.accepted.length, 0);
  assert.equal(pass2.merged.length, 1);
  assert.equal(pass2.merged[0], first.findingId);
  assert.equal(pass2.mergedDetails[0].startLine, 12);
  assert.equal(pass2.mergedDetails[0].endLine, 14);

  const state = loadLedger(reviewId);
  assert.equal(state.findings.length, 1);
  const finding = state.findings[0];
  assert.deepEqual(finding.reportedByPasses, ["pass-1", "pass-2"]);
  assert.equal(finding.existingCode, snippet(12, 14));
  assert.equal(finding.suggestionCode, "if (value12 == null) return;\nconst safe = value12.value;");
});

test("submitCandidates：existingCode / suggestionCode 超长或歧义 → 候选被拒", async () => {
  const dupFile = join(repo, "src/dup.ts");
  writeFileSync(dupFile, "const a = 1;\nreturn null;\nconst b = 2;\nreturn null;\n");
  const longExisting = await submitCandidates(reviewId, {
    passId: "pass-limits",
    findings: [{ ...baseCandidate, file: "src/dup.ts", startLine: 2, endLine: 2, existingCode: "x".repeat(MAX_EXISTING_CODE_CHARS + 1) }],
  });
  assert.equal(longExisting.rejected.length, 1);
  assert.match(longExisting.rejected[0].reason, /existingCode/);
  const longSuggestion = await submitCandidates(reviewId, {
    passId: "pass-limits",
    findings: [{ ...baseCandidate, file: "src/dup.ts", startLine: 1, suggestionCode: "y".repeat(MAX_SUGGESTION_CODE_CHARS + 1) }],
  });
  assert.equal(longSuggestion.rejected.length, 1);
  assert.match(longSuggestion.rejected[0].reason, /suggestionCode/);
  const ambiguous = await submitCandidates(reviewId, {
    passId: "pass-limits",
    // 上报行本身（第 1 行）不匹配片段，窗口内两处命中 → ambiguous；上报行精确命中时按精确短路放行
    findings: [{ ...baseCandidate, file: "src/dup.ts", startLine: 1, endLine: 1, existingCode: "return null;" }],
  });
  assert.equal(ambiguous.rejected.length, 1);
  assert.match(ambiguous.rejected[0].reason, /ambiguous|多处/);
  assert.equal(loadLedger(reviewId).findings.length, 1);
});

test("recordVotes：decisiveLocation 为 null / 非对象时抛可读校验错误而非 TypeError", async () => {
  const state = loadLedger(reviewId);
  const { findingId } = state.findings[0];
  for (const bad of [null, 42, "x"]) {
    const r = await recordVotes(reviewId, {
      votes: [{ findingId, lens: "IMPACT", verdict: "TRUE_POSITIVE", decisiveLocation: bad as any, rationale: "r" }],
    });
    assert.equal(r.recorded.length, 0);
    assert.equal(r.rejected.length, 1);
    assert.match(r.rejected[0].reason, /decisiveLocation 不能为空/);
    assert.doesNotMatch(r.rejected[0].reason, /Cannot read|is not an object|undefined/);
  }
  const stamp = renderStamp(state);
  assert.equal(renderStamp(loadLedger(reviewId)), stamp, "非法票不得改变台账");
  assert.ok(loadLedger(reviewId).findings.every((f) => Object.keys(f.votes).length === 0));
});

test("recordVotes：偏移的 decisiveLocation + 唯一 existingCode 校准成功并记录 relocation", async () => {
  const state = loadLedger(reviewId);
  const { findingId } = state.findings[0];
  const result = await recordVotes(reviewId, {
    voterId: "voter-a",
    votes: [
      {
        findingId,
        lens: "IMPACT",
        verdict: "TRUE_POSITIVE",
        decisiveLocation: { file: rel, line: 20, existingCode: snippet(12, 14) },
        rationale: "12-14 行确实缺少判空。",
      },
    ],
  });
  assert.equal(result.rejected.length, 0);
  assert.equal(result.recorded.length, 1);
  const vote = loadLedger(reviewId).findings[0].votes.IMPACT;
  assert.ok(vote);
  assert.equal(vote.decisiveLocation.line, 12);
  assert.deepEqual(vote.decisiveLocation.relocation, { originalLine: 20, resolvedLine: 12, resolvedEndLine: 14, strategy: "window" });
});

test("recordVotes：歧义 existingCode → 拒票，votes 与 revisionStamp 不变", async () => {
  const dupFile = "src/dup.ts";
  const submitted = await submitCandidates(reviewId, {
    passId: "pass-dup",
    findings: [
      {
        file: dupFile,
        startLine: 1,
        title: "dup 文件存在重复 return",
        category: "logic",
        severity: "medium",
        description: "重复 return。",
        evidence: "return null;",
      },
    ],
  });
  assert.equal(submitted.accepted.length, 1);
  const dupId = submitted.accepted[0].findingId;
  const state = loadLedger(reviewId);
  const target = state.findings.find((finding) => finding.findingId === dupId);
  assert.ok(target);

  const result = await recordVotes(reviewId, {
    voterId: "voter-b",
    votes: [
      {
        findingId: dupId,
        lens: "IMPACT",
        verdict: "TRUE_POSITIVE",
        // 第 1 行不匹配片段，窗口内两处 return null → ambiguous
        decisiveLocation: { file: dupFile, line: 1, existingCode: "return null;" },
        rationale: "重复 return。",
      },
    ],
  });
  assert.equal(result.recorded.length, 0);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].findingId, dupId);
  assert.match(result.rejected[0].reason, /ambiguous|多处/);

  const before = renderStamp(state);
  const afterState = loadLedger(reviewId);
  assert.equal(renderStamp(afterState), before);
  const afterTarget = afterState.findings.find((finding) => finding.findingId === dupId);
  assert.ok(afterTarget);
  assert.deepEqual(afterTarget.votes, {});
});

function renderStamp(state: ReturnType<typeof loadLedger>): string {
  return JSON.stringify({ revision: state.revision, findings: state.findings });
}

test("recordVotes：existingCode 未命中 → 拒票并给出可操作原因", async () => {
  const state = loadLedger(reviewId);
  const { findingId } = state.findings[0];
  const result = await recordVotes(reviewId, {
    votes: [
      {
        findingId,
        lens: "DEFENSES",
        verdict: "FALSE_POSITIVE",
        decisiveLocation: { file: rel, line: 12, existingCode: "thisSnippetDoesNotExist()" },
        rationale: "片段不存在。",
      },
    ],
  });
  assert.equal(result.recorded.length, 0);
  assert.match(result.rejected[0].reason, /not_found|未找到/);
});

test("renderReport：suggestionCode 作为围栏代码块嵌套在 `- 建议修复:` 下，不出现 #### 跳级", async () => {
  const report = await renderReport(reviewId, { requireVerification: false });
  assert.ok(report.markdown.includes("- 建议修复:"));
  const fixIndex = report.markdown.indexOf("- 建议修复:");
  assert.ok(fixIndex >= 0);
  const tail = report.markdown.slice(fixIndex, fixIndex + 600);
  assert.match(tail, /~~~\n\s+if \(value12 == null\) return;\n\s+const safe = value12\.value;\n\s+~~~/);
  assert.equal(report.markdown.includes("####"), false);
  // 代码块位于 建议修复 之后、下一 finding 标题（###）之前
  const fenceIndex = report.markdown.indexOf("const safe = value12.value;");
  const nextHeading = report.markdown.indexOf("\n### ", fixIndex + 1);
  assert.ok(fenceIndex > fixIndex);
  assert.ok(nextHeading === -1 || fenceIndex < nextHeading);
});
