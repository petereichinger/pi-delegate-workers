import { activeJobStatus, scheduleTask } from "../extensions/index.ts";
import type { WorkerCoordinator } from "../extensions/coordinator.ts";
import { emptyUsage } from "../extensions/rpc-worker.ts";
import type { ArtifactInput } from "../extensions/artifacts.ts";
import { createRpcUiDialogQueue } from "../extensions/ui-dialog-queue.ts";

type Task = { task: string; profile: "balanced"; role: "builder"; modelSetSource: "none"; name?: string; after?: string[]; onFailure?: "skip" | "run" };
export const task = (extra: Record<string, unknown> = {}): Task => ({
  task: "job", profile: "balanced", role: "builder", modelSetSource: "none", ...extra,
});

type JobState = Parameters<typeof activeJobStatus>[0];

export function harness() {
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
  const launch = (id: string, extra: Record<string, unknown>, options: { fail?: boolean; gated?: boolean; sharedContext?: string; inputs?: ArtifactInput[]; afterIds?: string[]; dependencies?: string[]; signal?: AbortSignal } = {}) => {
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
