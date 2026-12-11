import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRpcWorker } from "../extensions/rpc-worker.ts";

const fixture = fileURLToPath(new URL("./fixtures/steer-rpc-worker.mjs", import.meta.url));
function worker() {
  return createRpcWorker({ cwd: process.cwd(), tools: [], spawnWorker: (_bin, _args, options) => spawn(process.execPath, [fixture], options) });
}
function start(w: ReturnType<typeof worker>) {
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const prompt = w.prompt("start", { onEvent: (event) => { if (event.type === "response" && event.data?.disposition === "started") started(); } });
  return { ready, prompt };
}

test("steering requires a safely started prompt and reports only the RPC disposition", { timeout: 5000 }, async () => {
  const w = worker();
  try {
    await assert.rejects(w.steer("early"), /safely started/);
    const { ready, prompt } = start(w);
    await assert.rejects(w.steer("early"), /safely started/);
    await ready;
    assert.deepEqual(await Promise.all([w.steer("queued"), w.steer("handled")]), ["queued", "handled"]);
    await assert.rejects(w.steer("reject"), /steer rejected/);
    await assert.rejects(w.steer("unknown"), /unknown steer disposition/);
    const pending = w.steer("settle");
    await assert.rejects(pending, /settled before steer acknowledgement/);
    await prompt;
    await assert.rejects(w.steer("late"), /safely started/);
  } finally { w.dispose(); }
});

test("steer cancellation and interruption clean up pending requests", { timeout: 5000 }, async () => {
  const w = worker();
  try {
    const { ready, prompt } = start(w);
    const interruptedPrompt = assert.rejects(prompt, { name: "RpcPromptInterruptedError" });
    await ready;
    const controller = new AbortController();
    const cancelled = w.steer("pending", controller.signal);
    controller.abort();
    await assert.rejects(cancelled, /steer aborted/);
    await assert.rejects(w.steer("pending", controller.signal), /steer aborted/);
    const pending = w.steer("pending");
    const rejected = assert.rejects(pending, /interrupted/);
    await w.interrupt();
    await rejected;
    await interruptedPrompt;
  } finally { w.dispose(); }
});

test("worker disposal rejects pending steer", { timeout: 5000 }, async () => {
  const w = worker();
  const { ready, prompt } = start(w);
  const rejectedPrompt = assert.rejects(prompt, /disposed/);
  await ready;
  const rejected = assert.rejects(w.steer("pending"), /disposed/);
  w.dispose();
  await Promise.all([rejected, rejectedPrompt]);
});
