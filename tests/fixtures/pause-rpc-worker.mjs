#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

let prompts = 0;
let active = false;
let timer;
const log = (event) => appendFileSync("rpc-events.jsonl", `${JSON.stringify({ pid: process.pid, ...event })}\n`);
const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const finish = (text) => {
  if (!active) return;
  active = false;
  send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } });
  send({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason: "stop",
    usage: {
      input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    },
  } });
  send({ type: "agent_end", messages: [] });
  send({ type: "agent_settled" });
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const record = JSON.parse(line);
  log(record);
  if (record.type === "prompt") {
    prompts++;
    active = true;
    send({ type: "response", id: record.id, command: "prompt", success: true, data: { disposition: "started" } });
    send({ type: "agent_start" });
    if (prompts === 1 && record.message.endsWith("read direct results")) {
      void (async () => {
        const path = process.argv.find(arg => arg.endsWith("/read-result.ts"));
        const { default: extension } = await import(path);
        let tool;
        extension({ registerTool: registered => { tool = registered; } });
        const reads = await Promise.all(["w1", "w2", "w3"].map(async id => {
          try { return (await tool.execute("read", { id })).content[0].text; }
          catch (error) { return error.message; }
        }));
        log({ type: "reads", reads, path: process.env.PI_DELEGATE_RESULTS, args: process.argv });
        finish("read results");
      })().catch((error) => { console.error(error); process.exit(1); });
    } else if (prompts === 1 && existsSync("ask-parent") && record.message.includes("ask before finishing")) {
      void (async () => {
        const { default: extension } = await import(process.env.TEST_WORKER_EXTENSION);
        const tools = new Map();
        extension({
          on() {}, registerCommand() {}, registerMessageRenderer() {},
          registerTool: (tool) => tools.set(tool.name, tool),
        });
        const result = await tools.get("delegate_report").execute("report-question", { kind: "question", message: "Which fixture?", required: true });
        const answer = result.content[0].text;
        log({ type: "answer", answer });
        finish(`Used ${answer}`);
      })().catch((error) => { console.error(error); process.exitCode = 1; process.stdin.destroy(); });
    } else if (prompts === 1) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial evidence" } });
      timer = setInterval(() => {
        if (existsSync("release-workers") || existsSync(`release-${process.pid}`)) {
          clearInterval(timer);
          finish("investigation evidence");
        }
      }, 20);
    } else if (prompts === 2 && existsSync("hold-synthesis")) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial synthesis evidence" } });
    } else finish(prompts === 2 ? "continued evidence" : "final answer");
  } else if (record.type === "clear_queue") {
    send({ type: "response", id: record.id, command: "clear_queue", success: true });
  } else if (record.type === "abort") {
    clearInterval(timer);
    active = false;
    send({ type: "response", id: record.id, command: "abort", success: true });
    setTimeout(() => { send({ type: "agent_end", messages: [] }); send({ type: "agent_settled" }); }, 150);
  }
});
