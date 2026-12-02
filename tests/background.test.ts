import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  createEventBus,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionToolContext,
  type MessageRenderer,
  type Theme,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import delegateWorkersExtension from "../extensions/index.ts";

function runtime(t: TestContext, settings = {}, fakeRpc = false) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-delegate-background-"));
  const env = ["PI_CODING_AGENT_DIR", "PI_DELEGATE_PI_BIN", "PI_DELEGATE_MAX_ACTIVE_WORKERS", "PI_DELEGATE_MAX_LIVE_WORKERS", "PI_DELEGATE_COORDINATOR_ENDPOINT", "PI_DELEGATE_WORKER_DEPTH"];
  const previous = env.map((key) => process.env[key]);
  for (const key of env) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.PI_DELEGATE_PI_BIN = join(cwd, fakeRpc ? "fake-pi.mjs" : "no-pi-worker");
  if (fakeRpc) {
    copyFileSync(fileURLToPath(new URL("./fixtures/pause-rpc-worker.mjs", import.meta.url)), process.env.PI_DELEGATE_PI_BIN);
    chmodSync(process.env.PI_DELEGATE_PI_BIN, 0o755);
  }
  process.env.PI_DELEGATE_MAX_ACTIVE_WORKERS = fakeRpc ? "1" : "2";
  process.env.PI_DELEGATE_MAX_LIVE_WORKERS = "3";
  const events = createEventBus();
  const handlers = new Map<string, (event?: unknown, ctx?: ExtensionToolContext) => Promise<void>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionToolContext) => Promise<void> }>();
  const messages: Array<{
    customType: string; display: boolean; content: string;
    details: { id: string; status: string }; options: { triggerTurn: boolean };
  }> = [];
  const renderers = new Map<string, MessageRenderer>();
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;
  const notifications: string[] = [];
  const ctx = {
    cwd, hasUI: true,
    tools: [{ name: "bash" }, ...(process.platform === "win32" ? [{ name: "powershell" }] : [])],
    ui: { theme, setWidget: () => {}, notify: (message: string) => notifications.push(message) },
  } as unknown as ExtensionToolContext;
  let tool: {
    execute(id: string, params: unknown, signal: AbortSignal | undefined, update: undefined, ctx: ExtensionToolContext): Promise<any>;
    renderResult(result: AgentToolResult<unknown>, options: ToolRenderResultOptions, theme: Theme): Component;
  };
  let statusTool: Pick<typeof tool, "execute">;
  let waitTool: Pick<typeof tool, "execute">;
  const controls = new Map<string, Pick<typeof tool, "execute">>();
  delegateWorkersExtension({
    events,
    getSettings: () => settings,
    on: (name: string, handler: () => Promise<void>) => handlers.set(name, handler),
    registerCommand: (name: string, command: never) => commands.set(name, command),
    registerTool: (definition: typeof tool & { name: string }) => {
      if (definition.name === "delegate_tasks") tool = definition;
      if (definition.name === "delegate_status") statusTool = definition;
      if (definition.name === "delegate_wait") waitTool = definition;
      if (["delegate_pause", "delegate_resume", "delegate_cancel"].includes(definition.name)) controls.set(definition.name, definition);
    },
    registerMessageRenderer: (name: string, renderer: MessageRenderer) => renderers.set(name, renderer),
    sendMessage: (message: Omit<(typeof messages)[number], "options">, options: { triggerTurn: boolean }) => messages.push({ ...message, options }),
  } as unknown as ExtensionAPI);
  const stop = () => handlers.get("session_shutdown")!();
  t.after(async () => {
    try { await stop(); } finally {
      rmSync(cwd, { force: true, recursive: true });
      env.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }
  });
  return {
    cwd, messages, notifications, stop,
    start: () => handlers.get("session_start")!({ type: "session_start" }, ctx),
    status: (id?: string) => statusTool.execute("status-call", id === undefined ? {} : { id }, undefined, undefined, ctx),
    wait: (ids?: string[], signal?: AbortSignal) => waitTool.execute("wait-call", ids === undefined ? {} : { ids }, signal, undefined, ctx),
    control: (name: "pause" | "resume" | "cancel", id: string) => {
      const registered = controls.get(`delegate_${name}`);
      assert.ok(registered, `delegate_${name} must be registered`);
      return registered.execute(`${name}-call`, { id }, undefined, undefined, ctx);
    },
    execute: (params: unknown, signal?: AbortSignal) => tool.execute("test-call", params, signal, undefined, ctx),
    renderToolResult: (result: AgentToolResult<unknown>, expanded: boolean) =>
      tool.renderResult(result, { expanded, isPartial: false }, theme).render(60).map((line) => line.trim()),
    renderMessage: (message: (typeof messages)[number], expanded: boolean) =>
      renderers.get(message.customType)!(
        { ...message, role: "custom", timestamp: 0 },
        { expanded, outputPad: 1, keyText: () => "", keyHint: () => "" },
        theme,
      )!.render(60).map((line) => line.trim()),
    cancel: (id: string) => commands.get("cancel-worker")!.handler(id, ctx),
  };
}

async function until(condition: () => boolean) {
  const signal = AbortSignal.timeout(6000);
  while (!condition()) await delay(20, undefined, { signal });
}

test("fake RPC pause gates new launches and resume keeps the process and job", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  const records = () => existsSync(join(r.cwd, "rpc-events.jsonl"))
    ? readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; type: string; message?: string })
    : [];
  const status = async (id: string) => (await r.status(id)).details.jobs[0]?.status;
  const waitStatus = async (id: string, expected: string) => {
    const signal = AbortSignal.timeout(6000);
    while (await status(id) !== expected) await delay(20, undefined, { signal });
  };
  await r.execute({ mode: "background", tasks: [{ task: "first task" }] });
  await until(() => records().some((record) => record.type === "prompt"));
  const firstPid = records().find((record) => record.type === "prompt")!.pid;
  const pendingWait = assert.rejects(r.wait(["w1"]), /paus/i);
  assert.equal((await r.control("pause", "w1")).details.status, "pausing");
  await pendingWait;
  await assert.rejects(r.wait(["w1"]), /paus/i);
  await waitStatus("w1", "paused");
  assert.equal((await r.control("pause", "w1")).details.status, "paused");
  assert.equal(records().filter((record) => record.pid === firstPid && record.type === "abort").length, 1);
  await assert.rejects(r.wait(["w1"]), /paus/i);
  await r.execute({ mode: "background", tasks: [{ task: "second task" }] });
  assert.equal(await status("w2"), "queued");
  await delay(200);
  const queued = (await r.status("w2")).details.jobs[0];
  assert.equal(queued.status, "queued");
  assert.match(queued.progress, /waiting for w1/i);
  assert.deepEqual([...new Set(records().map((record) => record.pid))], [firstPid]);
  const skipped = await r.wait();
  assert.deepEqual([...skipped.details.skippedIds].sort(), ["w1", "w2"]);
  await assert.rejects(r.wait(["w2"]), /paus/i);
  await assert.rejects(r.execute({ tasks: [{ task: "blocking task" }] }), (error: Error) => {
    assert.match(error.message, /resume/i);
    assert.match(error.message, /cancel/i);
    assert.match(error.message, /background/i);
    return true;
  });
  assert.equal(r.messages.length, 0);

  assert.equal((await r.control("resume", "w1")).details.status, "resuming");
  writeFileSync(join(r.cwd, "release-workers"), "");
  const result = await r.wait(["w1", "w2"]);
  assert.match(result.content[0].text, /final answer/);
  const firstPrompts = records().filter((record) => record.pid === firstPid && record.type === "prompt");
  assert.ok(firstPrompts.length >= 2);
  assert.match(firstPrompts[1]!.message ?? "", /partial evidence/i);
  await until(() => r.messages.length === 2);
  assert.equal(r.messages.filter((message) => message.details.id === "w1").length, 1);
  assert.equal(await status("w1"), "ok");
});

test("an in-flight wait for a queued job rejects when another job pauses", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ mode: "background", tasks: [{ task: "first task" }, { task: "second task" }] });
  await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")) && readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").includes('"type":"prompt"'));
  assert.equal((await r.status("w2")).details.jobs[0]?.status, "queued");
  const waiting = assert.rejects(r.wait(["w2"]), /paus/i);
  assert.equal((await r.control("pause", "w1")).details.status, "pausing");
  await waiting;
});

test("a pause cannot strand a blocking batch that has already started", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ mode: "background", tasks: [{ task: "first task" }] });
  await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")));
  const blocking = r.execute({ tasks: [{ task: "blocking task" }] });
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w2")).details.jobs[0]?.status !== "queued") await delay(20, undefined, { signal });
  await assert.rejects(r.control("pause", "w1"), /blocking delegation is in progress/);
  await r.control("cancel", "w1");
  writeFileSync(join(r.cwd, "release-workers"), "");
  assert.match((await blocking).content[0].text, /status: ok/);
});

test("fake RPC cancellation is permanent while paused or queued to resume", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  for (const queuedResume of [false, true]) {
    await t.test(queuedResume ? "resuming" : "paused", async (t) => {
      const r = runtime(t, {}, true);
      await r.execute({ mode: "background", tasks: [{ task: "first task" }] });
      await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")) && readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").includes('"type":"prompt"'));
      assert.equal((await r.control("pause", "w1")).details.status, "pausing");
      const signal = AbortSignal.timeout(6000);
      while ((await r.status("w1")).details.jobs[0]?.status !== "paused") await delay(20, undefined, { signal });
      if (queuedResume) {
        const resume = r.control("resume", "w1");
        const cancel = r.control("cancel", "w1");
        assert.equal((await resume).details.status, "resuming");
        assert.equal((await cancel).details.status, "cancelling");
      } else {
        await r.execute({ mode: "background", tasks: [{ task: "after cancel" }] });
        assert.equal((await r.status("w2")).details.jobs[0]?.status, "queued");
        assert.equal((await r.control("cancel", "w1")).details.status, "cancelling");
        writeFileSync(join(r.cwd, "release-workers"), "");
        assert.match((await r.wait(["w2"])).content[0].text, /status: ok/);
      }
      await until(() => r.messages.some((message) => message.details.id === "w1"));
      assert.equal((await r.status("w1")).details.jobs[0]?.status, "cancelled");
      assert.equal(r.messages.filter((message) => message.details.id === "w1").length, 1);
    });
  }
});

test("fake RPC restarts interrupted synthesis in the same process", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  writeFileSync(join(r.cwd, "hold-synthesis"), "");
  writeFileSync(join(r.cwd, "release-workers"), "");
  const records = () => existsSync(join(r.cwd, "rpc-events.jsonl"))
    ? readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { pid: number; type: string; message?: string })
    : [];
  await r.execute({ mode: "background", tasks: [{ task: "synthesis task" }] });
  await until(() => records().filter((record) => record.type === "prompt").length === 2);
  assert.equal((await r.control("pause", "w1")).details.status, "pausing");
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w1")).details.jobs[0]?.status !== "paused") await delay(20, undefined, { signal });
  assert.equal(r.messages.length, 0);
  assert.equal((await r.control("resume", "w1")).details.status, "resuming");
  const result = await r.wait(["w1"]);
  assert.match(result.content[0].text, /final answer/);
  const prompts = records().filter((record) => record.type === "prompt");
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2]!.pid, prompts[1]!.pid);
  assert.match(prompts[2]!.message ?? "", /previous turn was interrupted/i);
  assert.doesNotMatch(prompts[2]!.message ?? "", /partial synthesis evidence/);
});

test("fake RPC deadline expires while paused", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ mode: "background", tasks: [{ task: "deadline task", timeoutMs: 1200 }] });
  await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")) && readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").includes('"type":"prompt"'));
  assert.equal((await r.control("pause", "w1")).details.status, "pausing");
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w1")).details.jobs[0]?.status !== "paused") await delay(20, undefined, { signal });
  await until(() => r.messages.length === 1);
  assert.equal(r.messages[0]?.details.status, "timed out");
  assert.equal((await r.status("w1")).details.jobs[0]?.status, "timed out");
  assert.match((await r.wait(["w1"])).content[0].text, /timed out/i);
});

test("a paused worker that exits reports an error without a resume request", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  const log = join(r.cwd, "rpc-events.jsonl");
  await r.execute({ mode: "background", tasks: [{ task: "exit while paused" }] });
  await until(() => existsSync(log) && readFileSync(log, "utf8").includes('"type":"prompt"'));
  const { pid } = JSON.parse(readFileSync(log, "utf8").split("\n")[0]!);
  await r.control("pause", "w1");
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w1")).details.jobs[0]?.status !== "paused") await delay(20, undefined, { signal });
  process.kill(pid, "SIGKILL");
  await until(() => r.messages.length === 1);
  assert.equal(r.messages[0]?.details.status, "error");
  assert.match((await r.wait(["w1"])).content[0].text, /worker exited/i);
  await assert.rejects(r.control("resume", "w1"), /finished/i);
});
