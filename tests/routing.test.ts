import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  formatModelSetNotification,
  normalizeWorkerId,
  requestWorkerCancellation,
  routeTasks,
  selectAutomaticModelSet,
} from "../extensions/index.ts";
import { DEFAULT_ISOLATION, DEFAULT_FEATURES, type ResolvedDelegateConfig } from "../extensions/config.ts";

const config: ResolvedDelegateConfig = {
  version: 2,
  modelSets: {},
  parentModelRoutes: [],
  features: { ...DEFAULT_FEATURES },
  isolation: { ...DEFAULT_ISOLATION, resetRemove: [] },
};

function contextWithModels() {
  const models = new Map([
    [
      "test/small",
      {
        provider: "test",
        id: "small",
        reasoning: true,
      },
    ],
    [
      "test/large",
      {
        provider: "test",
        id: "large",
        reasoning: true,
        thinkingLevelMap: { max: "max" },
      },
    ],
  ]);
  return {
    model: undefined,
    modelRegistry: {
      find(provider: string, id: string) {
        return models.get(`${provider}/${id}`);
      },
    },
  } as any;
}

test("formats model set notifications only for initial configured selection and changes", () => {
  assert.equal(
    formatModelSetNotification(undefined, undefined, false),
    undefined,
  );
  assert.equal(
    formatModelSetNotification(undefined, "claude", false),
    "Delegate model set: claude",
  );
  assert.equal(
    formatModelSetNotification("claude", "claude", true),
    undefined,
  );
  assert.equal(
    formatModelSetNotification("claude", "diverse", true),
    "Delegate model set changed: claude → diverse",
  );
  assert.equal(
    formatModelSetNotification("claude", undefined, true),
    "Delegate model set changed: claude → baseline",
  );
});

test("normalizes numeric and prefixed worker IDs", () => {
  assert.equal(normalizeWorkerId("13"), "w13");
  assert.equal(normalizeWorkerId(" w13 "), "w13");
  assert.equal(normalizeWorkerId("W2"), "w2");
  assert.equal(normalizeWorkerId("0"), undefined);
  assert.equal(normalizeWorkerId("13 extra"), undefined);
});

test("cancels a worker only once", () => {
  const abortController = new AbortController();
  const state = { abortController, cancelRequested: false };

  assert.equal(requestWorkerCancellation(state), true);
  assert.equal(state.cancelRequested, true);
  assert.equal(abortController.signal.aborted, true);
  assert.equal(requestWorkerCancellation(state), false);
});

test("routes tasks through explicit and default profiles", (t) => {
  allowConsultation(t);
  const withSet: ResolvedDelegateConfig = {
    ...config,
    defaultModelSet: "team",
    modelSets: { team: {
      fast: { model: "test/small", thinkingLevel: "low" },
      balanced: { model: "test/small", thinkingLevel: "medium" },
      deep: { model: "test/large", thinkingLevel: "max" },
    } },
  };
  const routed = routeTasks(
    contextWithModels(),
    [
      { task: "lookup", role: "builder", profile: "fast" },
      { task: "routine", role: "builder" },
      { task: "architecture", role: "builder", profile: "deep" },
    ],
    withSet,
  );

  assert.deepEqual(
    routeTasks(contextWithModels(), [{ task: "baseline", role: "builder" }], config),
    [{ task: "baseline", role: "builder", profile: "balanced", modelSetSource: "none" }],
  );
  assert.throws(() => routeTasks(contextWithModels(), [
    { task: "advisor cannot work", role: "builder", profile: "advisor" as any },
  ], withSet), /Invalid worker profile: advisor/);

  assert.deepEqual(routed, [
    {
      task: "lookup", role: "builder",
      profile: "fast",
      modelSet: "team", modelSetSource: "default",
      model: "test/small",
      thinkingLevel: "low",
      advisorTiers: [
        { id: "balanced", model: "test/small", thinkingLevel: "medium" },
        { id: "deep", model: "test/large", thinkingLevel: "max" },
      ],
    },
    {
      task: "routine", role: "builder", profile: "balanced", modelSet: "team",
      modelSetSource: "default", model: "test/small", thinkingLevel: "medium",
      advisorTiers: [{ id: "deep", model: "test/large", thinkingLevel: "max" }],
    },
    {
      task: "architecture", role: "builder",
      profile: "deep",
      modelSet: "team", modelSetSource: "default",
      model: "test/large",
      thinkingLevel: "max",
    },
  ]);
});

test("rejects tasks without a role at runtime", () => {
  assert.throws(
    () => routeTasks(contextWithModels(), [{ task: "missing role" } as any], config),
    /role/i,
  );
});

test("routes all roles and restricts read-only roles to inspection tools", () => {
  const previous = process.env.PI_DELEGATE_TOOLS;
  process.env.PI_DELEGATE_TOOLS = "read,write,bash,grep";
  try {
    for (const role of ["implementer", "builder", "investigator", "reviewer"] as const) {
      const routed = routeTasks(contextWithModels(), [{ task: "work", role }], config)[0]!;
      assert.equal(routed.role, role);
      assert.deepEqual(routed.tools, role === "investigator" || role === "reviewer" ? ["read", "grep"] : undefined);
      if (role === "investigator" || role === "reviewer") {
        assert.throws(() => routeTasks(contextWithModels(), [{ task: "work", role, tools: ["bash"] }], config), /subset/);
      }
    }
    assert.throws(() => routeTasks(contextWithModels(), [{ task: "work", role: "unknown" as any }], config), /requires an explicit role/);
  } finally {
    if (previous === undefined) delete process.env.PI_DELEGATE_TOOLS;
    else process.env.PI_DELEGATE_TOOLS = previous;
  }
});

test("per-task tools are restricted to the configured worker allowlist", () => {
  const previous = process.env.PI_DELEGATE_TOOLS;
  process.env.PI_DELEGATE_TOOLS = "read,write,edit,bash,grep";
  try {
    const routed = routeTasks(contextWithModels(), [
      { task: "normal", role: "builder" },
      { task: "read-only search", role: "builder", tools: [" read ", "grep"] },
    ], config);
    assert.equal(routed[0]?.tools, undefined);
    assert.deepEqual(routed[1]?.tools, ["read", "grep"]);

    for (const tools of [[], ["write", "unknown"], ["read", " read "], [" "]]) {
      assert.throws(
        () => routeTasks(contextWithModels(), [{ task: "invalid", role: "builder", tools }], config),
        /task tools/,
      );
    }
  } finally {
    if (previous === undefined) delete process.env.PI_DELEGATE_TOOLS;
    else process.env.PI_DELEGATE_TOOLS = previous;
  }
});

test("routes optional task deadlines and rejects invalid durations", () => {
  assert.equal(
    routeTasks(contextWithModels(), [{ task: "long test", role: "builder", timeoutMs: 1800000 }], config)[0]?.timeoutMs,
    1800000,
  );
  for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
    assert.throws(
      () => routeTasks(contextWithModels(), [{ task: "invalid", role: "builder", timeoutMs }], config),
      /timeoutMs must be an integer/,
    );
  }
});

test("rejects model-specific unsupported thinking levels before spawn", () => {
  const invalid: ResolvedDelegateConfig = {
    ...config,
    defaultModelSet: "team",
    modelSets: { team: { fast: { model: "test/small", thinkingLevel: "max" } } },
  };

  assert.throws(
    () =>
      routeTasks(
        contextWithModels(),
        [{ task: "lookup", role: "builder", profile: "fast" }],
        invalid,
      ),
    /does not support thinking level max/,
  );
});

function allowConsultation(t: TestContext) {
  const previous = process.env.PI_DELEGATE_TOOLS;
  process.env.PI_DELEGATE_TOOLS = "read,consult_advisor";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_DELEGATE_TOOLS;
    else process.env.PI_DELEGATE_TOOLS = previous;
  });
}

test("selects a model set from the current parent model before the default", (t) => {
  allowConsultation(t);
  const routedConfig: ResolvedDelegateConfig = {
    ...config,
    defaultModelSet: "diverse",
    modelSets: {
      claude: { fast: { model: "test/large", thinkingLevel: "max" }, deep: { model: "test/large", thinkingLevel: "max" } },
      diverse: { fast: { model: "test/small", thinkingLevel: "medium" } },
    },
    parentModelRoutes: [
      { models: ["anthropic/claude-*"], modelSet: "claude" },
      { models: ["anthropic/*"], modelSet: "diverse" },
    ],
  };

  assert.deepEqual(
    selectAutomaticModelSet(
      { provider: "anthropic", id: "claude-sonnet" },
      routedConfig,
    ),
    { modelSet: "claude", source: "parent-model" },
  );
  assert.deepEqual(
    selectAutomaticModelSet({ provider: "other", id: "model" }, routedConfig),
    { modelSet: "diverse", source: "default" },
  );

  const ctx = contextWithModels();
  ctx.model = { provider: "anthropic", id: "claude-sonnet" };
  for (const modelSet of [undefined, "", "  "]) {
    assert.deepEqual(
      routeTasks(ctx, [{ task: "review", role: "builder", profile: "fast", modelSet }], routedConfig),
      [{
        task: "review", role: "builder",
        profile: "fast",
        modelSet: "claude",
        modelSetSource: "parent-model",
        model: "test/large",
        thinkingLevel: "max",
        advisorTiers: [{ id: "deep", model: "test/large", thinkingLevel: "max" }],
      }],
    );
  }
});

test("task model set overrides automatic routing without inheriting another set", () => {
  const routedConfig: ResolvedDelegateConfig = {
    ...config,
    defaultModelSet: "claude",
    modelSets: {
      claude: { fast: { model: "test/large" } },
      diverse: { fast: { model: "test/small", thinkingLevel: "medium" } },
    },
  };

  assert.deepEqual(
    routeTasks(
      contextWithModels(),
      [{ task: "independent review", role: "builder", profile: "fast", modelSet: " diverse " }],
      routedConfig,
    ),
    [{
      task: "independent review", role: "builder",
      profile: "fast",
      modelSet: "diverse",
      modelSetSource: "task",
      model: "test/small",
      thinkingLevel: "medium",
    }],
  );
  assert.throws(
    () => routeTasks(
      contextWithModels(),
      [{ task: "review", role: "builder", modelSet: "missing" }],
      routedConfig,
    ),
    /model set not found: missing; available: claude, diverse/,
  );
  assert.deepEqual(
    routeTasks(
      contextWithModels(),
      [{ task: "review", role: "builder", profile: "fast", modelSet: " " }],
      routedConfig,
    ),
    [{
      task: "review", role: "builder",
      profile: "fast",
      modelSet: "claude",
      modelSetSource: "default",
      model: "test/large",
    }],
  );
});

test("model-set null values use startup defaults", () => {
  const routedConfig: ResolvedDelegateConfig = {
    ...config,
    defaultModelSet: "startup-defaults",
    modelSets: {
      "startup-defaults": {
        fast: { model: null, thinkingLevel: null },
      },
    },
  };

  assert.deepEqual(
    routeTasks(
      contextWithModels(),
      [{ task: "use startup defaults", role: "builder", profile: "fast" }],
      routedConfig,
    ),
    [{
      task: "use startup defaults", role: "builder",
      profile: "fast",
      modelSet: "startup-defaults",
      modelSetSource: "default",
      model: null,
      thinkingLevel: null,
    }],
  );
});
