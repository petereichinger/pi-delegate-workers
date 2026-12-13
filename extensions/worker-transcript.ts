import { stripVTControlCharacters } from "node:util";
import type { RpcEvent } from "./rpc-worker.ts";
import type { captureWorkerHistory } from "./worker-history.ts";

const MAX_ENTRIES = 10_000;
const MAX_ENTRY_CHARS = 256_000;
const MAX_TOTAL_CHARS = 512_000;
const TRUNCATED = "[earlier transcript omitted]";

function clean(value: string): string {
  return stripVTControlCharacters(value).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

function bounded(value: string): string {
  const text = clean(value);
  return text.length > MAX_ENTRY_CHARS ? `${text.slice(0, MAX_ENTRY_CHARS)}\n[entry truncated]` : text;
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => block && block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

function messageText(message: any): string {
  if (!message || typeof message !== "object") return "";
  const role = message.role;
  if (role === "user" || role === "custom") return `User:\n${textContent(message.content)}`;
  if (role === "assistant") {
    const blocks = Array.isArray(message.content) ? message.content : [];
    const items = blocks.flatMap((block: any) => {
      if (block?.type === "text" && typeof block.text === "string") return [block.text];
      if (block?.type === "toolCall") {
        const name = typeof block.name === "string" ? block.name : "tool";
        let args = "";
        try { args = JSON.stringify(block.arguments ?? {}); } catch { args = "[unavailable]"; }
        return [`Tool call ${name}: ${args}`];
      }
      return [];
    });
    return items.length ? `Assistant:\n${items.join("\n")}` : "";
  }
  if (role === "toolResult") return `Tool result ${typeof message.toolName === "string" ? message.toolName : "tool"}${message.isError ? " (error)" : ""}:\n${textContent(message.content)}`;
  if (role === "bashExecution") return `Shell: ${typeof message.command === "string" ? message.command : ""}\n${typeof message.output === "string" ? message.output : ""}`;
  if ((role === "branchSummary" || role === "compactionSummary") && typeof message.summary === "string") return `Summary:\n${message.summary}`;
  return "";
}

export class WorkerTranscript {
  private entries: string[] = [];
  private chars = 0;
  private omitted = false;
  private pending = new Map<number, string>();
  private assistant = false;
  private cachedLines?: string[];
  private readonly onAppend?: (lines: string[]) => void;

  constructor(
    history: ReturnType<typeof captureWorkerHistory> = [],
    onAppend?: (lines: string[]) => void,
  ) {
    this.onAppend = onAppend;
    for (const message of history) this.add(messageText(message));
  }

  append(lines: string[]): void {
    this.add(lines.filter((line) => typeof line === "string").join("\n"));
  }

  private trim(pendingChars = 0) {
    while (this.entries.length > MAX_ENTRIES || this.chars + pendingChars > MAX_TOTAL_CHARS) {
      const entry = this.entries.shift();
      if (entry === undefined) break;
      this.chars -= entry.length;
      this.omitted = true;
    }
  }

  private add(text: string) {
    if (!text) return;
    const entry = bounded(text);
    this.cachedLines = undefined;
    this.entries.push(entry);
    this.chars += entry.length;
    this.trim();
    try { this.onAppend?.(entry.split("\n")); } catch { /* Display listeners do not control transcript capture. */ }
  }

  observe(event: RpcEvent): void {
    if (event?.type === "message_start" && event.message?.role === "assistant") {
      this.flushPending();
      this.assistant = true;
      return;
    }
    if (event?.type === "message_update" && this.assistant) {
      const update = event.assistantMessageEvent;
      if (!Number.isSafeInteger(update?.contentIndex) || update.contentIndex < 0 || update.contentIndex >= 100) return;
      if (update.type !== "text_delta" && update.type !== "text_end") return;
      const index = update.contentIndex as number;
      const prior = this.pending.get(index) ?? "";
      const remaining = MAX_TOTAL_CHARS - [...this.pending.values()].reduce((total, text) => total + text.length, 0) + prior.length;
      if (update.type === "text_delta" && typeof update.delta === "string") {
        const available = Math.min(remaining, MAX_ENTRY_CHARS) - prior.length;
        if (available <= 0) return;
        this.pending.set(index, prior + clean(update.delta.slice(0, available)));
        this.cachedLines = undefined;
      } else if (update.type === "text_end" && typeof update.content === "string") {
        this.pending.set(index, bounded(update.content.slice(0, Math.max(0, remaining))));
        this.cachedLines = undefined;
      }
      this.trim([...this.pending.values()].reduce((total, text) => total + text.length, 0));
      return;
    }
    if (event?.type === "message_end") {
      if (event.message?.role === "assistant") {
        const text = messageText(event.message);
        if (text) this.add(text);
        else this.flushPending();
        this.pending.clear();
        this.cachedLines = undefined;
        this.assistant = false;
      } else this.add(messageText(event.message));
    }
  }

  private flushPending() {
    const partial = this.partial();
    if (partial) this.add(partial);
    this.pending.clear();
    this.cachedLines = undefined;
  }

  private partial(): string {
    const text = [...this.pending].sort(([a], [b]) => a - b).map(([, value]) => value).join("\n");
    return text ? `Assistant (in progress):\n${text}` : "";
  }

  get hasContent() {
    return this.entries.length > 0 || this.pending.size > 0;
  }

  lines(): string[] {
    if (!this.cachedLines) {
      const partial = this.partial();
      this.cachedLines = [...(this.omitted ? [TRUNCATED] : []), ...this.entries, ...(partial ? [partial] : [])].flatMap((entry) => entry.split("\n"));
    }
    return this.cachedLines;
  }
}
