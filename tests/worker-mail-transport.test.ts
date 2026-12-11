import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import test from "node:test";
import { createWorkerCoordinator, resumeWorkerSlot, sendWorkerMail, yieldWorkerSlot, type WorkerMail } from "../extensions/coordinator.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function rawRequest(endpoint: string, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    socket.setEncoding("utf8");
    let response = "";
    socket.on("connect", () => socket.write(command));
    socket.on("data", (text: string) => { response += text; });
    socket.on("error", reject);
    socket.on("close", () => resolve(response));
  });
}

const finding: WorkerMail = { kind: "finding", message: "Check the logs" };
const question: WorkerMail = { kind: "question", message: "Continue?", required: true };

test("mail authenticates only live depth-one lease tokens", { timeout: 5000 }, async () => {
  const received: string[] = [];
  const coordinator = await createWorkerCoordinator({ maxActive: 2, maxLive: 3 }, (token) => { received.push(token); });
  try {
    const root = await coordinator.acquire();
    const nested = await coordinator.acquire(undefined, 2, root.token);
    const { endpoint } = coordinator;
    await assert.rejects(sendWorkerMail(endpoint, randomUUID(), finding), /invalid request/);
    await assert.rejects(sendWorkerMail(endpoint, nested.token, finding), /invalid request/);
    assert.equal(await sendWorkerMail(endpoint, root.token, finding), undefined);

    const replaced = coordinator.acquire();
    root.release();
    (await replaced).release();
    await assert.rejects(sendWorkerMail(endpoint, root.token, finding), /invalid request/);
    assert.deepEqual(received, [root.token]);
  } finally {
    await coordinator.close();
  }
});

test("mail is rejected if the coordinator has no handler", { timeout: 5000 }, async () => {
  const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2 });
  try {
    const root = await coordinator.acquire();
    await assert.rejects(sendWorkerMail(coordinator.endpoint, root.token, finding), /invalid request/);
  } finally {
    await coordinator.close();
  }
});

test("findings, blockers and optional questions acknowledge without waiting for a handler", { timeout: 5000 }, async () => {
  const received: WorkerMail[] = [];
  const pending = deferred<string>();
  const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2 }, (_token, mail) => {
    received.push(mail);
    return pending.promise;
  });
  try {
    const root = await coordinator.acquire();
    const messages: WorkerMail[] = [finding, { kind: "blocker", message: "Missing input", required: true },
      { kind: "question", message: "Optional?" }, { ...question, required: false }];
    for (const mail of messages) assert.equal(await sendWorkerMail(coordinator.endpoint, root.token, mail), undefined);
    assert.deepEqual(received, messages);
  } finally {
    pending.resolve("Unused reply");
    await coordinator.close();
  }
});

test("required questions wait for a reply without changing scheduler capacity", { timeout: 5000 }, async () => {
  const received = deferred<WorkerMail>();
  const reply = deferred<string>();
  const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2, maxDepth: 1 }, (_token, mail) => {
    received.resolve(mail);
    return reply.promise;
  });
  try {
    const root = await coordinator.acquire();
    const { endpoint } = coordinator;
    const waiting = coordinator.acquire();
    await yieldWorkerSlot(endpoint, root.token);
    const sibling = await waiting;
    let answered = false;
    const request = sendWorkerMail(endpoint, root.token, question).then((value) => { answered = true; return value; });
    assert.deepEqual(await received.promise, question);
    sibling.release();
    await resumeWorkerSlot(endpoint, root.token);
    assert.equal(answered, false);
    const answer = "Yes.\nUse the résumé 🧪.";
    reply.resolve(answer);
    assert.equal(await request, answer);
  } finally {
    reply.resolve("");
    await coordinator.close();
  }
});

test("mail handles callback errors, absent replies and empty replies", { timeout: 5000 }, async () => {
  const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2 }, (_token, mail) => {
    if (mail.kind === "finding") throw new Error("Internal details");
    if (mail.message === "error") return Promise.reject(new Error("Internal details"));
    return mail.message === "empty" ? "" : undefined;
  });
  try {
    const root = await coordinator.acquire();
    const send = (message: string) => sendWorkerMail(coordinator.endpoint, root.token, { ...question, message });
    await assert.rejects(sendWorkerMail(coordinator.endpoint, root.token, finding), /^Error: mail failed$/);
    await assert.rejects(send("error"), /^Error: mail failed$/);
    assert.equal(await send("empty"), "");
    assert.equal(await send("none"), undefined);
  } finally {
    await coordinator.close();
  }
});

test("mail validates payload and frame size on both sides", { timeout: 5000 }, async () => {
  const received: string[] = [];
  const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2 }, (_token, mail) => {
    received.push(mail.message);
    return mail.message;
  });
  try {
    const root = await coordinator.acquire();
    const { endpoint } = coordinator;
    const prefix = `mail ${root.token} `;
    const valid = { ...question, message: "\0".repeat(4000) };
    const oversized = { ...question, message: "x".repeat(4001) };
    assert.equal(await sendWorkerMail(endpoint, root.token, valid), valid.message);
    await assert.rejects(sendWorkerMail(endpoint, root.token, oversized), /Invalid worker mail request/);
    assert.equal(await rawRequest(endpoint, `${prefix}${JSON.stringify(oversized)}\n`), "invalid request\n");
    assert.equal(await rawRequest(endpoint, `${prefix}{invalid}\n`), "invalid request\n");
    assert.equal(await rawRequest(endpoint, `${prefix}${JSON.stringify({ ...question, required: "true" })}\n`), "invalid request\n");
    assert.equal(await rawRequest(endpoint, `${prefix}${" ".repeat(25_000)}`), "");
    assert.equal(await rawRequest(endpoint, `${prefix}${JSON.stringify(question)}\nignored\n`), "");
    assert.deepEqual(received, [valid.message]);
  } finally {
    await coordinator.close();
  }
});

for (const trigger of ["client cancellation", "lease release", "coordinator shutdown"] as const) {
  test(`pending mail aborts on ${trigger}`, { timeout: 5000 }, async () => {
    const received = deferred<AbortSignal>();
    const aborted = deferred<void>();
    const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2 }, async (_token, _mail, signal) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      received.resolve(signal);
      await aborted.promise;
      throw new Error("Question cancelled");
    });
    try {
      const root = await coordinator.acquire();
      const client = new AbortController();
      const request = sendWorkerMail(coordinator.endpoint, root.token, question, client.signal);
      const rejected = assert.rejects(request, trigger === "client cancellation" ? /cancelled/ : /connection closed/);
      const signal = await received.promise;
      assert.equal(signal.aborted, false);
      if (trigger === "client cancellation") client.abort();
      else if (trigger === "lease release") root.release();
      else await coordinator.close();
      await rejected;
      await aborted.promise;
      assert.equal(signal.aborted, true);
    } finally {
      await coordinator.close();
    }
  });
}
