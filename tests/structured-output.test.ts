import assert from "node:assert/strict";
import test from "node:test";
import { routeTasks, runTask } from "../extensions/index.ts";
import {
  buildRepairPrompt,
  buildStructuredSummaryPrompt,
  decodeOutputSchema,
  findJson,
  judgeOutput,
  MAX_OUTPUT_SCHEMA_CHARS,
} from "../extensions/structured-output.ts";
import { DEFAULT_ISOLATION, DEFAULT_FEATURES } from "../extensions/config.ts";
import { emptyUsage } from "../extensions/rpc-worker.ts";
import { createRpcUiDialogQueue } from "../extensions/ui-dialog-queue.ts";
import { withEnvironment, featuresEnv } from "./tool-schema.test.ts";

const schema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "request-changes"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: { file: { type: "string" }, line: { type: "integer" } },
        required: ["file"],
      },
    },
  },
  required: ["verdict", "findings"],
};

test("a task schema must be a bounded object schema", () => {
  assert.deepEqual(decodeOutputSchema(schema), schema);
  for (const invalid of [undefined, [], "schema", 1, { properties: {} }, { type: "string" }]) {
    assert.throws(() => decodeOutputSchema(invalid), /outputSchema/);
  }
  const chain = (levels: number) => {
    let node: Record<string, unknown> = { type: "string" };
    for (let level = 0; level < levels; level++) node = { type: "object", properties: { next: node } };
    return node;
  };
  assert.doesNotThrow(() => decodeOutputSchema(chain(7)));
  assert.throws(() => decodeOutputSchema(chain(8)), /nest at most 8 levels/);
  const wide = { type: "object", properties: { text: { type: "string", description: "x".repeat(MAX_OUTPUT_SCHEMA_CHARS) } } };
  assert.throws(() => decodeOutputSchema(wide), /at most 16384 characters/);
});

test("JSON extraction accepts plain text, a fenced block, and an embedded object", () => {
  assert.deepEqual(findJson('  {"a":1}  ')?.value, { a: 1 });
  assert.deepEqual(findJson('Here it is:\n```json\n{"a":1}\n```\nDone.')?.value, { a: 1 });
  assert.deepEqual(findJson('The verdict is {"a":{"b":"}\\""},"c":[1,2]} as requested.')?.value, { a: { b: '}"' }, c: [1, 2] });
  assert.equal(findJson("no JSON here"), undefined);
  assert.equal(findJson("{not JSON}"), undefined);
  assert.equal(findJson('{"unterminated": '), undefined);
});

test("validation reports the path and the reason of each error", () => {
  assert.deepEqual(judgeOutput(schema, '{"verdict":"approve","findings":[{"file":"a.ts"}]}'), {
    ok: true,
    value: { verdict: "approve", findings: [{ file: "a.ts" }] },
  });
  assert.deepEqual(judgeOutput(schema, '{"verdict":"maybe","findings":[{"line":1.5}]}'), {
    ok: false,
    errors: ["/verdict: must be equal to one of the allowed values", "/findings/0: must have required properties file", "/findings/0/line: must be integer"],
  });
  assert.deepEqual(judgeOutput(schema, "no JSON"), { ok: false, errors: ["the answer contains no JSON value"] });
});

test("prompts request schema-conformant JSON and a targeted repair", () => {
  const prompt = buildStructuredSummaryPrompt("Review the change", schema);
  assert.match(prompt, /Task: Review the change/);
  assert.match(prompt, /JSON only/);
  assert.ok(prompt.includes(JSON.stringify(schema, null, 2)));
  const repair = buildRepairPrompt(["/verdict: must be equal to one of the allowed values"]);
  assert.match(repair, /- \/verdict: must be equal to one of the allowed values/);
  assert.match(repair, /corrected JSON value only/);
});

const config = {
  version: 1 as const,
  defaultProfile: "balanced" as const,
  profiles: { fast: {}, balanced: {}, deep: {} },
  modelSets: {},
  parentModelRoutes: [],
  features: { ...DEFAULT_FEATURES },
  isolation: { ...DEFAULT_ISOLATION, resetRemove: [] },
};

function runStructured(responses: string[], outputSchema: unknown) {
  const ctx = {
    cwd: process.cwd(),
    ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
  } as any;
  const prompts: string[] = [];
  const task = routeTasks(ctx, [{ task: "Review the change", role: "reviewer", outputSchema }], config)[0]!;
  const running = runTask(ctx, new Map(), task, "w1", {
    uiDialogQueue: createRpcUiDialogQueue(),
    reportInputStatus: () => undefined,
    createWorker: (() => ({
      prompt: async (message: string) => {
        prompts.push(message);
        return { text: prompts.length === 1 ? "investigation" : responses.shift() ?? "" };
      },
      getUsage: emptyUsage,
      abort: () => undefined,
      dispose: () => undefined,
    })) as any,
  });
  return { prompts, running };
}

test("a matching structured answer becomes data without a repair pass", async () => {
  const { prompts, running } = runStructured(['{"verdict":"approve","findings":[]}'], schema);
  const result = await running;
  assert.equal(result.ok, true);
  assert.deepEqual(result.data, { verdict: "approve", findings: [] });
  assert.equal(result.dataError, undefined);
  assert.equal(result.output, '{"verdict":"approve","findings":[]}');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /JSON only/);
});

test("one repair pass follows an invalid structured answer", async () => {
  const { prompts, running } = runStructured(["not JSON", '{"verdict":"request-changes","findings":[{"file":"a.ts"}]}'], schema);
  const result = await running;
  assert.deepEqual(result.data, { verdict: "request-changes", findings: [{ file: "a.ts" }] });
  assert.equal(prompts.length, 3);
  assert.match(prompts[2]!, /no JSON value/);
  assert.match(result.output, /request-changes/);
});

test("a second invalid answer reports the errors and keeps the text", async () => {
  const { prompts, running } = runStructured(['{"verdict":"maybe"}', '{"verdict":"maybe"}'], schema);
  const result = await running;
  assert.equal(result.ok, true);
  assert.equal(result.data, undefined);
  assert.match(result.dataError!, /\/verdict: must be equal/);
  assert.match(result.dataError!, /must have required properties findings/);
  assert.equal(prompts.length, 3);
});

test("outputSchema is rejected when the feature is off or the schema is invalid", () => {
  const ctx = { model: undefined } as any;
  withEnvironment({ PI_DELEGATE_FEATURES: featuresEnv({ structuredOutput: false }) }, () => {
    assert.throws(
      () => routeTasks(ctx, [{ task: "review", role: "reviewer", outputSchema: schema }], config),
      /outputSchema is disabled \(features\.structuredOutput\)/,
    );
  });
  withEnvironment({ PI_DELEGATE_FEATURES: featuresEnv() }, () => {
    assert.throws(
      () => routeTasks(ctx, [{ task: "review", role: "reviewer", outputSchema: { type: "string" } }], config),
      /outputSchema must have "type": "object"/,
    );
    assert.deepEqual(routeTasks(ctx, [{ task: "review", role: "reviewer", outputSchema: schema }], config)[0]!.outputSchema, schema);
  });
});
