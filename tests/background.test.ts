import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { ADVISOR_TOOL } from "../extensions/advisor.ts";
import { DEFAULT_FEATURES, delegateConfigLoader, type ResolvedDelegateConfig } from "../extensions/config.ts";
import delegateWorkersExtension from "../extensions/index.ts";

function runtime(t: TestContext, settings = {}, fakeRpc = false) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-delegate-background-"));
  const env = ["PI_CODING_AGENT_DIR", "PI_DELEGATE_PI_BIN", "PI_DELEGATE_MAX_ACTIVE_WORKERS", "PI_DELEGATE_MAX_LIVE_WORKERS", "PI_DELEGATE_COORDINATOR_ENDPOINT", "PI_DELEGATE_WORKER_DEPTH", "TEST_WORKER_EXTENSION"];
  const previous = env.map((key) => process.env[key]);
  for (const key of env) delete process.env[key];
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.PI_DELEGATE_PI_BIN = join(cwd, fakeRpc ? "fake-pi.mjs" : "no-pi-worker");
  if (fakeRpc) {
    copyFileSync(fileURLToPath(new URL("./fixtures/pause-rpc-worker.mjs", import.meta.url)), process.env.PI_DELEGATE_PI_BIN);
    chmodSync(process.env.PI_DELEGATE_PI_BIN, 0o755);
    process.env.TEST_WORKER_EXTENSION = new URL("../extensions/index.ts", import.meta.url).href;
  }
  process.env.PI_DELEGATE_MAX_ACTIVE_WORKERS = fakeRpc ? "1" : "2";
  process.env.PI_DELEGATE_MAX_LIVE_WORKERS = "3";
  const events = createEventBus();
  const handlers = new Map<string, (event?: unknown, ctx?: ExtensionToolContext) => Promise<void>>();
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionToolContext) => Promise<void> }>();
  const messages: Array<{
    customType: string; display: boolean; content: string;
    details: { id?: string; status?: string; events?: Array<{ id: string; jobId: string; kind: string; message: string }> }; options: { triggerTurn: boolean; deliverAs?: string };
  }> = [];
  const renderers = new Map<string, MessageRenderer>();
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;
  const notifications: string[] = [];
  const usageRecords: Parameters<ExtensionAPI["appendUsage"]>[0][] = [];
  let idle = true;
  const ctx = {
    cwd, sessionManager: { getBranch: () => [] }, hasUI: true, isIdle: () => idle,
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
  const communication = new Map<string, Pick<typeof tool, "execute">>();
  const registeredTools = new Set<string>(["read"]);
  const activeTools = new Set<string>(["read"]);
  delegateWorkersExtension({
    events,
    getSettings: () => settings,
    on: (name: string, handler: () => Promise<void>) => handlers.set(name, handler),
    registerCommand: (name: string, command: never) => commands.set(name, command),
    registerTool: (definition: typeof tool & { name: string }) => {
      registeredTools.add(definition.name);
      if (definition.name === "delegate_tasks") tool = definition;
      if (definition.name === "delegate_status") statusTool = definition;
      if (definition.name === "delegate_wait") waitTool = definition;
      if (["delegate_reply", "delegate_steer", "delegate_apply"].includes(definition.name)) communication.set(definition.name, definition);
      if (["delegate_pause", "delegate_resume", "delegate_cancel"].includes(definition.name)) controls.set(definition.name, definition);
    },
    registerMessageRenderer: (name: string, renderer: MessageRenderer) => renderers.set(name, renderer),
    getActiveTools: () => [...activeTools],
    getAllTools: () => [...registeredTools].map((name) => ({ name })),
    setActiveTools: (names: string[]) => { activeTools.clear(); names.forEach((name) => activeTools.add(name)); },
    appendUsage: (record: (typeof usageRecords)[number]) => usageRecords.push(record),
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
    cwd, messages, notifications, usageRecords, stop, ctx,
    browse: () => commands.get("workers")!.handler("", ctx),
    activeTools: () => [...activeTools].sort(),
    setIdle: (value: boolean) => { idle = value; },
    apply: (id: string, files?: string[], release?: boolean) => communication.get("delegate_apply")!.execute("apply-call", { id, files, release }, undefined, undefined, ctx),
    reply: (questionId: string, message: string) => communication.get("delegate_reply")!.execute("reply-call", { questionId, message }, undefined, undefined, ctx),
    settle: (aborted: boolean) => handlers.get("agent_settled")!({ type: "agent_settled", aborted }, ctx),
    start: () => handlers.get("session_start")!({ type: "session_start" }, ctx),
    status: (id?: string) => statusTool.execute("status-call", id === undefined ? {} : { id }, undefined, undefined, ctx),
    wait: (ids?: string[], signal?: AbortSignal, until?: "any" | "all" | "event") => waitTool.execute("wait-call", { ...(ids === undefined ? {} : { ids }), ...(until === undefined ? {} : { until }) }, signal, undefined, ctx),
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

test("/workers inspects running and finished sessions without changing the compact widget", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  Object.assign(r.ctx, { mode: "tui" });
  let widget: Component | undefined;
  let browser: Component | undefined;
  Object.assign(r.ctx.ui, {
    setWidget: (_key: string, factory?: (_tui: unknown, theme: Theme) => Component) => {
      widget = factory?.({}, r.ctx.ui.theme);
    },
    custom: (factory: (...args: any[]) => Component) => new Promise<void>((done) => {
      browser = factory(
        { terminal: { rows: 28 }, requestRender() {} }, r.ctx.ui.theme,
        { matches: (data: string, action: string) => data === action }, done,
      );
    }),
  });
  await r.start();
  await r.execute({ tasks: [{ task: "Long task instructions", label: "Check refresh", role: "reviewer" }] });
  await until(() => widget?.render(120)[0]?.includes("Check refresh │") === true);
  assert.equal(widget!.render(120).length, 1);
  assert.match(widget!.render(120)[0]!, /^\S+ w01 \S+ \[blcd · baseline\] Check refresh │ .+$/);
  assert.doesNotMatch(widget!.render(120)[0]!, /partial evidence|Long task/);
  const closed = r.browse();
  await until(() => !!browser?.render(120).some((line) => line.includes("partial evidence")));
  assert.ok(browser!.render(120)[1]?.endsWith(widget!.render(120)[0]!));
  browser!.handleInput!("tui.select.confirm");
  assert.match(browser!.render(120).join("\n"), /read-only/);
  writeFileSync(join(r.cwd, "release-workers"), "");
  await until(() => !widget);
  const transcript = browser!.render(120).join("\n");
  assert.match(transcript, /investigation evidence/);
  assert.match(transcript, /continued evidence/);
  browser!.handleInput!("tui.select.cancel");
  assert.match(browser!.render(120)[1]!, /Check refresh/);
  browser!.handleInput!("tui.select.cancel");
  await closed;
});

test("session start applies the advisor flag to the parent tools", async (t) => {
  const r = runtime(t);
  const load = delegateConfigLoader.load.bind(delegateConfigLoader);
  let features: ResolvedDelegateConfig["features"] = { ...DEFAULT_FEATURES, advisor: false };
  t.mock.method(delegateConfigLoader, "load", async (ctx: ExtensionToolContext) => ({
    ...(await load(ctx)), config: { ...(await load(ctx)).config, features },
  }));
  await r.start();
  assert.equal(r.activeTools().includes(ADVISOR_TOOL), false);
  features = DEFAULT_FEATURES;
  await r.start();
  assert.deepEqual(r.activeTools(), ["read", ADVISOR_TOOL].sort());
});

test("a dependent job waits for its dependency, and delegate_wait reports it", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  const { details } = await r.execute({
    tasks: [
      { task: "review after the first job", role: "reviewer", after: ["first"] },
      { name: "first", task: "investigate first", role: "builder" },
    ],
  });
  assert.deepEqual(details.ids, ["w1", "w2"]);
  const waiting = await r.status("w1");
  assert.equal(waiting.details.jobs[0].status, "waiting");
  assert.match(waiting.content[0].text, /Waiting for w2/);
  const any = await r.wait(["w1"], undefined, "any");
  assert.deepEqual(any.details.skippedIds, ["w1"]);
  await assert.rejects(r.wait(["w1"]), /w1 is waiting for job w2/);
  const completion = r.wait();
  writeFileSync(join(r.cwd, "release-workers"), "");
  const result = await completion;
  assert.deepEqual(result.details.ids, details.ids);
  const text = result.content[0].text;
  assert.match(text, /status: ok\nname: first/);
  assert.match(text, /status: ok\nrole: reviewer/);
});

test("a skipped dependent job reports the failed dependency", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  const { details } = await r.execute({
    tasks: [
      { name: "first", task: "investigate first", role: "builder", timeoutMs: 1 },
      { task: "review after the first job", role: "reviewer", after: ["first"] },
    ],
  });
  writeFileSync(join(r.cwd, "release-workers"), "");
  const result = await r.wait();
  assert.deepEqual(result.details.ids, details.ids);
  const text = result.content[0].text;
  assert.match(text, /status: timed out/);
  assert.match(text, /status: skipped/);
  assert.match(text, /Job w2 was skipped because a job it waited for did not succeed:\n- Job w1 ended with: Job w1 timed out/);
});

test("a failed earlier job ID can skip a later chain without launching it", async (t) => {
  const r = runtime(t);
  await assert.rejects(r.execute({ tasks: [{ task: "unknown dependency", role: "builder", after: ["w9"] }] }), /unknown job or task name/);
  const first = await r.execute({ tasks: [{ task: "cannot launch", role: "builder" }] });
  assert.deepEqual(first.details.ids, ["w1"]);
  assert.match((await r.wait()).content[0].text, /status: error/);
  const next = await r.execute({ tasks: [
    { name: "middle", task: "depends on an earlier call", role: "builder", after: ["w1"] },
    { task: "depends on the skipped job", role: "builder", after: ["middle"] },
  ] });
  const result = await r.wait();
  assert.deepEqual(result.details.ids, next.details.ids);
  assert.equal((result.content[0].text.match(/status: skipped/g) ?? []).length, 2);
});

test("submission rejects a task without a role", async (t) => {
  const r = runtime(t);
  await assert.rejects(r.execute({ tasks: [{ task: "missing role" }] }), /requires an explicit role/i);
});

test("one submission can queue more than five tasks", async (t) => {
  const r = runtime(t);
  const { details } = await r.execute({ tasks: Array.from({ length: 7 }, (_, index) => ({ task: `task ${index + 1}`, role: "builder" })) });
  assert.deepEqual(details.ids, ["w1", "w2", "w3", "w4", "w5", "w6", "w7"]);
  assert.deepEqual((await r.wait(details.ids)).details.ids, details.ids);
});

test("a required question interrupts a wait and a reply resumes the same worker", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  writeFileSync(join(r.cwd, "ask-parent"), "");
  await r.execute({ tasks: [{ task: "ask before finishing", role: "builder" as const }] });
  const question = await r.wait(["w1"]);
  assert.match(question.content[0].text, /Subagent w1 question .* \(waiting for reply\):\nWhich fixture/);
  const { id } = question.details.events[0];
  assert.equal((await r.status("w1")).details.jobs[0]?.status, "waiting for reply");
  assert.equal(r.messages.length, 0);
  writeFileSync(join(r.cwd, "release-workers"), "");
  await r.execute({ tasks: [{ task: "parallel check", role: "builder" }] });
  assert.match((await r.wait(["w2"])).content[0].text, /status: ok/);
  assert.equal((await r.reply(id, "the existing fixture")).details.status, "answered");
  await assert.rejects(r.reply(id, "duplicate"), /no longer open/);
  const result = await r.wait(["w1"], undefined, "event");
  assert.equal(result.details.events[0]?.kind, "completed");
  assert.match(readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8"), /the existing fixture/);
  assert.equal(r.messages.length, 0);
});

test("questions push to an active parent and wake an idle parent", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  for (const idle of [true, false]) {
    await t.test(idle ? "idle" : "active", async (t) => {
      const r = runtime(t, {}, true);
      r.setIdle(idle);
      writeFileSync(join(r.cwd, "ask-parent"), "");
      await r.execute({ tasks: [{ task: "ask before finishing", role: "builder" }] });
      await until(() => r.messages.length === 1);
      assert.equal(r.messages[0]?.options.triggerTurn, true);
      assert.equal(r.messages[0]?.options.deliverAs, "steer");
      const question = r.messages[0]?.details.events?.[0];
      assert.equal(question?.kind, "question");
      assert.equal((await r.reply(question.id, "fixture")).details.status, "answered");
      assert.match((await r.wait(["w1"])).content[0].text, /status: ok/);
    });
  }
});

test("background usage is recorded at completion and not again on wait", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  writeFileSync(join(r.cwd, "release-workers"), "");
  await r.execute({ tasks: [{ task: "usage task", role: "builder" }] });
  await until(() => r.messages.length === 1);
  assert.equal(r.usageRecords.length, 1);
  assert.equal(r.usageRecords[0]?.note, "w1");
  assert.equal(r.usageRecords[0]?.usage.totalTokens, 14);
  assert.equal(r.usageRecords[0]?.usage.cost.total, 0.06);
  assert.equal(r.messages[0]?.options.triggerTurn, true);
  assert.equal((await r.wait()).usage, undefined);
  assert.equal((await r.wait(["w1"])).usage, undefined);
  assert.equal(r.usageRecords.length, 1);
});

test("aborting the parent run records usage from a finished worker pass", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  writeFileSync(join(r.cwd, "release-workers"), "");
  writeFileSync(join(r.cwd, "hold-synthesis"), "");
  const log = join(r.cwd, "rpc-events.jsonl");
  await r.execute({ tasks: [{ task: "cancel during synthesis", role: "builder" }] });
  await until(() => existsSync(log) && readFileSync(log, "utf8").match(/"type":"prompt"/g)?.length === 2);
  await r.settle(true);
  await until(() => r.messages.length === 1);
  assert.equal(r.messages[0]?.details.status, "cancelled");
  assert.equal(r.usageRecords.length, 1);
  assert.equal(r.usageRecords[0]?.usage.totalTokens, 7);
});

test("aborting the parent run cancels background jobs, including paused and queued jobs", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ tasks: [{ task: "active task", role: "builder" }, { task: "queued task", role: "builder" }] });
  await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")));
  await r.settle(false);
  assert.equal((await r.status("w2")).details.jobs[0]?.status, "queued");
  await r.control("pause", "w1");
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w1")).details.jobs[0]?.status !== "paused") await delay(20, undefined, { signal });
  await r.settle(true);
  await until(() => r.messages.length === 2);
  assert.deepEqual(r.messages.map((message) => message.details.status), ["cancelled", "cancelled"]);
  assert.ok(r.messages.every((message) => !message.options.triggerTurn));
  assert.equal(r.usageRecords.length, 0);
});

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
  await r.execute({ tasks: [{ task: "first task", role: "builder" }] });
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
  await r.execute({ tasks: [{ task: "second task", role: "builder" }] });
  assert.equal(await status("w2"), "queued");
  await delay(200);
  const queued = (await r.status("w2")).details.jobs[0];
  assert.equal(queued.status, "queued");
  assert.match(queued.progress, /waiting for w1/i);
  assert.deepEqual([...new Set(records().map((record) => record.pid))], [firstPid]);
  const skipped = await r.wait();
  assert.deepEqual([...skipped.details.skippedIds].sort(), ["w1", "w2"]);
  await assert.rejects(r.wait(["w2"]), /paus/i);
  assert.equal(r.messages.length, 0);

  assert.equal((await r.control("resume", "w1")).details.status, "resuming");
  writeFileSync(join(r.cwd, "release-workers"), "");
  const result = await r.wait(["w1", "w2"]);
  assert.match(result.content[0].text, /final answer/);
  const firstPrompts = records().filter((record) => record.pid === firstPid && record.type === "prompt");
  assert.ok(firstPrompts.length >= 2);
  assert.match(firstPrompts[1]!.message ?? "", /partial evidence/i);
  assert.equal(r.messages.length, 0);
  assert.equal(await status("w1"), "ok");
});

test("an in-flight wait for a queued job returns skipped when another job pauses", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ tasks: [{ task: "first task", role: "builder" }, { task: "second task", role: "builder" }] });
  await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")) && readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").includes('"type":"prompt"'));
  assert.equal((await r.status("w2")).details.jobs[0]?.status, "queued");
  const waiting = r.wait(["w2"], undefined, "any");
  assert.equal((await r.control("pause", "w1")).details.status, "pausing");
  assert.deepEqual((await waiting).details.skippedIds, ["w2"]);
});

test("a pause does not guard a queued submission", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ tasks: [{ task: "first task", role: "builder" }] });
  await until(() => existsSync(join(r.cwd, "rpc-events.jsonl")));
  await r.execute({ tasks: [{ task: "queued task", role: "builder" }] });
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w2")).details.jobs[0]?.status !== "queued") await delay(20, undefined, { signal });
  assert.equal((await r.control("pause", "w1")).details.status, "pausing");
  await assert.rejects(r.wait(["w2"]), /paus/i);
  await r.control("cancel", "w1");
  writeFileSync(join(r.cwd, "release-workers"), "");
  assert.match((await r.wait(["w2"])).content[0].text, /status: ok/);
});

test("wait any returns completed jobs and leaves eligible jobs pending", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  const log = join(r.cwd, "rpc-events.jsonl");
  await r.execute({ tasks: [{ task: "first task", role: "builder" }, { task: "second task", role: "builder" }] });
  await until(() => existsSync(log) && readFileSync(log, "utf8").includes('"type":"prompt"'));
  const firstPid = JSON.parse(readFileSync(log, "utf8").split("\n")[0]!).pid;
  const waiting = r.wait(["w1", "w2"], undefined, "any");
  writeFileSync(join(r.cwd, `release-${firstPid}`), "");
  const result = await waiting;
  assert.deepEqual(result.details.ids, ["w1"]);
  assert.deepEqual(result.details.pendingIds, ["w2"]);
  assert.match(result.content[0].text, /status: ok/);
  const controller = new AbortController();
  const cancelledWait = assert.rejects(r.wait(undefined, controller.signal, "any"), /abort/i);
  controller.abort();
  await cancelledWait;
  writeFileSync(join(r.cwd, "release-workers"), "");
  await until(() => r.messages.length === 1);
  const remaining = await r.wait(["w2"], undefined, "any");
  assert.deepEqual(remaining.details.ids, ["w2"]);
  assert.deepEqual((await r.wait()).details.ids, []);
});

test("wait any skips paused and blocked jobs without reporting them pending", { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
  const r = runtime(t, {}, true);
  await r.execute({ tasks: [{ task: "first task", role: "builder" }, { task: "second task", role: "builder" }] });
  const log = join(r.cwd, "rpc-events.jsonl");
  await until(() => existsSync(log) && readFileSync(log, "utf8").includes('"type":"prompt"'));
  await r.control("pause", "w1");
  const signal = AbortSignal.timeout(6000);
  while ((await r.status("w1")).details.jobs[0]?.status !== "paused") await delay(20, undefined, { signal });
  const result = await r.wait(["w1", "w2"], undefined, "any");
  assert.deepEqual(result.details.ids, []);
  assert.deepEqual([...result.details.skippedIds].sort(), ["w1", "w2"]);
  assert.deepEqual(result.details.pendingIds ?? [], []);
});

test("fake RPC cancellation is permanent while paused or queued to resume", { skip: process.platform === "win32", timeout: 15000 }, async (t) => {
  for (const queuedResume of [false, true]) {
    await t.test(queuedResume ? "resuming" : "paused", async (t) => {
      const r = runtime(t, {}, true);
      await r.execute({ tasks: [{ task: "first task", role: "builder" }] });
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
        await r.execute({ tasks: [{ task: "after cancel", role: "builder" }] });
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
  await r.execute({ tasks: [{ task: "synthesis task", role: "builder" }] });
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
  await r.execute({ tasks: [{ task: "deadline task", role: "builder", timeoutMs: 1200 }] });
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
  await r.execute({ tasks: [{ task: "exit while paused", role: "builder" }] });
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

async function isolatedRuntime(t: TestContext, release = true, setupCommand: string | null = null) {
  const r = runtime(t, {}, true);
  const load = delegateConfigLoader.load.bind(delegateConfigLoader);
  let enabled = true;
  t.mock.method(delegateConfigLoader, "load", async (ctx: ExtensionToolContext) => {
    const loaded = await load(ctx);
    const config = loaded.config;
    return { ...loaded, config: {
      ...config, features: { ...config.features, worktree: enabled },
      isolation: { ...config.isolation, setupCommand, initialPoolSize: 0, maxPoolSize: 1 },
    } };
  });
  await r.start();
  assert.ok(r.activeTools().includes("delegate_apply"));
  await assert.rejects(r.execute({ tasks: [isolated] }), /inside a Git work tree/);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: r.cwd });
  git("init", "-q");
  writeFileSync(join(r.cwd, "tracked"), "initial\n");
  if (release) writeFileSync(join(r.cwd, "release-workers"), "");
  git("add", "tracked", ...(release ? ["release-workers"] : []));
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base");
  await r.start();
  const tree = join(r.cwd, ".git", "delegate-worktrees", "1");
  return { ...r, tree, lock: tree + ".lock", disable: async () => { enabled = false; await r.start(); } };
}

test("a reviewer can read only direct after results, without preloading the bodies", { skip: process.platform === "win32", timeout: 20000 }, async (t) => {
  const r = runtime(t, {}, true);
  writeFileSync(join(r.cwd, "release-workers"), "");
  await r.execute({ tasks: [
    { name: "root", role: "builder", task: "private root" },
    { name: "a", role: "builder", task: "first", after: ["root"] },
    { name: "b", role: "builder", task: "second", outputSchema: { type: "object" } },
    { role: "reviewer", task: "read direct results", after: ["a", "b"] },
  ] });
  await r.wait();
  const events = readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const prompt = events.find(e => e.message?.endsWith("read direct results")).message;
  assert.match(prompt, /delegate_read_result.*w2.*first.*w3.*second/s);
  assert.doesNotMatch(prompt, /continued evidence|private root|structured_output_error/);
  const event = events.find(e => e.type === "reads");
  assert.match(event.reads[0], /direct after dependencies/);
  assert.match(event.reads[1], /Job w2.*continued evidence/s);
  assert.match(event.reads[2], /Job w3.*structured_output_error/s);
  assert.ok(event.args.includes("--no-extensions") && event.args.includes("--no-mcp"));
  assert.ok(event.args.includes("read,grep,find,ls,delegate_read_result"));
  await until(() => !existsSync(event.path));
});

const isolated = { task: "write in isolation", role: "builder", isolation: "worktree" };
const unix = { skip: process.platform === "win32", timeout: 20000 };

test("a forward review chain uses one tree and applies through its original owner", unix, async (t) => {
  const r = await isolatedRuntime(t);
  const review = { role: "reviewer", task: "inspect", isolation: { from: "build" } };
  await assert.rejects(r.execute({ tasks: [review, { ...isolated, name: "build", after: ["inspect"] }, { ...review, name: "inspect" }] }), /cycle/);
  await assert.rejects(r.execute({ tasks: [review, { ...isolated, name: "build", isolation: undefined }] }), /no isolated/);
  await assert.rejects(r.execute({ tasks: [{ ...review, isolation: { from: "" } }] }), /isolation must/);
  await r.execute({ tasks: [{ ...review, name: "review" }, { ...isolated, name: "build" },
    { ...isolated, isolation: { from: "review" } }] });
  await r.wait();
  for (const id of ["w1", "w2", "w3"]) assert.equal((await r.status(id)).details.jobs[0].status, "ok");
  await assert.rejects(r.apply("w3"), /no retained/);
  await r.execute({ tasks: [{ ...review, isolation: { from: "w3" } }] });
  await assert.rejects(r.apply("w2"), /in use/);
  await r.wait();
  assert.ok(!existsSync(join(r.cwd, "rpc-events.jsonl")));
  await r.apply("w2");
  const events = readFileSync(join(r.cwd, "rpc-events.jsonl"), "utf8").trim().split("\n");
  assert.equal(new Set(events.map(line => JSON.parse(line).pid)).size, 4);
  await assert.rejects(r.execute({ tasks: [{ ...review, isolation: { from: "w3" } }] }), /no retained/);
});

test("isolated jobs retain changes, unblock waits, and reuse slots on apply or cancel", unix, async (t) => {
  const r = await isolatedRuntime(t);
  await r.execute({ tasks: [isolated] });
  const result = await r.wait(["w1"]);
  assert.match(result.content[0].text, /worktree: .*delegate-worktrees\/1/);
  const status = (await r.status("w1")).details.jobs[0];
  assert.equal(status.worktree, r.tree);
  assert.equal(status.changes.files[0].path, "rpc-events.jsonl");
  assert.ok(existsSync(r.lock));
  const log = join(r.cwd, "rpc-events.jsonl");
  assert.ok(!existsSync(log));
  await r.execute({ tasks: [isolated] });
  assert.match((await r.wait(["w2"])).content[0].text, /No free worktree/);
  assert.equal((await r.status("w2")).details.jobs[0].reason, "no free worktree");
  writeFileSync(join(r.tree, "tracked"), "edited\n");
  await r.apply("w1", ["tracked"], false);
  assert.equal(readFileSync(join(r.cwd, "tracked"), "utf8"), "edited\n");
  assert.ok(existsSync(r.lock));
  assert.ok(!existsSync(log));
  writeFileSync(log, "conflict");
  await assert.rejects(r.apply("w1", ["rpc-events.jsonl"]));
  assert.ok(existsSync(r.lock));
  rmSync(log);
  await r.apply("w1", ["rpc-events.jsonl"]);
  assert.ok(existsSync(log));
  await assert.rejects(r.apply("w1"), /no retained worktree/);
  assert.match((await r.wait(["w2"])).content[0].text, /status: ok/);
  assert.equal((await r.control("cancel", "w2")).details.status, "released");
  assert.equal((await r.status("w2")).details.jobs[0].status, "ok");
  assert.ok(!existsSync(r.lock));
  await r.execute({ tasks: [isolated] });
  await r.wait(["w3"]);
  assert.ok(existsSync(r.lock));
  await r.disable();
  assert.ok(!existsSync(r.lock));
  assert.ok(!r.activeTools().includes("delegate_apply"));
  await assert.rejects(r.execute({ tasks: [isolated] }), /isolation is disabled/);
});

test("preparation does not block the active worker slot, and cancellation stops setup", unix, async (t) => {
  const r = await isolatedRuntime(t, true, "touch preparing; sleep 30");
  await r.execute({ tasks: [{ ...isolated, role: "implementer" }] });
  await until(() => existsSync(join(r.tree, "preparing")));
  assert.equal((await r.status("w1")).details.jobs[0].status, "preparing");
  await r.execute({ tasks: [{ task: "ordinary", role: "builder" }] });
  assert.match((await r.wait(["w2"])).content[0].text, /status: ok/);
  await r.control("cancel", "w1");
  assert.match((await r.wait(["w1"])).content[0].text, /status: cancelled/);
  assert.ok(!existsSync(r.lock));
});

test("cancelled, timed out and failed workers release their worktrees", unix, async (t) => {
  const r = await isolatedRuntime(t, false);
  await r.execute({ tasks: [isolated] });
  await until(() => existsSync(join(r.tree, "rpc-events.jsonl")));
  await r.control("cancel", "w1");
  assert.match((await r.wait(["w1"])).content[0].text, /status: cancelled/);
  assert.ok(!existsSync(r.lock));
  await r.execute({ tasks: [{ ...isolated, timeoutMs: 1 }] });
  assert.match((await r.wait(["w2"])).content[0].text, /status: timed out/);
  assert.ok(!existsSync(r.lock));
  process.env.PI_DELEGATE_PI_BIN = join(r.cwd, "missing");
  await r.execute({ tasks: [isolated] });
  const result = (await r.wait(["w3"])).content[0].text;
  assert.match(result, /status: error/);
  assert.doesNotMatch(result, /worktree:/);
  assert.ok(!existsSync(r.lock));
  const follow = { ...isolated, isolation: { from: "failed" } };
  await r.execute({ tasks: [{ ...isolated, name: "failed" }, follow, { ...follow, onFailure: "run" }] });
  await r.wait();
  assert.equal((await r.status("w5")).details.jobs[0].status, "skipped");
  assert.match((await r.wait(["w6"])).content[0].text, /no retained worktree/);
});

test("eviction from the last 50 jobs releases the retained slot", unix, async (t) => {
  const r = await isolatedRuntime(t);
  await r.execute({ tasks: [isolated] });
  await r.wait(["w1"]);
  assert.ok(existsSync(r.lock));
  process.env.PI_DELEGATE_PI_BIN = join(r.cwd, "missing");
  const { details } = await r.execute({ tasks: Array.from({ length: 50 }, () => ({ task: "job", role: "builder" })) });
  await r.wait(details.ids);
  await until(() => !existsSync(r.lock));
  assert.deepEqual((await r.status("w1")).details.jobs, []);
});
