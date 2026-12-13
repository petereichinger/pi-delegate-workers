import { randomUUID } from "node:crypto";
import { chmod, unlink } from "node:fs/promises";
import { createServer, createConnection, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type WorkerMail = { kind: "finding" | "blocker" | "question"; message: string; required?: boolean };
export type WorkerSlot = { signal: AbortSignal; token: string; release(): void };
export type WorkerCoordinator = {
  endpoint: string;
  acquire(signal?: AbortSignal, depth?: number, parentToken?: string): Promise<WorkerSlot>;
  acquireGroup(signal: AbortSignal): Promise<WorkerSlot>;
  close(): Promise<void>;
};

type MailHandler = (token: string, mail: WorkerMail, signal: AbortSignal) => Promise<string | undefined> | string | undefined;
type Lease = {
  socket: Socket;
  token: string;
  depth: number;
  parent?: Lease;
  group?: boolean;
  active: boolean;
  pendingResume?: Socket;
  mailSockets: Set<Socket>;
};
type Request = { socket: Socket; depth: number; parent?: Lease; group?: boolean; resume?: Lease };

const CONTROL_LINE_LIMIT = 128;
export const WORKER_MESSAGE_LIMIT = 4000;
// JSON can use six characters to escape a single input code unit.
const MAIL_LINE_LIMIT = WORKER_MESSAGE_LIMIT * 6 + CONTROL_LINE_LIMIT;

function parseJson(text: string): unknown {
  try { return JSON.parse(text); }
  catch { return undefined; }
}

function readWorkerMail(value: unknown): WorkerMail | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { kind, message, required } = value as Partial<WorkerMail>;
  if ((kind !== "finding" && kind !== "blocker" && kind !== "question") ||
    typeof message !== "string" || message.length > WORKER_MESSAGE_LIMIT ||
    (required !== undefined && typeof required !== "boolean")) return;
  return required === undefined ? { kind, message } : { kind, message, required };
}

async function deliverMail(socket: Socket, lease: Lease, mail: WorkerMail, handler: MailHandler): Promise<void> {
  const controller = new AbortController();
  lease.mailSockets.add(socket);
  socket.once("close", () => {
    lease.mailSockets.delete(socket);
    controller.abort();
  });
  const waitForReply = mail.kind === "question" && mail.required === true;
  try {
    const result = handler(lease.token, mail, controller.signal);
    if (!waitForReply) socket.end("ok\n");
    const reply = await result;
    if (!waitForReply || socket.destroyed) return;
    if (reply === undefined) socket.end("ok\n");
    else if (typeof reply === "string" && reply.length <= WORKER_MESSAGE_LIMIT) socket.end(`reply ${JSON.stringify(reply)}\n`);
    else socket.end("mail failed\n");
  } catch {
    if (!socket.destroyed && !socket.writableEnded) socket.end("mail failed\n");
  }
}

function connectCommand(endpoint: string, command: string, signal?: AbortSignal): Promise<WorkerSlot> {
  if (signal?.aborted) return Promise.reject(new Error("Worker slot request cancelled"));
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    const lost = new AbortController();
    let granted = false;
    let settled = false;
    let buffer = "";
    const cleanupPending = () => signal?.removeEventListener("abort", onAbort);
    const fail = (error: Error) => {
      if (granted) lost.abort();
      else if (!settled) {
        settled = true;
        cleanupPending();
        reject(error);
      }
      socket.destroy();
    };
    const onAbort = () => fail(new Error("Worker slot request cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    socket.on("connect", () => socket.write(`${command}\n`));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (!buffer.includes("\n")) {
        if (buffer.length > CONTROL_LINE_LIMIT) fail(new Error("Invalid worker coordinator response"));
        return;
      }
      const match = /^granted ([0-9a-f-]{36})\n$/.exec(buffer);
      if (!match || granted) { fail(new Error("Invalid worker coordinator response")); return; }
      granted = true;
      settled = true;
      cleanupPending();
      resolve({ signal: lost.signal, token: match[1]!, release: () => socket.destroy() });
    });
    socket.on("error", (error) => fail(error));
    socket.on("close", () => fail(new Error("Worker coordinator connection closed")));
  });
}

export function acquireWorkerSlot(
  endpoint: string,
  signal?: AbortSignal,
  depth = 1,
  parentToken?: string,
): Promise<WorkerSlot> {
  return connectCommand(endpoint, `acquire ${depth}${parentToken ? ` ${parentToken}` : ""}`, signal);
}

function requestResponse(endpoint: string, command: string, lineLimit: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error("Worker coordinator request cancelled"));
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    socket.setEncoding("utf8");
    let buffer = "";
    let done = false;
    const finish = (result: string | Error) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (typeof result === "string") resolve(result);
      else reject(result);
    };
    const onAbort = () => finish(new Error("Worker coordinator request cancelled"));
    socket.on("error", (error) => finish(error));
    socket.on("close", () => finish(new Error("Worker coordinator connection closed")));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    socket.on("connect", () => socket.write(`${command}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (buffer.length > lineLimit || (end !== -1 && end !== buffer.length - 1)) {
        finish(new Error("Invalid worker coordinator response"));
      } else if (end !== -1) finish(buffer.slice(0, end));
    });
  });
}

async function control(endpoint: string, command: string, signal?: AbortSignal): Promise<void> {
  const response = await requestResponse(endpoint, command, CONTROL_LINE_LIMIT, signal);
  if (response !== "ok") throw new Error(response || "Invalid worker coordinator response");
}

export async function sendWorkerMail(
  endpoint: string,
  token: string,
  mail: WorkerMail,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const payload = readWorkerMail(mail);
  if (!payload || token.length !== 36 || /[^0-9a-f-]/.test(token)) throw new Error("Invalid worker mail request");
  const response = await requestResponse(endpoint, `mail ${token} ${JSON.stringify(payload)}`, MAIL_LINE_LIMIT, signal);
  if (response === "ok") return;
  if (response === "invalid request" || response === "mail failed") throw new Error(response);
  if (response.startsWith("reply ")) {
    const reply = parseJson(response.slice(6));
    if (typeof reply === "string" && reply.length <= WORKER_MESSAGE_LIMIT) return reply;
  }
  throw new Error("Invalid worker coordinator response");
}

export function yieldWorkerSlot(endpoint: string, token: string, signal?: AbortSignal): Promise<void> {
  return control(endpoint, `yield ${token}`, signal);
}

export function pauseWorkerSlot(endpoint: string, token: string, signal?: AbortSignal): Promise<void> {
  return control(endpoint, `pause ${token}`, signal);
}

export function resumeWorkerSlot(endpoint: string, token: string, signal?: AbortSignal): Promise<void> {
  return control(endpoint, `resume ${token}`, signal);
}

export async function createWorkerCoordinator(limits: {
  maxActive: number;
  maxLive: number;
  maxDepth?: 1 | 2;
}, onMail?: MailHandler): Promise<WorkerCoordinator> {
  const maxDepth = limits.maxDepth ?? 2;
  if (!Number.isSafeInteger(limits.maxActive) || limits.maxActive < 1 ||
    !Number.isSafeInteger(limits.maxLive) || limits.maxLive < limits.maxActive ||
    (maxDepth === 2 && limits.maxLive < 2)) {
    throw new Error("Worker limits require 1 <= maxActive <= maxLive and maxLive >= 2 for nesting");
  }
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\pi-delegate-${randomUUID()}`
    : join(tmpdir(), `pi-delegate-${randomUUID()}.sock`);
  const queue: Request[] = [];
  const sockets = new Set<Socket>();
  const leases = new Map<string, Lease>();
  const manualHolds = new Set<Lease>();
  let active = 0;
  let closing = false;
  const liveRootCount = () => [...leases.values()].filter((lease) => lease.depth === 1).length;
  const removeLease = (lease: Lease) => {
    if (!leases.has(lease.token)) return;
    for (const child of [...leases.values()]) if (child.parent === lease) child.socket.destroy();
    for (const request of [...queue]) if (request.parent === lease || request.resume === lease) request.socket.destroy();
    lease.pendingResume?.destroy();
    for (const socket of lease.mailSockets) socket.destroy();
    leases.delete(lease.token);
    manualHolds.delete(lease);
    if (lease.active) active--;
  };
  const drain = () => {
    if (closing) return;
    while (active < limits.maxActive) {
      const index = queue.findIndex((request) => {
        if (request.socket.destroyed) return false;
        if (request.resume) return leases.has(request.resume.token);
        if (request.parent ? manualHolds.has(request.parent) : manualHolds.size > 0) return false;
        if (request.parent?.group && [...manualHolds].some((held) => held.parent === request.parent)) return false;
        if (leases.size >= limits.maxLive) return false;
        if (request.depth === 1 && (maxDepth === 2 || request.group) && liveRootCount() >= limits.maxLive - 1) return false;
        return !request.parent || leases.has(request.parent.token);
      });
      if (index < 0) break;
      const request = queue.splice(index, 1)[0]!;
      if (request.resume) {
        request.resume.active = true;
        manualHolds.delete(request.resume);
        request.resume.pendingResume = undefined;
        active++;
        request.socket.end("ok\n");
      } else {
        const lease: Lease = {
          socket: request.socket,
          token: randomUUID(),
          depth: request.depth,
          parent: request.parent,
          group: request.group,
          active: !request.group,
          mailSockets: new Set(),
        };
        leases.set(lease.token, lease);
        if (lease.active) active++;
        request.socket.write(`granted ${lease.token}\n`);
      }
    }
  };
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let requested = false;
    socket.on("data", (chunk: string) => {
      if (requested) { socket.destroy(); return; }
      buffer += chunk;
      const isMail = buffer.startsWith("mail ");
      if (buffer.length > (isMail ? MAIL_LINE_LIMIT : CONTROL_LINE_LIMIT)) { socket.destroy(); return; }
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      requested = true;
      if (end !== buffer.length - 1) { socket.destroy(); return; }
      if (isMail) {
        const tokenEnd = buffer.indexOf(" ", 5);
        const lease = tokenEnd !== -1 ? leases.get(buffer.slice(5, tokenEnd)) : undefined;
        if (!onMail || lease?.depth !== 1 || lease.socket.destroyed) { socket.end("invalid request\n"); return; }
        const mail = readWorkerMail(parseJson(buffer.slice(tokenEnd + 1, end)));
        if (!mail) { socket.end("invalid request\n"); return; }
        void deliverMail(socket, lease, mail, onMail);
        return;
      }
      const parts = buffer.trim().split(" ");
      if (parts[0] === "group" && parts.length === 1 && limits.maxLive >= 2) {
        queue.push({ socket, depth: 1, group: true });
        drain();
      } else if (parts[0] === "acquire") {
        const depth = Number(parts[1]);
        const parent = parts[2] ? leases.get(parts[2]) : undefined;
        if (!Number.isInteger(depth) || depth < 1 || depth > (parent?.group ? 2 : maxDepth) ||
          (depth === 1 && (parts.length !== 2)) ||
          (depth > 1 && (!parent || parent.depth + 1 !== depth || parts.length !== 3))) {
          socket.end("invalid request\n"); return;
        }
        queue.push({ socket, depth, parent });
        drain();
      } else if (parts[0] === "yield" || parts[0] === "pause" || parts[0] === "resume") {
        const lease = parts.length === 2 ? leases.get(parts[1]!) : undefined;
        if (!lease || (parts[0] === "pause" && lease.depth !== 1 && !lease.parent?.group) ||
          ((parts[0] === "yield" || parts[0] === "pause") && !lease.active) ||
          (parts[0] === "resume" && (lease.active || lease.pendingResume))) {
          socket.end("invalid request\n"); return;
        }
        if (parts[0] === "yield" || parts[0] === "pause") {
          lease.active = false;
          if (parts[0] === "pause") manualHolds.add(lease);
          active--;
          socket.end("ok\n");
          drain();
        } else {
          lease.pendingResume = socket;
          queue.push({ socket, depth: lease.depth, resume: lease });
          drain();
        }
      } else socket.end("invalid request\n");
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
      for (const lease of leases.values()) if (lease.socket === socket) removeLease(lease);
      const index = queue.findIndex((request) => request.socket === socket);
      if (index !== -1) {
        const [request] = queue.splice(index, 1);
        if (request?.resume) request.resume.pendingResume = undefined;
      }
      drain();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint, () => { server.off("error", reject); resolve(); });
    });
    if (process.platform !== "win32") await chmod(endpoint, 0o600);
  } catch (error) {
    server.close();
    if (process.platform !== "win32") await unlink(endpoint).catch(() => undefined);
    throw error;
  }
  return {
    endpoint,
    acquire: (signal, depth = 1, parentToken) => acquireWorkerSlot(endpoint, signal, depth, parentToken),
    acquireGroup: (signal) => limits.maxLive < 2
      ? Promise.reject(new Error("Redundant reviews require at least two live worker slots."))
      : connectCommand(endpoint, "group", signal),
    async close() {
      if (closing) return;
      closing = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") await unlink(endpoint).catch(() => undefined);
    },
  };
}
