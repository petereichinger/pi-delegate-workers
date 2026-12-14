import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSessionContext,
  CURRENT_SESSION_VERSION,
  type ExtensionContext,
  type SessionHeader,
  type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";

export function captureWorkerHistory(
  session: Pick<ExtensionContext["sessionManager"], "getBranch">,
  toolCallId: string,
): SessionMessageEntry["message"][] {
  const branch = session.getBranch();
  // Sibling calls from this assistant message can still be in flight.
  const delegation = branch.findIndex((entry) => entry.type === "message"
    && entry.message.role === "assistant"
    && entry.message.content.some((block) => block.type === "toolCall" && block.id === toolCallId));
  const completed = delegation < 0 ? branch : branch.slice(0, delegation);
  return structuredClone(buildSessionContext(completed).messages.filter((message) => message.role !== "system"));
}

export function openWorkerHistory(cwd: string, messages: SessionMessageEntry["message"][]) {
  const timestamp = new Date().toISOString();
  const header: SessionHeader = { type: "session", version: CURRENT_SESSION_VERSION, id: randomUUID(), cwd, timestamp };
  let parentId: string | null = null;
  const entries = messages.map((message): SessionMessageEntry => {
    const id = randomUUID();
    const entry: SessionMessageEntry = { type: "message", id, parentId, timestamp, message };
    parentId = id;
    return entry;
  });
  return openWorkerFile("worker.jsonl", [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

export function openWorkerFile(name: "worker.jsonl" | "results.json", content: string) {
  const directory = mkdtempSync(join(tmpdir(), "pi-delegate-"));
  const path = join(directory, name);
  const dispose = () => rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  try {
    writeFileSync(path, content, { mode: 0o600 });
  } catch (error) {
    dispose();
    throw error;
  }
  return { path, directory, dispose };
}
