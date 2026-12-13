import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { openWorkerBrowser, type WorkerRow } from "../extensions/worker-browser.ts";

function harness(initial: WorkerRow[], height = 12) {
  let rows = initial;
  let component!: { render(width: number): readonly string[]; handleInput(data: string): void };
  let resolve!: () => void;
  let renders = 0;
  const terminal = { rows: height };
  const ctx = {
    mode: "tui",
    ui: { custom: (factory: (...args: any[]) => typeof component) => new Promise<void>((done) => {
      resolve = done;
      component = factory(
        { terminal, requestRender: () => { renders++; } },
        { fg: (_color: string, value: string) => value },
        { matches: (data: string, action: string) => data === action },
        done,
      );
    }) },
  } as unknown as ExtensionContext;
  const controller = new AbortController();
  const done = openWorkerBrowser(ctx, () => rows, controller.signal);
  return { component, done, controller, terminal, resolve: () => resolve(), setRows: (next: WorkerRow[]) => { rows = next; }, renders: () => renders };
}

const row = (id: string, transcript: string[] = []): WorkerRow => ({
  id, summary: `${id} summary`, details: [`${id} activity`, `${id} detail`], transcript: () => transcript,
});

test("lists workers, tracks selected id when reordered, and returns from read-only session", async () => {
  const h = harness([row("w1", ["first", "second"]), row("w2", ["other"])]);
  assert.deepEqual(h.component.render(80).slice(0, 4), ["Workers", "> w1 summary", "  w1 activity", "  w1 detail"]);
  h.component.handleInput("tui.select.down");
  h.setRows([row("w2", ["other"]), row("w1", ["first"])]);
  assert.match(h.component.render(80)[1]!, /^> w2/);
  h.component.handleInput("tui.select.confirm");
  assert.deepEqual(h.component.render(80).slice(0, 2), ["Session w2 (read-only)", "other"]);
  h.setRows([]);
  assert.match(h.component.render(80)[0]!, /w2/);
  h.component.handleInput("tui.select.cancel");
  assert.match(h.component.render(80).join("\n"), /No workers/);
  h.component.handleInput("tui.select.cancel");
  await h.done;
});

test("keeps selected worker visible and caps summary width at 100 columns", async () => {
  const h = harness(Array.from({ length: 5 }, (_, i) => row(`w${i}`)), 10);
  for (let i = 0; i < 4; i++) h.component.handleInput("tui.select.down");
  assert.match(h.component.render(200).join("\n"), /> w4/);
  h.setRows([{ ...row("wide"), summary: "界".repeat(100) }]);
  const lines = h.component.render(200);
  assert.ok(visibleWidth(lines[1]!) <= 100);
  h.terminal.rows = 5;
  assert.ok(h.component.render(2).every((line) => visibleWidth(line) <= 2));
  h.controller.abort();
  await h.done;
});

test("scrolls a live transcript and strips terminal control sequences", async () => {
  let content = ["\u001b]0;evil\u0007line 1", "line 2", "line 3", "line 4", "line 5", "line 6"];
  const entry = { ...row("w1"), transcript: () => content };
  const h = harness([entry], 7);
  h.component.handleInput("tui.select.confirm");
  let view = h.component.render(20);
  assert.equal(view[1], "line 1");
  h.component.handleInput("tui.select.pageDown");
  view = h.component.render(20);
  assert.ok(view.includes("line 6"));
  content = [...content, "new line"];
  h.component.handleInput("\u001b[F");
  assert.ok(h.component.render(20).includes("new line"));
  h.component.handleInput("\u001b[H");
  assert.ok(h.component.render(20).includes("line 1"));
  assert.ok(h.renders() > 0);
  h.controller.abort();
  await h.done;
});

test("does not open a browser outside TUI mode or after abort", async () => {
  const controller = new AbortController();
  controller.abort();
  await openWorkerBrowser({ mode: "tui" } as ExtensionContext, () => [], controller.signal);
  await openWorkerBrowser({ mode: "rpc" } as ExtensionContext, () => [], new AbortController().signal);
});
