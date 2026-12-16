import { executeApplyPatch, type ApplyPatchRunnerDeps } from "./runner.ts";

export const APPLY_PATCH_TOOL_NAME = "apply_patch";

export const APPLY_PATCH_DESCRIPTION = [
  "使用 Codex 风格结构化补丁一次完成跨多文件的新增、修改、重命名与删除。",
  "涉及 2 个及以上文件的改动或组合增删改时，直接调用本工具一次提交（禁止在 bash 中经 stdin 调用 apply_patch，也不要拆成多轮逐文件 edit）。",
  "注意：请勿传入标准 git unified diff（--- a/ / +++ b/），必须使用如下格式：",
  "*** Begin Patch",
  "*** Update File: path/to/file.ts",
  "@@",
  " 上下文行",
  "-旧行",
  "+新行",
  "*** Add File: path/to/new.ts",
  "+新文件内容",
  "*** Delete File: path/to/old.ts",
  "*** End Patch",
].join("\n");

export const APPLY_PATCH_PROMPT_SNIPPET =
  "使用结构化补丁（*** Begin Patch）在单次调用内批量完成跨多文件增删改与移动";

export const APPLY_PATCH_PROMPT_GUIDELINES: readonly string[] = [
  "跨文件修改（≥2 个文件）或组合增删改/重命名时，直接调用 apply_patch 工具一次提交，不要拆成多轮逐文件 edit/write。",
  "单文件局部修改可继续使用 edit（多处改动合并进 edits[]）；禁止经 bash 调用 apply_patch（本工具为内置纯 TS 实现，无独立二进制），也不要把 apply_patch 套进 codemode 脚本。",
  "apply_patch 须严格使用 *** Begin Patch / *** Update File: / *** Add File: / *** Delete File: / *** Move to: / *** End Patch 语法，不得使用 --- a/ +++ b/ unified diff 头。",
];

const DEFAULT_APPLY_PATCH_PARAMETERS = {
  type: "object",
  properties: {
    patch: {
      type: "string",
      minLength: 1,
      description: "完整的 *** Begin Patch ... *** End Patch 结构化补丁文本。",
    },
  },
  required: ["patch"],
  additionalProperties: false,
};

export interface ApplyPatchExtensionDeps extends ApplyPatchRunnerDeps {
  parameters?: unknown;
}

export function createApplyPatchToolDefinition(deps: ApplyPatchExtensionDeps = {}) {
  const { parameters = DEFAULT_APPLY_PATCH_PARAMETERS, ...runnerDeps } = deps;
  return {
    name: APPLY_PATCH_TOOL_NAME,
    label: APPLY_PATCH_TOOL_NAME,
    exposure: "direct" as const,
    description: APPLY_PATCH_DESCRIPTION,
    promptSnippet: APPLY_PATCH_PROMPT_SNIPPET,
    promptGuidelines: [...APPLY_PATCH_PROMPT_GUIDELINES],
    parameters,
    async execute(
      _toolCallId: string,
      params: { patch: string },
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { cwd: string },
    ) {
      return executeApplyPatch(params, ctx, runnerDeps, signal);
    },
  };
}

export function createApplyPatchExtension(
  pi: { registerTool: (def: any) => void },
  deps: ApplyPatchExtensionDeps = {},
) {
  pi.registerTool(createApplyPatchToolDefinition(deps));
}
