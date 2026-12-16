import { withFileMutationQueue, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createApplyPatchExtension } from "./extension.ts";

const APPLY_PATCH_PARAMETERS = Type.Object(
  {
    patch: Type.String({
      minLength: 1,
      description: "完整的 *** Begin Patch ... *** End Patch 结构化补丁文本。",
    }),
  },
  { additionalProperties: false },
);

export default function applyPatch(pi: ExtensionAPI) {
  createApplyPatchExtension(pi, {
    withFileMutationQueue,
    parameters: APPLY_PATCH_PARAMETERS,
  });
}
