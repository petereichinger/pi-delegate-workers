import { delegateConfigLoader, MODEL_PATTERN } from "../../extensions/config.ts";
import { resolveWorkerProfile, selectAutomaticModelSet, type scheduleTask } from "../../extensions/index.ts";

type LiveRoute = Pick<Parameters<typeof scheduleTask>[4], "profile" | "modelSet" | "modelSetSource" | "model" | "thinkingLevel">;

export async function liveRoute(suite: "artifacts" | "worktree" | "replicas", env = process.env): Promise<LiveRoute> {
  const profile = "fast";
  for (const key of [`PI_DELEGATE_LIVE_${suite.toUpperCase()}_MODEL`, "PI_DELEGATE_LIVE_MODEL"]) {
    const model = env[key]?.trim();
    if (!model) continue;
    if (!MODEL_PATTERN.test(model)) throw new Error(`${key} must be a provider/model ID`);
    return { profile, model, modelSetSource: "none" };
  }

  const { config } = await delegateConfigLoader.load({ cwd: process.cwd() });
  const { modelSet, source } = selectAutomaticModelSet(undefined, config);
  const { profileConfig } = resolveWorkerProfile(config, modelSet, profile);
  return { profile, modelSet, modelSetSource: source, ...profileConfig };
}
