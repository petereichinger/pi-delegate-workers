import { stripVTControlCharacters } from "node:util";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { WorkerRow } from "./worker-browser.ts";
import type { captureWorkerHistory } from "./worker-history.ts";
import { WORKER_ROLE_POLICY, type WorkerRole } from "./worker-roles.ts";
import { WorkerTranscript } from "./worker-transcript.ts";

type WorkerUiState = keyof typeof WORKER_STATE_STYLES;

const WORKER_STATE_STYLES = {
  skipped: { icon: "", fg: "muted" },
  reply: { icon: "", fg: "warning" },
  preparing: { icon: "", fg: "muted" },
  queued: { icon: "", fg: "muted" },
  waiting: { icon: "", fg: "muted" },
  starting: { icon: "", fg: "muted" },
  working: { icon: "", fg: "accent" },
  synthesizing: { icon: "", fg: "warning" },
  pausing: { icon: "", fg: "warning" },
  paused: { icon: "", fg: "warning" },
  resuming: { icon: "", fg: "muted" },
  done: { icon: "", fg: "success" },
  cancelled: { icon: "", fg: "warning" },
  "timed out": { icon: "", fg: "warning" },
  error: { icon: "", fg: "error" },
} as const;

export type WorkerView = Omit<WorkerRow, "transcript" | "summary"> & {
  status: WorkerUiState;
  badges: [id: string, profile: string, role: string, modelSet: string];
  description: string;
  activity: string;
};
type DisplayState = {
  id: string;
  task: string;
  label?: string;
  role: WorkerRole;
  profile: string;
  model?: string | null;
  modelSet?: string;
  status: string;
  latestMessage: string;
  activeTools?: ReadonlyMap<string, { name: string; message: string }>;
  lastActivity?: string;
  pause?: { status?: string };
  waitingForReply?: boolean;
  nested?: WorkerView[];
  children?: DisplayState[];
};

const clean = (text: string) => stripVTControlCharacters(text)
  .replace(/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
// Padding is column alignment, so only line breaks and control codes are removed here.
const safe = (text: string) => stripVTControlCharacters(text).replace(/[\r\n\t\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ");

function clip(text: string, width: number) {
  const value = safe(text);
  const bounded = value.length > width ? value.slice(0, width - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : value;
  return stripVTControlCharacters(truncateToWidth(bounded, width, "…"));
}

// Display IDs keep at least two digits per segment.
export function displayWorkerId(id: string) {
  return id.replace(/\d+/g, (digits) => digits.padStart(2, "0"));
}

const PROFILE_LABELS = { fast: "fast", balanced: "blcd", deep: "deep" } as const;
const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

function shortActivity(worker: DisplayState, status: WorkerUiState): string {
  if (status === "reply") return "Waiting for reply";
  if (status === "queued") return "Waiting for slot";
  if (status === "waiting" || status === "preparing") return clean(worker.latestMessage) || "Waiting";
  if (status !== "working" && status !== "synthesizing") return status[0]!.toUpperCase() + status.slice(1);
  const tool = worker.activeTools && [...worker.activeTools.values()].at(-1);
  if (!tool) {
    if (worker.latestMessage === "Cancelling") return "Cancelling";
    if (status === "synthesizing") return "Synthesizing";
    return "Thinking";
  }
  switch (tool.name) {
    case "read":
    case "edit":
    case "write": return clean(tool.message).replace(/^([A-Za-z]+ ).*[\\/]/, "$1");
    case "grep":
    case "find": return "Searching";
    case "bash": {
      const command = tool.message.slice("Running ".length);
      if (/^(?:npm|pnpm|yarn|bun|cargo|go) (?:run )?test\b|^(?:pytest|vitest|jest)\b/.test(command)) return "Running tests";
      if (/^(?:rg|grep|fd|find)\b/.test(command)) return "Searching";
      return "Running command";
    }
    default: return "Using " + clean(tool.name);
  }
}

export function workerView(worker: DisplayState): WorkerView {
  const state = worker.status === "cancelled" ? worker.status : worker.pause?.status ?? (worker.waitingForReply ? "reply" : worker.status);
  const status = Object.hasOwn(WORKER_STATE_STYLES, state) ? state as WorkerUiState : "working";
  const badges: WorkerView["badges"] = [
    displayWorkerId(worker.id),
    clean(PROFILE_LABELS[worker.profile as keyof typeof PROFILE_LABELS] ?? worker.profile),
    WORKER_ROLE_POLICY[worker.role].icon,
    clean(worker.modelSet ?? "baseline"),
  ];
  const activity = status === "pausing" ? "Waiting for the current turn to stop"
    : status === "paused" ? "Paused until resumed"
    : status === "resuming" ? "Waiting for an active slot"
    : status === "reply" ? "Waiting for a reply from the parent"
    : clean(worker.latestMessage);
  return {
    id: worker.id, status,
    badges,
    activity: shortActivity(worker, status),
    description: clip(clean(worker.label || worker.task), 100),
    details: [
      clip(`${["done", "cancelled", "timed out", "error", "skipped"].includes(status) ? "Result" : "Now"}: ${activity}`, 240),
      clip(worker.lastActivity && worker.lastActivity !== activity
        ? `Last: ${clean(worker.lastActivity)}`
        : `Worker: ${worker.role} · ${worker.model ?? "default model"}`, 240),
    ],
  };
}

export function workerViews(states: DisplayState[]): WorkerView[] {
  const sorted = [...states].sort((a, b) => a.id.localeCompare(b.id, "en", { numeric: true }));
  return sorted.flatMap((state) => [
    workerView(state),
    ...(state.children?.map(workerView) ?? []),
    ...(state.nested ?? []),
  ]);
}

type Foreground = (color: typeof WORKER_STATE_STYLES[WorkerUiState]["fg"] | "text" | "dim", text: string) => string;

export function formatWorkerWidgetLines(views: WorkerView[], fg: Foreground = (_, text) => text, width = 100): string[] {
  const limit = Math.min(width, 100);
  const rows = views.map(({ badges: [id, profile, role, modelSet], description, status, activity }) => {
    const { icon, fg: color } = WORKER_STATE_STYLES[status];
    return { icon, color, id, role, profile, modelSet, description, activity };
  });
  const widest = (key: "icon" | "id" | "role" | "profile" | "modelSet" | "description") =>
    Math.max(0, ...rows.map((row) => visibleWidth(row[key])));
  const iconWidth = widest("icon"), idWidth = widest("id"), roleWidth = widest("role");
  const profileWidth = widest("profile"), setWidth = widest("modelSet");
  const available = limit - iconWidth - idWidth - roleWidth - profileWidth - setWidth - 9;
  const taskWidth = Math.min(widest("description"), 40, Math.max(8, available - 19));
  const activityWidth = available - taskWidth - 3;
  return rows.map(({ icon, color, id, role, profile, modelSet, description, activity }) => {
    const identity = [fg(color, pad(icon, iconWidth)), fg("accent", pad(id, idWidth)), fg("muted", pad(role, roleWidth))].join(" ");
    const routing = fg("dim", "[" + pad(profile, profileWidth) + " · ") + fg("accent", modelSet) + fg("dim", "]")
      + " ".repeat(setWidth - visibleWidth(modelSet));
    const prefix = identity + " " + routing;
    const task = clip(description, activityWidth > 0 ? taskWidth : Math.max(1, available));
    const extra = Math.max(0, task.length - visibleWidth(task));
    const body = activityWidth > 0
      ? fg("text", pad(task, taskWidth)) + fg("dim", " │ ") + fg("muted", clip(activity, Math.max(1, activityWidth - extra)))
      : fg("text", task);
    return truncateToWidth(prefix + " " + body, limit, "…");
  });
}

function parseView(json: string, parent: string): WorkerView | undefined {
  let view: WorkerView;
  try { view = JSON.parse(json); } catch { return; }
  if (!view || typeof view.id !== "string" || !view.id.startsWith(parent + ".") || !/^w\d+\.\d+$/.test(view.id) ||
      typeof view.status !== "string" || !Object.hasOwn(WORKER_STATE_STYLES, view.status) ||
      !Array.isArray(view.badges) || view.badges.length !== 4 || !view.badges.every((badge) => typeof badge === "string") ||
      typeof view.activity !== "string" || typeof view.description !== "string" || !Array.isArray(view.details) || view.details.length !== 2 ||
      !view.details.every((detail) => typeof detail === "string")) return;
  return {
    id: view.id, status: view.status,
    badges: [clip(view.badges[0], 100), clip(view.badges[1], 100), clip(view.badges[2], 100), clip(view.badges[3], 100)],
    activity: clip(view.activity, 100),
    description: clip(view.description, 100),
    details: [clip(view.details[0], 240), clip(view.details[1], 240)],
  };
}

export function parseWorkerViews(parent: string, lines: string[]): WorkerView[] {
  return lines.flatMap((line) => parseView(line, parent) ?? []);
}

// A nested extension has only the RPC string-array widget channel to its parent.
// Send transcript entries once, independently of the frequent status snapshots.
export class WorkerSessions {
  private sessions = new Map<string, WorkerTranscript>();
  private finished = new Map<string, WorkerView>();
  private readonly forward?: (lines: string[]) => void;

  constructor(forward?: (lines: string[]) => void) {
    this.forward = forward;
  }

  start(id: string, history?: ReturnType<typeof captureWorkerHistory>) {
    const forward = this.forward;
    const session = new WorkerTranscript(history, forward ? (lines) => forward(["entry", id, ...lines]) : undefined);
    this.sessions.set(id, session);
    return session;
  }

  receive(parent: string, lines: string[] = []) {
    if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) return;
    const [kind, ...payload] = lines;
    if (kind === "entry") {
      const [id, ...entry] = payload;
      if (id?.startsWith(parent + ".") && /^w\d+\.\d+$/.test(id)) {
        (this.sessions.get(id) ?? this.start(id)).append(entry);
      }
      return;
    }
    if (kind === "finished") {
      for (const view of parseWorkerViews(parent, payload)) this.finish(view);
    }
  }

  finish(view: WorkerView, fallback?: string) {
    if (this.forward) {
      this.forward(["finished", JSON.stringify(view)]);
      this.sessions.delete(view.id);
      return;
    }
    if (!view.id.includes(".")) {
      for (const id of this.sessions.keys()) {
        if (id.startsWith(view.id + ".") && !this.finished.has(id)) this.sessions.delete(id);
      }
    }
    const session = this.sessions.get(view.id);
    if (fallback && !session?.hasContent) (session ?? this.start(view.id)).append([fallback]);
    this.finished.set(view.id, view);
    while (this.finished.size > 50) {
      const oldest = this.finished.keys().next().value!;
      this.finished.delete(oldest);
      this.sessions.delete(oldest);
    }
  }

  rows(active: WorkerView[]): WorkerRow[] {
    const visible = new Set(active.map((view) => view.id));
    const views = [...active, ...[...this.finished.values()].reverse().filter((view) => !visible.has(view.id))];
    const summaries = formatWorkerWidgetLines(views);
    return views.map((view, i) => ({
      id: view.id, status: view.status, details: view.details,
      summary: summaries[i]!,
      transcript: () => {
        const lines = this.sessions.get(view.id)?.lines();
        return lines?.length ? lines : ["No session messages yet."];
      },
    }));
  }

  clear() {
    this.sessions.clear();
    this.finished.clear();
  }
}
