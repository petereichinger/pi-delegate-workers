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

export function workerView(worker: DisplayState): WorkerView {
  const state = worker.status === "cancelled" ? worker.status : worker.pause?.status ?? (worker.waitingForReply ? "reply" : worker.status);
  const status = Object.hasOwn(WORKER_STATE_STYLES, state) ? state as WorkerUiState : "working";
  const badges: WorkerView["badges"] = [
    displayWorkerId(worker.id),
    `[${clean(PROFILE_LABELS[worker.profile as keyof typeof PROFILE_LABELS] ?? worker.profile)}]`,
    WORKER_ROLE_POLICY[worker.role].icon,
    `[${clean(worker.modelSet ?? "baseline")}]`,
  ];
  const activity = status === "pausing" ? "Waiting for the current turn to stop"
    : status === "paused" ? "Paused until resumed"
    : status === "resuming" ? "Waiting for an active slot"
    : status === "reply" ? "Waiting for a reply from the parent"
    : clean(worker.latestMessage);
  return {
    id: worker.id, status,
    badges,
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

export function formatWorkerWidgetLines(views: WorkerView[], fg: Foreground = (_, text) => text): string[] {
  const badgeColors = ["accent", "dim", "muted", "accent"] as const;
  const rows = views.map(({ badges, description, status }) => {
    const { icon, fg: stateColor } = WORKER_STATE_STYLES[status];
    return { columns: [icon, ...badges], colors: [stateColor, ...badgeColors], description };
  });
  const widths = [0, 0, 0, 0, 0];
  for (const { columns } of rows) {
    columns.forEach((value, i) => { widths[i] = Math.max(widths[i]!, visibleWidth(value)); });
  }
  return rows.map(({ columns, colors, description }) => {
    const padded = columns.map((value, i) => pad(value, widths[i]!));
    const prefix = padded.join(" ") + " ";
    const task = clip(description, Math.max(1, 100 - Math.max(prefix.length, visibleWidth(prefix))));
    const styled = padded.map((value, i) => fg(colors[i]!, value));
    return truncateToWidth([...styled, fg("text", task)].join(" "), 100, "…");
  });
}

function parseView(json: string, parent: string): WorkerView | undefined {
  let view: WorkerView;
  try { view = JSON.parse(json); } catch { return; }
  if (!view || typeof view.id !== "string" || !view.id.startsWith(parent + ".") || !/^w\d+\.\d+$/.test(view.id) ||
      typeof view.status !== "string" || !Object.hasOwn(WORKER_STATE_STYLES, view.status) ||
      !Array.isArray(view.badges) || view.badges.length !== 4 || !view.badges.every((badge) => typeof badge === "string") ||
      typeof view.description !== "string" || !Array.isArray(view.details) || view.details.length !== 2 ||
      !view.details.every((detail) => typeof detail === "string")) return;
  return {
    id: view.id, status: view.status,
    badges: [clip(view.badges[0], 100), clip(view.badges[1], 100), clip(view.badges[2], 100), clip(view.badges[3], 100)],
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
