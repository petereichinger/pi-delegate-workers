import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { gitEnvironment } from "./worktree-git.ts";
import { fileURLToPath } from "node:url";
import type { Usage } from "@earendil-works/pi-ai";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { ADVISOR_TIERS_ENV } from "./advisor.ts";
import { FEATURES_ENV, type DelegateTierConfig, type FeatureFlags, type ThinkingLevel } from "./config.ts";
import type { RpcUiDialogQueue } from "./ui-dialog-queue.ts";
import type { PredecessorResult } from "./read-result.ts";
import { openWorkerFile, openWorkerHistory } from "./worker-history.ts";
import { READ_ONLY_TOOLS, READ_RESULT } from "./worker-roles.ts";

export type RpcEvent = any;

const MAX_STDERR_CHARS = 8_192;
const MAX_RPC_RECORD_BYTES = 16 * 1024 * 1024;
const INTERRUPTION_TIMEOUT_MS = 30_000;
export const MAX_INVESTIGATION_TEXT_CHARS = 32_768;
export const MAX_SYNTHESIS_TEXT_CHARS = 16_384;

type StderrBuffer = { text: string; truncated: boolean };

export function appendStderr(buffer: StderrBuffer, chunk: string): StderrBuffer {
  const truncated = buffer.truncated || buffer.text.length + chunk.length > MAX_STDERR_CHARS;
  return {
    text: (buffer.text + chunk.slice(-MAX_STDERR_CHARS)).slice(-MAX_STDERR_CHARS),
    truncated,
  };
}

function stderrDetail(buffer: StderrBuffer): string {
  return `${buffer.truncated ? "[earlier stderr truncated]\n" : ""}${buffer.text.trim()}`;
}

type PromptOutput = { text: string; truncated?: boolean };

export class RpcPromptError extends Error {
  readonly output: PromptOutput;

  constructor(message: string, output: PromptOutput) {
    super(message);
    this.output = output;
  }
}

export class RpcPromptInterruptedError extends RpcPromptError {
  constructor(output: PromptOutput) {
    super("Worker prompt interrupted", output);
    this.name = "RpcPromptInterruptedError";
  }
}

export type RpcWorker = {
  readonly closed: AbortSignal;
  interrupt(): Promise<{ text: string; truncated: boolean }>;
  steer(message: string, signal?: AbortSignal): Promise<"queued" | "handled">;
  prompt(
    message: string,
    options?: { onEvent?: (event: RpcEvent) => void; signal?: AbortSignal; maxTextChars?: number }
  ): Promise<PromptOutput>;
  getUsage(): Usage;
  abort(): void;
  dispose(): void | Promise<void>;
};

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
  };
}

export function addUsage(left: Usage, right: Usage): Usage {
  const usage: Usage = {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    totalTokens: left.totalTokens + right.totalTokens,
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
    },
  };

  if (left.cacheWrite1h !== undefined || right.cacheWrite1h !== undefined) {
    usage.cacheWrite1h = (left.cacheWrite1h ?? 0) + (right.cacheWrite1h ?? 0);
  }
  if (left.reasoning !== undefined || right.reasoning !== undefined) {
    usage.reasoning = (left.reasoning ?? 0) + (right.reasoning ?? 0);
  }

  return usage;
}

export function sumUsage(usages: Iterable<Usage>): Usage {
  let total = emptyUsage();
  for (const usage of usages) total = addUsage(total, usage);
  return total;
}

export function getRpcEventUsage(event: RpcEvent): Usage | undefined {
  if (event.type === "message_end") return event.message?.usage;
  if (event.type === "compaction_end") return event.result?.usage;
  return undefined;
}

type RpcUi = {
  select?: (title: string, options: string[], optionsArg?: any) => Promise<string | undefined>;
  confirm?: (title: string, message: string, optionsArg?: any) => Promise<boolean>;
  input?: (title: string, placeholder?: string, optionsArg?: any) => Promise<string | undefined>;
  editor?: (title: string, prefill?: string, optionsArg?: any) => Promise<string | undefined>;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  setStatus?: (key: string, text?: string) => void;
  setWidget?: (key: string, lines?: string[], optionsArg?: any) => void;
  setTitle?: (title: string) => void;
  setEditorText?: (text: string) => void;
};

type ActivePrompt = {
  id: string;
  text: string;
  truncated: boolean;
  maxTextChars: number;
  assistantFailure?: string;
  disposition?: string;
  steeringDisabled?: boolean;
  onEvent?: (event: RpcEvent) => void;
  resolve: (value: { text: string; truncated: boolean }) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

function randomId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function appendBoundedText(
  current: { text: string; truncated: boolean },
  delta: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  const remaining = Math.max(0, maxChars - current.text.length);
  return {
    text: current.text + delta.slice(0, remaining),
    truncated: current.truncated || delta.length > remaining,
  };
}

export async function withInputStatus<T>(
  report: ((active: boolean, label?: string) => void) | undefined,
  label: string,
  action: () => Promise<T>,
): Promise<T> {
  try {
    report?.(true, label);
  } catch {
    // Status reporting must never prevent the worker dialog.
  }

  try {
    return await action();
  } finally {
    try {
      report?.(false);
    } catch {
      // Keep the dialog result authoritative if status cleanup fails.
    }
  }
}

function parseJsonl(
  proc: ChildProcessWithoutNullStreams,
  onEvent: (event: RpcEvent) => void,
  onOversizedRecord: () => void,
) {
  let buffer = "";
  let bufferBytes = 0;
  let stopped = false;
  proc.stdout.setEncoding("utf8");

  proc.stdout.on("data", (chunk: string) => {
    if (stopped) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.slice(start, end);
      bufferBytes += Buffer.byteLength(part, "utf8");
      if (bufferBytes > MAX_RPC_RECORD_BYTES) {
        stopped = true;
        onOversizedRecord();
        return;
      }
      buffer += part;
      if (newline === -1) return;

      let line = buffer;
      buffer = "";
      bufferBytes = 0;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) {
        try {
          onEvent(JSON.parse(line));
        } catch {
          // Ignore malformed lines from the child process.
        }
      }
      start = newline + 1;
    }
  });
}

function splitExtraArgs(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  return value.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((part) => {
    if ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"))) {
      return part.slice(1, -1);
    }
    return part;
  }) ?? [];
}

export type WorkerRoutingOptions = {
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  enforceTools?: boolean;
  nestedDelegation?: boolean;
  consultation?: boolean;
  readOnly?: boolean;
  history?: { path: string; directory: string };
};

function removeOptions(args: string[], names: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const exact = names.includes(arg);
    const assigned = names.some((name) => arg.startsWith(`${name}=`));
    if (assigned) continue;
    if (exact) {
      index++;
      continue;
    }
    result.push(arg);
  }
  return result;
}

export function buildWorkerArgs(
  tools: string[],
  routing: WorkerRoutingOptions = {},
): string[] {
  if (routing.readOnly && (!tools.length || tools.some((tool) => tool !== READ_RESULT && !READ_ONLY_TOOLS.includes(tool)))) {
    throw new Error("A read-only worker requires an allowlist of built-in file inspection tools or delegate_read_result");
  }
  let extraArgs = splitExtraArgs(process.env.PI_DELEGATE_EXTRA_ARGS);
  if (routing.readOnly) extraArgs = extraArgs.includes("--offline") ? ["--offline"] : [];
  extraArgs = removeOptions(extraArgs, ["--mode", "--session", "--session-id", "--session-dir", "--fork"])
    .filter((arg) => !["--no-session", "--continue", "-c", "--resume", "-r"].includes(arg));
  if (routing.enforceTools || routing.nestedDelegation || routing.consultation || tools.includes(READ_RESULT)) {
    extraArgs = removeOptions(extraArgs, ["--tools", "-t"]);
  }
  if (routing.model !== undefined) {
    extraArgs = removeOptions(extraArgs, ["--model", "--provider"]);
  }
  if (routing.thinkingLevel !== undefined) {
    extraArgs = removeOptions(extraArgs, ["--thinking"]);
  }

  const args = ["--mode", "rpc", ...(routing.history
    ? ["--session", routing.history.path, "--session-dir", routing.history.directory]
    : ["--no-session"]), "--tools", tools.join(",")];
  if (routing.readOnly) args.push("--no-extensions", "--no-mcp");
  else if (routing.nestedDelegation || routing.consultation) args.push("--extension", fileURLToPath(new URL("./index.ts", import.meta.url)));
  if (tools.includes(READ_RESULT)) args.push("--extension", fileURLToPath(new URL("./read-result.ts", import.meta.url)));
  args.push(...extraArgs);
  if (typeof routing.model === "string") {
    args.push("--model", routing.model);
  }
  if (typeof routing.thinkingLevel === "string") {
    args.push("--thinking", routing.thinkingLevel);
  }
  return args;
}

export function createRpcWorker(options: {
  cwd: string;
  worktree?: string;
  predecessors?: PredecessorResult[];
  tools: string[];
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  enforceTools?: boolean;
  readOnly?: boolean;
  history?: SessionMessageEntry["message"][];
  coordinatorEndpoint?: string;
  advisorTiers?: DelegateTierConfig[];
  workerToken?: string;
  workerDepth?: number;
  features?: FeatureFlags;
  ui?: RpcUi;
  uiPrefix?: string;
  onDelegateWidget?: (lines?: string[]) => void;
  onSessionEvent?: (event: RpcEvent) => void;
  onSteeringCleared?: (count: number) => void;
  uiDialogQueue?: RpcUiDialogQueue;
  dialogsOnly?: boolean;
  reportInputStatus?: (active: boolean, label?: string) => void;
  spawnWorker?: (
    bin: string,
    args: string[],
    options: { cwd: string; stdio: ["pipe", "pipe", "pipe"]; env?: NodeJS.ProcessEnv },
  ) => ChildProcessWithoutNullStreams;
}): RpcWorker {
  const bin = process.env.PI_DELEGATE_PI_BIN || "pi";
  const history = options.history?.length ? openWorkerHistory(options.cwd, options.history) : undefined;
  let snapshot: ReturnType<typeof openWorkerFile> | undefined;
  const start = () => (options.spawnWorker ?? spawn)(
    bin,
    buildWorkerArgs(options.tools, {
      model: options.model,
      thinkingLevel: options.thinkingLevel,
      enforceTools: options.enforceTools,
      readOnly: options.readOnly,
      history,
      nestedDelegation: !!options.features?.nesting && options.workerDepth === 1 && options.tools.includes("delegate_tasks"),
      consultation: !!options.coordinatorEndpoint && !!options.advisorTiers?.length,
    }),
    {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.coordinatorEndpoint || snapshot || process.env.PI_DELEGATE_RESULTS ? { env: {
        ...(options.worktree ? gitEnvironment() : process.env),
        ...(options.worktree ? { PI_DELEGATE_WORKTREE: options.worktree } : {}),
        PI_DELEGATE_RESULTS: snapshot?.path,
        PI_DELEGATE_COORDINATOR_ENDPOINT: options.coordinatorEndpoint,
        PI_DELEGATE_WORKER_TOKEN: options.workerToken,
        PI_DELEGATE_PARENT_WORKER_ID: options.uiPrefix,
        PI_DELEGATE_WORKER_DEPTH: String(options.workerDepth),
        [FEATURES_ENV]: JSON.stringify(options.features),
        [ADVISOR_TIERS_ENV]: options.advisorTiers?.length ? JSON.stringify(options.advisorTiers) : undefined,
      } } : {}),
    }
  );
  let proc: ChildProcessWithoutNullStreams;
  try {
    if (options.tools.includes(READ_RESULT)) {
      if (!options.predecessors?.length) throw new Error("No direct predecessor results available.");
      snapshot = openWorkerFile("results.json", JSON.stringify(options.predecessors));
    }
    proc = start();
  } catch (error) {
    snapshot?.dispose();
    history?.dispose();
    throw error;
  }
  if (history) proc.once("close", history.dispose);
  if (snapshot) proc.once("close", snapshot.dispose);
  const exited = options.worktree ? new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    proc.once("close", () => resolve());
  }) : undefined;

  let disposed = false;
  let awaitingAbortedSettle: string | undefined;
  let dialogController = new AbortController();
  const closedController = new AbortController();
  let interruption: {
    prompt: ActivePrompt;
    clearId: string;
    abortId?: string;
    abortAcknowledged: boolean;
    abortBeforeStart: boolean;
    settled: boolean;
    resolve: (output: { text: string; truncated: boolean }) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    promise: Promise<{ text: string; truncated: boolean }>;
  } | undefined;
  let stderr: StderrBuffer = { text: "", truncated: false };
  let activePrompt: ActivePrompt | undefined;
  let usage = emptyUsage();
  const pendingDialogs = new Set<string>();
  const pendingSteers = new Map<string, { resolve: (value: "queued" | "handled") => void; reject: (error: Error) => void; cleanup: () => void }>();

  function rejectSteers(error: Error) {
    for (const [id, pending] of pendingSteers) {
      pendingSteers.delete(id);
      pending.cleanup();
      pending.reject(error);
    }
  }

  proc.stderr.on("data", (chunk) => {
    stderr = appendStderr(stderr, chunk.toString("utf8"));
  });

  const respondToUiRequest = (id: string, response: Record<string, unknown>, signal?: AbortSignal) => {
    if (signal?.aborted) return;
    pendingDialogs.delete(id);
    try {
      send({ type: "extension_ui_response", id, ...response });
    } catch {
      // ignore; the worker may already be gone
    }
  };

  const dialogMethods = new Set(["select", "confirm", "input", "editor"]);

  const handleUiRequest = async (event: any, receivedAt: number) => {
    const isDialog = dialogMethods.has(event.method);
    const isDelegateWidget = event.method === "setWidget" && event.widgetKey === "delegate-workers" && options.onDelegateWidget;
    if (!isDialog && !isDelegateWidget && options.dialogsOnly) return;
    const ui = options.ui;
    if (!event.id || !ui || disposed) {
      if (event.id && isDialog) {
        respondToUiRequest(event.id, { cancelled: true });
      }
      return;
    }

    const elapsedMs = Date.now() - receivedAt;
    const timeout = typeof event.timeout === "number"
      ? Math.max(0, event.timeout - elapsedMs)
      : undefined;
    if (isDialog && timeout === 0) {
      respondToUiRequest(event.id, { cancelled: true });
      return;
    }

    const dialogSignal = dialogController.signal;
    const respond = (response: Record<string, unknown>) => respondToUiRequest(event.id, response, dialogSignal);
    const dialogOptions = { signal: dialogSignal, ...(timeout === undefined ? {} : { timeout }) };
    const prefix = options.uiPrefix ? `[${options.uiPrefix}] ` : "[Subagent] ";
    const inputLabel = `${prefix}${event.title ?? "Waiting for input"}`;
    const invokeUiMethod = async () => {
      if (event.method === "select") {
        const value = await ui.select?.(`${prefix}${event.title ?? "Select"}`, event.options ?? [], dialogOptions);
        respond(value === undefined ? { cancelled: true } : { value });
        return;
      }
      if (event.method === "confirm") {
        const confirmed = await ui.confirm?.(`${prefix}${event.title ?? "Confirm"}`, String(event.message ?? ""), dialogOptions);
        respond({ confirmed: Boolean(confirmed) });
        return;
      }
      if (event.method === "input") {
        const value = await ui.input?.(`${prefix}${event.title ?? "Input"}`, event.placeholder, dialogOptions);
        respond(value === undefined ? { cancelled: true } : { value });
        return;
      }
      if (event.method === "editor") {
        const value = await ui.editor?.(`${prefix}${event.title ?? "Edit"}`, event.prefill, dialogOptions);
        respond(value === undefined ? { cancelled: true } : { value });
        return;
      }
      if (event.method === "notify") {
        ui.notify?.(`${prefix}${event.message ?? ""}`, event.notifyType);
        return;
      }
      if (event.method === "setStatus") {
        ui.setStatus?.(`delegate-${event.statusKey ?? event.id}`, event.statusText);
        return;
      }
      if (event.method === "setWidget") {
        if (event.widgetKey === "delegate-workers" && options.onDelegateWidget) {
          options.onDelegateWidget(event.widgetLines);
        } else {
          ui.setWidget?.(`delegate-${event.widgetKey ?? event.id}`, event.widgetLines, { placement: event.widgetPlacement });
        }
        return;
      }
      if (event.method === "setTitle") {
        ui.setTitle?.(String(event.title ?? ""));
        return;
      }
      if (event.method === "set_editor_text") {
        ui.setEditorText?.(String(event.text ?? ""));
      }
    };

    try {
      if (isDialog) {
        await withInputStatus(options.reportInputStatus, inputLabel, invokeUiMethod);
      } else {
        await invokeUiMethod();
      }
    } catch {
      if (isDialog) respond({ cancelled: true });
    }
  };

  function rejectActivePrompt(message: string) {
    if (!activePrompt) return;
    rejectSteers(new Error(message));
    const { text, truncated, reject, cleanup } = activePrompt;
    cleanup();
    activePrompt = undefined;
    reject(new RpcPromptError(message, { text, truncated }));
  }

  function failInterruption(error: Error) {
    const current = interruption;
    if (!current) return;
    interruption = undefined;
    clearTimeout(current.timer);
    current.reject(error);
  }

  function closeWorker(error: Error) {
    disposed = true;
    dialogController.abort(error);
    closedController.abort(error);
    rejectSteers(error);
    failInterruption(error);
    rejectActivePrompt(error.message);
  }

  function terminateWorker(error: Error) {
    if (disposed) return;
    closeWorker(error);
    proc.stdin.end();
    proc.kill("SIGTERM");
  }

  function sendInterruptAbort(current: NonNullable<typeof interruption>) {
    current.abortId = randomId("abort");
    current.abortAcknowledged = false;
    current.abortBeforeStart = current.prompt.disposition === undefined;
    send({ id: current.abortId, type: "abort" });
    for (const id of pendingDialogs) respondToUiRequest(id, { cancelled: true });
  }

  function finishInterruption() {
    const current = interruption;
    if (!current || !current.abortAcknowledged || current.prompt.disposition === undefined) return;
    if (current.prompt.disposition === "started" && !current.settled) return;
    interruption = undefined;
    clearTimeout(current.timer);
    const output = { text: current.prompt.text, truncated: current.prompt.truncated };
    if (activePrompt === current.prompt) {
      activePrompt = undefined;
      current.prompt.cleanup();
      current.prompt.reject(new RpcPromptInterruptedError(output));
    }
    current.resolve(output);
  }

  parseJsonl(proc, (event) => {
    if (event.type === "message_start" || event.type === "message_update" || event.type === "message_end") {
      try { options.onSessionEvent?.(event); } catch { /* Display capture must not interrupt worker protocol handling. */ }
    }
    const eventUsage = getRpcEventUsage(event);
    if (eventUsage) usage = addUsage(usage, eventUsage);

    if (event.type === "extension_ui_request") {
      if (event.id && dialogMethods.has(event.method)) {
        pendingDialogs.add(event.id);
        if (interruption || dialogController.signal.aborted) {
          if (!interruption || interruption.abortId) respondToUiRequest(event.id, { cancelled: true });
          return;
        }
      }
      const receivedAt = Date.now();
      const handleRequest = () => handleUiRequest(event, receivedAt);
      if (dialogMethods.has(event.method) && options.uiDialogQueue) {
        void options.uiDialogQueue.enqueue(handleRequest, dialogController.signal);
      } else {
        void handleRequest();
      }
    }

    if (interruption) {
      const current = interruption;
      try {
        if (event.type === "response" && event.id === current.clearId) {
          if (!event.success) throw new Error(event.error || "Worker clear_queue failed");
          const count = Array.isArray(event.data?.steering) ? event.data.steering.length : 0;
          if (count) options.onSteeringCleared?.(count);
          sendInterruptAbort(current);
        } else if (event.type === "response" && current.abortId !== undefined && event.id === current.abortId) {
          if (!event.success) throw new Error(event.error || "Worker abort failed");
          current.abortAcknowledged = true;
          if (current.abortBeforeStart && current.prompt.disposition === "started" && !current.settled) sendInterruptAbort(current);
        } else if (event.type === "response" && event.id === current.prompt.id) {
          current.prompt.disposition = event.success ? event.data?.disposition : "rejected";
          if (event.success && !["started", "handled"].includes(current.prompt.disposition ?? "")) {
            throw new Error("Worker returned an unknown prompt disposition");
          }
          if (current.prompt.disposition === "started" && current.abortAcknowledged && current.abortBeforeStart && !current.settled) sendInterruptAbort(current);
        } else if (event.type === "agent_settled") {
          current.settled = true;
        }
      } catch (error) {
        terminateWorker(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }

    if (awaitingAbortedSettle) {
      if (event.type === "agent_settled" || (
        event.type === "response" && event.id === awaitingAbortedSettle && event.success === false
      )) {
        awaitingAbortedSettle = undefined;
      }
      return;
    }
    if (!activePrompt) {
      finishInterruption();
      return;
    }

    if (event.type === "response" && event.id === activePrompt.id && event.success && !interruption) {
      activePrompt.disposition = event.data?.disposition;
    }
    if (event.type === "response" && pendingSteers.has(event.id)) {
      const pending = pendingSteers.get(event.id)!;
      pendingSteers.delete(event.id);
      pending.cleanup();
      const disposition = event.data?.disposition;
      if (!event.success) pending.reject(new Error(event.error || "Worker steer failed"));
      else if (disposition === "queued" || disposition === "handled") pending.resolve(disposition);
      else pending.reject(new Error("Worker returned an unknown steer disposition"));
    }

    activePrompt.onEvent?.(event);

    if (
      event.type === "message_update" &&
      event.assistantMessageEvent?.type === "text_delta"
    ) {
      const next = appendBoundedText(
        activePrompt,
        event.assistantMessageEvent.delta,
        activePrompt.maxTextChars,
      );
      activePrompt.text = next.text;
      activePrompt.truncated = next.truncated;
      return;
    }

    let assistant = event.type === "message_end" && event.message?.role === "assistant" ? event.message : undefined;
    if (event.type === "agent_end" && Array.isArray(event.messages)) {
      for (let i = event.messages.length - 1; i >= 0; i--) {
        if (event.messages[i]?.role !== "assistant") continue;
        assistant = event.messages[i];
        break;
      }
    }
    if (assistant?.stopReason) {
      const { stopReason, errorMessage } = assistant;
      // A successful retry replaces the previous assistant failure before the run settles.
      activePrompt.assistantFailure = stopReason === "error" ? errorMessage || "Worker model request failed"
        : stopReason === "aborted" ? errorMessage || "Worker model request aborted"
        : stopReason === "length" ? "Worker model reached its output limit"
        : undefined;
    }

    if (interruption) {
      finishInterruption();
      return;
    }

    if (event.type === "response" && event.id === activePrompt.id && event.success === false) {
      rejectActivePrompt(event.error || stderrDetail(stderr) || "Worker prompt failed");
      return;
    }

    if (event.type === "agent_settled" || (
      event.type === "response" && event.id === activePrompt.id && activePrompt.disposition === "handled"
    )) {
      const { assistantFailure, text, truncated, resolve, cleanup } = activePrompt;
      if (assistantFailure || event.aborted) {
        rejectActivePrompt(assistantFailure || "Worker run aborted");
        return;
      }
      rejectSteers(new Error("Worker prompt settled before steer acknowledgement"));
      cleanup();
      activePrompt = undefined;
      resolve({ text, truncated });
    }
  }, () => terminateWorker(new Error(`Worker RPC record exceeds ${MAX_RPC_RECORD_BYTES} bytes`)));

  proc.stdin.on("error", terminateWorker);
  proc.on("error", (error) => {
    closeWorker(error);
  });

  proc.on("exit", (code, signal) => {
    closeWorker(new Error(stderrDetail(stderr) || `worker exited with code=${code} signal=${signal}`));
  });

  function send(command: unknown) {
    if (disposed || proc.killed) {
      throw new Error("Worker is not running");
    }
    proc.stdin.write(JSON.stringify(command) + "\n");
  }

  return {
    closed: closedController.signal,
    interrupt() {
      if (interruption) return interruption.promise;
      if (disposed || proc.killed) return Promise.reject(new Error("Worker is not running"));
      if (awaitingAbortedSettle) return Promise.reject(new Error("Worker is waiting for an aborted prompt to settle"));
      if (!activePrompt) {
        dialogController.abort(new Error("Worker paused"));
        for (const id of pendingDialogs) respondToUiRequest(id, { cancelled: true });
        return Promise.resolve({ text: "", truncated: false });
      }
      rejectSteers(new Error("Worker prompt interrupted"));
      const prompt = activePrompt;
      let resolve!: (output: { text: string; truncated: boolean }) => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<{ text: string; truncated: boolean }>((res, rej) => { resolve = res; reject = rej; });
      const timer = setTimeout(() => terminateWorker(new Error("Worker interruption timed out")), INTERRUPTION_TIMEOUT_MS);
      interruption = { prompt, clearId: randomId("clear"), abortAcknowledged: false, abortBeforeStart: false, settled: false, resolve, reject, timer, promise };
      dialogController.abort(new Error("Worker prompt interrupted"));
      try {
        send({ id: interruption.clearId, type: "clear_queue" });
      } catch (error) {
        terminateWorker(error instanceof Error ? error : new Error(String(error)));
      }
      return promise;
    },
    steer(message, signal) {
      if (disposed || proc.killed) return Promise.reject(new Error("Worker is not running"));
      if (signal?.aborted) return Promise.reject(new Error("Worker steer aborted"));
      if (interruption || awaitingAbortedSettle || activePrompt?.disposition !== "started" || activePrompt.steeringDisabled) {
        return Promise.reject(new Error("Worker has no safely started active prompt"));
      }
      return new Promise<"queued" | "handled">((resolve, reject) => {
        const id = randomId("steer");
        const abortHandler = () => {
          pendingSteers.delete(id);
          cleanup();
          reject(new Error("Worker steer aborted"));
        };
        const cleanup = () => signal?.removeEventListener("abort", abortHandler);
        pendingSteers.set(id, { resolve, reject, cleanup });
        signal?.addEventListener("abort", abortHandler, { once: true });
        try {
          send({ id, type: "steer", message });
        } catch (error) {
          pendingSteers.delete(id);
          cleanup();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
    prompt(message, options = {}) {
      if (disposed || proc.killed) {
        return Promise.reject(new Error("Worker is not running"));
      }
      if (interruption) return Promise.reject(new Error("Worker interruption is in progress"));
      if (awaitingAbortedSettle) {
        return Promise.reject(new Error("Worker is waiting for an aborted prompt to settle"));
      }
      if (activePrompt) {
        return Promise.reject(new Error("Worker already has an active prompt"));
      }

      if (options.signal?.aborted) {
        return Promise.reject(new Error("Worker prompt aborted"));
      }

      if (options.maxTextChars !== undefined && (
        !Number.isSafeInteger(options.maxTextChars) || options.maxTextChars < 1
      )) {
        return Promise.reject(new Error("maxTextChars must be a positive integer"));
      }

      if (dialogController.signal.aborted) dialogController = new AbortController();
      return new Promise<{ text: string; truncated: boolean }>((resolve, reject) => {
        const id = randomId("prompt");
        const abortHandler = () => {
          try {
            send({ type: "abort" });
          } catch {
            // ignore
          }

          if (!activePrompt || activePrompt.id !== id) return;
          if (!interruption) awaitingAbortedSettle = id;
          rejectActivePrompt("Worker prompt aborted");
        };

        if (options.signal) {
          options.signal.addEventListener("abort", abortHandler, { once: true });
        }

        activePrompt = {
          id,
          text: "",
          truncated: false,
          maxTextChars: options.maxTextChars ?? MAX_INVESTIGATION_TEXT_CHARS,
          onEvent: options.onEvent,
          resolve,
          reject,
          cleanup: () => {
            if (options.signal) {
              options.signal.removeEventListener("abort", abortHandler);
            }
          },
        };

        try {
          send({ id, type: "prompt", message });
        } catch (error) {
          rejectActivePrompt(error instanceof Error ? error.message : String(error));
        }
      });
    },

    getUsage() {
      return addUsage(emptyUsage(), usage);
    },

    abort() {
      rejectSteers(new Error("Worker aborted"));
      if (activePrompt) activePrompt.steeringDisabled = true;
      try {
        send({ type: "abort" });
      } catch {
        // ignore
      }
    },

    dispose() {
      terminateWorker(new Error("Worker disposed"));
      if (exited) {
        // A worktree cannot be reset or reused while its worker can still write to it.
        const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
        return exited.finally(() => clearTimeout(timer));
      }
    },
  };
}
