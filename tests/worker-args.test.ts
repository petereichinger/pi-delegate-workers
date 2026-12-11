import assert from "node:assert/strict";
import test from "node:test";
import { buildWorkerArgs } from "../extensions/rpc-worker.ts";

function withEnvironment(values: Record<string, string | undefined>, run: () => void) {
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]]),
  );
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("adds routed model and thinking CLI arguments", () => {
  withEnvironment(
    {
      PI_DELEGATE_EXTRA_ARGS: "--offline",
    },
    () => {
      assert.deepEqual(
        buildWorkerArgs(["read"], {
          model: "openai/small",
          thinkingLevel: "low",
        }),
        [
          "--mode",
          "rpc",
          "--no-session",
          "--tools",
          "read",
          "--offline",
          "--model",
          "openai/small",
          "--thinking",
          "low",
        ],
      );
    },
  );
});

test("routed values replace conflicting extra arguments", () => {
  withEnvironment(
    {
      PI_DELEGATE_EXTRA_ARGS:
        "--provider old --model old/model --thinking high --offline",
    },
    () => {
      const args = buildWorkerArgs(["read"], {
        model: "new/model",
        thinkingLevel: "minimal",
      });
      assert.equal(args.includes("old"), false);
      assert.equal(args.includes("old/model"), false);
      assert.equal(args.includes("high"), false);
      assert.deepEqual(args.slice(-5), [
        "--offline",
        "--model",
        "new/model",
        "--thinking",
        "minimal",
      ]);
    },
  );
});

test("explicit task tools cannot be overridden by extra CLI arguments", () => {
  withEnvironment(
    {
      PI_DELEGATE_EXTRA_ARGS: "--tools=write,bash --offline --tools edit -t write,bash",
    },
    () => {
      assert.deepEqual(buildWorkerArgs(["read"], { enforceTools: true }), [
        "--mode", "rpc", "--no-session", "--tools", "read", "--offline",
      ]);
      assert.deepEqual(buildWorkerArgs(["read"]), [
        "--mode", "rpc", "--no-session", "--tools", "read",
        "--tools=write,bash", "--offline", "--tools", "edit", "-t", "write,bash",
      ]);
    },
  );
});

test("nested delegation explicitly loads the extension and prevents extra tools from replacing it", () => {
  withEnvironment({
    PI_DELEGATE_EXTRA_ARGS: "--tools=read --offline",
  }, () => {
    const args = buildWorkerArgs(["read", "delegate_tasks"], { nestedDelegation: true });
    assert.equal(args.includes("--extension"), true);
    assert.match(args[args.indexOf("--extension") + 1]!, /extensions[/\\\\]index\.ts$/);
    assert.deepEqual(args.slice(0, 5), ["--mode", "rpc", "--no-session", "--tools", "read,delegate_tasks"]);
    assert.equal(args.includes("--tools=read"), false);
    assert.equal(args.includes("--offline"), true);
  });
});

test("session selection cannot override the assigned worker history", () => {
  withEnvironment({
    PI_DELEGATE_EXTRA_ARGS: "--no-session --mode text -c --resume --session parent --session-dir elsewhere --session-id other --fork unrelated --offline",
  }, () => {
    assert.deepEqual(buildWorkerArgs(["read"]), ["--mode", "rpc", "--no-session", "--tools", "read", "--offline"]);
    assert.deepEqual(buildWorkerArgs(["read"], { history: { path: "/private/worker.jsonl", directory: "/private" } }), [
      "--mode", "rpc", "--session", "/private/worker.jsonl", "--session-dir", "/private", "--tools", "read", "--offline",
    ]);
  });
});

test("read-only workers cannot load extensions or accept extra tool arguments", () => {
  withEnvironment({ PI_DELEGATE_EXTRA_ARGS: "--offline -e bad.ts --tools read,bash --model untrusted/model" }, () => {
    assert.deepEqual(buildWorkerArgs(["read", "grep"], { readOnly: true, nestedDelegation: true, consultation: true, model: "approved/model" }), [
      "--mode", "rpc", "--no-session", "--tools", "read,grep", "--no-extensions", "--no-mcp", "--offline", "--model", "approved/model",
    ]);
    for (const tools of [[], ["bash"], ["read", "codemode"], ["read,write"]]) {
      assert.throws(() => buildWorkerArgs(tools, { readOnly: true }), /built-in file inspection tools/);
    }
  });
});

test("null explicitly clears extra model and thinking arguments", () => {
  withEnvironment(
    {
      PI_DELEGATE_EXTRA_ARGS: "--model old/model --thinking high --offline",
    },
    () => {
      const args = buildWorkerArgs(["read"], {
        model: null,
        thinkingLevel: null,
      });
      assert.equal(args.includes("--model"), false);
      assert.equal(args.includes("--thinking"), false);
      assert.equal(args.includes("--offline"), true);
    },
  );
});
