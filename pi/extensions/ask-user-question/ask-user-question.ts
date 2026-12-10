import { discoverAndLoadExtensions, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAskUserQuestionExtension } from "./model-only.ts";
import { createAskUserQuestionRenderer } from "./renderer.ts";

export default async function askUserQuestionExtension(pi: ExtensionAPI): Promise<void> {
  await createAskUserQuestionExtension(pi, {
    createRenderer: createAskUserQuestionRenderer,
    discoverAndLoadExtensions,
    getDefaultAgentDir: getAgentDir,
  });
}
