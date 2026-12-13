import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { liveRoute } from "./model.ts";
import { DEFAULT_FEATURES, DEFAULT_ISOLATION } from "../../extensions/config.ts";
import { createWorkerCoordinator } from "../../extensions/coordinator.ts";
import { scheduleTask } from "../../extensions/index.ts";
import { createRpcUiDialogQueue } from "../../extensions/ui-dialog-queue.ts";
import { WorktreeSession } from "../../extensions/worktree-session.ts";

test("real builder edits only its worktree until changes are applied", { timeout: 120_000 }, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "delegate-live-worktree-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" });
  git("init", "-q");
  await writeFile(join(cwd, "tracked.txt"), "original\n");
  git("add", "tracked.txt");
  git("-c", "user.name=Live Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Initial file");
  const head = git("rev-parse", "HEAD");
  const ctx = {
    cwd, ui: { theme: { fg: (_color: string, text: string) => text }, setWidget: () => undefined },
  } as unknown as Parameters<typeof scheduleTask>[0];
  const errors: string[] = [];
  const worktrees = new WorktreeSession(cwd, {
    ...DEFAULT_ISOLATION, initialPoolSize: 0, maxPoolSize: 1,
  }, (message) => errors.push(message));
  const route = await liveRoute("worktree");
  t.diagnostic(`Model: ${route.model ?? "Pi default"}; thinking: ${route.thinkingLevel ?? "Pi default"}`);
  const coordinator = await createWorkerCoordinator({ maxActive: 1, maxLive: 2 });
  try {
    const result = await scheduleTask(ctx, new Map(), new Map(), coordinator, {
      ...route, role: "builder",
      isolation: "worktree", tools: ["read", "write"], timeoutMs: 90_000,
      task: "Use write with relative paths. Replace tracked.txt with the single line UPDATED and create added.txt with the single line CREATED. End each file with a newline. Change nothing else.",
    }, "w1", {
      signal: t.signal, worktrees, features: { ...DEFAULT_FEATURES, worktree: true },
      uiDialogQueue: createRpcUiDialogQueue(), reportInputStatus: () => undefined,
    });
    assert.ok(result.ok, result.output);
    assert.ok(result.worktree);
    assert.deepEqual(result.changes?.files, [
      { path: "added.txt", status: "added", hunks: [[1, 1]] },
      { path: "tracked.txt", status: "modified", hunks: [[1, 1]] },
    ]);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(await readFile(join(result.worktree, "tracked.txt"), "utf8"), "UPDATED\n");
    await worktrees.apply(result.id, cwd, ["tracked.txt"], false);
    assert.ok(worktrees.has(result.id));
    assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "UPDATED\n");
    assert.equal(git("status", "--porcelain"), " M tracked.txt\n");
    await worktrees.apply(result.id, cwd, ["added.txt"], true);
    assert.ok(!worktrees.has(result.id));
    assert.equal(await readFile(join(cwd, "added.txt"), "utf8"), "CREATED\n");
    assert.equal(git("status", "--porcelain"), " M tracked.txt\n?? added.txt\n");
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("-C", result.worktree, "status", "--porcelain"), "");
    assert.deepEqual(errors, []);
  } finally {
    await Promise.all([worktrees.close(), coordinator.close()]);
  }
});
