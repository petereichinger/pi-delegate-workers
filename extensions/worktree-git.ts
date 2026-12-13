import { spawn } from "node:child_process";

// Repository-local environment variables can redirect Git to the parent's index or checkout.
export function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_PREFIX", "GIT_INDEX_FILE", "GIT_IMPLICIT_WORK_TREE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE",
    "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
    "GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS",
  ]) delete env[key];
  return env;
}

export function git(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; output?: number; input?: string } = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...options.env };
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["--no-pager", "-c", "core.splitIndex=false", "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", ...args], {
      cwd, env, windowsHide: true,
      stdio: [options.input !== undefined ? "pipe" : "ignore", options.output ?? "pipe", "pipe"],
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    child.stdout?.on("data", (data: Buffer) => stdout.push(data));
    child.stderr!.on("data", (data: Buffer) => stderr.push(data));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString());
      else reject(new Error(Buffer.concat(stderr).toString().trim() || `git ${args[0]} failed (${signal ?? code})`));
    });
    if (child.stdin) {
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") reject(error);
      });
      child.stdin.end(options.input);
    }
  });
}

export async function inWorkTree(cwd: string): Promise<boolean> {
  try {
    const stdout = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}
