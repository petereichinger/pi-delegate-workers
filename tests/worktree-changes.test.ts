import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { applyChanges, describeChanges } from "../extensions/worktree-changes.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trimEnd();
}

const numbered = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`).join("");

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "delegate-worktree-changes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const parent = join(dir, "parent"), worker = join(dir, "worker");
  await mkdir(join(parent, "sub"), { recursive: true });
  git(parent, "init", "-q");
  git(parent, "config", "user.name", "Delegate test");
  git(parent, "config", "user.email", "test@example.invalid");
  git(parent, "config", "core.autocrlf", "false");
  await writeFile(join(parent, "tracked.txt"), numbered);
  await writeFile(join(parent, "other.txt"), "previous\n");
  await writeFile(join(parent, "sub", "removed.txt"), "remove me\n");
  git(parent, "add", ".");
  git(parent, "commit", "-qm", "Initial files");
  git(parent, "worktree", "add", "-q", "--detach", worker);
  return { dir, parent, worker };
}

async function index(cwd: string): Promise<Buffer> {
  return readFile(git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index"));
}

async function missing(path: string): Promise<void> {
  await assert.rejects(readFile(path), { code: "ENOENT" });
}

test("describes exact new-side hunks, binary files and removals without changing the worker index", async (t) => {
  const { worker } = await fixture(t);
  const unusual = process.platform === "win32" ? "new-name-å.txt" : "new\t\nname-å.txt";
  await writeFile(join(worker, unusual), "one\ntwo\n");
  await writeFile(join(worker, "binary"), Buffer.from([0, 1, 2]));
  await rm(join(worker, "sub", "removed.txt"));
  await writeFile(join(worker, "tracked.txt"), numbered.replace("line 2\n", "start\n").replace("line 19\n", "end\n"));
  git(worker, "add", "tracked.txt");
  const before = await index(worker);
  assert.deepEqual(await describeChanges(worker), {
    files: [
      { path: "binary", status: "added", hunks: [] },
      { path: unusual, status: "added", hunks: [[1, 2]] },
      { path: "sub/removed.txt", status: "removed", hunks: [] },
      { path: "tracked.txt", status: "modified", hunks: [[2, 2], [19, 19]] },
    ],
  });
  assert.deepEqual(await index(worker), before);
});

test("applies large binary, tracked, untracked and removed files from a parent subdirectory without staging", async (t) => {
  const { parent, worker } = await fixture(t);
  const binary = randomBytes(2 * 1024 * 1024);
  binary[0] = 0;
  await writeFile(join(worker, "image"), binary);
  await writeFile(join(worker, "tracked.txt"), "worker\n");
  await writeFile(join(worker, "sub", "untracked.txt"), "new\n");
  await rm(join(worker, "sub", "removed.txt"));
  await writeFile(join(parent, "other.txt"), "staged parent\n");
  git(parent, "add", "other.txt");
  const [parentIndex, workerIndex] = await Promise.all([index(parent), index(worker)]);
  await applyChanges(worker, join(parent, "sub"));
  assert.deepEqual(await readFile(join(parent, "image")), binary);
  assert.equal(await readFile(join(parent, "tracked.txt"), "utf8"), "worker\n");
  assert.equal(await readFile(join(parent, "sub", "untracked.txt"), "utf8"), "new\n");
  await missing(join(parent, "sub", "removed.txt"));
  assert.deepEqual(await index(parent), parentIndex);
  assert.deepEqual(await index(worker), workerIndex);
});

test("applies only the exact selected paths, not pathspec syntax or directories", async (t) => {
  const { parent, worker } = await fixture(t);
  const filenames = ["[pattern].txt", "p.txt", "-option.txt"];
  if (process.platform !== "win32") filenames.push(":(exclude)*", "line\nbreak.txt", "back\\slash.txt");
  for (const file of filenames) await writeFile(join(worker, file), `${file}\n`);
  await writeFile(join(worker, "sub", "untracked.txt"), "new\n");
  await rm(join(worker, "other.txt"));
  await mkdir(join(worker, "other.txt"));
  await writeFile(join(worker, "other.txt", "child"), "not selected\n");
  await assert.rejects(applyChanges(worker, parent, ["sub"]), /Not a changed worktree file/);
  await assert.rejects(applyChanges(worker, parent, ["../parent/p.txt"]), /Not a changed worktree file/);
  const selected = filenames.filter((file) => file !== "p.txt");
  await applyChanges(worker, parent, [...selected, "other.txt"]);
  for (const file of selected) assert.equal(await readFile(join(parent, file), "utf8"), `${file}\n`);
  await missing(join(parent, "p.txt"));
  await missing(join(parent, "sub", "untracked.txt"));
  await missing(join(parent, "other.txt"));
});

test("merges local and worker edits in nearby lines without replacing the staged version", async (t) => {
  const { parent, worker } = await fixture(t);
  const file = "tracked.txt";
  await writeFile(join(parent, file), numbered.replace("line 5\n", "staged\n"));
  git(parent, "add", file);
  const local = numbered.replace("line 5\n", "staged\n").replace("line 8\n", "unstaged\n");
  await writeFile(join(parent, file), local);
  await writeFile(join(worker, file), numbered.replace("line 10\n", "worker\n"));
  const before = await index(parent);
  await applyChanges(worker, parent);
  assert.equal(await readFile(join(parent, file), "utf8"), local.replace("line 10\n", "worker\n"));
  assert.deepEqual(await index(parent), before);
});

test("conflict is atomic even when an earlier file applies and the parent index differs", async (t) => {
  const { parent, worker } = await fixture(t);
  const file = "tracked.txt";
  await writeFile(join(parent, file), numbered.replace("line 5\n", "staged\n"));
  git(parent, "add", file);
  const local = numbered.replace("line 5\n", "staged\n").replace("line 10\n", "local conflict\n");
  await writeFile(join(parent, file), local);
  await writeFile(join(worker, file), numbered.replace("line 10\n", "worker conflict\n"));
  await writeFile(join(worker, "added.txt"), "must not appear\n");
  await writeFile(join(worker, "other.txt"), "also must not change\n");
  const [parentIndex, workerIndex] = await Promise.all([index(parent), index(worker)]);
  await assert.rejects(applyChanges(worker, parent), /tracked\.txt/);
  await missing(join(parent, "added.txt"));
  assert.equal(await readFile(join(parent, "other.txt"), "utf8"), "previous\n");
  assert.equal(await readFile(join(parent, file), "utf8"), local);
  assert.deepEqual(await index(parent), parentIndex);
  assert.deepEqual(await index(worker), workerIndex);
});

test("an add/add conflict does not overwrite an untracked parent file", async (t) => {
  const { parent, worker } = await fixture(t);
  await writeFile(join(parent, "local.txt"), "parent untracked\n");
  await writeFile(join(worker, "local.txt"), "worker untracked\n");
  const before = await index(parent);
  await assert.rejects(applyChanges(worker, parent), /local\.txt/);
  assert.equal(await readFile(join(parent, "local.txt"), "utf8"), "parent untracked\n");
  assert.deepEqual(await index(parent), before);
});

test("non-Git destination uses plain apply and a clean source is a no-op", async (t) => {
  const { dir, worker } = await fixture(t);
  const outside = join(dir, "outside");
  await mkdir(outside);
  assert.deepEqual(await describeChanges(worker), { files: [] });
  await applyChanges(worker, outside);
  await writeFile(join(worker, "added"), "patch\n");
  await applyChanges(worker, outside);
  assert.equal(await readFile(join(outside, "added"), "utf8"), "patch\n");
});

test("type changes do not misattribute following hunks or traverse parent symlinks", { skip: process.platform === "win32" }, async (t) => {
  const { dir, parent, worker } = await fixture(t);
  await rm(join(worker, "other.txt"));
  await symlink("tracked.txt", join(worker, "other.txt"));
  await writeFile(join(worker, "sub", "added.txt"), "added\n");
  assert.deepEqual((await describeChanges(worker)).files, [
    { path: "other.txt", status: "modified", hunks: [[1, 1]] },
    { path: "sub/added.txt", status: "added", hunks: [[1, 1]] },
  ]);
  const outside = join(dir, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "added.txt"), "must not touch\n");
  await rm(join(parent, "sub"), { recursive: true });
  await symlink(outside, join(parent, "sub"));
  await assert.rejects(applyChanges(worker, parent), /sub\/added\.txt/);
  assert.equal(await readFile(join(outside, "added.txt"), "utf8"), "must not touch\n");
  assert.equal(await readFile(join(parent, "other.txt"), "utf8"), "previous\n");
});
