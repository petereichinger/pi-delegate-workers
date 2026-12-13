import { setTimeout as delay } from "node:timers/promises";
import type { IsolationConfig } from "./config.ts";
import { WorktreePool, type WorktreeLease } from "./worktree.ts";
import { applyChanges } from "./worktree-changes.ts";

type Access = "read" | "write";
type Reservation = { owner: string; access: Access; granted: boolean; ready?: () => void };

export class WorktreeSession {
  private readonly reservations = new Map<string, Reservation>();
  private readonly managing = new Set<string>();

  reserved(owner: string) {
    return [...this.reservations.values()].some((entry) => entry.owner === owner);
  }

  reserve(jobs: { id: string; owner: string; access: Access }[]) {
    for (const { owner } of jobs) {
      if (this.managing.has(owner)) throw new Error(`Worktree of ${owner} is being applied or released.`);
    }
    for (const { id, owner, access } of jobs) this.reservations.set(id, { owner, access, granted: false });
  }

  private drain(owner: string) {
    const queue = [...this.reservations.values()].filter((entry) => entry.owner === owner);
    if (queue.some((entry) => entry.granted && entry.access === "write")) return;
    let reading = queue.some((entry) => entry.granted);
    for (const entry of queue) {
      if (!entry.ready || entry.granted) continue;
      if (reading && entry.access === "write") return;
      entry.granted = true;
      entry.ready();
      if (entry.access === "write") return;
      reading = true;
    }
  }

  async borrow(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const entry = this.reservations.get(id)!;
    const lease = this.retained.get(entry.owner);
    if (!lease) throw new Error(`Job ${entry.owner} has no retained worktree.`);
    // Order by readiness, not submission: forward references may need a later job first.
    this.reservations.delete(id);
    this.reservations.set(id, entry);
    let abort: () => void;
    try {
      await new Promise<void>((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        entry.ready = resolve;
        this.drain(entry.owner);
      });
      signal.throwIfAborted();
      return lease.path;
    } finally {
      signal.removeEventListener("abort", abort!);
    }
  }

  unreserve(id: string) {
    const entry = this.reservations.get(id);
    if (!entry) return;
    this.reservations.delete(id);
    this.drain(entry.owner);
  }

  private async manage(id: string, action: () => Promise<void>) {
    if (this.reserved(id) || this.managing.has(id)) throw new Error(`Worktree of ${id} is in use. Wait for follow-up jobs or cancel them first.`);
    this.managing.add(id);
    try {
      await this.serialize(action);
    } finally {
      this.managing.delete(id);
    }
  }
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
    return this.manage(id, async () => {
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

  evict(id: string) {
    if (this.has(id)) void this.serialize(() => this.drop(id)).catch(this.report);
  }

  release(id: string) {
    return this.manage(id, () => this.drop(id));
  }

  async close() {
    await this.warming;
    await this.serialize(async () => {
      await Promise.all([...this.retained.keys()].map((id) => this.drop(id)));
      await this.pool.cleanup().catch(this.report);
    });
  }
}
