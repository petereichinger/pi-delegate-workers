import assert from "node:assert/strict";
import test from "node:test";
import { activeJobStatus, scheduleTask } from "../extensions/index.ts";
import type { WorkerCoordinator } from "../extensions/coordinator.ts";
import { emptyUsage } from "../extensions/rpc-worker.ts";
import {
  checkTaskDependencies,
  checkTaskNames,
  describeDependencyFailure,
  resolveTaskDependencies,
} from "../extensions/task-dependencies.ts";
import { createRpcUiDialogQueue } from "../extensions/ui-dialog-queue.ts";

type Task = { task: string; profile: "balanced"; role: "builder"; modelSetSource: "none"; name?: string; after?: string[]; onFailure?: "skip" | "run" };
const task = (extra: Record<string, unknown> = {}): Task => ({
  task: "job", profile: "balanced", role: "builder", modelSetSource: "none", ...extra,
});

test("task names and dependency fields are validated before routing", () => {
  assert.doesNotThrow(() => checkTaskNames([{ name: "fix" }, { name: "review-2" }, {}]));
  assert.throws(() => checkTaskNames([{ name: "fix" }, { name: "fix" }]), /Duplicate task name/);
  for (const name of ["Fix", "2fix", "a_b", "", "x".repeat(33), 3]) {
    assert.throws(() => checkTaskNames([{ name }]), /must match/);
  }
  assert.throws(() => checkTaskNames([{ name: "w2" }]), /must not look like a job ID/);
  assert.doesNotThrow(() => checkTaskDependencies([{ after: ["fix", "w2"] }, { onFailure: "run" }, {}]));
  for (const after of [[], "w2", [""], [3], Array(17).fill("w1")]) {
    assert.throws(() => checkTaskDependencies([{ after }]), /after must/);
  }
  assert.throws(() => checkTaskDependencies([{ onFailure: "ignore" }]), /onFailure must be/);
});

test("references resolve to task names of the same call and to job IDs of the session", () => {
  const ids = ["w1", "w2", "w3"];
  const resolved = resolveTaskDependencies(
    [task({ name: "find", after: ["w9"] }), task({ name: "fix", after: ["find", "w9", "find"] }), task()],
    ids,
    (id) => id === "w9",
  );
  assert.deepEqual(resolved, [["w9"], ["w1", "w9"], undefined]);
  assert.throws(
    () => resolveTaskDependencies([task({ name: "fix" }), task({ after: ["missing"] })], ids, () => false),
    /tasks\[1\]\.after references an unknown job or task name: missing/,
  );
  assert.throws(() => resolveTaskDependencies([task({ name: "self", after: ["self"] })], ["w1"], () => false), /cycle: self -> self/);
  assert.throws(() => resolveTaskDependencies([task({ after: ["w1"] })], ["w1"], () => false), /unknown job or task name/);
  assert.throws(
    () => resolveTaskDependencies(
      [task({ name: "a", after: ["c"] }), task({ name: "b", after: ["a"] }), task({ name: "c", after: ["b"] })],
      ids,
      () => false,
    ),
    /cycle: a -> c -> b -> a/,
  );
  assert.doesNotThrow(() => resolveTaskDependencies([task({ name: "first", after: ["later"] }), task({ name: "later" })], ids, () => false));
});

test("a dependency failure is described by the first line of its output", () => {
  assert.equal(
    describeDependencyFailure({ id: "w2", output: "Synthesis failed: provider limit\nmore" }),
    "Job w2 ended with: Synthesis failed: provider limit",
  );
  assert.equal(describeDependencyFailure({ id: "w2", output: "  " }), "Job w2 ended with: no output");
});

type JobState = Parameters<typeof activeJobStatus>[0];

function harness() {
  const ctx = {
    cwd: process.cwd(),
    ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
  } as any;
  const workers = new Map<string, JobState>();
  const queued = new Map<string, JobState>();
  const acquisitions: string[] = [];
  const prompts: string[] = [];
  let running = 0;
  const coordinator = {
    endpoint: "test",
    acquire: async (signal: AbortSignal) => {
      acquisitions.push("acquire");
      running++;
      return { signal, token: "token", release: () => { running--; } };
    },
    close: async () => undefined,
  } as unknown as WorkerCoordinator;
  const results = new Map<string, Promise<any>>();
  let releaseFirst: () => void = () => undefined;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const createWorker = (fail: boolean, gated: boolean) => (() => ({
    prompt: async (message: string) => {
      prompts.push(`${fail ? "!" : ""}${message}`);
      if (gated) await firstGate;
      if (fail) throw new Error("worker crashed");
      return { text: "answer" };
    },
    getUsage: emptyUsage,
    abort: () => undefined,
    dispose: () => undefined,
  })) as any;
  const launch = (id: string, extra: Record<string, unknown>, options: { fail?: boolean; gated?: boolean; dependencies?: string[]; signal?: AbortSignal } = {}) => {
    const { fail = false, gated = false, ...rest } = options;
    const done = scheduleTask(ctx, workers, queued, coordinator, task(extra), id, {
      uiDialogQueue: createRpcUiDialogQueue(),
      reportInputStatus: () => undefined,
      createWorker: createWorker(fail, gated),
      jobResult: (jobId: string) => results.get(jobId),
      ...rest,
    });
    results.set(id, done);
    return done;
  };
  return { workers, queued, acquisitions, prompts, running: () => running, launch, release: () => releaseFirst() };
}

test("a job with dependencies waits without a slot and runs after they succeed", async () => {
  const h = harness();
  const first = h.launch("w1", {}, { gated: true });
  const second = h.launch("w2", { name: "second", after: ["w1"] }, { dependencies: ["w1"] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  h.release();
  assert.equal(h.queued.get("w2")?.status, "waiting");
  assert.equal(activeJobStatus(h.queued.get("w2")!).status, "waiting");
  assert.equal(activeJobStatus(h.queued.get("w2")!).progress, "Waiting for w1");
  assert.deepEqual(h.acquisitions, ["acquire"]);
  const [firstResult, result] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true);
  assert.equal(result.ok, true);
  assert.equal(result.name, "second");
  assert.deepEqual(h.acquisitions, ["acquire", "acquire"]);
  assert.equal(h.prompts.length, 4);
  assert.doesNotMatch(h.prompts[2]!, /did not succeed/);
  assert.equal(h.workers.size + h.queued.size, 0);
  assert.equal(h.running(), 0);
});

test("a failed dependency skips the dependent job by default and is noted with onFailure run", async () => {
  const skip = harness();
  const first = skip.launch("w1", {}, { fail: true });
  const skipped = skip.launch("w2", { name: "second", after: ["w1"] }, { dependencies: ["w1"] });
  assert.equal((await first).ok, false);
  const result = await skipped;
  assert.equal(result.ok, false);
  assert.equal(result.skipped, true);
  assert.equal(result.cancelled, false);
  assert.match(result.output, /Job w2 was skipped because a job it waited for did not succeed:\n- Job w1 ended with: .*worker crashed/);
  assert.equal(skip.prompts.length, 1);

  const run = harness();
  const failed = run.launch("w1", {}, { fail: true });
  const ran = run.launch("w2", { after: ["w1"], onFailure: "run" }, { dependencies: ["w1"] });
  await failed;
  const ranResult = await ran;
  assert.equal(ranResult.skipped, undefined);
  assert.match(ranResult.output, /answer/);
  assert.equal(run.prompts.length, 3);
  assert.match(run.prompts[1]!, /A job that this task waited for did not succeed:\nJob w1 ended with: .*worker crashed/);
});

test("a missing dependency result counts as a failure", async () => {
  const h = harness();
  const result = await h.launch("w2", { after: ["w1"] }, { dependencies: ["w1"] });
  assert.equal(result.skipped, true);
  assert.match(result.output, /result is no longer available/);
});

test("cancelling a waiting job ends it without a launch", async () => {
  const h = harness();
  const controller = new AbortController();
  const first = h.launch("w1", {}, { gated: true });
  const waiting = h.launch("w2", { after: ["w1"] }, { dependencies: ["w1"], signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  const result = await waiting;
  assert.equal(result.cancelled, true);
  assert.equal(result.skipped, undefined);
  assert.match(result.output, /cancelled before launch/);
  assert.deepEqual(h.acquisitions, ["acquire"]);
  h.release();
  await first;
});
