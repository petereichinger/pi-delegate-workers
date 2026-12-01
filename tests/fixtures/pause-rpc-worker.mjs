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
  send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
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
    if (prompts === 1) {
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial evidence" } });
      timer = setInterval(() => {
        if (existsSync("release-workers")) { clearInterval(timer); finish("investigation evidence"); }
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
