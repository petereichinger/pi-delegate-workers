import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { displayWorkerId, formatWorkerWidgetLines, workerView, workerViews, WorkerSessions } from "../extensions/worker-display.ts";
import {
  appendWorkerActivity,
  describeWorkerTool,
  normalizeWorkerId,
} from "../extensions/index.ts";

test("describes common worker RPC tool events", () => {
  assert.equal(
    describeWorkerTool({ type: "tool_execution_start", toolName: "read", args: { path: "extensions/index.ts" } }),
    "Reading extensions/index.ts",
  );
  assert.equal(
    describeWorkerTool({ type: "tool_execution_start", toolName: "bash", args: { command: "rg -n worker extensions" } }),
    "Running rg -n worker extensions",
  );
  assert.equal(
    describeWorkerTool({ type: "tool_execution_start", toolName: "edit", args: { path: "README.md" } }),
    "Editing README.md",
  );
});

test("describes unknown tools without requiring arguments", () => {
  assert.equal(
    describeWorkerTool({ type: "tool_execution_start", toolName: "custom_tool" }),
    "Using custom_tool",
  );
});

test("bounds streamed worker activity without changing its displayed prefix", () => {
  const first = appendWorkerActivity("", "a".repeat(200));
  const next = appendWorkerActivity(first, "b".repeat(200));

  assert.equal(first, `${"a".repeat(139)}…`);
  assert.equal(next, first);
  assert.equal(appendWorkerActivity("Reading ", "a file"), "Reading a file");
});

const state = (id: string) => ({
  id, task: `Task ${id}`, role: "builder" as const, profile: "fast", status: "queued", latestMessage: "Waiting",
});
const plain = (_color: string, text: string) => text;

test("one summary per worker in numeric order with children below their parent", () => {
  const lines = formatWorkerWidgetLines(workerViews([
    { ...state("w2"), nested: [workerView(state("w2.1"))] },
    state("w10"),
    { ...state("w1"), children: [state("w1.1"), state("w1.2")] },
    state("w3"),
  ]), plain);
  assert.deepEqual(lines, ["w1", "w1.1", "w1.2", "w2", "w2.1", "w3", "w10"].map((id) =>
    ` ${displayWorkerId(id).padEnd(6)} 󰣪 [fast · baseline] Task ${id.padEnd(4)} │ Waiting for slot`));
  assert.equal(displayWorkerId("w2.10"), "w02.10");
  assert.equal(normalizeWorkerId("01"), "w1");
  assert.equal(normalizeWorkerId("w01.02"), "w1.2");
  assert.equal(normalizeWorkerId("w001.002"), "w1.2");
  assert.equal(normalizeWorkerId("w0"), undefined);
  assert.equal(normalizeWorkerId("1.10"), "w1.10");
  assert.equal(normalizeWorkerId("w1.2"), "w1.2");
});

test("role icons and short labels stay stable while activity changes in the browser", () => {
  for (const [role, icon] of [["implementer", "󰅩"], ["builder", "󰣪"], ["investigator", "󰍉"], ["reviewer", "󰢨"]] as const) {
    const worker = { ...state("w1"), role, status: "running", label: "Trace refresh failures" };
    const [summary] = formatWorkerWidgetLines([workerView(worker)], plain);
    assert.equal(summary, ` w01 ${icon} [fast · baseline] Trace refresh failures │ Thinking`);
    const activeTools = new Map([["call", { name: "read", message: "Reading src/auth.ts" }]]);
    const changed = { ...worker, activeTools, lastActivity: "Searching", latestMessage: "Reading auth.ts" };
    assert.equal(formatWorkerWidgetLines([workerView(changed)])[0], summary.replace("Thinking", "Reading auth.ts"));
    assert.deepEqual(workerView(changed).details, ["Now: Reading auth.ts", "Last: Searching"]);
    assert.equal(workerView({ ...changed, pause: { status: "paused" } }).status, "paused");
  }
});

test("all summary columns align across top-level and nested workers by terminal width", () => {
  const views = workerViews([
    { ...state("w1"), modelSet: "界", nested: [workerView({ ...state("w1.100"), modelSet: "long-set" })] },
    { ...state("w2"), status: "done", role: "reviewer", profile: "deep" },
  ]);
  const lines = formatWorkerWidgetLines(views);
  const columnStarts = (line: string) => [...line.matchAll(/\S+/g)].slice(0, 7)
    .map(({ index }) => visibleWidth(line.slice(0, index)));
  assert.deepEqual(lines.map(columnStarts), Array.from({ length: 3 }, () => columnStarts(lines[0]!)));
  for (const width of [60, 100]) {
    const narrow = formatWorkerWidgetLines(views.map((view, i) => i ? view : { ...view, description: "界".repeat(80) }), plain, width);
    assert.ok(narrow.every((line) => line.includes("│") && visibleWidth(line) <= width));
    assert.equal(new Set(narrow.map((line) => visibleWidth(line.split("│")[0]!))).size, 1);
  }
  assert.deepEqual(new WorkerSessions().rows(views).map((row) => row.summary), lines);
});

test("widget colors metadata separately and keeps the task description neutral", () => {
  const view = workerView({ ...state("w1"), status: "error", modelSet: "local" });
  const spans: [string, string][] = [];
  formatWorkerWidgetLines([view], (color, text) => {
    spans.push([color, text]);
    return text;
  });
  assert.deepEqual(spans, [
    ["error", ""], ["accent", "w01"], ["muted", "󰣪"], ["dim", "[fast · "],
    ["accent", "local"], ["dim", "]"], ["text", "Task w1"], ["dim", " │ "], ["muted", "Error"],
  ]);
});

test("summaries strip control codes, collapse whitespace and fit 100 characters and columns", () => {
  for (const text of ["x", "界", "😀", "a\u0301"]) {
    const task = "\x1b[31mRead\x1b[0m\r\n\t" + text.repeat(150);
    const [summary] = formatWorkerWidgetLines([workerView({ ...state("w3"), task })], plain);
    assert.ok(summary);
    assert.match(summary, /Read .*… *│ Waiting/);
    assert.doesNotMatch(summary, /[\r\n\x1b\t]/);
    assert.ok(visibleWidth(summary) <= 100 && Array.from(summary).length <= 100);
  }
});

test("nested transcripts survive completion and expire with the last 50 sessions", () => {
  const sessions = new WorkerSessions();
  const child = new WorkerSessions((payload) => sessions.receive("w1", payload));
  const view = workerView({ ...state("w1.1"), modelSet: "local" });
  child.start(view.id).append(["Worker output"]);
  sessions.receive("w1", ["entry", "w2.1", "wrong parent"]);
  child.finish(view);
  assert.deepEqual(sessions.rows([])[0]?.transcript(), ["Worker output"]);
  assert.match(sessions.rows([])[0]!.summary, /· local\] Task w1\.1 │ .+$/);
  for (let id = 2; id <= 51; id++) sessions.finish(workerView(state(`w${id}`)), "Result");
  assert.equal(sessions.rows([]).length, 50);
  assert.equal(sessions.rows([]).some((row) => row.id === view.id), false);
  sessions.clear();
  assert.deepEqual(sessions.rows([]), []);
});
