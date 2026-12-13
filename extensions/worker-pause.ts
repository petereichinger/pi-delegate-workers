import { addAbortListener } from "node:events";
import { pauseWorkerSlot, resumeWorkerSlot } from "./coordinator.ts";
import type { RpcWorker } from "./rpc-worker.ts";

export type PauseStatus = "pausing" | "paused" | "resuming";

type PauseCycle = {
  status: PauseStatus;
  done: Promise<void>;
  resume: () => void;
};

type WorkerPause = ReturnType<typeof createWorkerPause>;

export function createReviewPause(children: { pause?: WorkerPause; status: string }[]): WorkerPause {
  const running = () => children.flatMap((child) => child.pause && !["done", "cancelled", "error"].includes(child.status) ? [child.pause] : []);
  return {
    get status() {
      const statuses = running().map((pause) => pause.status);
      if (statuses.includes("pausing")) return "pausing";
      if (statuses.includes("resuming")) return "resuming";
      return statuses.includes("paused") ? "paused" : undefined;
    },
    get pending() {
      const waits = running().flatMap((pause) => pause.pending ? [pause.pending] : []);
      return waits.length ? Promise.allSettled(waits).then(() => undefined) : undefined;
    },
    pause() {
      const active = running();
      if (!active.length) throw new Error("No running reviews to pause.");
      for (const pause of active) pause.pause();
      return this.status!;
    },
    resume() {
      if (this.status === "pausing") throw new Error("Job must be paused before it can resume.");
      for (const pause of running()) if (pause.status) pause.resume();
      return this.status === "resuming" ? "resuming" : undefined;
    },
  };
}

export function createWorkerPause(
  worker: RpcWorker,
  endpoint: string,
  token: string,
  jobSignal: AbortSignal,
  onChange: () => void,
) {
  const signal = AbortSignal.any([jobSignal, worker.closed]);
  let cycle: PauseCycle | undefined;
  let resumed = false;
  return {
    get status() { return cycle?.status; },
    get pending() { return cycle?.done; },
    pause(): PauseStatus {
      if (cycle) return cycle.status;
      signal.throwIfAborted();
      let resume!: () => void;
      const requested = new Promise<void>((resolve) => { resume = resolve; });
      const done = (async () => {
        let abortListener: Disposable | undefined;
        try {
          const aborted = new Promise<never>((_, reject) => {
            abortListener = addAbortListener(signal, () => reject(signal.reason));
          });
          // Race the whole cycle so a terminal cancellation can dispose the RPC worker immediately.
          await Promise.race([aborted, (async () => {
            await worker.interrupt();
            signal.throwIfAborted();
            await pauseWorkerSlot(endpoint, token, signal);
            signal.throwIfAborted();
            cycle!.status = "paused";
            onChange();
            await requested;
            signal.throwIfAborted();
            await resumeWorkerSlot(endpoint, token, signal);
            signal.throwIfAborted();
          })()]);
          cycle = undefined;
          resumed = true;
          onChange();
        } finally {
          abortListener?.[Symbol.dispose]();
          resume();
        }
      })();
      cycle = { status: "pausing", done, resume };
      void done.catch(() => undefined);
      onChange();
      return "pausing";
    },
    resume(): "resuming" | undefined {
      if (!cycle && resumed) return;
      if (!cycle || cycle.status === "pausing") throw new Error("Job must be paused before it can resume.");
      if (cycle.status === "paused") {
        signal.throwIfAborted();
        cycle.status = "resuming";
        cycle.resume();
        onChange();
      }
      return "resuming";
    },
  };
}
