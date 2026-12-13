import { randomUUID } from "node:crypto";

export type WorkerEvent = {
  id: string;
  jobId: string;
  kind: "finding" | "blocker" | "question" | "completed" | "failed" | "cancelled" | "timed out" | "skipped";
  message: string;
  required?: boolean;
};

export class WorkerInbox {
  private events: WorkerEvent[] = [];
  private listeners = new Set<() => void>();

  publish(event: Omit<WorkerEvent, "id">): WorkerEvent {
    const published = { ...event, id: randomUUID() };
    this.events.push(published);
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A subscriber must not prevent delivery to other subscribers.
      }
    }
    return published;
  }

  take(jobIds?: ReadonlySet<string>, matches?: (event: WorkerEvent) => boolean): WorkerEvent[] {
    if (!jobIds && !matches) {
      const events = this.events;
      this.events = [];
      return events;
    }
    const taken: WorkerEvent[] = [];
    const remaining: WorkerEvent[] = [];
    for (const event of this.events) {
      ((!jobIds || jobIds.has(event.jobId)) && (!matches || matches(event)) ? taken : remaining).push(event);
    }
    this.events = remaining;
    return taken;
  }

  has(jobIds?: ReadonlySet<string>, matches?: (event: WorkerEvent) => boolean): boolean {
    return this.events.some((event) => (!jobIds || jobIds.has(event.jobId)) && (!matches || matches(event)));
  }

  subscribe(fn: () => void): () => void {
    const listener = () => fn();
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  clear(): void {
    this.events = [];
  }
}
