import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_ISOLATION, type IsolationConfig } from "../extensions/config.ts";
import { WorktreePool } from "../extensions/worktree.ts";
import { WorktreeSession } from "../extensions/worktree-session.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
  }).trim();
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "delegate-worktree-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, "repo");
  await mkdir(cwd);
  git(cwd, "init", "-q");
  await writeFile(join(cwd, "tracked.txt"), "base\n");
  await writeFile(join(cwd, ".gitignore"), "cache\nreset-me\nlink\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "base");
  const dir = join(cwd, ".git", "delegate-worktrees");
  return { root, cwd, dir };
}

function config(options: Partial<IsolationConfig> = {}): IsolationConfig {
  return { ...DEFAULT_ISOLATION, initialPoolSize: 0, ...options };
}

function live(): AbortSignal {
  return AbortSignal.timeout(10_000);
}

function acquire(pool: WorktreePool) {
  return pool.acquire(live(), () => undefined);
}

async function slots(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => /^[1-9][0-9]*$/.test(name)).sort();
}

test("reservations pin trees, share reads, and queue writers before later readers", async (t) => {
  const { cwd } = await fixture(t);
  const session = new WorktreeSession(cwd, config(), assert.fail);
  const lease = await session.acquire(live(), () => {}, () => {}, false);
  session.retain("a", lease);
  session.reserve(["r1", "r2", "w", "cancel", "r3"].map(id => ({
    id, owner: "a", access: id === "w" ? "write" : "read",
  })));
  await assert.rejects(session.release("a"), /in use/);
  await session.borrow("r1", live());
  await session.borrow("r2", live());
  const order: string[] = [];
  const writer = session.borrow("w", live()).then(() => order.push("w"));
  const controller = new AbortController();
  const cancelled = session.borrow("cancel", controller.signal);
  controller.abort();
  await assert.rejects(cancelled, /abort/i);
  session.unreserve("cancel");
  const reader = session.borrow("r3", live()).then(() => order.push("r3"));
  session.unreserve("r1");
  await delay(1);
  assert.deepEqual(order, []);
  session.unreserve("r2");
  await writer;
  assert.deepEqual(order, ["w"]);
  session.unreserve("w");
  await reader;
  session.unreserve("r3");
  await session.release("a");
  await session.close();
});

function shell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function waitFor(predicate: () => Promise<boolean>) {
  const signal = live();
  while (!await predicate()) await delay(15, undefined, { signal });
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function childPool(t: TestContext, cwd: string, configuration: IsolationConfig, now: number) {
  const script = `
    import { WorktreePool } from ${JSON.stringify(new URL("../extensions/worktree.ts", import.meta.url).href)};
    const [cwd, config, now] = JSON.parse(process.argv[1]);
    const pool = new WorktreePool(cwd, config, (message) => process.send({ message }), () => now);
    let lease;
    process.on('message', async ({ id, method }) => {
      try {
        let value;
        if (method === 'start') await pool.start(AbortSignal.timeout(12000));
        if (method === 'cleanup') await pool.cleanup();
        if (method === 'acquire') {
          lease = await pool.acquire(AbortSignal.timeout(12000), () => {});
          value = lease?.path;
        }
        if (method === 'release') {
          await lease.release();
          lease = undefined;
        }
        process.send({ id, value });
      } catch (error) {
        process.send({ id, error: String(error) });
      }
    });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([cwd, configuration, now])], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const exited = once(child, "exit");
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  t.after(stop);

  let id = 0;
  const reports: string[] = [];
  child.on("message", (reply: { message?: string }) => {
    if (reply.message) reports.push(reply.message);
  });
  const call = (method: "start" | "acquire" | "release" | "cleanup"): Promise<string | undefined> => {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const signal = live();
      const clean = () => {
        signal.removeEventListener("abort", onAbort);
        child.off("exit", onExit);
        child.off("message", onReply);
      };
      const onAbort = () => { clean(); reject(new Error(`Child did not respond to ${method}: ${stderr}`)); };
      const onExit = () => { clean(); reject(new Error(`Unexpected child exit: ${stderr}`)); };
      const onReply = (reply: { id?: number; value?: string; error?: string }) => {
        if (reply.id !== requestId) return;
        clean();
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.value);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.on("exit", onExit);
      child.on("message", onReply);
      child.send({ id: requestId, method }, (error) => {
        if (!error) return;
        clean();
        reject(error);
      });
    });
  };
  return { call, reports, stop, pid: child.pid };
}

test("pre-warm, reuse at parent HEAD, run setup once per launch, and reset on release", async (t) => {
  const { root, cwd, dir } = await fixture(t);
  const log = join(root, "setup.log");
  const errors: string[] = [];
  const pool = new WorktreePool(cwd, config({
    initialPoolSize: 1,
    setupCommand: `printf '%s|%s|%s\\n' "$PI_DELEGATE_WORKTREE" "$(pwd)" "$(git rev-parse --short HEAD)" >> ${shell(log)}; touch cache reset-me`,
    resetRemove: ["reset-me"],
  }), (message) => errors.push(message));
  const base = git(cwd, "rev-parse", "--short", "HEAD");
  await pool.start(live());
  const path = join(dir, "1");
  assert.deepEqual(await slots(dir), ["1"]);
  assert.equal(await readFile(log, "utf8"), `${path}|${path}|${base}\n`);
  await writeFile(join(cwd, "tracked.txt"), "new commit\n");
  git(cwd, "commit", "-qam", "new base");
  const head = git(cwd, "rev-parse", "--short", "HEAD");
  await writeFile(join(cwd, "tracked.txt"), "uncommitted parent edit\n");
  let preparations = 0;
  const lease = await pool.acquire(live(), () => { preparations++; });
  assert.equal(preparations, 1);
  assert.ok(lease);
  assert.equal(lease.path, path);
  assert.equal(await readFile(join(path, "tracked.txt"), "utf8"), "new commit\n");
  assert.equal(await readFile(log, "utf8"), `${path}|${path}|${base}\n${path}|${path}|${head}\n`);
  await writeFile(join(path, "tracked.txt"), "worker edit");
  await writeFile(join(path, "untracked"), "worker output");
  git(path, "add", ".");
  await Promise.all([lease.release(), lease.release()]);
  assert.equal(await readFile(join(path, "tracked.txt"), "utf8"), "new commit\n");
  assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "uncommitted parent edit\n");
  assert.equal(await exists(join(path, "cache")), true);
  assert.equal(await exists(join(path, "reset-me")), false);
  assert.equal(await exists(join(path, "untracked")), false);
  assert.deepEqual(errors, []);
});

test("linked parent worktrees share the default pool across processes and respect capacity", async (t) => {
  const { root, cwd, dir } = await fixture(t);
  const linked = join(root, "linked");
  git(cwd, "worktree", "add", "--detach", linked, "HEAD");
  const log = join(root, "started");
  const proceed = join(root, "proceed");
  const cfg = config({
    initialPoolSize: 2,
    maxPoolSize: 2,
    setupCommand: `printf '%s\\n' "$PI_DELEGATE_WORKTREE" >> ${shell(log)}; while [ ! -f ${shell(proceed)} ]; do sleep 0.02; done`,
  });
  const first = childPool(t, cwd, cfg, 1);
  const second = childPool(t, linked, cfg, 1);
  const prewarm = Promise.all([first.call("start"), second.call("start")]);
  void prewarm.catch(() => undefined);
  try {
    await waitFor(async () => await exists(log) && (await readFile(log, "utf8")).trim().split("\n").length >= 2);
    assert.deepEqual(await first.call("acquire"), undefined);
    assert.deepEqual(await slots(dir), ["1", "2"]);
  } finally {
    await writeFile(proceed, "");
  }
  await prewarm;
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n").sort(), [join(dir, "1"), join(dir, "2")]);
  const [a, b] = await Promise.all([first.call("acquire"), second.call("acquire")]);
  assert.deepEqual([a, b].sort(), [join(dir, "1"), join(dir, "2")]);
  const pool = new WorktreePool(cwd, cfg, assert.fail);
  assert.equal(await acquire(pool), undefined);
  await first.call("release");
  const reused = await acquire(pool);
  assert.ok(reused);
  assert.equal(reused.path, a);
  await reused.release();
  await second.call("release");
  assert.deepEqual([...first.reports, ...second.reports], []);
});

test("the session polls for a slot released by another process", async (t) => {
  const { cwd } = await fixture(t);
  const cfg = config({ maxPoolSize: 1 });
  const child = childPool(t, cwd, cfg, 1);
  const path = await child.call("acquire");
  assert.ok(path);
  const session = new WorktreeSession(cwd, cfg, assert.fail);
  let waiting = 0;
  let preparing = 0;
  const pending = session.acquire(live(), () => { preparing++; }, () => { waiting++; }, false);
  void pending.catch(() => undefined);
  await waitFor(async () => waiting > 0);
  assert.equal(preparing, 0);
  await child.call("release");
  const lease = await pending;
  assert.equal(lease.path, path);
  assert.equal(preparing, 1);
  session.retain("polled", lease);
  await session.close();
});

test("startup, release and shutdown each clean expired slots, but not a retained job", async (t) => {
  const { cwd, dir } = await fixture(t);
  const cfg = config({ idleTimeoutMinutes: 1 });
  const old = new WorktreePool(cwd, cfg, assert.fail, () => 1);
  const expiredSlot = async () => {
    const lease = await acquire(old);
    assert.ok(lease);
    await lease.release();
    return lease.path;
  };
  const initial = await expiredSlot();
  const session = new WorktreeSession(cwd, cfg, assert.fail);
  session.start(live());
  await waitFor(async () => !(await exists(initial)));
  const retained = await session.acquire(live(), () => {}, assert.fail, false);
  session.retain("w1", retained);
  const surplus = await expiredSlot();
  await old.cleanup();
  assert.ok(await exists(retained.path));
  await session.release("w1");
  assert.ok(!await exists(surplus));
  assert.ok(await exists(retained.path));
  await expiredSlot();
  await session.close();
  assert.deepEqual(await slots(dir), []);
});

test("recovers a dead lease owner without touching a live lease", async (t) => {
  const { cwd, dir } = await fixture(t);
  const cfg = config({ maxPoolSize: 1 });
  const child = childPool(t, cwd, cfg, 1);
  const path = await child.call("acquire");
  assert.ok(path);
  await writeFile(join(path, "tracked.txt"), "unrecovered\n");
  await writeFile(join(path, "untracked"), "unrecovered\n");
  const pool = new WorktreePool(cwd, cfg, assert.fail);
  await pool.start(live());
  assert.equal(await acquire(pool), undefined);
  assert.equal(await readFile(join(path, "tracked.txt"), "utf8"), "unrecovered\n");
  await child.stop();
  const recovered = await acquire(pool);
  assert.ok(recovered);
  assert.equal(recovered.path, path);
  assert.equal(await readFile(join(path, "tracked.txt"), "utf8"), "base\n");
  assert.equal(await exists(join(path, "untracked")), false);
  assert.deepEqual(await slots(dir), ["1"]);
  await recovered.release();
});

for (const phase of ["creating", "removing"] as const) {
  test(`recovers an interrupted ${phase} reservation and a stale pool lock`, async (t) => {
    const { cwd, dir } = await fixture(t);
    const cfg = config({ maxPoolSize: 1 });
    const deadOwner = childPool(t, cwd, cfg, 1);
    const path = await deadOwner.call("acquire");
    assert.ok(path && deadOwner.pid);
    await writeFile(`${path}.json`, JSON.stringify({ phase, idleSince: 1 }));
    if (phase === "removing") await rm(path, { recursive: true });
    await deadOwner.stop();
    await writeFile(join(dir, ".pool.lock"), JSON.stringify({ pid: deadOwner.pid, token: "3d564d85-801b-45d0-999f-55f44093068c" }));
    const first = childPool(t, cwd, cfg, 1);
    const second = childPool(t, cwd, cfg, 1);
    await Promise.all([first.call("start"), second.call("start")]);
    assert.deepEqual([...first.reports, ...second.reports], []);
    assert.deepEqual(await slots(dir), []);
    assert.equal(await exists(`${path}.lock`), false);
    assert.equal(await exists(`${path}.json`), false);
    assert.doesNotMatch(git(cwd, "worktree", "list", "--porcelain"), /detached/);
  });
}

test("concurrent cleanup preserves the shared minimum and never removes a leased slot", async (t) => {
  const { cwd, dir } = await fixture(t);
  const cfg = config({ initialPoolSize: 1, maxPoolSize: 3, idleTimeoutMinutes: 1 });
  let clock = 1;
  const pool = new WorktreePool(cwd, cfg, assert.fail, () => clock);
  const [a, b, retained] = await Promise.all([acquire(pool), acquire(pool), acquire(pool)]);
  assert.ok(a && b && retained);
  await a.release();
  clock++;
  await b.release();
  clock += 59_999;
  await pool.cleanup();
  assert.equal(await exists(a.path), false);
  assert.equal(await exists(b.path), true);
  clock++;
  const first = childPool(t, cwd, cfg, clock);
  const second = childPool(t, cwd, cfg, clock);
  await Promise.all([first.call("cleanup"), second.call("cleanup")]);
  assert.deepEqual(await slots(dir), [retained.path.split(/[\\/]/).at(-1)]);
  assert.equal(await exists(retained.path), true);
  await retained.release();
  clock += 60_001;
  await Promise.all([pool.cleanup(), first.call("cleanup"), second.call("cleanup")]);
  assert.equal(await slots(dir).then((value) => value.length), 1);
});

test("serialized cleanup removes only surplus slots with two sessions and no occupied minimum", async (t) => {
  const { cwd, dir } = await fixture(t);
  const cfg = config({ initialPoolSize: 1, maxPoolSize: 3, idleTimeoutMinutes: 1 });
  const pool = new WorktreePool(cwd, cfg, assert.fail, () => 1);
  const leases = await Promise.all([acquire(pool), acquire(pool), acquire(pool)]);
  assert.ok(leases.every((lease) => lease !== undefined));
  await Promise.all(leases.map((lease) => lease?.release()));
  const first = childPool(t, cwd, cfg, 60_002);
  const second = childPool(t, cwd, cfg, 60_002);
  await Promise.all([first.call("cleanup"), second.call("cleanup")]);
  assert.equal((await slots(dir)).length, 1);
  assert.deepEqual([...first.reports, ...second.reports], []);
});

test("cleanup does not force removal of a dirty idle slot", async (t) => {
  const { cwd, dir } = await fixture(t);
  let clock = 1;
  const reports: string[] = [];
  const pool = new WorktreePool(cwd, config({ idleTimeoutMinutes: 1 }), (message) => reports.push(message), () => clock);
  const lease = await acquire(pool);
  assert.ok(lease);
  await lease.release();
  await writeFile(join(lease.path, "dirty"), "preserve me");
  clock += 60_001;
  await pool.cleanup();
  assert.deepEqual(await slots(dir), ["1"]);
  assert.equal(await readFile(join(lease.path, "dirty"), "utf8"), "preserve me");
  assert.equal(await exists(join(dir, "1.lock")), false);
  assert.match(reports[0] ?? "", /Could not remove idle worktree/);
});

test("failed new setup rolls back; failed reused setup resets tracked and untracked output", async (t) => {
  const { root, cwd, dir } = await fixture(t);
  const fail = join(root, "fail");
  const pool = new WorktreePool(cwd, config({
    maxPoolSize: 1,
    setupCommand: `if [ -f ${shell(fail)} ]; then printf dirty > tracked.txt; touch untracked; exit 4; fi`,
  }), assert.fail);
  await writeFile(fail, "");
  await assert.rejects(acquire(pool), /setup command failed \(exit 4\)/);
  assert.deepEqual(await slots(dir), []);
  assert.equal(git(cwd, "worktree", "list", "--porcelain").split("worktree ").length, 2);
  await rm(fail);
  const lease = await acquire(pool);
  assert.ok(lease);
  await lease.release();
  await writeFile(fail, "");
  await assert.rejects(acquire(pool), /setup command failed \(exit 4\)/);
  assert.deepEqual(await slots(dir), ["1"]);
  assert.equal(await readFile(join(lease.path, "tracked.txt"), "utf8"), "base\n");
  assert.equal(await exists(join(lease.path, "untracked")), false);
  assert.equal(await exists(join(dir, "1.lock")), false);
});

test("setup has a 30-minute timeout and a timed-out creation is removed", async (t) => {
  const { cwd, dir } = await fixture(t);
  const original = AbortSignal.timeout;
  let setupTimeout: number | undefined;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 10_000) setupTimeout = ms;
    return original(ms === 30 * 60 * 1000 ? 50 : ms);
  });
  const pool = new WorktreePool(cwd, config({ setupCommand: "sleep 30" }), assert.fail);
  await assert.rejects(acquire(pool), /setup command timed out after 30 minutes/);
  assert.equal(setupTimeout, 30 * 60 * 1000);
  assert.deepEqual(await slots(dir), []);
  assert.equal(await exists(join(dir, "1.lock")), false);
});

test("aborting preparation kills setup before unlocking the reservation", async (t) => {
  const { root, cwd, dir } = await fixture(t);
  const pidFile = join(root, "pid");
  const cfg = config({ setupCommand: `echo $$ > ${shell(pidFile)}; sleep 30` });
  const pool = new WorktreePool(cwd, cfg, assert.fail);
  const abort = new AbortController();
  const pending = pool.acquire(abort.signal, () => undefined);
  void pending.catch(() => undefined);
  try {
    await waitFor(() => exists(pidFile));
    const pid = Number(await readFile(pidFile, "utf8"));
    assert.ok(pid > 0);
    abort.abort(new Error("cancel setup"));
    await assert.rejects(pending, /cancel setup/);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual(await slots(dir), []);
    assert.equal(await exists(join(dir, "1.lock")), false);
  } finally {
    abort.abort();
  }
});

test("does not reset or remove an unrelated directory replacing a pool worktree", async (t) => {
  const { root, cwd, dir } = await fixture(t);
  const reports: string[] = [];
  const pool = new WorktreePool(cwd, config({ maxPoolSize: 1 }), (message) => reports.push(message));
  const lease = await acquire(pool);
  assert.ok(lease);
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "sentinel"), "safe");
  await rename(lease.path, join(dir, "old"));
  await symlink(outside, lease.path, "dir");
  await assert.rejects(lease.release(), /Not a verified pool worktree/);
  await assert.rejects(acquire(pool), /require manual repair/);
  assert.equal(await readFile(join(outside, "sentinel"), "utf8"), "safe");
  assert.match(reports[0] ?? "", /Could not reset worktree/);
});
