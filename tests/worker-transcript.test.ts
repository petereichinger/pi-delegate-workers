import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createRpcWorker } from "../extensions/rpc-worker.ts";
import { WorkerTranscript } from "../extensions/worker-transcript.ts";

test("captures fork history, messages, tool calls and steering without private content", () => {
  const forwarded: string[][] = [];
  const history = [
    { role: "user", content: [{ type: "text", text: "original" }, { type: "image", data: "secret-image" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "private-thought" }, { type: "text", text: "answer" }, { type: "toolCall", name: "read", arguments: { path: "file.ts" } }] },
    { role: "toolResult", toolName: "read", content: [{ type: "text", text: "source" }] },
  ] as any;
  const transcript = new WorkerTranscript(history, (lines) => forwarded.push(lines));
  transcript.observe({ type: "message_start", message: { role: "user", content: "steer" } });
  transcript.observe({ type: "message_end", message: { role: "user", content: "steer" } });
  const text = transcript.lines().join("\n");
  assert.match(text, /original/);
  assert.match(text, /answer/);
  assert.match(text, /Tool call read:.*file\.ts/);
  assert.match(text, /Tool result read:\nsource/);
  assert.equal(text.match(/steer/g)?.length, 1);
  assert.doesNotMatch(text, /secret-image|private-thought/);
  assert.equal(forwarded.length, 4);
});

test("streams partial assistant text and replaces it with authoritative completion", () => {
  const forwarded: string[][] = [];
  const transcript = new WorkerTranscript([], (lines) => forwarded.push(lines));
  transcript.observe({ type: "message_start", message: { role: "assistant", content: [] } });
  transcript.observe({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "private" } });
  transcript.observe({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "initial" } });
  assert.match(transcript.lines().join("\n"), /in progress.*\ninitial/);
  assert.equal(forwarded.length, 0);
  transcript.observe({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "corrected" } });
  assert.match(transcript.lines().join("\n"), /corrected/);
  transcript.observe({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final" }] } });
  assert.equal(transcript.lines().join("\n"), "Assistant:\nfinal");
  assert.deepEqual(forwarded, [["Assistant:", "final"]]);
});

test("bounds nested and streaming content and strips terminal controls", () => {
  const calls: string[][] = [];
  const transcript = new WorkerTranscript([], (lines) => calls.push(lines));
  transcript.append(["nested\u001b[31mred\u001b[0m\u0007", "\u001b]0;title\u0007safe"]);
  assert.deepEqual(transcript.lines(), ["nestedred", "safe"]);
  assert.deepEqual(calls, [["nestedred", "safe"]]);
  for (let i = 0; i < 500; i++) transcript.append([`line ${i} ${"x".repeat(2000)}`]);
  const text = transcript.lines().join("\n");
  assert.match(text, /^\[earlier transcript omitted\]/);
  assert.match(text, /line 499/);
  assert.doesNotMatch(text, /line 0 /);
  assert.ok(text.length < 530_000);
  transcript.observe({ type: "message_start", message: { role: "assistant" } });
  for (let i = 0; i < 200; i++) transcript.observe({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "y".repeat(1000) } });
  assert.ok(transcript.lines().join("\n").length < 800_000);
});

test("memoizes lines and preserves a large multiline entry", () => {
  const transcript = new WorkerTranscript();
  const initial = transcript.lines();
  assert.equal(transcript.lines(), initial);
  transcript.append([`${"z".repeat(200_000)}\nlast line`]);
  const lines = transcript.lines();
  assert.notEqual(lines, initial);
  assert.equal(transcript.lines(), lines);
  assert.equal(lines[0]?.length, 200_000);
  assert.equal(lines[1], "last line");
});

test("RPC forwards message events independently from the prompt callback", { timeout: 5000 }, async () => {
  const fixture = fileURLToPath(new URL("./fixtures/fake-rpc-worker.mjs", import.meta.url));
  const events: string[] = [];
  const worker = createRpcWorker({
    cwd: process.cwd(), tools: ["read"],
    onSessionEvent: (event) => { events.push(event.type); throw new Error("listener failed"); },
    spawnWorker: (_bin, args, options) => spawn(process.execPath, [fixture, "normal", ...args], options),
  });
  try {
    await worker.prompt("one", { signal: AbortSignal.timeout(3000) });
    await worker.prompt("two", { signal: AbortSignal.timeout(3000) });
    assert.deepEqual(events, ["message_update", "message_end", "message_update", "message_end"]);
  } finally {
    await worker.dispose();
  }
});
