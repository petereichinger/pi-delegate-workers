import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, statSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createRpcWorker, emptyUsage } from "../extensions/rpc-worker.ts";
import { captureWorkerHistory, openWorkerHistory } from "../extensions/worker-history.ts";

function toolCalls(...ids: string[]): AssistantMessage {
  return {
    role: "assistant",
    content: ids.map((id) => ({ type: "toolCall", id, name: id === "delegate" ? "delegate_tasks" : "read", arguments: {} })),
    api: "openai-responses", provider: "openai", model: "test-model",
    usage: emptyUsage(), stopReason: "toolUse", timestamp: 1,
  };
}

const userMessage = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const toolResult = (toolCallId: string) => ({
  role: "toolResult" as const, toolName: "read", toolCallId, isError: false, timestamp: 1,
  content: [{ type: "text" as const, text: "file contents" }],
});

test("captures the active conversation before the entire delegation tool batch", () => {
  const session = SessionManager.inMemory(process.cwd());
  const original = userMessage("active request");
  const root = session.appendMessage(original);
  session.appendMessage(userMessage("abandoned branch"));
  session.branch(root);
  const priorCall = toolCalls("previous-read");
  const priorResult = toolResult("previous-read");
  session.appendMessage(priorCall);
  session.appendMessage(priorResult);
  session.appendMessage(toolCalls("sibling-read", "delegate"));
  session.appendMessage(toolResult("sibling-read"));

  const fork = captureWorkerHistory(session, "delegate");
  original.content = "changed after submission";
  session.appendMessage(userMessage("later parent activity"));
  assert.deepEqual(fork, [userMessage("active request"), priorCall, priorResult]);
});

test("forks the projected conversation with a fresh header and no parent settings", () => {
  const cwd = process.cwd();
  const session = SessionManager.inMemory(cwd);
  session.appendMessage(userMessage("omit pre-compaction text"));
  session.appendModelChange("openai", "parent-model");
  session.appendThinkingLevelChange("high");
  const kept = session.appendMessage(userMessage("retain recent text"));
  session.appendCompaction("summary of old context", kept, 500);
  session.appendMessage(toolCalls("delegate"));

  const snapshot = openWorkerHistory(cwd, captureWorkerHistory(session, "delegate"));
  try {
    const fork = SessionManager.open(snapshot.path);
    assert.notEqual(fork.getSessionId(), session.getSessionId());
    assert.equal(fork.getCwd(), cwd);
    const entries = fork.getBranch();
    assert.equal(entries.length, 2);
    assert(entries.every((entry) => entry.type === "message"));
    const messages = fork.buildSessionContext().messages;
    assert.equal(messages[0]?.role, "compactionSummary");
    assert.deepEqual(messages[1], userMessage("retain recent text"));
    if (process.platform !== "win32") assert.equal(statSync(snapshot.path).mode & 0o777, 0o600);
  } finally {
    snapshot.dispose();
  }
  assert.equal(existsSync(snapshot.directory), false);
});

test("launches each fork from a private file and removes it when the worker closes", () => {
  const path = new Set<string>();
  for (let index = 0; index < 2; index++) {
    const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    createRpcWorker({
      cwd: "/isolated", worktree: "/isolated", coordinatorEndpoint: "test",
      tools: ["read"], history: [userMessage("parent context")],
      spawnWorker(_bin, args, options) {
        assert.equal(options.cwd, "/isolated");
        assert.equal(options.env?.PI_DELEGATE_WORKTREE, "/isolated");
        const sessionFile = args[args.indexOf("--session") + 1]!;
        assert(!args.includes("--no-session"));
        assert.equal(SessionManager.open(sessionFile).getCwd(), "/isolated");
        assert(!path.has(sessionFile));
        path.add(sessionFile);
        assert.deepEqual(SessionManager.open(sessionFile).buildSessionContext().messages, [userMessage("parent context")]);
        return proc as unknown as ReturnType<NonNullable<Parameters<typeof createRpcWorker>[0]["spawnWorker"]>>;
      },
    });
    proc.emit("close", 0, null);
  }
  assert([...path].every((file) => !existsSync(file)));
});
