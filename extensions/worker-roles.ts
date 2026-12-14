export const WORKER_ROLES = ["implementer", "builder", "investigator", "reviewer"] as const;
export type WorkerRole = typeof WORKER_ROLES[number];

export const WORKER_ROLE_POLICY = {
  implementer: { icon: "󰅩", history: "fork", workspace: "write" },
  builder: { icon: "󰣪", history: "fresh", workspace: "write" },
  investigator: { icon: "󰍉", history: "fork", workspace: "read" },
  reviewer: { icon: "󰢨", history: "fresh", workspace: "read" },
} as const satisfies Record<WorkerRole, {
  icon: string;
  history: "fork" | "fresh";
  workspace: "write" | "read";
}>;

export const READ_RESULT = "delegate_read_result";
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

export function roleTools(role: WorkerRole, allowed: string[], hasConfiguredAllowlist: boolean): string[] {
  if (WORKER_ROLE_POLICY[role].workspace === "write") return allowed;
  return hasConfiguredAllowlist
    ? allowed.filter((tool) => READ_ONLY_TOOLS.includes(tool) || tool === READ_RESULT)
    : [...READ_ONLY_TOOLS, ...(allowed.includes(READ_RESULT) ? [READ_RESULT] : [])];
}
