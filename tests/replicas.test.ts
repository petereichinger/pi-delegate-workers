import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createArbitrator, decideReviews, reviewSchema, type ReviewResult } from "../extensions/replicas.ts";
import { emptyUsage } from "../extensions/rpc-worker.ts";
import { validateOutput } from "../extensions/structured-output.ts";

const usage = { ...emptyUsage(), input: 1, totalTokens: 1 };
const review = (id: string, verdict: string): ReviewResult => ({
  id, model: `test/${id}`, ok: true, output: JSON.stringify({ verdict, findings: [`finding ${id}`] }), usage,
  data: { verdict, findings: [`finding ${id}`] },
});

test("review envelope keeps caller data distinct from internal verdict", () => {
  const schema = reviewSchema({ type: "object", properties: { count: { type: "integer" } }, required: ["count"] });
  assert.equal(validateOutput(schema, { verdict: "approve", findings: [], data: { count: 1 } }).ok, true);
  assert.equal(validateOutput(schema, { verdict: "approve", findings: [], data: { count: "x" } }).ok, false);
  assert.equal(validateOutput(schema, { verdict: "wrong", findings: [], data: { count: 1 } }).ok, false);
});

test("matching reviews require no arbitration and retain both findings", async () => {
  const result = await decideReviews("task", [review("1", "approve"), review("2", "approve")], undefined, async () => { throw new Error("must not run"); });
  assert.equal(result.outcome, "agreed");
  assert.equal(result.verdict, "approve");
  assert.equal(result.usage.input, 2);
  assert.match(result.output, /finding 1/);
  assert.match(result.output, /finding 2/);
});

test("invalid caller data does not invalidate independently parsed internal verdict", async () => {
  const schema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"] };
  const a = { ...review("1", "approve"), data: undefined, dataError: "invalid caller data", output: JSON.stringify({ verdict: "approve", findings: ["finding"], data: { n: "bad" } }) };
  const result = await decideReviews("task", [a, review("2", "approve")], schema);
  assert.equal(result.outcome, "agreed");
  assert.match(result.reviews[0]!.dataError!, /n/);
  assert.match(result.output, /Validation error/);
});

test("failed and malformed reviews remain unresolved without arbitration", async () => {
  for (const bad of [{ ...review("2", "approve"), ok: false }, { ...review("2", "invalid") }, { ...review("2", "approve"), data: undefined, output: "not json" }]) {
    const result = await decideReviews("task", [review("1", "approve"), bad], undefined, async () => { throw new Error("must not run"); });
    assert.equal(result.outcome, "unresolved");
    assert.equal(result.verdict, "inconclusive");
    assert.match(result.output, /Both reviews must succeed/);
  }
});

test("only disagreements invoke arbitration, include usage, and preserve failures", async () => {
  const reviews = [review("1", "approve"), review("2", "request-changes")];
  const unavailable = await decideReviews("task", reviews, undefined);
  assert.equal(unavailable.outcome, "unresolved");
  assert.match(unavailable.output, /unavailable/);
  const result = await decideReviews("task", reviews, undefined, async (task, inputs) => {
    assert.equal(task, "task");
    assert.equal(inputs.length, 2);
    return { model: "test/advisor", verdict: "request-changes", rationale: "Evidence warrants changes", usage };
  });
  assert.equal(result.outcome, "arbitrated");
  assert.equal(result.verdict, "request-changes");
  assert.equal(result.usage.input, 3);
  assert.match(result.output, /Evidence warrants changes/);
  const failed = await decideReviews("task", reviews, undefined, async () => ({ model: "test/advisor", error: "invalid", usage }));
  assert.equal(failed.outcome, "unresolved");
  assert.equal(failed.usage.input, 3);
  assert.match(failed.output, /invalid/);
});

test("arbitrator prefers a distinct higher tier and validates its response", async () => {
  const calls: { model: string; prompt: string }[] = [];
  let response = '{"verdict":"request-changes","rationale":"The evidence supports changes.","model":"fake","usage":{"input":999}}';
  const abort = new AbortController();
  let abortOnReply = false;
  const models = ["first", "second", "third"].map((id) => ({ provider: "test", id, reasoning: false }) as Model<Api>);
  const ctx = {
    modelRegistry: {
      find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
      streamSimple: (model: Model<Api>, context: { messages: { content: string }[] }) => {
        calls.push({ model: model.id, prompt: context.messages[0]!.content });
        return { result: async () => {
          if (abortOnReply) abort.abort();
          return { stopReason: "stop", content: [{ type: "text", text: response }], usage };
        } };
      },
    },
  } as unknown as ExtensionContext;
  const run = createArbitrator({ getThinkingLevel: () => "off" } as unknown as ExtensionAPI, ctx, [
    { id: "same", model: "test/first" }, { id: "distinct", model: "test/third" },
  ], ["test/first", "test/second"], abort.signal);
  const schema = { type: "object", properties: { evidence: { type: "string" } }, required: ["evidence"] };
  const withData = (id: string, verdict: string): ReviewResult => ({ ...review(id, verdict), data: { verdict, findings: [`finding ${id}`], data: { evidence: `proof ${id}` } } });
  const result = await decideReviews("task", [withData("1", "approve"), withData("2", "request-changes")], schema, run);
  assert.equal(calls[0]!.model, "third");
  assert.match(calls[0]!.prompt, /finding 1/);
  assert.match(calls[0]!.prompt, /proof 1/);
  assert.equal(result.outcome, "arbitrated");
  assert.equal(result.arbitration!.model, "test/third");
  assert.equal(result.usage.input, 3);
  response = '{"verdict":"approve","rationale":""}';
  const invalid = await decideReviews("task", [review("1", "approve"), review("2", "request-changes")], undefined, run);
  assert.equal(invalid.outcome, "unresolved");
  assert.match(invalid.output, /Invalid arbitration/);
  assert.equal(invalid.usage.input, 3);
  abortOnReply = true;
  const cancelled = await decideReviews("task", [review("1", "approve"), review("2", "request-changes")], undefined, run);
  assert.equal(cancelled.outcome, "unresolved");
  assert.equal(cancelled.usage.input, 3);
  assert.match(cancelled.output, /cancelled/);
});
