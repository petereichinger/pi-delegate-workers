import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { git, gitEnvironment } from "./worktree-git.ts";
import type { IsolationConfig } from "./config.ts";

export type WorktreeLease = {
  path: string;
  release(): Promise<void>;
};

type Owner = { pid: number; token: string };
type SlotState =
  | { phase: "creating" | "broken" }
  | { phase: "ready" | "removing"; idleSince: number };
type Pool = { dir: string; commonDir: string };
type Reservation = { slot: number; state: SlotState; owner: Owner };

const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
const LOCK_RETRY_MS = 25;
const TOKEN_PATTERN = /^[0-9a-f-]{36}$/;
const SLOT_PATTERN = /^([1-9][0-9]*)\.(json|lock)$/;
function errno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pathStat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!errno(error, "ENOENT")) throw error;
  }
}

async function readRecord(path: string): Promise<Record<string, unknown> | undefined> {
  const stat = await pathStat(path);
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`Not a worktree pool record: ${path}`);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (errno(error, "ENOENT")) return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || !value || Array.isArray(value)) {
    throw new Error(`Invalid worktree pool record: ${path}`);
  }
  return value as Record<string, unknown>;
}

async function writeRecord(path: string, value: Owner | SlotState | { commonDir: string }, exclusive = false): Promise<boolean> {
  const temp = join(dirname(path), `.record-${process.pid}-${randomUUID()}`);
  await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  try {
    if (exclusive) await link(temp, path);
    else await rename(temp, path);
    return true;
  } catch (error) {
    if (exclusive && errno(error, "EEXIST")) return false;
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

async function readOwner(path: string): Promise<Owner | undefined> {
  const record = await readRecord(path);
  if (!record) return undefined;
  const { pid, token } = record;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
    typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    throw new Error(`Invalid worktree lock: ${path}`);
  }
  return { pid, token };
}

function owner(): Owner {
  return { pid: process.pid, token: randomUUID() };
}

function dead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errno(error, "ESRCH");
  }
}

async function withLock<T>(path: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const claim = owner();
  for (;;) {
    signal?.throwIfAborted();
    if (await writeRecord(path, claim, true)) break;
    const stale = await readOwner(path);
    if (stale && dead(stale.pid)) {
      // A token-specific lock serializes reapers so they cannot unlink a successor.
      await withLock(join(dirname(path), `.reap-${stale.token}.lock`), async () => {
        if ((await readOwner(path))?.token === stale.token && dead(stale.pid)) await unlink(path);
      }, signal);
    } else {
      await delay(LOCK_RETRY_MS, undefined, { signal });
    }
  }
  try {
    signal?.throwIfAborted();
    return await action();
  } finally {
    await unlink(path);
  }
}

async function runSetup(cwd: string, command: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const ownGroup = process.platform !== "win32";
  const child = spawn(command, {
    cwd, env: { ...gitEnvironment(), PI_DELEGATE_WORKTREE: cwd }, stdio: ["ignore", "pipe", "pipe"],
    shell: true, detached: ownGroup, windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout = (stdout + text).slice(-4096);
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr = (stderr + text).slice(-4096); });

  const abort = () => {
    if (!child.pid) return;
    try {
      if (ownGroup) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch (error) {
      if (!errno(error, "ESRCH")) child.kill("SIGKILL");
    }
  };
  const exit = new Promise<number | null>((accept, reject) => {
    child.on("error", reject);
    child.on("close", accept);
  });
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    const code = await exit;
    signal.throwIfAborted();
    if (code !== 0) {
      throw new Error(`Worktree setup command failed${code === null ? "" : ` (exit ${code})`}: ${(stderr || stdout).trim()}`);
    }
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function gitLine(output: string): string {
  return output.replace(/\r?\n$/, "");
}

function slotPath(pool: Pool, slot: number): string {
  return join(pool.dir, String(slot));
}

function slotLock(pool: Pool, slot: number): string {
  return `${slotPath(pool, slot)}.lock`;
}

function slotRecord(pool: Pool, slot: number): string {
  return `${slotPath(pool, slot)}.json`;
}

async function readSlots(pool: Pool): Promise<Map<number, SlotState | undefined>> {
  const slots = new Map<number, SlotState | undefined>();
  for (const entry of (await readdir(pool.dir)).sort()) {
    const match = SLOT_PATTERN.exec(entry);
    if (!match) continue;
    const slot = Number(match[1]);
    if (!Number.isSafeInteger(slot)) continue;
    if (match[2] === "lock") {
      if (!slots.has(slot)) slots.set(slot, undefined);
      continue;
    }
    const record = await readRecord(join(pool.dir, entry));
    const phase = record?.phase;
    if (phase === "creating" || phase === "broken") {
      slots.set(slot, { phase });
    } else if (phase === "ready" || phase === "removing") {
      const idleSince = record?.idleSince;
      slots.set(slot, { phase, idleSince: typeof idleSince === "number" && idleSince >= 0 ? idleSince : Infinity });
    } else {
      throw new Error(`Invalid worktree slot record: ${join(pool.dir, entry)}`);
    }
  }
  return slots;
}

async function registered(cwd: string, path: string): Promise<boolean> {
  const list = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  return list.split("\0").some((field) => field.startsWith("worktree ") && resolve(field.slice(9)) === path);
}

async function verify(pool: Pool, path: string): Promise<void> {
  const pathInfo = await pathStat(path);
  const control = await pathStat(join(path, ".git"));
  if (!pathInfo?.isDirectory() || !control?.isFile() || await realpath(path) !== path) {
    throw new Error(`Not a verified pool worktree: ${path}`);
  }
  const adminDir = resolve(gitLine(await git(path, ["rev-parse", "--absolute-git-dir"])));
  const prefix = join(pool.commonDir, "worktrees");
  if (dirname(adminDir) !== prefix || await realpath(adminDir) !== adminDir) {
    throw new Error(`Not a linked worktree of this repository: ${path}`);
  }
  const backlink = gitLine(await readFile(join(adminDir, "gitdir"), "utf8"));
  if (resolve(adminDir, backlink) !== join(path, ".git")) {
    throw new Error(`Git worktree registration does not match ${path}`);
  }
}

export class WorktreePool {
  private pool?: Promise<Pool>;
  private readonly cwd: string;
  private readonly config: IsolationConfig;
  private readonly report: (message: string) => void;
  private readonly now: () => number;

  constructor(cwd: string, config: IsolationConfig, report: (message: string) => void, now = Date.now) {
    this.cwd = cwd;
    this.config = config;
    this.report = report;
    this.now = now;
  }

  private async openPool(): Promise<Pool> {
    const inside = gitLine(await git(this.cwd, ["rev-parse", "--is-inside-work-tree"]));
    if (inside !== "true") throw new Error("Worktree isolation requires a Git work tree");
    const commonDir = await realpath(gitLine(await git(this.cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])));
    const requested = this.config.poolDir === null ? join(commonDir, "delegate-worktrees") : resolve(this.cwd, this.config.poolDir);
    await mkdir(requested, { recursive: true, mode: 0o700 });
    const pool = { dir: await realpath(requested), commonDir };
    await this.lock(pool, async () => {
      const path = join(pool.dir, ".pool.json");
      const identity = await readRecord(path);
      if (!identity) await writeRecord(path, { commonDir });
      else if (identity.commonDir !== commonDir) throw new Error(`Worktree pool belongs to another repository: ${pool.dir}`);
    });
    return pool;
  }

  private getPool(): Promise<Pool> {
    this.pool ??= this.openPool().catch((error: unknown) => {
      this.pool = undefined;
      throw error;
    });
    return this.pool;
  }

  private lock<T>(pool: Pool, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withLock(join(pool.dir, ".pool.lock"), action, signal);
  }

  private async clean(path: string): Promise<void> {
    await git(path, ["clean", "-fd"]);
    for (const removal of this.config.resetRemove) {
      const target = resolve(path, removal);
      const parts = relative(path, target).split(sep);
      if (isAbsolute(removal) || !parts[0] || parts[0] === ".." ||
        parts.some((part) => part.toLowerCase() === ".git")) {
        throw new Error(`Invalid worktree resetRemove path: ${removal}`);
      }
      let parent = path;
      let present = true;
      for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        if (!(await pathStat(parent))?.isDirectory()) {
          present = false;
          break;
        }
      }
      if (present) await rm(target, { recursive: true, force: true });
    }
  }

  private async reset(pool: Pool, path: string): Promise<void> {
    await verify(pool, path);
    await git(path, ["reset", "--hard", "HEAD"]);
    await this.clean(path);
  }

  private async finish(pool: Pool, reservation: Reservation, state?: SlotState): Promise<void> {
    await this.lock(pool, async () => {
      const { slot, owner: claim } = reservation;
      if ((await readOwner(slotLock(pool, slot)))?.token !== claim.token) {
        throw new Error(`Lost ownership of worktree slot ${slotPath(pool, slot)}`);
      }
      if (state) await writeRecord(slotRecord(pool, slot), state);
      else await rm(slotRecord(pool, slot), { force: true });
      await unlink(slotLock(pool, slot));
    });
  }

  private async release(pool: Pool, reservation: Reservation): Promise<void> {
    const path = slotPath(pool, reservation.slot);
    try {
      await this.reset(pool, path);
    } catch (error) {
      await this.finish(pool, reservation, { phase: "broken" });
      this.report(`Could not reset worktree ${path}: ${detail(error)}`);
      throw error;
    }
    await this.finish(pool, reservation, { phase: "ready", idleSince: this.now() });
  }

  private async remove(pool: Pool, path: string, force: boolean): Promise<void> {
    if (await pathStat(path)) {
      await verify(pool, path);
    } else if (!await registered(this.cwd, path)) {
      return;
    }
    await git(this.cwd, ["worktree", "remove", ...(force ? ["--force"] : []), "--", path]);
  }

  private async rollback(pool: Pool, reservation: Reservation): Promise<void> {
    const path = slotPath(pool, reservation.slot);
    try {
      await this.remove(pool, path, true);
    } catch (error) {
      await this.finish(pool, reservation, { phase: "broken" });
      this.report(`Could not roll back creation of worktree ${path}: ${detail(error)}`);
      return;
    }
    await this.finish(pool, reservation);
  }

  private async recover(pool: Pool, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const reservation = await this.lock(pool, async () => {
        for (const [slot, state] of await readSlots(pool)) {
          const path = slotLock(pool, slot);
          const previous = await readOwner(path);
          if (previous && (!dead(previous.pid) || (await readOwner(path))?.token !== previous.token)) continue;
          if (!state || state.phase === "broken") {
            if (previous) await unlink(path);
            continue;
          }
          if (!previous && state.phase === "ready") continue;
          const claim = owner();
          if (!await writeRecord(path, claim, !previous)) continue;
          return { slot, state, owner: claim };
        }
      }, signal);
      if (!reservation) return;
      const { state, slot } = reservation;
      const path = slotPath(pool, slot);
      if (state.phase === "creating") await this.rollback(pool, reservation);
      if (state.phase === "removing") await this.removeIdle(pool, reservation, state.idleSince);
      if (state.phase === "ready") {
        try {
          // A worktree may have vanished while its owner held a lease.
          if (await pathStat(path)) await this.release(pool, reservation);
          else {
            await this.remove(pool, path, true);
            await this.finish(pool, reservation);
          }
        } catch (error) {
          if ((await readOwner(slotLock(pool, slot)))?.token === reservation.owner.token) {
            await this.finish(pool, reservation, { phase: "broken" });
            this.report(`Could not recover worktree ${path}: ${detail(error)}`);
          }
        }
      }
    }
  }

  private async reserve(pool: Pool, prewarm: boolean, signal: AbortSignal): Promise<Reservation | undefined> {
    return this.lock(pool, async () => {
      const slots = await readSlots(pool);
      if (prewarm) {
        const retained = [...slots.values()].filter((state) => state?.phase === "creating" || state?.phase === "ready").length;
        if (retained >= this.config.initialPoolSize) return undefined;
      } else {
        for (const [slot, state] of slots) {
          if (state?.phase !== "ready") continue;
          const claim = owner();
          if (!await writeRecord(slotLock(pool, slot), claim, true)) continue;
          return { slot, state, owner: claim };
        }
      }
      if (slots.size >= this.config.maxPoolSize) {
        if ([...slots.values()].every((state) => state?.phase === "broken")) {
          throw new Error(`All worktree slots in ${pool.dir} require manual repair`);
        }
        return undefined;
      }
      for (let slot = 1; ; slot++) {
        if (slots.has(slot) || await pathStat(slotPath(pool, slot))) continue;
        const claim = owner();
        const state = { phase: "creating" } as const;
        if (!await writeRecord(slotLock(pool, slot), claim, true)) continue;
        try {
          await writeRecord(slotRecord(pool, slot), state);
        } catch (error) {
          await unlink(slotLock(pool, slot));
          throw error;
        }
        return { slot, state, owner: claim };
      }
    }, signal);
  }

  private async prepare(pool: Pool, reservation: Reservation, signal: AbortSignal): Promise<string> {
    const path = slotPath(pool, reservation.slot);
    signal.throwIfAborted();
    const base = gitLine(await git(this.cwd, ["rev-parse", "--verify", "HEAD^{commit}"]));
    signal.throwIfAborted();
    if (reservation.state.phase === "creating") await git(this.cwd, ["worktree", "add", "--detach", "--", path, base]);
    await verify(pool, path);
    signal.throwIfAborted();
    await git(path, ["checkout", "--detach", "--force", base]);
    await this.clean(path);
    signal.throwIfAborted();
    if (this.config.setupCommand !== null) {
      const timeout = AbortSignal.timeout(SETUP_TIMEOUT_MS);
      try {
        await runSetup(path, this.config.setupCommand, AbortSignal.any([signal, timeout]));
      } catch (error) {
        if (!signal.aborted && timeout.aborted) throw new Error("Worktree setup command timed out after 30 minutes", { cause: error });
        throw error;
      }
    }
    signal.throwIfAborted();
    return path;
  }

  private async failedPreparation(pool: Pool, reservation: Reservation): Promise<void> {
    if (reservation.state.phase === "creating") await this.rollback(pool, reservation);
    else await this.release(pool, reservation).catch(() => undefined);
  }

  async start(signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      const pool = await this.getPool();
      await this.recover(pool, signal);
      await this.cleanIdle(pool, signal);
      for (;;) {
        const reservation = await this.reserve(pool, true, signal);
        if (!reservation) return;
        try {
          await this.prepare(pool, reservation, signal);
        } catch (error) {
          await this.failedPreparation(pool, reservation);
          throw error;
        }
        await this.finish(pool, reservation, { phase: "ready", idleSince: this.now() });
      }
    } catch (error) {
      if (!signal.aborted) this.report(`Could not pre-warm worktree pool: ${detail(error)}`);
    }
  }

  async acquire(signal: AbortSignal, onPreparing: () => void): Promise<WorktreeLease | undefined> {
    signal.throwIfAborted();
    const pool = await this.getPool();
    await this.recover(pool, signal);
    const reservation = await this.reserve(pool, false, signal);
    if (!reservation) return undefined;
    try {
      onPreparing();
      const path = await this.prepare(pool, reservation, signal);
      if (reservation.state.phase === "creating") {
        await this.lock(pool, async () => {
          await writeRecord(slotRecord(pool, reservation.slot), { phase: "ready", idleSince: this.now() });
        }, signal);
      }
      signal.throwIfAborted();
      let released: Promise<void> | undefined;
      return { path, release: () => released ??= this.release(pool, reservation) };
    } catch (error) {
      await this.failedPreparation(pool, reservation);
      throw error;
    }
  }

  private async removeIdle(pool: Pool, reservation: Reservation, idleSince: number): Promise<void> {
    const path = slotPath(pool, reservation.slot);
    try {
      await this.remove(pool, path, false);
    } catch (error) {
      await this.finish(pool, reservation, { phase: "ready", idleSince });
      this.report(`Could not remove idle worktree ${path}: ${detail(error)}`);
      return;
    }
    await this.finish(pool, reservation);
  }

  private async cleanIdle(pool: Pool, signal?: AbortSignal): Promise<void> {
    const attempted = new Set<number>();
    for (;;) {
      const reservation = await this.lock(pool, async () => {
        const slots = await readSlots(pool);
        const ready = [...slots.entries()].flatMap(([slot, state]) => state?.phase === "ready" ? [{ slot, state }] : []);
        if (ready.length <= this.config.initialPoolSize) return;
        ready.sort((a, b) => a.state.idleSince - b.state.idleSince);
        const expiry = this.now() - this.config.idleTimeoutMinutes * 60_000;
        for (const { slot, state } of ready) {
          if (attempted.has(slot) || state.idleSince > expiry) continue;
          const claim = owner();
          const removing = { phase: "removing", idleSince: state.idleSince } as const;
          if (!await writeRecord(slotLock(pool, slot), claim, true)) continue;
          try {
            await writeRecord(slotRecord(pool, slot), removing);
          } catch (error) {
            await unlink(slotLock(pool, slot));
            throw error;
          }
          return { slot, state, owner: claim };
        }
      }, signal);
      if (!reservation) return;
      attempted.add(reservation.slot);
      await this.removeIdle(pool, reservation, reservation.state.idleSince);
    }
  }

  async cleanup(): Promise<void> {
    try {
      const pool = await this.getPool();
      await this.recover(pool);
      await this.cleanIdle(pool);
    } catch (error) {
      this.report(`Could not clean worktree pool: ${detail(error)}`);
    }
  }
}
