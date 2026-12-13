import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, replaceControlCharacters, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export type WorkerRow = {
  id: string;
  summary: string;
  details: [string, string];
  transcript: () => string[];
};

const clean = (text: string) => replaceControlCharacters(stripTerminalSequences(text));

export async function openWorkerBrowser(ctx: ExtensionContext, rows: () => WorkerRow[], signal: AbortSignal): Promise<void> {
  if (ctx.mode !== "tui" || signal.aborted) return;
  let timer: ReturnType<typeof setInterval> | undefined;
  let close: (() => void) | undefined;
  const abort = () => close?.();
  signal.addEventListener("abort", abort, { once: true });
  try {
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      let selected: string | undefined;
      let selectedIndex = 0;
      let first = 0;
      let transcript: WorkerRow | undefined;
      let scroll = 0;
      let page = 1;
      let lastWidth = 80;
      let closed = false;
      close = () => {
        if (closed) return;
        closed = true;
        done();
      };
      const current = () => {
        const list = rows();
        const index = list.findIndex((row) => row.id === selected);
        selectedIndex = index < 0 ? Math.min(selectedIndex, Math.max(0, list.length - 1)) : index;
        selected = list[selectedIndex]?.id;
        return list;
      };
      const height = () => Math.max(1, Math.floor(Number.isFinite(tui.terminal.rows) ? tui.terminal.rows : 24) - 4);
      let layout: { source: string[]; width: number; lines: string[] } | undefined;
      const transcriptLines = (row: WorkerRow, width: number) => {
        const data = rows().find((item) => item.id === row.id) ?? row;
        const source = data.transcript();
        if (layout?.source === source && layout.width === width) return layout.lines;
        const lines = source.flatMap((line) => line.split(/\r?\n/).flatMap((part) => wrapTextWithAnsi(clean(part), width)));
        layout = { source, width, lines };
        return lines;
      };
      timer = setInterval(() => tui.requestRender(), 500);
      timer.unref();
      if (signal.aborted) queueMicrotask(() => close?.());
      return {
        capturesViewportInput: true,
        render(width: number) {
          width = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
          lastWidth = width;
          page = height();
          const fit = (line: string) => truncateToWidth(line, width, "…");
          if (transcript) {
            const lines = transcriptLines(transcript, width);
            scroll = Math.max(0, Math.min(scroll, Math.max(0, lines.length - page)));
            return [
              fit(theme.fg("accent", `Session ${clean(transcript.id)} (read-only)`)),
              ...lines.slice(scroll, scroll + page).map(fit),
              fit(theme.fg("muted", "↑↓ scroll  PgUp/PgDn page  Home/End  Esc back")),
            ];
          }
          const list = current();
          const count = Math.max(1, Math.floor(page / 3));
          first = Math.max(0, Math.min(first, Math.max(0, list.length - count)));
          if (selectedIndex < first) first = selectedIndex;
          if (selectedIndex >= first + count) first = selectedIndex - count + 1;
          const visible = list.slice(first, first + count).flatMap((row, i) => {
            const marker = first + i === selectedIndex ? "> " : "  ";
            return [
              truncateToWidth(theme.fg(first + i === selectedIndex ? "accent" : "text", marker + clean(row.summary)), Math.min(width, 100), "…"),
              fit(`  ${clean(row.details[0])}`),
              fit(`  ${clean(row.details[1])}`),
            ];
          });
          return [
            fit(theme.fg("accent", "Workers")),
            ...(visible.length ? visible.slice(0, page) : [fit("No workers.")]),
            fit(theme.fg("muted", "↑↓ select  Enter session  Esc close")),
          ];
        },
        handleInput(data: string) {
          if (keys.matches(data, "tui.select.cancel")) {
            if (transcript) { transcript = undefined; layout = undefined; scroll = 0; }
            else { close?.(); return; }
          } else if (transcript) {
            const length = transcriptLines(transcript, lastWidth).length;
            const end = Math.max(0, length - page);
            if (matchesKey(data, Key.home)) scroll = 0;
            else if (matchesKey(data, Key.end)) scroll = end;
            else if (keys.matches(data, "tui.select.pageUp")) scroll -= page;
            else if (keys.matches(data, "tui.select.pageDown")) scroll += page;
            else if (keys.matches(data, "tui.select.up")) scroll--;
            else if (keys.matches(data, "tui.select.down")) scroll++;
            else return;
            scroll = Math.max(0, Math.min(end, scroll));
          } else {
            const list = current();
            if (keys.matches(data, "tui.select.confirm")) {
              transcript = list[selectedIndex];
              scroll = 0;
            } else {
              const step = Math.max(1, Math.floor(page / 3));
              if (matchesKey(data, Key.home)) selectedIndex = 0;
              else if (matchesKey(data, Key.end)) selectedIndex = list.length - 1;
              else if (keys.matches(data, "tui.select.pageUp")) selectedIndex -= step;
              else if (keys.matches(data, "tui.select.pageDown")) selectedIndex += step;
              else if (keys.matches(data, "tui.select.up")) selectedIndex--;
              else if (keys.matches(data, "tui.select.down")) selectedIndex++;
              else return;
              selectedIndex = Math.max(0, Math.min(list.length - 1, selectedIndex));
              selected = list[selectedIndex]?.id;
            }
          }
          tui.requestRender();
        },
        invalidate() { layout = undefined; },
      };
    }, { blocked: { kind: "question", message: "Inspect workers" } });
  } finally {
    if (timer) clearInterval(timer);
    signal.removeEventListener("abort", abort);
  }
}
