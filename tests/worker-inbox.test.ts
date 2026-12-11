import assert from "node:assert/strict";
import test from "node:test";
import { WorkerInbox } from "../extensions/worker-inbox.ts";

test("publishes unique events and drains in order", () => {
  const inbox = new WorkerInbox();
  const first = inbox.publish({ jobId: "a", kind: "question", message: "What?", required: true });
  const second = inbox.publish({ jobId: "a", kind: "completed", message: "Done" });
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first, { id: first.id, jobId: "a", kind: "question", message: "What?", required: true });
  assert.equal(inbox.has(), true);
  assert.deepEqual(inbox.take(), [first, second]);
  assert.equal(inbox.has(), false);
  assert.deepEqual(inbox.take(), []);
});

test("filters by job without changing the order of remaining events", () => {
  const inbox = new WorkerInbox();
  const a = inbox.publish({ jobId: "a", kind: "finding", message: "A" });
  const b = inbox.publish({ jobId: "b", kind: "blocker", message: "B" });
  const c = inbox.publish({ jobId: "a", kind: "failed", message: "C" });
  assert.equal(inbox.has(new Set()), false);
  assert.deepEqual(inbox.take(new Set()), []);
  assert.equal(inbox.has(new Set(["b"])), true);
  assert.deepEqual(inbox.take(new Set(["a"])), [a, c]);
  assert.equal(inbox.has(new Set(["a"])), false);
  assert.deepEqual(inbox.take(), [b]);
});

test("notifies independent subscribers on publish and allows unsubscribe", () => {
  const inbox = new WorkerInbox();
  let calls = 0;
  const listener = () => { calls++; };
  const unsubscribe = inbox.subscribe(listener);
  inbox.subscribe(listener);
  inbox.subscribe(() => { throw new Error("subscriber failure"); });
  inbox.subscribe(() => { calls++; });
  inbox.publish({ jobId: "a", kind: "cancelled", message: "Cancelled" });
  assert.equal(calls, 3);
  unsubscribe();
  unsubscribe();
  inbox.publish({ jobId: "a", kind: "timed out", message: "Timeout" });
  assert.equal(calls, 5);
  inbox.clear();
  assert.equal(inbox.has(), false);
  assert.deepEqual(inbox.take(), []);
  assert.equal(calls, 5);
});

test("does not evict actionable events under load", () => {
  const inbox = new WorkerInbox();
  const question = inbox.publish({ jobId: "a", kind: "question", message: "Answer?", required: true });
  const terminal = inbox.publish({ jobId: "b", kind: "completed", message: "Done" });
  for (let i = 0; i < 5000; i++) {
    inbox.publish({ jobId: "c", kind: "finding", message: String(i) });
  }
  assert.deepEqual(inbox.take(new Set(["a", "b"])), [question, terminal]);
  assert.equal(inbox.take().length, 5000);
});
