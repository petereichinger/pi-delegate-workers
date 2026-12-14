import assert from "node:assert/strict";
import test from "node:test";
import { Check } from "typebox/value";
import delegateWorkersExtension, { routeTasks } from "../extensions/index.ts";
import { ADVISOR_TOOL } from "../extensions/advisor.ts";
import { DEFAULT_ISOLATION, DEFAULT_FEATURES, FEATURES_ENV, type ResolvedDelegateConfig } from "../extensions/config.ts";

const config: ResolvedDelegateConfig = {
  version: 1,
  defaultProfile: "balanced",
  profiles: { fast: {}, balanced: {}, deep: {} },
  modelSets: {},
  parentModelRoutes: [],
  features: { ...DEFAULT_FEATURES },
  isolation: { ...DEFAULT_ISOLATION, resetRemove: [] },
};

export function withEnvironment(values: Record<string, string | undefined>, run: () => void) {
  const names = Object.keys(values);
  const previous = names.map((name) => process.env[name]);
  try {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    run();
  } finally {
    for (const [index, name] of names.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

export function featuresEnv(overrides: Partial<typeof DEFAULT_FEATURES> = {}) {
  return JSON.stringify({ ...DEFAULT_FEATURES, ...overrides });
}

function withWorkerEnvironment(
  parentDepth: number,
  tools: string | undefined,
  run: () => void,
  features: Partial<typeof DEFAULT_FEATURES> = {},
) {
  withEnvironment({
    PI_DELEGATE_COORDINATOR_ENDPOINT: undefined,
    PI_DELEGATE_WORKER_TOKEN: undefined,
    PI_DELEGATE_WORKER_DEPTH: String(parentDepth),
    [FEATURES_ENV]: featuresEnv(features),
    PI_DELEGATE_TOOLS: tools,
  }, run);
}

function registered(...names: string[]) {
  const tools = new Map<string, any>();
  const commands: string[] = [];
  delegateWorkersExtension({
    on: () => undefined,
    registerCommand: (name: string) => { commands.push(name); },
    registerMessageRenderer: () => undefined,
    registerTool: (registered: { name: string }) => { tools.set(registered.name, registered); },
  } as any);
  for (const name of names) assert.equal(tools.has(name), true, `${name} is registered`);
  return { tools, commands };
}

test("a disabled feature removes its tools and its command", () => {
  withWorkerEnvironment(0, undefined, () => {
    assert.equal(registered("consult_advisor").commands.includes("advisor"), true);
  });
  withWorkerEnvironment(0, undefined, () => {
    const { tools, commands } = registered("delegate_tasks");
    assert.equal(tools.has("consult_advisor"), false);
    assert.equal(commands.includes("advisor"), false);
  }, { advisor: false });
});

test("the task schema offers outputSchema only while structured output is on", () => {
  const schemaFor = (features: Partial<typeof DEFAULT_FEATURES>) => {
    let parameters: any;
    withWorkerEnvironment(0, undefined, () => {
      parameters = registered("delegate_tasks").tools.get("delegate_tasks").parameters;
    }, features);
    return parameters.properties.tasks.items.properties;
  };
  assert.ok(schemaFor({}).outputSchema);
  assert.equal(schemaFor({ structuredOutput: false }).outputSchema, undefined);
  const { outputSchema } = schemaFor({});
  assert.equal(Check(outputSchema, { type: "object", properties: { ok: { type: "boolean" } } }), true);
  assert.equal(Check(outputSchema, { type: "string" }), true);
  assert.equal(Check(outputSchema, "schema"), false);
  assert.equal(Check(outputSchema, [1]), false);
});

test("worktree gates the task schema, apply tool, and write roles", () => {
  const request = { task: "change", role: "builder" as const, isolation: "worktree" };
  const ctx = {} as any;
  withWorkerEnvironment(0, undefined, () => {
    const { tools } = registered("delegate_tasks");
    assert.equal(tools.has("delegate_apply"), false);
    assert.equal(tools.get("delegate_tasks").parameters.properties.tasks.items.properties.isolation, undefined);
    assert.throws(() => routeTasks(ctx, [request], config), /isolation is disabled/);
  });
  withWorkerEnvironment(0, undefined, () => {
    const { tools } = registered("delegate_tasks", "delegate_apply");
    const schema = tools.get("delegate_tasks").parameters;
    assert.ok(Check(schema, { tasks: [request] }));
    assert.ok(!Check(schema, { tasks: [{ ...request, isolation: "other" }] }));
    assert.equal(routeTasks(ctx, [request], config)[0]?.isolation, "worktree");
    for (const role of ["reviewer", "investigator"] as const) {
      assert.throws(() => routeTasks(ctx, [{ ...request, role }], config), /implementer or builder/);
    }
    withEnvironment({ PI_DELEGATE_WORKTREE: "/pool/1", PI_DELEGATE_WORKER_DEPTH: "1" }, () => {
      assert.throws(() => routeTasks(ctx, [request], config), /inherit/);
      assert.equal(registeredTool().parameters.properties.tasks.items.properties.isolation, undefined);
      assert.doesNotThrow(() => routeTasks(ctx, [{ ...request, isolation: undefined }], config));
    });
  }, { worktree: true });
});

test("replicas requires the feature and a top-level read-only role", () => {
  const request = { task: "inspect", role: "reviewer" as const, replicas: true };
  const ctx = {} as any;
  const schema = () => registeredTool().parameters.properties.tasks.items.properties.replicas;
  withWorkerEnvironment(0, undefined, () => {
    assert.equal(schema(), undefined);
    assert.throws(() => routeTasks(ctx, [request], config), /features.replicas/);
  });
  withWorkerEnvironment(1, undefined, () => {
    assert.equal(schema(), undefined);
    assert.throws(() => routeTasks(ctx, [request], config), /top-level/);
  }, { replicas: true });
  withWorkerEnvironment(0, undefined, () => {
    assert.equal(Check(schema(), true), true);
    assert.equal(Check(schema(), [{}]), false);
    assert.throws(() => routeTasks(ctx, [{ ...request, replicas: 2 }], config), /boolean/);
    for (const role of ["builder", "implementer"] as const) {
      assert.throws(() => routeTasks(ctx, [{ ...request, role }], config), /reviewer or investigator/);
      assert.equal(routeTasks(ctx, [{ ...request, role, replicas: false }], config)[0]?.replicas, undefined);
    }
    const [task] = routeTasks(ctx, [{ ...request, role: "investigator" }], config);
    assert.equal(task?.replicas, true);
    assert.equal(task?.alternate, undefined);
    assert.deepEqual(task?.arbitrationTiers, []);
    assert.equal(routeTasks(ctx, [{ ...request, tools: ["read"] }], config)[0]?.arbitrationTiers, undefined);
  }, { replicas: true, structuredOutput: false });
  withWorkerEnvironment(0, "read", () => {
    assert.equal(routeTasks(ctx, [request], config)[0]?.arbitrationTiers, undefined);
  }, { replicas: true });
});

test("replicas skip identical and unavailable alternatives and use the first reviewer's advisor tiers", () => {
  const ctx = { modelRegistry: { find: (_provider: string, id: string) => id !== "missing" ? { id } : undefined } } as any;
  const sets = {
    primary: { profiles: { balanced: { model: "test/a" }, deep: { model: "test/expert" } } },
    same: { profiles: { balanced: { model: "test/a" } } },
    unavailable: { profiles: { balanced: { model: "test/missing" } } },
    different: { profiles: { balanced: { model: "other/a" } } },
  };
  const route = () => routeTasks(ctx, [{ task: "inspect", role: "reviewer", replicas: true, modelSet: "primary" }], {
    ...config, modelSets: sets,
  })[0]!;
  withWorkerEnvironment(0, undefined, () => {
    assert.equal(route().model, "test/a");
    assert.equal(route().alternate?.model, "other/a");
    assert.equal(route().alternate?.modelSet, "different");
    assert.equal(route().arbitrationTiers?.[0]?.model, "test/expert");
  }, { replicas: true });
  withWorkerEnvironment(0, undefined, () => {
    assert.equal(route().arbitrationTiers, undefined);
  }, { replicas: true, advisor: false });
});

test("predecessor reads require explicit after edges and permission at each level", () => {
  const request = { task: "inspect", role: "reviewer" as const, after: ["w1"] };
  const tool = "delegate_read_result";
  const route = (extra = {}) => routeTasks({} as any, [{ ...request, ...extra }], config)[0]!.tools!;
  for (const depth of [0, 1]) {
    withWorkerEnvironment(depth, undefined, () => {
      assert.deepEqual(route(), ["read", "grep", "find", "ls", tool]);
      assert.deepEqual(route({ tools: ["read"] }), ["read"]);
      assert.deepEqual(route({ tools: [tool] }), [tool]);
      assert.throws(() => route({ after: undefined, inputs: [{ id: "w1" }], tools: [tool] }), /subset/);
    });
    withWorkerEnvironment(depth, "read", () => assert.deepEqual(route(), ["read"]));
    withWorkerEnvironment(depth, undefined, () => {
      assert.ok(!route().includes(tool));
      assert.throws(() => route({ tools: [tool] }), /features.artifacts/);
    }, { artifacts: false });
  }
});

test("artifacts controls the inputs schema and task validation", () => {
  withWorkerEnvironment(0, undefined, () => {
    const { inputs } = registered("delegate_tasks").tools.get("delegate_tasks").parameters.properties.tasks.items.properties;
    assert.ok(Check(inputs, [{ id: "find" }, { id: "w2", maxChars: 200 }]));
    for (const invalid of [[{}], [{ id: "find", maxChars: 199 }], Array(6).fill({ id: "w2" })]) {
      assert.equal(Check(inputs, invalid), false);
    }
  });
  withWorkerEnvironment(0, undefined, () => {
    const tool = registered("delegate_tasks").tools.get("delegate_tasks");
    assert.equal(tool.parameters.properties.tasks.items.properties.inputs, undefined);
    assert.throws(
      () => routeTasks({} as any, [{ task: "review", role: "reviewer", inputs: [{ id: "w2" }] }], config),
      /inputs is disabled \(features\.artifacts\)/,
    );
  }, { artifacts: false });
});

test("tool lists reject the tools of a disabled feature", () => {
  const context = { model: undefined } as any;
  withWorkerEnvironment(0, undefined, () => {
    assert.throws(
      () => routeTasks(context, [{ task: "nested", role: "builder", tools: ["read", "delegate_tasks"] }], config),
      /delegate_tasks is disabled \(features\.nesting\)/,
    );
  }, { nesting: false });
  withWorkerEnvironment(0, "read,consult_advisor", () => {
    assert.throws(
      () => routeTasks(context, [{ task: "review", role: "reviewer" }], config),
      /consult_advisor is disabled \(features\.advisor\)/,
    );
  }, { advisor: false });
  withWorkerEnvironment(0, "read,bash", () => {
    assert.doesNotThrow(() => routeTasks(context, [{ task: "build", role: "builder" }], config));
  });
});

function registeredTool(name = "delegate_tasks") {
  return registered(name).tools.get(name);
}

for (const workerDepth of [1, 2]) {
  test(`depth-${workerDepth} default tools include codemode and tool_search in task subsets`, () => {
    withWorkerEnvironment(workerDepth - 1, undefined, () => {
      const expected = ["read", "write", "edit", "bash", "codemode", "tool_search"];
      if (workerDepth === 1) expected.push("delegate_report", "delegate_tasks");
      const tool = registeredTool();
      assert.equal(
        tool.parameters.properties.tasks.items.properties.tools.description,
        "Optional per-task subset of the tools allowed by both the role and PI_DELEGATE_TOOLS. Investigators and reviewers can only inspect files and read authorized predecessor results.",
      );
      const context = { model: undefined } as any;
      for (const tools of [expected, ["read", "codemode", "tool_search"], ...expected.map((name) => [name])]) {
        const tasks = [{ task: "inspect", role: "builder" as const, tools }];
        assert.equal(Check(tool.parameters, { tasks }), true);
        assert.deepEqual(routeTasks(context, tasks, config)[0]?.tools, tools);
      }
      if (workerDepth === 2) {
        assert.throws(
          () => routeTasks(context, [{ task: "nested", role: "builder", tools: ["delegate_tasks"] }], config),
          /task tools must be a subset of the subagent allowlist/,
        );
      }
    });
  });

  test(`depth-${workerDepth} explicit tool override does not inherit default tools`, () => {
    withWorkerEnvironment(workerDepth - 1, "read,bash", () => {
      const tool = registeredTool();
      assert.equal(
        tool.parameters.properties.tasks.items.properties.tools.description,
        "Optional per-task subset of the tools allowed by both the role and PI_DELEGATE_TOOLS. Investigators and reviewers can only inspect files and read authorized predecessor results.",
      );
      const context = { model: undefined } as any;
      assert.deepEqual(
        routeTasks(context, [{ task: "inspect", role: "builder", tools: ["read", "bash"] }], config)[0]?.tools,
        ["read", "bash"],
      );
      for (const name of ["write", "edit", "codemode", "tool_search", "delegate_tasks", "delegate_report"]) {
        assert.throws(
          () => routeTasks(context, [{ task: "excluded", role: "builder", tools: ["read", name] }], config),
          /task tools must be a subset of the subagent allowlist/,
        );
      }
    });
  });
}

test("guidance distinguishes role history and read-only access", () => {
  withWorkerEnvironment(0, undefined, () => {
    const guidelines = registeredTool().promptGuidelines.join("\n");
    assert.match(guidelines, /implementer continues prior work and can edit/);
    assert.match(guidelines, /builder starts fresh and can edit/);
    assert.match(guidelines, /investigator continues an inquiry read-only/);
    assert.match(guidelines, /reviewer starts fresh and read-only/);
    assert.match(guidelines, /Investigators and reviewers cannot run shell commands, discover extension tools, modify files, or delegate/);
    assert.match(guidelines, /can delegate to one more level while features\.nesting is on/);
    assert.match(guidelines, /get consult_advisor while features\.advisor is on/);
  });
});

test("nesting is enabled at depth one by default, disabled at depth two or with max depth one", () => {
  const base = {
    PI_DELEGATE_ADVISOR_TIERS: undefined,
    PI_DELEGATE_COORDINATOR_ENDPOINT: "inherited-endpoint",
    PI_DELEGATE_WORKER_TOKEN: "worker-token",
    [FEATURES_ENV]: featuresEnv(),
  };
  const names = () => [...registered().tools.keys()].sort();
  withEnvironment({ ...base, PI_DELEGATE_WORKER_DEPTH: "1" }, () => {
    assert.deepEqual(names(), ["delegate_report", "delegate_tasks"]);
  });
  withEnvironment({ ...base, PI_DELEGATE_WORKER_DEPTH: "2" }, () => {
    assert.deepEqual(names(), []);
  });
  withEnvironment({ ...base, PI_DELEGATE_WORKER_DEPTH: "1", [FEATURES_ENV]: featuresEnv({ nesting: false }) }, () => {
    assert.deepEqual(names(), ["delegate_report"]);
  });
});

test("delegate_tasks accepts structured tasks without a legacy string adapter", () => {
  withWorkerEnvironment(0, undefined, () => {
    const tool = registeredTool();
    assert.equal(tool.prepareArguments, undefined);
    assert.equal(Check(tool.parameters, { tasks: [{ task: "inspect", role: "builder" }] }), true);
    assert.equal(Check(tool.parameters, { tasks: Array.from({ length: 12 }, () => ({ task: "inspect", role: "builder" })) }), true);
    assert.equal(Check(tool.parameters, { tasks: [{ task: "inspect" }] }), false);
    assert.equal(Check(tool.parameters, { tasks: [] }), false);
    assert.equal(Check(tool.parameters, { tasks: ["inspect"] }), false);
  });
});

test("display labels are optional and separate from dependency names and prompts", () => {
  withWorkerEnvironment(0, undefined, () => {
    const task = { role: "reviewer" as const, task: "Detailed instructions", name: "review", label: "Review auth" };
    const schema = registeredTool().parameters.properties.tasks.items;
    assert.ok(Check(schema, task));
    assert.equal(Check(schema, { ...task, label: "x".repeat(73) }), false);
    assert.throws(() => routeTasks({} as any, [{ ...task, label: " " }], config), /label/);
    const [routed] = routeTasks({} as any, [task], config);
    assert.equal(routed?.name, task.name);
    assert.equal(routed?.task, task.task);
    assert.equal(routed?.label, task.label);
  });
});

test("task names and dependencies validate their shape", () => {
  withWorkerEnvironment(0, undefined, () => {
    const tasks = registeredTool().parameters.properties.tasks.items;
    assert.equal(Check(tasks, { task: "a", role: "builder", name: "fix", after: ["w1", "find"], onFailure: "run" }), true);
    assert.equal(Check(tasks, { task: "a", role: "builder", name: "" }), false);
    assert.equal(Check(tasks, { task: "a", role: "builder", name: "Fix" }), false);
    assert.equal(Check(tasks, { task: "a", role: "builder", after: [] }), false);
    assert.equal(Check(tasks, { task: "a", role: "builder", after: [1] }), false);
    assert.equal(Check(tasks, { task: "a", role: "builder", after: ["a", "a"] }), false);
    assert.equal(Check(tasks, { task: "a", role: "builder", onFailure: "ignore" }), false);
  });
});

test("delegate_wait validates its optional completion condition", () => {
  withWorkerEnvironment(0, undefined, () => {
    const { parameters } = registeredTool("delegate_wait");
    assert.equal(parameters.properties.until.type, "string");
    assert.deepEqual([...parameters.properties.until.enum].sort(), ["all", "any", "event"]);
    assert.equal(Check(parameters, { until: "event" }), true);
    assert.equal(Check(parameters, {}), true);
    assert.equal(Check(parameters, { ids: ["w1"], until: "any" }), true);
    assert.equal(Check(parameters, { until: "all" }), true);
    assert.equal(Check(parameters, { until: "unknown" }), false);
  });
});

test("delegate_tasks validates profile and role enums", () => {
  withWorkerEnvironment(0, undefined, () => {
    const { parameters } = registeredTool();
    const { tasks } = parameters.properties;
    assert.equal(parameters.properties.commands, undefined);
    assert.equal(parameters.properties.mode, undefined);
    assert.equal(tasks.items.properties.profile.type, "string");
    assert.ok(Array.isArray(tasks.items.properties.profile.enum));
    assert.equal(Check(parameters, { tasks: [{ task: "inspect", role: "builder", profile: "fast" }] }), true);
    assert.equal(Check(parameters, { tasks: [{ task: "inspect", role: "builder", profile: "unknown" }] }), false);
    for (const role of ["implementer", "builder", "investigator", "reviewer"]) {
      assert.equal(Check(parameters, { tasks: [{ task: "inspect", role }] }), true);
    }
    assert.equal(Check(parameters, { tasks: [{ task: "inspect", role: "unknown" }] }), false);
  });
});
