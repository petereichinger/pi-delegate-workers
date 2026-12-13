import { git } from "./worktree-git.ts";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface WorktreeChanges {
  files: {
    path: string;
    status: "added" | "modified" | "removed";
    hunks: [number, number][];
  }[];
}

const diffOptions = [
  "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-relative",
  "--ignore-submodules=all", "--src-prefix=a/", "--dst-prefix=b/",
  "--output-indicator-new=+", "--output-indicator-old=-", "--output-indicator-context= ",
];

async function gitToFile(cwd: string, args: string[], output: string, env: NodeJS.ProcessEnv): Promise<void> {
  const file = await open(output, "wx");
  try { await git(cwd, args, { env, output: file.fd }); }
  finally { await file.close(); }
}

async function withTemp<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(resolve(tmpdir(), "pi-delegate-patch-"));
  try { return await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

async function sourceIndex(path: string, temp: string): Promise<NodeJS.ProcessEnv> {
  const index = (await git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).replace(/\n$/, "");
  const env = { GIT_INDEX_FILE: join(temp, "source-index") };
  try { await copyFile(index, env.GIT_INDEX_FILE); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await git(path, ["read-tree", "HEAD"], { env });
  }
  await git(path, ["add", "-N", "--", "."], { env });
  return env;
}

async function changedFiles(path: string, env: NodeJS.ProcessEnv): Promise<{ path: string; code: string }[]> {
  const output = await git(path, ["diff", ...diffOptions, "--name-status", "-z", "HEAD", "--"], { env });
  const fields = output.split("\0");
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changes.push({ code: fields[i]!, path: fields[i + 1]! });
  return changes;
}

async function* patchLinePrefixes(patch: string): AsyncGenerator<string> {
  let prefix = "";
  for await (const chunk of createReadStream(patch, { encoding: "utf8" })) {
    const lines = (chunk as string).split("\n");
    for (let i = 0; i < lines.length; i++) {
      prefix += lines[i]!.slice(0, 128 - prefix.length);
      if (i === lines.length - 1) break;
      yield prefix;
      prefix = "";
    }
  }
  if (prefix) yield prefix;
}

export async function describeChanges(path: string): Promise<WorktreeChanges> {
  return withTemp(async (temp) => {
    const env = await sourceIndex(path, temp);
    const changed = await changedFiles(path, env);
    const files: WorktreeChanges["files"] = changed.map(({ path, code }) => ({
      path,
      status: code === "A" ? "added" : code === "D" ? "removed" : "modified",
      hunks: [],
    }));
    if (!files.length) return { files };
    const patch = join(temp, "description.patch");
    await gitToFile(path, ["diff", ...diffOptions, "--patch", "--unified=0", "--inter-hunk-context=0", "HEAD", "--"], patch, env);
    // Git represents a type change as two patch sections (deletion, then addition).
    const sections = changed.flatMap(({ code }, i) => code === "T" ? [files[i]!, files[i]!] : [files[i]!]);
    let i = -1;
    for await (const line of patchLinePrefixes(patch)) {
      if (line.startsWith("diff --git ")) { i++; continue; }
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const count = Number(match[2] ?? 1);
      if (count > 0) sections[i]?.hunks.push([start, start + count - 1]);
    }
    return { files };
  });
}

function exactPathspec(path: string): string {
  // Escaping the first character defeats Git's literal directory-prefix match.
  const escaped = path.replace(/[\\*?\[\]]/g, "\\$&");
  return `:(top,glob)${escaped.startsWith("\\") ? escaped : `\\${escaped}`}`;
}

async function parentRoot(cwd: string): Promise<string | undefined> {
  try { return (await git(cwd, ["rev-parse", "--show-toplevel"])).replace(/\n$/, ""); }
  catch (error) {
    if (error instanceof Error && /^fatal: (not a git repository|this operation must be run in a work tree)/.test(error.message)) return undefined;
    throw error;
  }
}

async function mergePatch(root: string, files: string[], patch: string, temp: string): Promise<string> {
  const objects = join(temp, "objects");
  await mkdir(objects);
  const repositoryObjects = (await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])).replace(/\n$/, "");
  const env = {
    GIT_INDEX_FILE: join(temp, "parent-index"),
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${repositoryObjects.replace(/["\\]/g, "\\$&")}"`,
  };
  const present: string[] = [];
  for (const file of files) {
    try {
      if (!(await lstat(join(root, file))).isDirectory()) present.push(file);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  // --3way implies index edits and can leave conflicts. Merge against a private
  // index of the actual working files, not against the user's staging area.
  await git(root, ["read-tree", "--empty"], { env });
  if (present.length) {
    await git(root, ["update-index", "--add", "-z", "--stdin"], { env, input: `${present.join("\0")}\0` });
  }
  const before = (await git(root, ["write-tree"], { env })).trim();
  await git(root, ["-c", "apply.ignoreWhitespace=no", "apply", "--3way", "--cached", "--whitespace=nowarn", patch], { env });
  const merged = join(temp, "merged.patch");
  await gitToFile(root, ["diff", ...diffOptions, "--binary", "--cached", before, "--"], merged, env);
  return merged;
}

export async function applyChanges(path: string, parentCwd: string, files?: string[]): Promise<void> {
  await withTemp(async (temp) => {
    const env = await sourceIndex(path, temp);
    const changed = new Set((await changedFiles(path, env)).map((file) => file.path));
    const selected = files === undefined ? [...changed] : [...new Set(files)];
    for (const file of selected) {
      if (!changed.has(file)) throw new Error(`Not a changed worktree file: ${JSON.stringify(file)}`);
    }
    if (!selected.length) return;
    const patch = join(temp, "worktree.patch");
    const paths = files === undefined ? [] : selected.map(exactPathspec);
    await gitToFile(path, ["diff", ...diffOptions, "--binary", "HEAD", "--", ...paths], patch, env);
    const root = await parentRoot(parentCwd);
    const result = root === undefined ? patch : await mergePatch(root, selected, patch, temp);
    if ((await stat(result)).size > 0) {
      await git(root ?? parentCwd, ["-c", "apply.ignoreWhitespace=no", "apply", "--whitespace=nowarn", result]);
    }
  });
}
