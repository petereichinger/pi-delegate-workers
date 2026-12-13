export const TASK_NAME_PATTERN = /^(?!w\d+$)[a-z][a-z0-9-]{0,31}$/;

export function isTaskName(value: unknown): value is string {
  return typeof value === "string" && TASK_NAME_PATTERN.test(value);
}
export const MAX_DEPENDENCIES = 16;

export type TaskWithDependencies = {
  name?: string;
  after?: string[];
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

/**
 * Resolves the `after` references of each task to job IDs. A reference is a task `name` of the
 * same call or the ID of an earlier job of this session.
 */
export function resolveTaskDependencies(
  tasks: TaskWithDependencies[],
  ids: string[],
  knownJob: (id: string) => boolean,
): Array<string[] | undefined> {
  const nameToIndex = new Map<string, number>();
  tasks.forEach((task, index) => {
    if (task.name !== undefined) nameToIndex.set(task.name, index);
  });
  const nodes: Node[] = tasks.map((task, index) => ({ index, label: `tasks[${index}]`, edges: [] }));
  const resolved = tasks.map((task, index) => {
    if (task.after === undefined) return undefined;
    const jobIds: string[] = [];
    for (const raw of task.after) {
      const reference = raw.trim();
      const sameCall = nameToIndex.get(reference);
      if (sameCall !== undefined) {
        if (!nodes[index]!.edges.includes(sameCall)) nodes[index]!.edges.push(sameCall);
        if (!jobIds.includes(ids[sameCall]!)) jobIds.push(ids[sameCall]!);
      } else if (knownJob(reference)) {
        if (!jobIds.includes(reference)) jobIds.push(reference);
      } else {
        throw new Error(
          `${nodes[index]!.label}.after references an unknown job or task name: ${reference}. A task name must be in the same call, and a job ID must belong to this session.`,
        );
      }
    }
    return jobIds;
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
