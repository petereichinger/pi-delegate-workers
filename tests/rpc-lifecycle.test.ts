import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { ADVISOR_TIERS_ENV, ADVISOR_TOOL } from "../extensions/advisor.ts";
import { runTask } from "../extensions/index.ts";
import { createRpcWorker } from "../extensions/rpc-worker.ts";
import { createRpcUiDialogQueue } from "../extensions/ui-dialog-queue.ts";

const fixture = fileURLToPath(new URL("./fixtures/fake-rpc-worker.mjs", import.meta.url));

function fakeWorker(scenario: string, uiOptions: Record<string, unknown> = {}) {
  return createRpcWorker({
    cwd: process.cwd(),
    tools: ["read"],
    ...uiOptions,
    spawnWorker: (_bin, args, options) => spawn(process.execPath, [fixture, scenario, ...args], options),
  });
}

test("worker Bash permission requests use the parent callback, not an ordinary selector", { timeout: 5000 }, async () => {
  const calls: unknown[] = [];
  const worker = fakeWorker("parent-bash", {
    uiPrefix: "w3", ui: { select: () => assert.fail("Protocol request must not be shown") },
    parentBash: async ({ command, environment, shellEnvironment, cwd, worker, startupEnv, signal }: Parameters<NonNullable<Parameters<typeof createRpcWorker>[0]["parentBash"]>>[0]) => {
      calls.push({ command, environment, shellEnvironment, cwd, worker });
      assert.equal(startupEnv.PI_TOOL_GUARD_PARENT_BASH_V1, "1");
      assert.equal(signal.aborted, false);
      return "allow";
    },
  });
  const incompatible = fakeWorker("unavailable-parent-bash");
  try {
    assert.equal((await worker.prompt("start")).text, "allow");
    assert.equal((await incompatible.prompt("start")).text, "unavailable");
    assert.deepEqual(calls, [{ command: "tool inspect", environment: "a".repeat(64), shellEnvironment: { PATH: "/bin" }, cwd: process.cwd(), worker: "w3" }]);
  } finally {
    worker.dispose();
    incompatible.dispose();
  }
});

test("real RPC stream handles two prompts, malformed records, usage, and text limits", { timeout: 5000 }, async () => {
  const worker = fakeWorker("normal");
  try {
    const events: string[] = [];
    const investigation = await worker.prompt("investigate", {
      maxTextChars: 12,
      onEvent: (event) => events.push(event.type),
      signal: AbortSignal.timeout(3000),
    });
    const synthesis = await worker.prompt("summarize", { signal: AbortSignal.timeout(3000) });

    assert.deepEqual(investigation, { text: "first:\u2028xxxxx", truncated: true });
    assert.deepEqual(synthesis, { text: "summary", truncated: false });
    assert.deepEqual(events.filter((event) => event === "agent_settled"), ["agent_settled"]);
    assert.ok(events.indexOf("agent_end") < events.indexOf("agent_settled"));
    assert.equal(worker.getUsage().totalTokens, 15);
    assert.equal(worker.getUsage().cost.total, 0.015);
  } finally {
    worker.dispose();
  }
});

test("real RPC synthesis transport failure reports the error and investigation fallback", { timeout: 5000 }, async () => {
  const ctx = {
    cwd: process.cwd(),
    ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
  } as any;
  const result = await runTask(
    ctx,
    new Map(),
    { task: "investigate", profile: "balanced", modelSetSource: "none" },
    "w1",
    {
      uiDialogQueue: createRpcUiDialogQueue(),
      reportInputStatus: () => undefined,
      createWorker: (options) => createRpcWorker({
        ...options,
        spawnWorker: (_bin, args, spawnOptions) => spawn(
          process.execPath,
          [fixture, "second-error", ...args],
          spawnOptions,
        ),
      }),
    },
  );

  assert.equal(result.ok, false);
  assert.match(result.output, /Synthesis failed: prompt rejected/);
  assert.ok(result.output.includes(`first:\u2028${"x".repeat(50)}`));
  assert.equal(result.usage.totalTokens, 10);
});

for (const phase of ["investigation", "synthesis"] as const) {
  for (const errorEvent of ["message-end", "agent-end"] as const) {
    test(`real RPC ${phase} error reported by ${errorEvent} preserves partial output and fails the task`, { timeout: 5000 }, async () => {
      const ctx = {
        cwd: process.cwd(),
        ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
      } as any;
      let prompts = 0;
      const result = await runTask(
        ctx,
        new Map(),
        { task: "investigate", profile: "balanced", modelSetSource: "none" },
        "w1",
        {
          uiDialogQueue: createRpcUiDialogQueue(),
          reportInputStatus: () => undefined,
          createWorker: (options) => {
            const worker = createRpcWorker({
              ...options,
              spawnWorker: (_bin, args, spawnOptions) => spawn(
                process.execPath,
                [fixture, `${phase}-error-${errorEvent}`, ...args],
                spawnOptions,
              ),
            });
            return {
              ...worker,
              prompt: (...args) => {
                prompts++;
                return worker.prompt(...args);
              },
            };
          },
        },
      );

      assert.equal(prompts, phase === "investigation" ? 1 : 2);
      assert.equal(result.ok, false);
      assert.equal(result.cancelled, false);
      assert.equal(result.timedOut, false);
      assert.match(result.output, /provider quota exceeded/);
      assert.match(result.output, phase === "investigation" ? /partial investigation findings/ : /partial summary findings/);
      assert.equal(result.rawOutput, phase === "investigation"
        ? "partial investigation findings"
        : `first:\u2028${"x".repeat(50)}`);
      assert.equal(result.usage.totalTokens, phase === "investigation" ? 10 : 15);
    });
  }
}

for (const scenario of ["retry", "output-limit"] as const) {
  test(`RPC prompt handles ${scenario} at settlement`, { timeout: 5000 }, async () => {
    const worker = createRpcWorker({
      cwd: process.cwd(),
      tools: ["read"],
      spawnWorker: (_bin, args, spawnOptions) => spawn(process.execPath, [fixture, scenario, ...args], spawnOptions),
    });
    try {
      const prompt = worker.prompt("investigate", { signal: AbortSignal.timeout(3000) });
      if (scenario === "retry") {
        assert.deepEqual(await prompt, { text: "recovered", truncated: false });
      } else {
        await assert.rejects(prompt, /Worker model reached its output limit/);
      }
    } finally {
      worker.dispose();
    }
  });
}

test("nested worker widget updates stay under their parent and clear on completion", { timeout: 5000 }, async () => {
  const widgets: Array<string[] | undefined> = [];
  const ctx = {
    cwd: process.cwd(),
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      setWidget: (_key: string, lines?: string[]) => { widgets.push(lines); },
    },
  } as any;
  const result = await runTask(
    ctx, new Map(),
    { task: "parent", profile: "balanced", modelSetSource: "none" }, "w1",
    {
      uiDialogQueue: createRpcUiDialogQueue(),
      reportInputStatus: () => undefined,
      createWorker: (options) => createRpcWorker({
        ...options,
        spawnWorker: (_bin, args, spawnOptions) => spawn(process.execPath, [fixture, "widget", ...args], spawnOptions),
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.ok(widgets.some((lines) => lines?.some((line) => line === "w1.1 Goal: child")));
  assert.equal(widgets.at(-1), undefined);
});

test("background agents forward dialogs through the shared queue without changing the parent editor", { timeout: 5000 }, async () => {
  const queue = createRpcUiDialogQueue();
  const confirmations: Array<[string, string]> = [];
  const editorChanges: string[] = [];
  const statuses: boolean[] = [];
  const ctx = {
    cwd: process.cwd(),
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      setWidget: () => undefined,
      setEditorText: (text: string) => { editorChanges.push(text); },
      confirm: async (title: string, message: string) => { confirmations.push([title, message]); return true; },
    },
  } as any;
  const result = await runTask(
    ctx, new Map(),
    { task: "requires approval", profile: "balanced", modelSetSource: "none" }, "w1",
    {
      background: true,
      uiDialogQueue: queue,
      reportInputStatus: (active) => { statuses.push(active); },
      createWorker: (options) => {
        assert.equal(options.uiDialogQueue, queue);
        assert.equal(options.maxDepth, 1);
        assert.equal(options.tools.includes("delegate_tasks"), false);
        assert.equal(options.enforceTools, true);
        return createRpcWorker({
          ...options,
          spawnWorker: (_bin, args, spawnOptions) => spawn(process.execPath, [fixture, "background-dialog", ...args], spawnOptions),
        });
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.output, "confirmed");
  assert.deepEqual(confirmations, [["[w1] Approve", "Continue?"], ["[w1] Approve", "Continue?"]]);
  assert.deepEqual(statuses, [true, false, true, false]);
  assert.deepEqual(editorChanges, []);
});

test("RPC prompt rejection reports the matching command error", { timeout: 5000 }, async () => {
  const worker = fakeWorker("error");
  try {
    await assert.rejects(worker.prompt("reject", { signal: AbortSignal.timeout(3000) }), /prompt rejected/);
  } finally {
    worker.dispose();
  }
});

test("RPC startup failure rejects the prompt", { timeout: 5000 }, async () => {
  const missingBinary = fileURLToPath(new URL("./fixtures/no-such-pi-binary", import.meta.url));
  const worker = createRpcWorker({
    cwd: process.cwd(),
    tools: ["read"],
    spawnWorker: (_bin, args, options) => spawn(missingBinary, args, options),
  });
  try {
    await assert.rejects(worker.prompt("start", { signal: AbortSignal.timeout(3000) }), /ENOENT/);
  } finally {
    worker.dispose();
  }
});

test("unexpected RPC exit reports bounded stderr", { timeout: 5000 }, async () => {
  const worker = fakeWorker("exit");
  try {
    await assert.rejects(
      worker.prompt("exit", { signal: AbortSignal.timeout(3000) }),
      (error: Error) => {
        assert.match(error.message, /^\[earlier stderr truncated\]/);
        assert.ok(error.message.endsWith("failure at end"));
        assert.ok(error.message.length <= 8_250);
        return true;
      },
    );
  } finally {
    worker.dispose();
  }
});

test("RPC abort is sent to the child and rejects the active prompt", { timeout: 5000 }, async () => {
  const controller = new AbortController();
  let receivedAbort: () => void = () => undefined;
  const abortedByChild = new Promise<void>((resolve) => { receivedAbort = resolve; });
  const worker = fakeWorker("stall", {
    ui: { notify: (message: string) => { if (message.includes("abort received")) receivedAbort(); } },
  });
  try {
    const result = worker.prompt("stall", { signal: controller.signal });
    controller.abort();
    await assert.rejects(result, /Worker prompt aborted/);
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        abortedByChild,
        new Promise<never>((_resolve, reject) => {
          abortTimer = setTimeout(() => reject(new Error("abort not sent")), 3000);
        }),
      ]);
    } finally {
      clearTimeout(abortTimer);
    }
  } finally {
    worker.dispose();
  }
});

test("an aborted prompt cannot be followed until the old run settles", { timeout: 5000 }, async () => {
  const controller = new AbortController();
  let oldSettled!: () => void;
  const settled = new Promise<void>((resolve) => { oldSettled = resolve; });
  const worker = fakeWorker("late-settle", {
    ui: { notify: (message: string) => { if (message === "[delegate worker] old settled") oldSettled(); } },
  });
  try {
    const first = worker.prompt("first", { signal: controller.signal });
    controller.abort();
    await assert.rejects(first, /Worker prompt aborted/);
    await assert.rejects(worker.prompt("too early"), /waiting for an aborted prompt to settle/);
    await settled;
    assert.deepEqual(await worker.prompt("second", { signal: AbortSignal.timeout(3000) }), {
      text: "summary", truncated: false,
    });
  } finally {
    worker.dispose();
  }
});

for (const scenario of ["interrupt-settle-last", "interrupt-settle-first"] as const) {
  test(`RPC interruption waits for settlement and the latest abort acknowledgement: ${scenario}`, { timeout: 5000 }, async () => {
    let firstAck!: () => void;
    let secondStage!: () => void;
    const firstAcknowledged = new Promise<void>((resolve) => { firstAck = resolve; });
    const secondReached = new Promise<void>((resolve) => { secondStage = resolve; });
    const worker = fakeWorker(scenario, {
      ui: { notify: (message: string) => {
        if (message.endsWith("first abort acknowledged")) firstAck();
        if (message.endsWith("second abort acknowledged") || message.endsWith("settled before abort acknowledgement")) secondStage();
      } },
    });
    try {
      const prompt = worker.prompt("first");
      const rejected = assert.rejects(prompt, (error: any) => {
        assert.equal(error.name, "RpcPromptInterruptedError");
        assert.deepEqual(error.output, { text: "partial findings", truncated: false });
        return true;
      });
      let finished = false;
      const interrupted = worker.interrupt();
      void interrupted.then(() => { finished = true; }, () => { finished = true; });
      await firstAcknowledged;
      assert.equal(finished, false);
      await assert.rejects(worker.prompt("too early"), /interruption is in progress/);
      await secondReached;
      assert.equal(finished, false);
      assert.deepEqual(await interrupted, { text: "partial findings", truncated: false });
      await rejected;
      assert.deepEqual(await worker.prompt("follow-on", { signal: AbortSignal.timeout(3000) }), {
        text: "summary", truncated: false,
      });
    } finally {
      worker.dispose();
    }
  });
}

for (const disposition of ["handled", "rejected"] as const) {
  test(`RPC interruption completes after ${disposition} preflight without settlement`, { timeout: 5000 }, async () => {
    const worker = fakeWorker(`interrupt-${disposition}`);
    try {
      const prompt = worker.prompt("first");
      const rejected = assert.rejects(prompt, { name: "RpcPromptInterruptedError" });
      assert.deepEqual(await worker.interrupt(), { text: "", truncated: false });
      await rejected;
      assert.deepEqual(await worker.prompt("follow-on", { signal: AbortSignal.timeout(3000) }), {
        text: "summary", truncated: false,
      });
    } finally {
      worker.dispose();
    }
  });
}

test("interruption cancels the open dialog and discards a late response to the same dialog ID", { timeout: 5000 }, async () => {
  const dialogs: Array<{ signal: AbortSignal; answer: (confirmed: boolean) => void }> = [];
  let dialogOpened!: () => void;
  const waitForDialog = () => new Promise<void>((resolve) => { dialogOpened = resolve; });
  const worker = fakeWorker("interrupt-dialog", {
    ui: { confirm: (_title: string, _message: string, { signal }: { signal: AbortSignal }) => new Promise<boolean>((answer) => {
      dialogs.push({ signal, answer });
      dialogOpened();
    }) },
  });
  try {
    const firstDialog = waitForDialog();
    const rejected = assert.rejects(worker.prompt("first"), { name: "RpcPromptInterruptedError" });
    await firstDialog;
    await worker.interrupt();
    await rejected;
    assert.equal(dialogs[0]!.signal.aborted, true);

    const secondDialog = waitForDialog();
    const resumed = worker.prompt("follow-on");
    await secondDialog;
    assert.equal(dialogs[1]!.signal.aborted, false);
    dialogs[0]!.answer(true);
    await Promise.resolve();
    dialogs[1]!.answer(false);
    assert.deepEqual(await resumed, { text: "declined", truncated: false });
  } finally {
    worker.dispose();
  }
});

test("an interruption handshake failure closes the worker instead of allowing resume", { timeout: 5000 }, async () => {
  const worker = fakeWorker("interrupt-stop-failure");
  try {
    const rejected = assert.rejects(worker.prompt("first"), /cannot clear queue/);
    await assert.rejects(worker.interrupt(), /cannot clear queue/);
    await rejected;
    assert.equal(worker.closed.aborted, true);
    await assert.rejects(worker.prompt("follow-on"), /Worker is not running/);
  } finally {
    worker.dispose();
  }
});

test("oversized unfinished RPC records fail the prompt and stop the child", { timeout: 8000 }, async () => {
  let child: ChildProcessWithoutNullStreams | undefined;
  const worker = createRpcWorker({
    cwd: process.cwd(),
    tools: ["read"],
    spawnWorker: (_bin, args, options) => {
      child = spawn(process.execPath, [fixture, "oversized", ...args], options);
      return child;
    },
  });
  try {
    await assert.rejects(worker.prompt("large", { signal: AbortSignal.timeout(6000) }), /RPC record exceeds 16777216 bytes/);
    assert.equal(child?.killed, true);
  } finally {
    worker.dispose();
  }
});

test("real RPC worker deadline reports timeout and stops the child", { timeout: 5000 }, async () => {
  const ctx = {
    cwd: process.cwd(),
    ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
  } as any;
  let child: ChildProcessWithoutNullStreams | undefined;
  const result = await runTask(
    ctx,
    new Map(),
    { task: "stall", profile: "balanced", modelSetSource: "none", timeoutMs: 250 },
    "w2",
    {
      uiDialogQueue: createRpcUiDialogQueue(),
      reportInputStatus: () => undefined,
      createWorker: (options) => createRpcWorker({
        ...options,
        spawnWorker: (_bin, args, spawnOptions) => {
          child = spawn(process.execPath, [fixture, "stall", ...args], spawnOptions);
          return child;
        },
      }),
    },
  );

  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.equal(child?.killed, true);
});

test("disposing an active RPC worker terminates its child", { timeout: 5000 }, async () => {
  let child: ChildProcessWithoutNullStreams | undefined;
  const worker = createRpcWorker({
    cwd: process.cwd(),
    tools: ["read"],
    spawnWorker: (_bin, args, options) => {
      child = spawn(process.execPath, [fixture, "stall", ...args], options);
      return child;
    },
  });
  const prompt = worker.prompt("stall", { signal: AbortSignal.timeout(3000) });
  worker.dispose();
  await assert.rejects(prompt, /Worker disposed/);
  assert.equal(child?.killed, true);
});

test("disposing a worker dismisses its open dialog and releases the shared queue", { timeout: 5000 }, async () => {
  const queue = createRpcUiDialogQueue();
  let opened!: () => void;
  const dialogOpened = new Promise<void>((resolve) => { opened = resolve; });
  const statuses: boolean[] = [];
  const stalled = fakeWorker("dialog", {
    uiDialogQueue: queue,
    reportInputStatus: (active: boolean) => { statuses.push(active); },
    ui: {
      confirm: (_title: string, _message: string, options: { signal: AbortSignal }) => new Promise<boolean>((resolve) => {
        opened();
        options.signal.addEventListener("abort", () => resolve(false), { once: true });
      }),
    },
  });
  const next = fakeWorker("dialog", {
    uiDialogQueue: queue,
    ui: { confirm: async () => true },
  });
  try {
    const pending = stalled.prompt("ask", { signal: AbortSignal.timeout(3000) });
    await dialogOpened;
    const succeeding = next.prompt("ask", { signal: AbortSignal.timeout(3000) });
    stalled.dispose();
    await assert.rejects(pending, /Worker disposed/);
    assert.deepEqual(await succeeding, { text: "confirmed", truncated: false });
    assert.deepEqual(statuses, [true, false]);
  } finally {
    stalled.dispose();
    next.dispose();
  }
});

test("nested workers inherit coordinator identity, but depth-two workers cannot delegate", { timeout: 5000 }, async () => {
  const previousGuard = process.env.PI_DELEGATE_TOOL_GUARD;
  process.env.PI_DELEGATE_TOOL_GUARD = "0";
  const launches: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const spawnWorker = (_bin: string, args: string[], options: { cwd: string; stdio: ["pipe", "pipe", "pipe"]; env?: NodeJS.ProcessEnv }) => {
    launches.push({ args, env: options.env });
    return spawn(process.execPath, [fixture, "stall"], options);
  };
  const parent = createRpcWorker({
    cwd: process.cwd(), tools: ["read", "delegate_tasks"], coordinatorEndpoint: "endpoint",
    workerToken: "token-one", workerDepth: 1, maxDepth: 2, uiPrefix: "w5", spawnWorker,
  });
  const child = createRpcWorker({
    cwd: process.cwd(), tools: ["read"], coordinatorEndpoint: "endpoint",
    workerToken: "token-two", workerDepth: 2, maxDepth: 2, spawnWorker,
  });
  try {
    assert.equal(launches[0]!.args.includes("--extension"), true);
    assert.equal(launches[1]!.args.includes("--extension"), false);
    assert.equal(launches[0]!.env?.PI_DELEGATE_WORKER_DEPTH, "1");
    assert.equal(launches[1]!.env?.PI_DELEGATE_WORKER_DEPTH, "2");
    assert.equal(launches[0]!.env?.PI_DELEGATE_WORKER_TOKEN, "token-one");
    assert.equal(launches[0]!.env?.PI_DELEGATE_PARENT_WORKER_ID, "w5");
    assert.equal(launches[1]!.env?.PI_DELEGATE_WORKER_TOKEN, "token-two");
  } finally {
    parent.dispose();
    child.dispose();
    if (previousGuard === undefined) delete process.env.PI_DELEGATE_TOOL_GUARD;
    else process.env.PI_DELEGATE_TOOL_GUARD = previousGuard;
  }
});

test("worker launches pass only the worker's advisor tiers, even without nested delegation", () => {
  const previous = process.env[ADVISOR_TIERS_ENV];
  process.env[ADVISOR_TIERS_ENV] = "stale-tiers";
  const advisorTiers = [{ id: "review", model: "test/advisor" }];
  const launches: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const options: Parameters<typeof createRpcWorker>[0] = {
    cwd: process.cwd(), tools: ["read"], coordinatorEndpoint: "endpoint",
    workerToken: "worker-token", workerDepth: 2, maxDepth: 2,
    spawnWorker(_bin, args, spawnOptions) {
      launches.push({ args, env: spawnOptions.env });
      return spawn(process.execPath, [fixture, "stall"], spawnOptions);
    },
  };
  const workers: ReturnType<typeof createRpcWorker>[] = [];
  try {
    workers.push(createRpcWorker({ ...options, tools: ["read", ADVISOR_TOOL], advisorTiers }));
    workers.push(createRpcWorker(options));
    const [eligible, ineligible] = launches;
    assert.equal(eligible!.env?.[ADVISOR_TIERS_ENV], JSON.stringify(advisorTiers));
    assert.equal(ineligible!.env?.[ADVISOR_TIERS_ENV], undefined);
    assert.ok(eligible!.args.some((arg) => /extensions[/\\\\]index\.ts$/.test(arg)));
    assert.ok(!ineligible!.args.some((arg) => /extensions[/\\\\]index\.ts$/.test(arg)));
    assert.equal(eligible!.args[eligible!.args.indexOf("--tools") + 1], `read,${ADVISOR_TOOL}`);
  } finally {
    for (const worker of workers) worker.dispose();
    if (previous === undefined) delete process.env[ADVISOR_TIERS_ENV];
    else process.env[ADVISOR_TIERS_ENV] = previous;
  }
});

test("RPC dialog is forwarded and its response reaches the worker", { timeout: 5000 }, async () => {
  const statuses: boolean[] = [];
  const worker = fakeWorker("dialog", {
    uiPrefix: "w5",
    uiDialogQueue: createRpcUiDialogQueue(),
    reportInputStatus: (active: boolean) => { statuses.push(active); },
    ui: {
      confirm: async (title: string, message: string) => {
        assert.equal(title, "[w5] Approve");
        assert.equal(message, "Continue?");
        return true;
      },
    },
  });
  try {
    assert.deepEqual(
      await worker.prompt("ask", { signal: AbortSignal.timeout(3000) }),
      { text: "confirmed", truncated: false },
    );
    assert.deepEqual(statuses, [true, false]);
  } finally {
    worker.dispose();
  }
});
