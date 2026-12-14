import type { ArtifactInput } from "./artifacts.ts";

export const TASK_NAME_PATTERN = /^(?!w\d+$)[a-z][a-z0-9-]{0,31}$/;

export function isTaskName(value: unknown): value is string {
  return typeof value === "string" && TASK_NAME_PATTERN.test(value);
}
export const MAX_DEPENDENCIES = 16;

export type Isolation = "worktree" | { from: string };

export function decodeIsolation(value: unknown): Isolation | undefined {
  if (value === undefined || value === "worktree") return value;
  if (value && typeof value === "object" && "from" in value && Object.keys(value).length === 1 &&
      typeof value.from === "string" && value.from.trim()) return { from: value.from.trim() };
  throw new Error('isolation must be "worktree" or { from: a job ID or task name }.');
}

export type TaskWithDependencies = {
  isolation?: Isolation;
  name?: string;
  after?: string[];
  inputs?: ArtifactInput[];
  onFailure?: "skip" | "run";
};

export function checkTaskDependencies(tasks: Array<{ after?: unknown; onFailure?: unknown }>): void {
  for (const [index, task] of tasks.entries()) {
    const label = `tasks[${index}]`;
    if (task.onFailure !== undefined && task.onFailure !== "skip" && task.onFailure !== "run") {
      throw new Error(`${label}.onFailure must be "skip" or "run".`);
    }
    if (task.after === undefined) continue;
    if (!Array.isArray(task.after) || !task.after.length || task.after.length > MAX_DEPENDENCIES) {
      throw new Error(`${label}.after must be a non-empty array of at most ${MAX_DEPENDENCIES} job references.`);
    }
    if (task.after.some((reference) => typeof reference !== "string" || !reference.trim())) {
      throw new Error(`${label}.after must contain job IDs or task names.`);
    }
  }
}

export function checkTaskNames(tasks: Array<{ name?: unknown }>): void {
  const names = new Set<string>();
  for (const [index, task] of tasks.entries()) {
    if (task.name === undefined) continue;
    const label = `tasks[${index}].name`;
    if (!isTaskName(task.name)) {
      throw new Error(`${label} must match ${TASK_NAME_PATTERN} and must not look like a job ID such as w2.`);
    }
    if (names.has(task.name)) throw new Error(`Duplicate task name in one delegate_tasks call: ${task.name}.`);
    names.add(task.name);
  }
}

type Node = { index: number; label: string; edges: number[] };

export function resolveTaskDependencies(
  tasks: TaskWithDependencies[],
  ids: string[],
  jobState: (id: string) => "active" | "finished" | undefined,
) {
  const nameToIndex = new Map<string, number>();
  tasks.forEach((task, index) => {
    if (task.name !== undefined) nameToIndex.set(task.name, index);
  });
  const nodes: Node[] = tasks.map((task, index) => ({ index, label: `tasks[${index}]`, edges: [] }));
  const resolved = tasks.map((task, index) => {
    const dependencies = new Set<string>();
    function resolve(raw: string, field: "after" | "inputs" | "isolation.from"): string {
      const reference = raw.trim();
      const sameCall = nameToIndex.get(reference);
      if (sameCall !== undefined) {
        nodes[index]!.edges.push(sameCall);
        const id = ids[sameCall]!;
        dependencies.add(id);
        return id;
      }
      const state = jobState(reference);
      if (!state) {
        throw new Error(
          `${nodes[index]!.label}.${field} references an unknown job or task name: ${reference}. A task name must be in the same call, and a job ID must belong to this session.`,
        );
      }
      if (field !== "inputs" || state === "active") dependencies.add(reference);
      return reference;
    }
    const afterIds = [...new Set(task.after?.map((reference) => resolve(reference, "after")))];
    const inputs = task.inputs?.map((input) => ({ ...input, id: resolve(input.id, "inputs") }));
    const from = typeof task.isolation === "object" ? resolve(task.isolation.from, "isolation.from") : undefined;
    return { dependencies: [...dependencies], afterIds, inputs, ...(from ? { from } : {}) };
  });
  detectCycles(nodes, tasks, ids);
  return resolved;
}

function detectCycles(nodes: Node[], tasks: TaskWithDependencies[], ids: string[]): void {
  const state = new Map<number, 1 | 2>();
  const path: number[] = [];
  const visit = (index: number): void => {
    const marked = state.get(index);
    if (marked === 2) return;
    if (marked === 1) {
      const cycle = [...path.slice(path.indexOf(index)), index];
      throw new Error(`Task dependency cycle: ${cycle.map((at) => tasks[at]!.name ?? ids[at]!).join(" -> ")}.`);
    }
    state.set(index, 1);
    path.push(index);
    for (const edge of nodes[index]!.edges) visit(edge);
    path.pop();
    state.set(index, 2);
  };
  for (const node of nodes) visit(node.index);
}

export function describeDependencyFailure(result: { id: string; output: string }): string {
  const reason = result.output.trim().split("\n")[0]?.trim() || "no output";
  return `Job ${result.id} ended with: ${reason.length > 300 ? `${reason.slice(0, 299)}…` : reason}`;
}
