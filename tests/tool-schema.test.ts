import assert from "node:assert/strict";
import test from "node:test";
import { Check } from "typebox/value";
import delegateWorkersExtension, { routeTasks } from "../extensions/index.ts";
import type { ResolvedDelegateConfig } from "../extensions/config.ts";

const config: ResolvedDelegateConfig = {
  version: 1,
  defaultProfile: "balanced",
  profiles: { fast: {}, balanced: {}, deep: {} },
  modelSets: {},
  parentModelRoutes: [],
};

function withWorkerEnvironment(parentDepth: number, tools: string | undefined, run: () => void) {
  const names = [
    "PI_DELEGATE_COORDINATOR_ENDPOINT", "PI_DELEGATE_WORKER_TOKEN",
    "PI_DELEGATE_WORKER_DEPTH", "PI_DELEGATE_MAX_DEPTH", "PI_DELEGATE_TOOLS",
  ] as const;
  const previous = names.map((name) => process.env[name]);
  try {
    delete process.env.PI_DELEGATE_COORDINATOR_ENDPOINT;
    delete process.env.PI_DELEGATE_WORKER_TOKEN;
    process.env.PI_DELEGATE_WORKER_DEPTH = String(parentDepth);
    process.env.PI_DELEGATE_MAX_DEPTH = "2";
    if (tools === undefined) delete process.env.PI_DELEGATE_TOOLS;
    else process.env.PI_DELEGATE_TOOLS = tools;
    run();
  } finally {
    for (const [index, name] of names.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function registeredTool(name = "delegate_tasks") {
  let tool: any;
  delegateWorkersExtension({
    on: () => undefined,
    registerCommand: () => undefined,
    registerMessageRenderer: () => undefined,
    registerTool: (registered: { name: string }) => {
      if (registered.name === name) tool = registered;
    },
  } as any);
  return tool;
}

for (const workerDepth of [1, 2]) {
  test(`depth-${workerDepth} default tools include codemode and tool_search in task subsets`, () => {
    withWorkerEnvironment(workerDepth - 1, undefined, () => {
      const expected = ["read", "write", "edit", "bash", "codemode", "tool_search"];
      if (workerDepth === 1) expected.push("delegate_report", "delegate_tasks");
      const tool = registeredTool();
      assert.equal(
        tool.parameters.properties.tasks.items.properties.tools.description,
        "Optional per-task subset of the tools allowed by both the role and PI_DELEGATE_TOOLS. Investigators and reviewers can only use built-in file inspection tools.",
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
        "Optional per-task subset of the tools allowed by both the role and PI_DELEGATE_TOOLS. Investigators and reviewers can only use built-in file inspection tools.",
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
  });
});

test("nesting is enabled at depth one by default, disabled at depth two or with max depth one", () => {
  const names = ["PI_DELEGATE_COORDINATOR_ENDPOINT", "PI_DELEGATE_WORKER_TOKEN", "PI_DELEGATE_WORKER_DEPTH", "PI_DELEGATE_MAX_DEPTH", "PI_DELEGATE_ADVISOR_TIERS"] as const;
  const previous = names.map((name) => process.env[name]);
  try {
    delete process.env.PI_DELEGATE_ADVISOR_TIERS;
    process.env.PI_DELEGATE_COORDINATOR_ENDPOINT = "inherited-endpoint";
    process.env.PI_DELEGATE_WORKER_TOKEN = "worker-token";
    delete process.env.PI_DELEGATE_MAX_DEPTH;
    const tools: string[] = [];
    const pi = {
      on: () => undefined,
      registerCommand: () => undefined,
      registerMessageRenderer: () => undefined,
      registerTool: (tool: { name: string }) => { tools.push(tool.name); },
    } as any;
    process.env.PI_DELEGATE_WORKER_DEPTH = "1";
    delegateWorkersExtension(pi);
    assert.deepEqual(tools.splice(0), ["delegate_report", "delegate_tasks"]);
    process.env.PI_DELEGATE_WORKER_DEPTH = "2";
    delegateWorkersExtension(pi);
    assert.deepEqual(tools.splice(0), []);
    process.env.PI_DELEGATE_WORKER_DEPTH = "1";
    process.env.PI_DELEGATE_MAX_DEPTH = "1";
    delegateWorkersExtension(pi);
    assert.deepEqual(tools.splice(0), ["delegate_report"]);
  } finally {
    for (const [index, name] of names.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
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
