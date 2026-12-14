import { isDeepStrictEqual } from "node:util";
import { findJson } from "./structured-output.ts";

export const MAX_INPUTS = 5;
export const MIN_INPUT_CHARS = 200;
export const MAX_INPUT_CHARS = 32_000;
export const DEFAULT_INPUT_CHARS = 8_000;
const TOTAL_INPUT_CHARS = 48_000;
const MARKER = "[truncated]";

export type ArtifactInput = { id: string; maxChars?: number };
type ArtifactSource = { task: string; output: string; data?: unknown; dataError?: string };
export type ArtifactUsage = { inputs?: { id: string; chars: number }[]; omittedInputs?: string[] };

export function decodeInputs(value: unknown): ArtifactInput[] {
  if (!Array.isArray(value) || value.length > MAX_INPUTS) {
    throw new Error(`inputs must be an array of at most ${MAX_INPUTS} entries.`);
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.id !== "string" || !entry.id.trim()) {
      throw new Error(`inputs[${index}].id must be a job ID or task name.`);
    }
    const { id, maxChars } = entry;
    if (maxChars === undefined) return { id: id.trim() };
    if (!Number.isInteger(maxChars) || maxChars < MIN_INPUT_CHARS || maxChars > MAX_INPUT_CHARS) {
      throw new Error(`inputs[${index}].maxChars must be an integer between ${MIN_INPUT_CHARS} and ${MAX_INPUT_CHARS}.`);
    }
    return { id: id.trim(), maxChars };
  });
}

export function artifactContent({ output, data, dataError }: ArtifactSource): string {
  if (dataError !== undefined) return `structured_output_error: ${dataError}\n${output}`;
  if (data === undefined) return output;
  const json = JSON.stringify(data);
  if (output === json) return json;
  const match = findJson(output);
  const extra = match && isDeepStrictEqual(match.value, data) ? output.replace(match.source, "").trim() : output;
  return extra ? `${json}\n${extra}` : json;
}

export function buildArtifacts(inputs: ArtifactInput[], sources: ReadonlyMap<string, ArtifactSource>) {
  const blocks: string[] = [];
  const used: { id: string; chars: number }[] = [];
  const omitted: string[] = [];
  let remaining = TOTAL_INPUT_CHARS;
  for (const { id, maxChars = DEFAULT_INPUT_CHARS } of inputs) {
    const source = sources.get(id);
    if (!source || !remaining) {
      omitted.push(id);
      continue;
    }
    const limit = Math.min(maxChars, remaining);
    let text = artifactContent(source);
    if (text.length > limit) {
      if (limit < MARKER.length) {
        omitted.push(id);
        continue;
      }
      text = text.slice(0, limit - MARKER.length) + MARKER;
    }
    blocks.push([
      `Result of job ${id}:`,
      `Source task: ${JSON.stringify(source.task)}`,
      source.dataError === undefined ? "Result:" : "Result (failed schema validation):",
      text,
    ].join("\n"));
    used.push({ id, chars: text.length });
    remaining -= text.length;
  }
  const usage: ArtifactUsage = { inputs: used, ...(omitted.length ? { omittedInputs: omitted } : {}) };
  return { blocks, usage };
}
