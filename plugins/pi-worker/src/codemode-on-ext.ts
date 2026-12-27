import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 读写 worker 模式下保持 inlineBudget: 0（MCP / 非直连工具经 ALL_TOOLS / searchTools / describeTool
 * 按需发现），同时仅保留写工具在顶层直连，将读/检索/bash 等其余 direct 工具全部收口进 codemode
 * （由 Pi 1.9.0+ 的 only 模式内联豁免集自动在 codemode 段内联其完整声明，不受预算 0 裁剪），
 * 避免模型在探索与验证阶段退化为单发零散 bash/read 循环，同时避免写操作套进 JS 字符串转义。
 */
export const READWRITE_CODEMODE_INLINE_BUDGET = 0;

/** 读写 worker 模式下保留为顶层直连工具的白名单（不隐藏、不重复塞进 codemode 提示段） */
export const READWRITE_DIRECT_TOOLS = new Set<string>(["edit", "write", "apply_patch"]);

interface CodemodeLoadoutLike {
  hiddenDeclarations?: string[];
  [key: string]: unknown;
}

interface RegisterToolDefLike {
  name?: string;
  prepareLoadout?: (loadout: unknown) => CodemodeLoadoutLike | undefined;
  [key: string]: unknown;
}

interface ToolInfoLike {
  name: string;
  exposure?: string;
  [key: string]: unknown;
}

export function createReadWriteCodemodeExtension() {
  const baseExtension = createCodemodeExtension({
    mode: "only",
    inlineBudget: READWRITE_CODEMODE_INLINE_BUDGET,
  });

  return (pi: ExtensionAPI): void => {
    const wrappedPi = new Proxy(pi, {
      get(target, prop, receiver) {
        if (prop === "getAllTools") {
          return () =>
            target.getAllTools().map((tool: ToolInfoLike) =>
              READWRITE_DIRECT_TOOLS.has(tool.name)
                ? { ...tool, exposure: "model-only" }
                : tool,
            );
        }
        if (prop === "registerTool") {
          return (def: RegisterToolDefLike) => {
            if (typeof def.prepareLoadout !== "function") {
              return target.registerTool(def as Parameters<ExtensionAPI["registerTool"]>[0]);
            }
            const origPrepareLoadout = def.prepareLoadout;
            const wrappedDef: RegisterToolDefLike = {
              ...def,
              prepareLoadout: (loadout: unknown) => {
                const res = origPrepareLoadout(loadout);
                if (!res?.hiddenDeclarations) return res;
                return {
                  ...res,
                  hiddenDeclarations: res.hiddenDeclarations.filter(
                    (name) => !READWRITE_DIRECT_TOOLS.has(name),
                  ),
                };
              },
            };
            return target.registerTool(wrappedDef as Parameters<ExtensionAPI["registerTool"]>[0]);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    baseExtension(wrappedPi);
  };
}

export default createReadWriteCodemodeExtension();
