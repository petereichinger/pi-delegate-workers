import assert from "node:assert/strict";
import test from "node:test";
import { delegateConfigLoader, mergeDelegateConfigs } from "../extensions/config.ts";
import { liveRoute } from "./live/model.ts";

test("live model overrides are independent and take priority over the shared override", async () => {
  const env = {
    PI_DELEGATE_LIVE_MODEL: "provider/shared",
    PI_DELEGATE_LIVE_ARTIFACTS_MODEL: "provider/reviewer",
    PI_DELEGATE_LIVE_REPLICAS_MODEL: "provider/replica",
    PI_DELEGATE_LIVE_WORKTREE_MODEL: "provider/builder",
  };
  assert.equal((await liveRoute("replicas", env)).model, "provider/replica");
  assert.equal((await liveRoute("artifacts", env)).model, "provider/reviewer");
  assert.equal((await liveRoute("worktree", env)).model, "provider/builder");
  env.PI_DELEGATE_LIVE_WORKTREE_MODEL = " ";
  assert.equal((await liveRoute("worktree", env)).model, "provider/shared");
  await assert.rejects(liveRoute("artifacts", { PI_DELEGATE_LIVE_MODEL: "invalid" }), /provider\/model/);
});

test("live tests use the configured fast profile, including default model set and tier overrides", async (t) => {
  let config = mergeDelegateConfigs([]);
  t.mock.method(delegateConfigLoader, "load", async () => ({ config }));
  assert.equal((await liveRoute("worktree", {})).model, undefined);
  config = mergeDelegateConfigs([{
    profiles: { fast: { thinkingLevel: "low" } },
    defaultModelSet: "team",
    modelSets: { team: { profiles: { fast: { model: "provider/fast" } } } },
  }]);
  assert.deepEqual(await liveRoute("artifacts", {}), {
    profile: "fast", modelSet: "team", modelSetSource: "default", model: "provider/fast", thinkingLevel: "low",
  });
  config.modelSets.team = {
    tiers: [{ id: "small", model: "provider/small", thinkingLevel: "medium" }],
    profileTiers: { fast: "small" },
  };
  const tier = await liveRoute("worktree", {});
  assert.equal(tier.model, "provider/small");
  assert.equal(tier.thinkingLevel, "medium");
});
