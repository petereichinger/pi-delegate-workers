# Delegation features and flags plan

This plan adds six features to `delegate_tasks` and one configuration key to switch features on and off. No backward compatibility is kept for the settings that the flags replace.

| Section | Feature | Flag | Default |
| --- | --- | --- | --- |
| [Features](#features) | `features` configuration key | — | — |
| [Structured results](#structured-results) | `outputSchema` per task | `structuredOutput` | on |
| [Task dependencies](#task-dependencies) | `after` and `onFailure` per task | none | always on |
| [Artifact handoff](#artifact-handoff) | `inputs` per task | `artifacts` | on |
| [Worktree isolation](#worktree-isolation) | `isolation: "worktree"` per task, with a pool of reused worktrees | `worktree` | off |
| [Redundant reviews](#redundant-reviews) | `replicas` per task | `replicas` | off |

Build order: features, structured results, task dependencies, artifact handoff, worktree isolation, redundant reviews. Each step ends with `npm test`, `npm run typecheck`, a README update, and `npm version`.

## Status

| Step | Feature | Version | Notes |
| --- | --- | --- | --- |
| 1 | `features` flags for `nesting` and `advisor` | `0.22.0` | Done. See [Deviations](#deviations-in-step-1). |
| 2 | Structured results | `0.23.0` | Done. The result field is `data`, not `output`. See [Deviations](#deviations-in-step-1). |
| 3 | Task dependencies | `0.24.0` | Done. |
| 4 | Artifact handoff | `0.25.0` | Done. See [live tests and 0.25.1 fixes](artifact-labels.md). |
| 5 | Worktree isolation with the pool | `0.26.0` | Done. |
| 6 | Redundant reviews | `0.27.0` | Done. |

## Features

Add a `features` object to the configuration. It is a root field, next to `profiles` and `modelSets`.

```json
{
  "features": {
    "nesting": true,
    "advisor": true,
    "structuredOutput": true,
    "artifacts": true,
    "worktree": false,
    "replicas": false
  }
}
```

### Rules

- Each key is a boolean. A non-boolean value is rejected when the configuration is decoded. An unknown key is ignored with a warning, the same as an unknown field elsewhere in the configuration.
- Files are merged per key. A narrower scope can set `features.worktree` to `true` and inherit the other keys.
- A disabled feature is absent: its tool parameters are removed from the task schema, its tools are not available, and its prompt guidance does not describe it as available. The model cannot see it.
- If the model still sends a disabled option or tool, the call fails with a message that names the flag, for example: `Replicas are disabled (features.replicas).`
- The flags are a user control. No tool parameter can override a flag.

### Flag effects

| Flag | Default | When off |
| --- | --- | --- |
| `nesting` | `true` | The maximum depth is 1. `delegate_tasks` is not in the subagent tool list, and a subagent call to it fails. |
| `advisor` | `true` | `consult_advisor` is not available to the parent or to subagents. The `/advisor` command refuses with a message. Advisor tiers are ignored during routing, and subagents cannot escalate. |
| `structuredOutput` | `true` | `outputSchema` is removed from the task schema and rejected. |
| `artifacts` | `true` | `inputs` is removed from the task schema and rejected. |
| `worktree` | `false` | `isolation` is removed from the task schema and rejected. `delegate_apply` is not registered. |
| `replicas` | `false` | `replicas` is removed from the task schema and rejected. |

An explicit tool list (`PI_DELEGATE_TOOLS` or per-task `tools`) that names a tool of a disabled feature is rejected with the same message.

### Settings that the flags replace

These settings are removed. There is no compatibility path.

- **`PI_DELEGATE_MAX_DEPTH`**: use `features.nesting`. Remove the environment variable, its validation, and its README entry. The internal `PI_DELEGATE_WORKER_DEPTH` stays. The parent process passes the resolved flags to each worker process in the internal environment variable `PI_DELEGATE_FEATURES` as a JSON object, so that a worker uses the flags of its parent session.
- **`/advisor off`**: use `features.advisor`. Remove `off` from the `/advisor` command, from the saved selection file, and from the tool schema. A saved selection of `off` fails to load with a message that points to `features.advisor`. The `/advisor` command keeps `<model-set>/<tier>` and `auto`.

### Implementation

1. In `extensions/config.ts`, add `features` to `DelegateConfig` and `ResolvedDelegateConfig`. Add `FEATURE_NAMES` and the defaults. Decode and merge the keys per scope.
2. In `extensions/index.ts`, read the resolved flags when the session starts. Pass `nesting` to the depth check in place of the environment variable.
3. In `extensions/advisor.ts`, register the command and the tool only when `advisor` is on. Skip advisor-tier resolution when it is off.
4. Build the task schema and the tool registrations from the flags, so that disabled options are absent. Steps 2 to 6 add their parameters here.
5. Tests in `tests/config.test.ts` (decode, merge, reject) and `tests/tool-schema.test.ts` (parameters present or absent per flag; rejection messages).

### Deviations in step 1

The extension registers its tools when pi loads it. The configuration is loaded later, at `session_start`. This caused three deviations in the parent process:

- **Parent `consult_advisor`.** The tool is registered at load, as before. At `session_start`, the extension removes it from the active tools with `pi.setActiveTools` when `features.advisor` is off, and adds it back when the flag is on.
- **`/advisor`.** The command stays registered. Its handler shows an error when `features.advisor` is off.
- **Guidance.** The prompt guidelines of `delegate_tasks` are fixed at load. Their text names the two flags instead of changing with the flags.

Worker processes get the flags from the parent before they load, so these deviations do not apply to them.

## Structured results

A task can require a JSON result that matches a schema.

```json
{
  "tasks": [{
    "task": "Review the config change",
    "role": "reviewer",
    "profile": "fast",
    "outputSchema": {
      "type": "object",
      "properties": {
        "verdict": { "type": "string", "enum": ["approve", "request-changes"] },
        "findings": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "file": { "type": "string" },
              "line": { "type": "integer" },
              "severity": { "type": "string", "enum": ["low", "medium", "high"] },
              "message": { "type": "string" }
            },
            "required": ["file", "severity", "message"]
          }
        }
      },
      "required": ["verdict", "findings"]
    }
  }]
}
```

### Validation

The extension validates with TypeBox (`Value.Check` and `Value.Errors` from `typebox/value`). TypeBox is already a peer dependency, so the plan adds no dependency. TypeBox accepts the plain JSON Schema that the model sends. The error messages from `Value.Errors` go into the repair prompt.

Limits on the schema: 16 KiB of JSON and a nesting depth of 8. A schema above a limit is rejected at call time. The depth counts schema nodes. The `properties` and `items` containers do not add depth, so a schema with an array of objects uses 3 levels.

### Worker behavior

1. When a task has `outputSchema`, the synthesis prompt replaces the fixed report sections. It contains the schema and the instruction to return only one JSON value.
2. The extension extracts JSON from the synthesis text: the full text, the first fenced `json` block, or the first balanced object.
3. The extension parses and validates the value.
4. If parsing or validation fails, the extension sends one repair prompt to the worker. The prompt shows the error and asks for corrected JSON only.
5. If the second attempt also fails, the result has `outputError` and no structured output.

The investigation pass does not change.

### Result

The result has these additional fields:

- `data`: the parsed object, when valid.
- `dataError`: the validation errors, when the object is not valid after the repair pass.

The existing text result field `output` stays. For a structured task, it contains the synthesis text as returned. The result text shows `dataError` as `structured_output_error`.

### Limits

A schema pushes the subagent toward the fields that the parent predicted. Use it for review, extraction, and classification. Use the text report for open-ended investigation. The parent prompt guidance in the README says this.

### Tests

`tests/worker-text.test.ts` or a new `tests/structured-output.test.ts`: prompt content, extraction from each JSON form, each keyword, each limit, the repair pass, and the failure result. `tests/tool-schema.test.ts`: the parameter and its absence when the flag is off.

## Task dependencies

A task can wait for other jobs before it starts. This permits a pipeline in one `delegate_tasks` call: investigate, then implement, then review.

```json
{
  "tasks": [
    { "name": "find", "task": "Find the cause of the token refresh failure", "role": "investigator", "profile": "fast" },
    { "name": "fix", "task": "Implement the fix", "role": "implementer", "profile": "deep", "after": ["find"] },
    { "task": "Review the fix", "role": "reviewer", "profile": "balanced", "after": ["fix"], "onFailure": "run" }
  ]
}
```

### Input

- `name`: an optional key for a task, for example `fix`. Other tasks in the same call can refer to it. It must match `^[a-z][a-z0-9-]{0,31}$` and cannot be `w` followed only by digits. Two tasks in one call cannot have the same `name`.
- `after`: an array of up to 16 references. A reference is a `name` from the same call or a direct job ID from an earlier call (`w2`).
- `onFailure`: `skip` (default) or `run`. It applies when a dependency ends with `error`, `timed out`, `cancelled`, or `skipped`.
- A task with `after` can use any other option.

### Validation at call time

Reject the call with a clear message when:

- a reference is a `name` that no task in the call has, or a job ID that is unknown or not in the session history;
- two tasks in the call have the same `name`, or a `name` does not match the pattern;
- a task refers to itself;
- references form a cycle. This includes cycles through `inputs` (see [Artifact handoff](#artifact-handoff)).

A reference to a later task in the same call is valid. It sets an order and is not a cycle.

### Job state

- A job with an unfinished dependency has the state `waiting`. It takes no active slot and no live slot, because it has no process.
- The widget shows `waiting for w2, w3`.
- `delegate_status` reports `waiting` and the dependency IDs.
- When all dependencies are terminal, the job becomes `queued` and follows the normal launch path.
- A dependency that is `paused` or `waiting` keeps the job `waiting`.

### Dependency failure

- With `skip`, the job ends as `skipped`. The result has `ok: false`, `skipped: true`, and names the failed dependency.
- `skipped` is a failure for the jobs that depend on it, so a skip can cascade down a chain.
- With `run`, the job starts and its prompt includes a note that a dependency failed, with the dependency's error text.
- Cancelling a dependency does not cancel the dependent job. The dependent job follows `onFailure`.

### Interaction with other behavior

- **Deadline:** `timeoutMs` starts when the job launches. Time in `waiting` is free.
- **Cancel:** `delegate_cancel` on a waiting job cancels it. Aborting the parent run cancels waiting jobs with the others.
- **Pause:** a waiting job cannot be paused.
- **Wait:** `delegate_wait` with `until: "any"` or `"event"` lists waiting jobs in `skippedIds`. An explicit selection of a waiting job with `until: "all"` is an error, the same as for a paused job. A wait for all with no IDs includes waiting jobs unless a pause blocks their pipeline.
- **History:** a skipped job is a finished job and enters the last-50 history.

### Tests

A new `tests/dependencies.test.ts`: each validation rejection, the slot accounting for waiting jobs, launch after the last dependency, each failure state with `skip` and `run`, a skip cascade, cancel of a dependency, cancel of a waiting job, parent abort, and the wait behavior for each `until` value.

## Artifact handoff

A task can use the result of another job as input. The text goes directly from one job to the other. The parent does not have to copy it.

```json
{
  "tasks": [{
    "name": "find",
    "task": "Check the cause that job w2 found",
    "role": "reviewer",
    "inputs": [{ "id": "w2" }]
  }, {
    "task": "Write regression tests based on both findings",
    "role": "builder",
    "profile": "balanced",
    "inputs": [{ "id": "w2" }, { "id": "find", "maxChars": 2000 }]
  }]
}
```

### Input

- `inputs`: an array of at most 5 entries. An entry has a required `id` (a reference in the same form as `after`: a `name` from the same call or the job ID of an earlier call) and an optional `maxChars` (200 to 32,000; default 8,000).
- A referenced job that is not finished yet is treated as a dependency and waits using the existing dependency scheduler. Its failure follows `onFailure`. Finished results, including failed results, are passed as data.

### Behavior

- At launch, the extension adds one block per input after the shared context:

  ```
  Result of job w2:
  Source task: "Find the cause of the token refresh failure"
  Result:
  <text>
  ```

- The result contains validated JSON once, followed by any distinct synthesis text. If validation fails, the result label indicates failure and `structured_output_error` precedes the raw answer.
- Content above `maxChars` is cut and ends with `[truncated]`; the marker counts toward `maxChars`.
- The total input content is capped at 48,000 characters. If necessary, the last included input is clipped to fit; later inputs are omitted and listed by ID in `omittedInputs`.

### Result

The result lists `inputs` as `{ id, chars }` entries (job ID and content character count) and `omittedInputs` as string job IDs.

### Tests

A new `tests/artifacts.test.ts`: prompt content and order, the default and explicit caps, the truncation marker, structured output before text, the total cap, a waiting input, and each validation rejection.

## Worktree isolation

Write roles can work in a Git worktree. Parallel write jobs then cannot change the same files.

Sessions share an elastic pool of worktrees. Pre-warming moves expensive setup, such as `yarn install`, off the normal job launch path. Bursts can grow the pool on demand. Surplus worktrees remain available for reuse until idle cleanup.

```json
{
  "tasks": [{
    "task": "Implement the migration we discussed",
    "role": "builder",
    "profile": "deep",
    "isolation": "worktree"
  }]
}
```

### Task input and limits

- `isolation: "worktree"` is valid only for `implementer` and `builder`. Other roles are rejected.
- The parent CWD must be inside a Git work tree. If it is not, the call is rejected with a message that says so.
- A nested task cannot use `isolation` when its parent is already isolated. The nested job then works in the parent's worktree.

### Configuration

`isolation` is a root configuration key with these fields:

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `setupCommand` | string or `null` | none | Shell command that prepares a worktree. It runs in the worktree directory. |
| `poolDir` | string or `null` | `<git-common-dir>/delegate-worktrees` | Directory of the pool. It is shared by linked worktrees of the repository. |
| `initialPoolSize` | integer, 0 or more | `2` | Minimum total worktrees to pre-warm and retain. Set to `0` for on-demand creation only. |
| `maxPoolSize` | integer, 1 or more | `8` | Maximum total worktrees across sessions sharing the pool. |
| `idleTimeoutMinutes` | integer, 1 or more | `60` | Minimum idle time before a surplus worktree is eligible for removal. |
| `resetRemove` | array of strings | `[]` | Extra paths that the reset removes in addition to untracked files. |

Reject `initialPoolSize > maxPoolSize` after merging configuration. Equal sizes give a fixed pool. The minimum counts all worktrees, not just free ones. Starting a job does not trigger a replacement for the slot it occupies.

The setup command runs a shell command, so set it only in configuration that you control. It runs with the worktree as CWD and with the worktree path in the environment variable `PI_DELEGATE_WORKTREE`.

### Pool

- The pool directory has one worktree per slot: `<poolDir>/1`, `<poolDir>/2`, and so on. The paths are stable, so install output that contains absolute paths stays valid.
- Sessions sharing `poolDir` use the same limits. Serialize allocation, recovery claims, and removal decisions with a short-lived pool lock. Count pending creations toward both size limits. Reserve removals against the minimum and count them toward the maximum until removal succeeds. Do not hold the pool lock during Git operations, setup, or worker execution.
- Acquire `<poolDir>/<n>.lock` exclusively before creating, recovering, preparing, using, or removing a slot. Record the parent process ID. Recheck the slot state under lock. Skip live owners; never wait for a slot lock while holding the pool lock.
- A successful job retains its slot lock until release. A completed job awaiting review or application is **not idle**. Store the idle timestamp outside the worktree so that it survives resets and session restarts.

### Pre-warm

At `session_start`, when `features.worktree` is on and the parent CWD is inside a Git work tree:

1. Reclaim stale locks only after confirming the owner is dead and the lock has not changed. Reset recovered worktrees and reconcile interrupted creation or removal before making slots available.
2. Run [idle cleanup](#idle-cleanup).
3. While the shared total is below `initialPoolSize`, reserve one missing slot, create it with `git worktree add --detach <path> HEAD`, and run setup. Record the idle timestamp and unlock it on success. On failure, roll back the reservation, report the error, and stop this pre-warm pass.

Run this in the background, one slot at a time per session. Recheck the shared total before each reservation. Two sessions starting together can prepare different slots without duplicating setup or exceeding the target.

### Launch of an isolated job

1. Reuse a free slot first. If none is free and the pool is below `maxPoolSize`, reserve a new slot. Otherwise stay `queued` with `delegate_status` reason `no free worktree`. Retry when capacity changes, including releases by other sessions.
2. Set the state to `preparing`. A preparing job takes no active worker slot. For a new slot, create the detached worktree at the launch commit. Run setup only once for this launch.
3. Move the worktree to the base commit with `git checkout --detach <sha>`. The base commit is `HEAD` of the parent repository at launch.
4. Run `git clean -fd`. This removes untracked files and keeps ignored files such as `node_modules`. Then remove the paths in `resetRemove`.
5. Run the setup command with a 30-minute limit. The setup command runs before each job, so a changed lockfile cannot leave old dependencies in the worktree. When the lockfile did not change, an install command such as `yarn install` is fast, because it finds its previous result.
6. If a step fails, the job ends with `error`. Reset and release an existing worktree or roll back a failed creation. Never offer a partially prepared slot for reuse.
7. Start the worker with the worktree as CWD. This includes the session header of a forked history. Nested jobs inherit the path.

### Result

The worktree stays in use after the job ends. The parent can inspect it, run tests in it, or give its path to a `reviewer`. The result is a short guide to the worktree:

```json
{
  "id": "w3",
  "ok": true,
  "worktree": "<poolDir>/2",
  "changes": {
    "files": [
      { "path": "src/auth/refresh.ts", "status": "modified", "hunks": [[12, 40], [88, 96]] },
      { "path": "src/auth/refresh.test.ts", "status": "added", "hunks": [[1, 210]] }
    ]
  }
}
```

- `worktree`: the path of the worktree.
- `changes.files`: one entry for each changed, added, or removed file. `status` is `modified`, `added`, or `removed`. `hunks` lists the line ranges of the changes in the new file.
- The full patch is not in the result. The parent reads the files that it wants to see with `read`.

A job that ends with `error`, `timed out`, or `cancelled` releases its worktree at once. Its result has no `worktree` field.

### Apply the changes

A new parent tool, `delegate_apply`, is registered only when `features.worktree` is on:

```json
{ "id": "w3", "files": ["src/auth/refresh.ts"], "release": true }
```

1. The tool creates the patch from the worktree with `git add -N .` and `git diff HEAD --binary`. With `files`, it adds one path limit per file. There is no patch size limit, and binary files and untracked files are included.
2. It writes the patch to a temporary file.
3. It runs `git apply --3way` in the parent CWD. If the parent CWD is not a Git work tree, it runs `git apply` without `--3way`.
4. It does not commit and does not stage.
5. If `git apply` fails, the tool reports the files that Git rejected and changes nothing. The worktree stays in use, so the parent can resolve the conflict or inspect the files.
6. If `release` is `true` (the default) and the apply succeeded, the tool releases the worktree.

To inspect a single file before the apply, the parent uses `read` on `<worktree>/<path>`.

### Release

Release resets the worktree and returns the slot to the pool:

1. `git reset --hard HEAD` and `git clean -fd`.
2. Remove the paths in `resetRemove`.
3. Record the idle start time after reset succeeds, then release the slot lock. Give queued jobs a chance to reuse the slot before cleanup.

The extension releases the worktree when:

- `delegate_apply` succeeds with `release: true`;
- the parent calls `delegate_cancel` on the finished job. For a finished job with a worktree, `delegate_cancel` releases the worktree and does not change the result;
- the job leaves the last-50 job history of the session;
- the session ends.

A job that did not run the setup for the next job keeps its ignored files. Stale build output or caches can therefore stay in the worktree. Use `resetRemove` for files that must not leak from one job to the next.

### Idle cleanup

Run cleanup at session start, after release, and at session shutdown. There is no timer or daemon. A worktree can remain on disk past its timeout until the next cleanup pass.

1. Consider free slots in order of oldest idle timestamp first. Skip slots with missing or invalid timestamps.
2. Acquire the slot lock under the pool lock. Recheck ownership, idle time, and the shared minimum. Reserve removal only if the slot has been idle for at least `idleTimeoutMinutes` and at least `initialPoolSize` worktrees will remain. Do not count unfinished creations as retained worktrees.
3. Remove only a verified pool worktree with `git worktree remove`. On success, delete its metadata. On failure, report the error and retain the worktree for inspection. Do not force removal. Clear the reservation and release the lock.

For example, with defaults, two sessions start with two worktrees **between them**. Four simultaneous jobs grow the pool to four. After release, all four are reusable. Once the surplus slots have been idle for an hour, the next cleanup pass can shrink the pool to two.

### Tests

Use a temporary Git repository per test in `tests/worktree.test.ts`. Use a controlled clock for idle time and separate parent processes for lock contention.

- Validate configuration, including zero initial size, equal limits, and a minimum above the maximum.
- Start two sessions together. Check that they pre-warm only the shared minimum, never prepare the same slot twice, recover dead owners, and leave live owners alone.
- Check reuse before growth, concurrent creation at the maximum, queuing and wake-up across sessions, preparation order, setup environment and timeout, and rollback after failed setup.
- Test cleanup at all three triggers, reuse before expiry, timestamp persistence, concurrent cleanup at the minimum, failed removal, and protection of locked slots and completed jobs awaiting review.
- Check tracked, untracked, binary, and removed files; `delegate_apply` with and without `files`; conflicts; both `release` values; release after each failed end state, cancellation, history eviction, and session end; and each task rejection.

## Redundant reviews

Set `replicas: true` to run two independent reviews. Only a disagreement triggers an arbitration call.

```json
{
  "tasks": [{
    "task": "Review the authentication change for security problems",
    "role": "reviewer",
    "profile": "deep",
    "replicas": true,
    "timeoutMs": 1800000
  }]
}
```

### Input and routing

- Omit `replicas` or set it to `false` for normal execution. The option requires `features.replicas`, off by default. Only top-level `investigator` and `reviewer` tasks can enable it.
- Run the first review with normal task routing. For the second, use the same profile and prefer another configured model set that resolves to a different model. Compare provider and model ID, not set names. If none qualifies, run a separate session with the first model.
- Give both reviewers the same task, context, and inputs. Neither sees the other's work.

### Execution

- The parent job (`w5`) holds one live slot and no active slot while the reviews run. Show it as `working`. Group children `w5.1` and `w5.2` under it in the widget and `delegate_status`.
- Each child uses its own active slot. Run them in parallel when capacity permits. Parent pause, resume, and cancellation apply to both children. One `timeoutMs` covers both reviews and arbitration.
- Require an internal structured result with a verdict (`approve`, `request-changes`, or `inconclusive`) and supporting findings. This internal format does not require the public structured output feature. If the task supplies `outputSchema`, validate each reviewer's additional `data` against it separately. Do not require the caller's schema to include a verdict.

### Decision

1. If either review fails or lacks a valid internal result, return `unresolved` with an `inconclusive` verdict. Do not arbitrate a missing review.
2. Compare the two verdicts in code. Matching verdicts give `agreed`, including two `inconclusive` verdicts. Preserve both sets of findings even when they differ. Agreement applies only to the verdict. No comparison call is needed.
3. For different verdicts, reuse advisor routing for one tool-free arbitration call. Prefer a higher tier in the first reviewer's model set, favoring a model distinct from both reviewers. Fall back to the configured parent advisor if no higher tier is eligible. Respect `features.advisor` and applicable tool restrictions. Never escalate recursively.
4. Give the arbitrator the task and both reviews. Require a verdict and rationale that addresses the disagreement. Return `arbitrated` on a valid decision. If consultation is disabled, unavailable, or fails, return `unresolved` with an `inconclusive` verdict and the reason. Parent cancellation and timeout remain terminal.

### Result

- `outcome`: `agreed`, `arbitrated`, or `unresolved`.
- `verdict`: `approve`, `request-changes`, or `inconclusive`.
- `reviews`: both results in child ID order, including model, status, verdict, findings, optional structured data or validation error, failure details, and usage.
- `arbitration`: advisor model, decision, rationale, and usage when available.
- `usage`: sum of both reviews and any arbitration, counted once.
- The text result includes the outcome, verdict, findings from both reviewers, and any rationale or reason the decision is unresolved.

### Cost and tests

Document the cost of two reviews and at most one arbitration call in the README. Explain that automatic selection can send task context and findings to another provider.

In `tests/replicas.test.ts`, cover flag and input validation, distinct-model selection and fallback, independent sessions, child grouping and slot limits, pause/resume, cancellation, deadline expiry, and usage. Check that matching verdicts and failed reviews make no arbitration call, disagreement makes at most one, and disabled or failed arbitration preserves both reviews. Test internal verdict validation with and without a caller schema.

## Documentation

Update `README.md` at each step:

- Add `features` to the configuration section, with the flag table.
- Remove `PI_DELEGATE_MAX_DEPTH` and `/advisor off`.
- Add each new task option to the tool usage section, with one example.
- Add `delegate_apply`, the `isolation` configuration key, and the worktree pool.
- Add the `waiting` and `skipped` states to the status and wait sections.
