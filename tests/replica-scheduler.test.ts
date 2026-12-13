import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkerCoordinator } from "../extensions/coordinator.ts";
import { formatWorkerWidgetLines, workerViews } from "../extensions/worker-display.ts";
import { activeJobStatus, scheduleTask } from "../extensions/index.ts";
import { emptyUsage, RpcPromptInterruptedError } from "../extensions/rpc-worker.ts";
import { createRpcUiDialogQueue } from "../extensions/ui-dialog-queue.ts";

async function until(condition: () => boolean) {
  const signal = AbortSignal.timeout(3000);
  while (!condition()) await delay(5, undefined, { signal });
}

async function replicaHarness(maxActive = 2, maxLive = 4) {
  const coordinator = await createWorkerCoordinator({ maxActive, maxLive, maxDepth: 1 });
  type Schedule = Parameters<typeof scheduleTask>;
  const workers: Schedule[1] = new Map();
  const queued: Schedule[2] = new Map();
  const pi = { getThinkingLevel: () => "off" } as Schedule[6]["pi"];
  const ctx = { cwd: process.cwd(), ui: { theme: { fg: (_: string, value: string) => value }, setWidget: () => undefined } } as any;
  const calls: string[] = [];
  ctx.modelRegistry = {
    find: (provider: string, id: string) => ({ provider, id }),
    streamSimple: (model: { id: string }) => {
      calls.push(model.id);
      return { result: async () => ({
        stopReason: "stop", usage: { ...emptyUsage(), totalTokens: 3 },
        content: [{ type: "text", text: JSON.stringify({ verdict: "request-changes", rationale: "Missing test." }) }],
      }) };
    },
  };
  const controls: Array<{ id: string; verdict: string; release: () => void; disposed: boolean; prompts: string[] }> = [];
  const createWorker = ((settings: { uiPrefix: string }) => {
    const closed = new AbortController();
    const control = { id: settings.uiPrefix, verdict: "approve", release: () => {}, disposed: false, prompts: [] as string[] };
    controls.push(control);
    let rejectCurrent: ((error: Error) => void) | undefined;
    let released = false;
    control.release = () => { released = true; resolveCurrent?.({ text: "evidence" }); };
    let resolveCurrent: ((value: { text: string }) => void) | undefined;
    return {
      closed: closed.signal,
      prompt: (message: string, options?: { signal?: AbortSignal }) => {
        control.prompts.push(message);
        if (control.prompts.length > 1 && released) return Promise.resolve({ text: JSON.stringify({ verdict: control.verdict, findings: ["no issues"], data: { count: 7 } }) });
        if (released) return Promise.resolve({ text: "evidence" });
        return new Promise<{ text: string }>((resolve, reject) => {
          resolveCurrent = resolve;
          rejectCurrent = reject;
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
      interrupt: async () => { rejectCurrent?.(new RpcPromptInterruptedError({ text: "partial" })); return { text: "partial", truncated: false }; },
      getUsage: () => ({ ...emptyUsage(), input: 1, totalTokens: 1 }),
      abort: () => undefined,
      dispose: () => { control.disposed = true; closed.abort(); },
    };
  }) as any;
  const launch = (extra: Record<string, unknown> = {}, signal?: AbortSignal) => scheduleTask(
    ctx, workers, queued, coordinator,
    { task: "Review this change", profile: "balanced", role: "reviewer", modelSetSource: "none", replicas: true, ...extra },
    "w1", { pi, background: true, createWorker, signal, uiDialogQueue: createRpcUiDialogQueue(), reportInputStatus: () => undefined },
  );
  return { calls, coordinator, workers, queued, controls, launch };
}

test("replicas share a parent, run independently, and aggregate matching results", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness();
  t.after(() => h.coordinator.close());
  const done = h.launch();
  await until(() => h.controls.length === 2);
  assert.deepEqual(h.controls.map((control) => control.id).sort(), ["w1.1", "w1.2"]);
  const group = h.workers.get("w1")!;
  assert.deepEqual(activeJobStatus(group).children?.map((child) => child.id), ["w1.1", "w1.2"]);
  const lines = formatWorkerWidgetLines(workerViews([group]), (_, line) => line).join("\n");
  assert.match(lines, /w01\.01[\s\S]*w01\.02/);
  h.controls.forEach((control) => control.release());
  const result = await done;
  assert.equal(result.outcome, "agreed");
  assert.equal(result.verdict, "approve");
  assert.equal(result.reviews?.length, 2);
  assert.equal(result.usage.totalTokens, 2);
  assert.ok(h.controls.every((control) => control.disposed));
  assert.equal(h.workers.size + h.queued.size, 0);
});

test("replica reviews retain caller structured data alongside the internal verdict", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness();
  t.after(() => h.coordinator.close());
  const done = h.launch({ outputSchema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] } });
  await until(() => h.controls.length === 2);
  h.controls.forEach((control) => control.release());
  const result = await done;
  assert.equal(result.outcome, "agreed");
  assert.deepEqual(result.reviews?.map((review) => review.data), [{ count: 7 }, { count: 7 }]);
});

test("a disagreement uses one advisor call and charges its usage once", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness(1, 2);
  t.after(() => h.coordinator.close());
  const done = h.launch({
    model: "test/first", alternate: { modelSet: "other", model: "test/second" },
    arbitrationTiers: [{ id: "expert", model: "test/expert" }],
  });
  await until(() => h.controls.length === 1);
  h.controls[0]!.release();
  await until(() => h.controls.length === 2);
  h.controls[1]!.verdict = "request-changes";
  h.controls[1]!.release();
  const result = await done;
  assert.equal(result.outcome, "arbitrated", result.output);
  assert.deepEqual(result.reviews?.map((review) => review.model), ["test/first", "test/second"]);
  assert.deepEqual(h.calls, ["expert"]);
  assert.equal(result.usage.totalTokens, 5);
  assert.equal(result.verdict, "request-changes");
});

test("insufficient live capacity rejects a review group without starting a worker", async (t) => {
  const h = await replicaHarness(1, 1);
  t.after(() => h.coordinator.close());
  assert.match((await h.launch()).output, /two live worker slots/);
  assert.equal(h.controls.length, 0);
});

test("replicas honor the coordinator active slot limit", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness(1);
  t.after(() => h.coordinator.close());
  const done = h.launch();
  await until(() => h.controls.length === 1);
  await delay(30);
  assert.equal(h.controls.length, 1);
  h.controls[0]!.release();
  await until(() => h.controls.length === 2);
  h.controls[1]!.release();
  assert.equal((await done).outcome, "agreed");
});

test("cancelling the parent cancels both reviews and releases their workers", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness();
  t.after(() => h.coordinator.close());
  const controller = new AbortController();
  const done = h.launch({}, controller.signal);
  await until(() => h.controls.length === 2);
  controller.abort();
  const result = await done;
  assert.equal(result.cancelled, true);
  assert.equal(result.ok, false);
  assert.ok(h.controls.every((control) => control.disposed));
  assert.equal(h.workers.size + h.queued.size, 0);
});

test("pausing and resuming a replica parent preserves both reviews", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness();
  t.after(() => h.coordinator.close());
  const done = h.launch();
  await until(() => h.controls.length === 2);
  const pause = h.workers.get("w1")?.pause;
  assert.ok(pause);
  pause.pause();
  await until(() => pause.status === "paused");
  assert.ok(h.controls.every((control) => !control.disposed));
  pause.resume();
  await until(() => !pause.status);
  h.controls.forEach((control) => control.release());
  const result = await done;
  assert.equal(result.outcome, "agreed");
  assert.equal(h.controls.length, 2);
  assert.ok(h.controls.every((control) => control.disposed));
});

test("a paused replica keeps its sibling queued with one active slot", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness(1);
  t.after(() => h.coordinator.close());
  const done = h.launch();
  await until(() => h.controls.length === 1);
  const pause = h.workers.get("w1")?.pause;
  assert.ok(pause);
  pause.pause();
  await until(() => pause.status === "paused");
  await delay(30);
  assert.equal(h.controls.length, 1);
  pause.resume();
  await until(() => !pause.status);
  h.controls[0]!.release();
  await until(() => h.controls.length === 2);
  h.controls[1]!.release();
  assert.equal((await done).outcome, "agreed");
});

test("one deadline stops both reviews", { timeout: 5000 }, async (t) => {
  const h = await replicaHarness();
  t.after(() => h.coordinator.close());
  const result = await h.launch({ timeoutMs: 100 });
  assert.equal(result.timedOut, true);
  assert.equal(result.ok, false);
  assert.ok(h.controls.length > 0);
  assert.ok(h.controls.every((control) => control.disposed));
});
