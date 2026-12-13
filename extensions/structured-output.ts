import { Value } from "typebox/value";

export const MAX_OUTPUT_SCHEMA_CHARS = 16_384;
export const MAX_OUTPUT_SCHEMA_DEPTH = 8;

export type OutputSchema = Record<string, unknown>;

export type StructuredAttempt =
  | { ok: true; value: unknown }
  | { ok: false; errors: string[] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// `properties` and `items` are containers, not schema nodes. Only the nodes below them add depth.
function schemaDepth(value: unknown, depth: number): number {
  if (!isObject(value)) return depth;
  let deepest = depth;
  for (const [keyword, child] of Object.entries(value)) {
    if (keyword === "items") {
      deepest = Math.max(deepest, schemaDepth(child, depth + 1));
    } else if (keyword === "properties" && isObject(child)) {
      for (const property of Object.values(child)) {
        deepest = Math.max(deepest, schemaDepth(property, depth + 1));
      }
    } else {
      deepest = Math.max(deepest, schemaDepth(child, depth));
    }
  }
  return deepest;
}

export function decodeOutputSchema(value: unknown): OutputSchema {
  const label = "outputSchema";
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON Schema object`);
  }
  if ((value as { type?: unknown }).type !== "object") {
    throw new Error(`${label} must have "type": "object" at the root`);
  }
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    throw new Error(`${label} must be plain JSON`, { cause: error });
  }
  if (json.length > MAX_OUTPUT_SCHEMA_CHARS) {
    throw new Error(`${label} must be at most ${MAX_OUTPUT_SCHEMA_CHARS} characters as JSON`);
  }
  const depth = schemaDepth(value, 1);
  if (depth > MAX_OUTPUT_SCHEMA_DEPTH) {
    throw new Error(`${label} must nest at most ${MAX_OUTPUT_SCHEMA_DEPTH} levels`);
  }
  return value as OutputSchema;
}

function parseCandidate(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function balancedObject(text: string): string | undefined {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return text.slice(start, index + 1);
  }
  return undefined;
}

export function findJson(text: string): { value: unknown; source: string } | undefined {
  const trimmed = text.trim();
  const plain = parseCandidate(trimmed);
  if (plain !== undefined) return { value: plain, source: trimmed };
  const fenced = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)```/i);
  if (fenced) {
    const value = parseCandidate(fenced[1]!);
    if (value !== undefined) return { value, source: fenced[0] };
  }
  const source = balancedObject(trimmed);
  if (!source) return undefined;
  const value = parseCandidate(source);
  return value === undefined ? undefined : { value, source };
}

export function validateOutput(schema: OutputSchema, value: unknown): StructuredAttempt {
  if (Value.Check(schema, value)) return { ok: true, value };
  const errors = [...Value.Errors(schema, value)].map((error) =>
    `${error.instancePath || "/"}: ${error.message}`);
  return { ok: false, errors: errors.length ? errors : ["output does not match the schema"] };
}

export function judgeOutput(schema: OutputSchema, text: string): StructuredAttempt {
  const value = findJson(text)?.value;
  if (value === undefined) return { ok: false, errors: ["the answer contains no JSON value"] };
  return validateOutput(schema, value);
}

export function buildStructuredSummaryPrompt(task: string, schema: OutputSchema): string {
  return [
    "Report your findings for the parent agent as structured data.",
    `Task: ${task}`,
    "",
    "Return exactly one JSON value that matches this JSON Schema. Output the JSON only, with no markdown fence and no other text.",
    JSON.stringify(schema, null, 2),
  ].join("\n");
}

export function buildRepairPrompt(errors: string[]): string {
  return [
    "Your previous answer is not valid for the required JSON Schema.",
    "Errors:",
    ...errors.map((error) => `- ${error}`),
    "",
    "Return the corrected JSON value only. Keep the findings and the evidence from your investigation.",
  ].join("\n");
}
