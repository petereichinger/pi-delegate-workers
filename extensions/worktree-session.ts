import { setTimeout as delay } from "node:timers/promises";
import type { IsolationConfig } from "./config.ts";
import { WorktreePool, type WorktreeLease } from "./worktree.ts";
import { applyChanges } from "./worktree-changes.ts";

export class WorktreeSession {
  private readonly pool: WorktreePool;
  private readonly report: (error: unknown) => void;
  private readonly retained = new Map<string, WorktreeLease>();
  private warming?: Promise<void>;
  private operations = Promise.resolve();
  private wake = new AbortController();

  constructor(cwd: string, config: IsolationConfig, notify: (message: string) => void) {
    this.report = (error) => notify(`delegate-workers: ${error instanceof Error ? error.message : String(error)}`);
    this.pool = new WorktreePool(cwd, config, this.report);
  }

  start(signal: AbortSignal) {
    this.warming = this.pool.start(signal).catch((error) => {
      if (!signal.aborted) this.report(error);
    });
  }

  async acquire(signal: AbortSignal, preparing: () => void, waiting: () => void, nested: boolean) {
    for (;;) {
      signal.throwIfAborted();
      const wake = this.wake.signal;
      const lease = await this.pool.acquire(signal, preparing);
      if (lease) return lease;
      if (nested && this.retained.size) {
        throw new Error("No free worktree. Apply or release completed nested jobs before submitting more.");
      }
      waiting();
      // Local release wakes waiters immediately. Poll for releases by other processes.
      await delay(500, undefined, { signal: AbortSignal.any([signal, wake]) }).catch(() => signal.throwIfAborted());
    }
  }

  retain(id: string, lease: WorktreeLease) {
    this.retained.set(id, lease);
  }

  has(id: string) {
    return this.retained.has(id);
  }

  async discard(lease: WorktreeLease) {
    await lease.release().catch(this.report);
    this.wake.abort();
    this.wake = new AbortController();
    await this.pool.cleanup().catch(this.report);
  }

  // Apply, cancellation, eviction, and shutdown must not reset a tree while it is being read.
  private serialize(action: () => Promise<void>) {
    const next = this.operations.then(action);
    this.operations = next.catch(() => {});
    return next;
  }

  apply(id: string, cwd: string, files: string[] | undefined, release: boolean) {
    return this.serialize(async () => {
      const lease = this.retained.get(id);
      if (!lease) throw new Error(`Job ${id} has no retained worktree.`);
      await applyChanges(lease.path, cwd, files);
      if (release) await this.drop(id);
    });
  }

  private async drop(id: string) {
    const lease = this.retained.get(id);
    if (!lease) return;
    this.retained.delete(id);
    await this.discard(lease);
  }

  release(id: string) {
    return this.serialize(() => this.drop(id));
  }

  async close() {
    await this.warming;
    await this.serialize(async () => {
      await Promise.all([...this.retained.keys()].map((id) => this.drop(id)));
      await this.pool.cleanup().catch(this.report);
    });
  }
}
