# pi-delegate-workers

A local pi package that adds a `delegate_tasks` tool for model-directed delegation.

The parent agent decides what to delegate from normal prompts. Each subagent runs in a separate `pi --mode rpc` process and returns a short summary. Top-level jobs run in the background; `delegate_wait` collects their results. Top-level subagents can delegate one level deeper by default.

## What it does

- `delegate_tasks` with independent worker roles and `fast`, `balanced`, or `deep` profiles
- background jobs return IDs immediately and report results separately as they finish; `delegate_wait` collects their results when needed
- `delegate_steer` and `delegate_reply` for parent-to-subagent messages; `delegate_report` for direct subagents
- `delegate_cancel`, `delegate_pause`, and `delegate_resume` for main-agent job control; `/cancel-worker 13` also cancels the job shown as `w13` in the live widget
- optional deadlines starting when a job launches; jobs have no timeout by default
- session-wide coordinator queues jobs across overlapping calls and limits concurrent execution
- nested delegation by default, with a shared coordinator and descendant cancellation
- per-profile model and thinking level configuration
- a `features` configuration key to switch nesting, advisor consultations, and other options on or off
- ordered model tiers with blocking, tool-free advisor consultations for eligible subagents
- persistent `/advisor` selection for the parent agent without changing its session model
- automatic model-set selection from the active parent model
- per-task model-set overrides for aligned or cross-model delegation
- global, Git-repository, and current-directory JSON configuration
- one-line worker summaries in the live widget; `/workers` shows activity and read-only session transcripts
- per-subagent synthesis before returning results to the parent
- optional per-task `outputSchema` for a validated JSON result
- optional redundant reviews with two independent workers and arbitration on disagreement
- subagent token and cost usage added to the parent session totals
- default subagent tools include `codemode` and `tool_search`, plus `consult_advisor` where eligible and `delegate_tasks` for depth-one subagents; depth-two subagents cannot delegate; optional per-task tool subsets

The parent agent selects profiles using this rubric:

- `fast` — lookups, searches, summaries, and isolated checks
- `balanced` — multi-file tracing, routine changes, and test diagnosis
- `deep` — architecture, security, migrations, and ambiguous root causes

## Install

Requires Pi 1.8.0 or later.

From a checkout:

```bash
pi -e /home/pete/Projects/code/pi-delegate-workers
```

As a local package:

```bash
pi install /home/pete/Projects/code/pi-delegate-workers
```

## Configuration

All files are optional. They are deeply merged in this order:

1. Global: `<agent-dir>/extensions/delegate-workers.json`
2. Repository: `<git-common-dir>/pi-delegate-workers.json`
3. Directory: `<cwd>/<CONFIG_DIR_NAME>/delegate-workers.json`

`<agent-dir>` honors `PI_CODING_AGENT_DIR`. The repository config is shared by linked worktrees. The directory scope is the exact pi working directory; intermediate directories are not searched. Repository and directory configs are loaded only for trusted projects.

```json
{
  "version": 1,
  "defaultProfile": "balanced",
  "profiles": {
    "fast": {
      "thinkingLevel": "low"
    },
    "balanced": {
      "thinkingLevel": "medium"
    },
    "deep": {
      "thinkingLevel": "high"
    }
  },
  "defaultModelSet": "diverse",
  "modelSets": {
    "claude": {
      "tiers": [
        { "id": "quick", "model": "anthropic/claude-haiku", "thinkingLevel": "low" },
        { "id": "standard", "model": "anthropic/claude-sonnet", "thinkingLevel": "medium" },
        { "id": "thorough", "model": "anthropic/claude-opus", "thinkingLevel": "high" },
        { "id": "advisor", "model": "anthropic/claude-opus", "thinkingLevel": "max", "advisorOnly": true }
      ],
      "profiles": {
        "fast": "quick",
        "balanced": "standard",
        "deep": "thorough"
      }
    },
    "diverse": {
      "profiles": {
        "fast": { "model": "provider/astra" },
        "balanced": { "model": "provider/sol" },
        "deep": { "model": "provider/sol" }
      }
    }
  },
  "parentModelRoutes": [
    {
      "models": ["anthropic/claude-*"],
      "modelSet": "claude"
    }
  ]
}
```

Valid thinking levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Models must use an exact `provider/model` identifier. Parent model routes use minimatch-compatible `provider/model` patterns and the first matching route wins. The extension resolves configured subagent models through pi's model registry and verifies model-specific thinking-level support before spawning workers.

Model sets overlay the top-level profiles. `modelSets.<name>.tiers` is an ordered array from lowest to highest rank. Each tier has an `id` and exact `model`, with optional `thinkingLevel` and `advisorOnly`. An advisor-only tier is available for consultation, not as a subagent profile. Profile strings are aliases to tier IDs in that set; the `claude` example maps the three subagent profiles to tiers and reserves the last tier for advice. A tier alias uses the tier's model and thinking level, not the top-level profile. If the tier omits the thinking level, Pi uses its startup setting for a subagent and the provider default for a consultation.

Legacy profile objects remain supported, including configurations without model sets. In the `diverse` example, model-set profile objects supply models while top-level profiles supply thinking levels. For a named legacy model set without explicit tiers, advisor tiers are inferred from explicitly resolved models in `fast`, `balanced`, `deep` order. In an explicitly tiered set, a profile that uses a legacy object instead of a tier alias has no known rank, so it cannot use subagent tier escalation.

For each task, model-set selection uses this precedence:

1. The task's explicit `modelSet`
2. The first `parentModelRoutes` match for the active parent model
3. `defaultModelSet`
4. The top-level profile without a model set

Switching the active parent model updates automatic routing immediately. A transient message shows the initial configured model set and any later effective set change; configurations that use only baseline profiles do not add a startup message or persistent status item.

### Feature flags

The `features` object switches options on or off. Each value is a boolean, and the flags merge one by one across the configuration scopes.

```json
{
  "features": {
    "nesting": true,
    "advisor": true
  }
}
```

| Flag | Default | When `false` |
| --- | --- | --- |
| `nesting` | `true` | Subagents cannot delegate. `delegate_tasks` is not available to them. |
| `advisor` | `true` | `consult_advisor` and `/advisor` are not available, and subagents get no advisor tiers. |
| `structuredOutput` | `true` | A task cannot use `outputSchema`. |
| `artifacts` | `true` | A task cannot use `inputs`. `after` orders tasks without granting result access. |
| `worktree` | `false` | A task cannot use `isolation`; `delegate_apply` is not available. |
| `replicas` | `false` | A task cannot enable redundant reviews with `replicas`. |

A disabled feature is absent for the model: its tool is not available, and the `/advisor` command refuses with a message. In the main session, the parameters of `delegate_tasks` are defined before the configuration is loaded, so a disabled task option can stay visible in the tool schema. The call is then rejected with the same message. A tool list (`PI_DELEGATE_TOOLS` or a task's `tools`) that names the tool of a disabled feature is rejected with a message that names the flag. The flags are loaded when the session starts and apply to the subagents of that session. The flags are a user setting; the parent agent cannot change them.

A narrower scope can override one property while inheriting the rest:

```json
{
  "profiles": {
    "balanced": {
      "thinkingLevel": "high"
    }
  }
}
```

Set a profile property to `null` to clear an inherited value and use pi's startup default:

```json
{
  "profiles": {
    "fast": {
      "model": null,
      "thinkingLevel": null
    }
  }
}
```

Named model sets are deeply merged across scopes. Arrays replace inherited arrays rather than merging their entries: a narrower scope replaces the complete `tiers` or `parentModelRoutes` list. Set a model-set entry to `null` to remove it, or set `defaultModelSet` to `null` to clear the inherited default. Set `parentModelRoutes` to `null` to clear all inherited routes.

## What to prompt

Use a normal prompt, for example: “Run `yarn testBlabla` in the background while you review the config change.” There is no launch command. Use the live widget to see which jobs are queued or running and `/cancel-worker <id>` to stop one.

## Tool usage

The agent calls `delegate_tasks` with structured tasks. Top-level calls always launch tasks in the background and return IDs immediately. There is no `mode` field:

```json
{
  "tasks": [{ "task": "Review the config change", "role": "reviewer", "profile": "fast" }]
}
```

Depth-one subagents can call `delegate_tasks` to run nested work inline. They wait for nested results, and yield their active slot while children run. Depth-two subagents cannot delegate.

- Aborting an active parent run (for example, with Escape) cancels its session's running, queued, and paused jobs. Escape does not cancel jobs when the parent is idle; use `/cancel-worker <id>` then. Switching sessions, reloading, or exiting also cancels jobs.
- When a job ends, it posts a status notification and sends its result to the parent. A terminal result can continue the parent run or start a turn if the parent is idle. Cancellations caused by aborting the parent do not restart it.
- Pi adds each background job's reported usage to the session totals when it ends, even if nobody calls `delegate_wait`. The `/session` breakdown groups this usage under `delegate-workers/background` because it can include tool and compaction usage.
- Subagents can open confirmation, selection, text input, and editor dialogs in the parent UI. These dialogs share a queue. Other subagent UI requests are not forwarded.
- In Pi’s terminal UI, subagent jobs show their status and statistics plus up to three rows of output. Use Pi’s tool output shortcut (`Ctrl+O` by default) to expand or collapse the results. The model still receives the full result, subject to the existing output limits.

A call can include multiple tasks:

```json
{
  "tasks": [
    { "task": "Locate the auth middleware", "role": "reviewer", "profile": "fast", "tools": ["read", "grep"] },
    {
      "task": "Review the config change",
      "role": "reviewer",
      "profile": "fast",
      "outputSchema": {
        "type": "object",
        "properties": {
          "verdict": { "type": "string", "enum": ["approve", "request-changes"] },
          "findings": { "type": "array", "items": { "type": "string" } }
        },
        "required": ["verdict", "findings"]
      }
    },
    { "task": "Continue tracing token refresh failures", "role": "investigator", "profile": "balanced" },
    { "task": "Implement the migration we discussed", "role": "implementer", "profile": "deep" },
    {
      "task": "Run an independent cross-model review",
      "role": "reviewer",
      "profile": "deep",
      "modelSet": "diverse",
      "timeoutMs": 1800000
    }
  ],
  "sharedContext": "Optional context shared by every subagent"
}
```

Every task requires an explicit `role`. The delegating agent chooses it based on whether the task needs the parent conversation and whether it may edit files:

| Role | Conversation | Workspace access |
| --- | --- | --- |
| 󰅩 `implementer` | Fork | Read/write |
| 󰣪 `builder` | Fresh | Read/write |
| 󰍉 `investigator` | Fork | Read-only |
| 󰢨 `reviewer` | Fresh | Read-only |

A fork takes a snapshot of the calling agent's active conversation at submission, before the assistant message that called `delegate_tasks`. This keeps completed tool results but excludes that call and its siblings. The worker receives the conversation as projected by Pi, including any compaction summaries, not the parent's system prompt or extension state. Its private temporary session file is removed after the process closes. Fresh workers get no parent history. `sharedContext`, if set, goes to every worker regardless of role.

The profile is optional and falls back to `defaultProfile`. Leave `modelSet` out to infer it from the active parent model. Empty or whitespace-only values also use automatic routing. A non-empty task model set overrides automatic routing only for that task; unknown names are rejected. Tasks must use the structured object format shown above.

`timeoutMs` is optional per task and must be an integer from 1 to 2,147,483,647 milliseconds. It covers both the investigation and synthesis passes, starting when the subagent is launched, not while it waits in the queue. The deadline keeps running while the job is paused or waiting to resume. Without it, the task has no deadline. An expired task stops its worker process and reports `timed out` separately from cancellation and other errors; usage recorded before expiry is still included.

`tools` is an optional non-empty array of distinct tool names. It narrows the role's tool allowlist. Read-only roles have Pi's built-in `read`, `grep`, `find`, and `ls` tools, plus `delegate_read_result` for authorized predecessors. They cannot run shell commands, load arbitrary extensions or MCP tools, or delegate. This restricts what the agent can do; it is not an OS filesystem sandbox. An explicit `PI_DELEGATE_TOOLS` narrows this list further. Write roles use the normal `PI_DELEGATE_TOOLS` defaults and can use `grep`, `find`, or `ls` if those names are explicitly enabled.

`outputSchema` is an optional JSON Schema for the result. The root must be `"type": "object"`. The schema can be at most 16 KiB as JSON and can nest at most 8 schema levels. With a schema, the synthesis pass asks the subagent for one JSON value that matches the schema instead of the fixed text report. The extension validates the value with TypeBox. If the value does not match, the subagent gets one repair prompt that lists the errors. The result then has these fields:

- `data`: the parsed value, when it matches the schema.
- `dataError`: the validation errors, when it does not match after the repair. The result text shows them as `structured_output_error`.
- `output`: the synthesis text, which is the JSON for a matching result.

Use `outputSchema` when the parent needs the result as data, for example a verdict, a list of findings, or a set of files. Leave it out for open-ended investigation, because a schema directs the subagent to the fields that the parent named in advance.

### Redundant reviews

Enable `features.replicas` in configuration to run two independent reviews of a task:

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

Only top-level `reviewer` and `investigator` tasks can enable `replicas`. Omit it or set it to `false` for a normal task. The first review uses normal model routing. The second prefers a configured model set that resolves the same profile to a different model; if none exists, it uses the first model in a separate session. Both receive the same task, context, and inputs, but do not see each other's work.

Each review returns an internal verdict (`approve`, `request-changes`, or `inconclusive`) and findings.

- **`agreed`**: The verdicts match. No advisor call is needed. Agreement applies to the verdict only: both sets of findings remain available.
- **`arbitrated`**: The verdicts differ. One tool-free advisor call decides the result. The extension prefers a higher tier in the first reviewer's model set, favoring a model distinct from both reviewers, and falls back to the configured parent advisor. The advisor returns a verdict and rationale.
- **`unresolved`**: A review failed, a verdict is invalid, or arbitration failed or was unavailable. The verdict is `inconclusive`.

Disabling `features.advisor`, setting a per-task inspection tool list, or omitting `consult_advisor` from an explicit `PI_DELEGATE_TOOLS` list prevents arbitration. An unresolved job counts as a failure for dependencies. The `reviewGroups` field in `delegate_wait` details includes both reviews, any arbitration, and their combined usage.

A supplied `outputSchema` applies separately to each review's additional data; it does not need to include the internal verdict. The deadline covers both reviews and any arbitration. Cancellation and pause apply to both reviews. The group holds one live slot. Each reviewer needs a live and an active slot. With only two live slots or one active slot the reviews run in sequence.

Two reviews cost approximately twice one review, and a disagreement adds an advisor call. Automatic model selection and arbitration can send the task context and findings to a different provider. Use this option for decisions where the cost of an error justifies the extra calls.

### Worker settings

The extension passes the resolved settings to the worker process. A fork uses `--session` with the private snapshot instead of `--no-session`. If no model is passed on the CLI, Pi can restore a forked conversation's last model.

```bash
pi --mode rpc --no-session --model provider/model --thinking medium --tools ...
```

The same model and thinking level are used for investigation and the subagent's synthesis pass. If either pass fails (for example, because the provider rejects the request at its usage limit), the result reports `error`, identifies the failed pass, and includes available findings. The subagent skips synthesis if investigation fails. Top-level calls append reported usage to parent session totals, including nested subagent tools and subagent compaction.

### Run tasks in order

Give a task a `name` and refer to it in another task's `after` list. Names are unique within one call, start with a lowercase letter, and use at most 32 lowercase letters, digits, or hyphens. Names such as `w2` are reserved for job IDs.

```json
{
  "tasks": [
    { "name": "build", "task": "Update the configuration docs", "role": "builder" },
    { "task": "Review the updated docs", "role": "reviewer", "after": ["build"] }
  ]
}
```

`after` accepts up to 16 references: names from this call (in any order) or active and recent direct job IDs from earlier calls in the same session. Unknown references and cycles reject the batch before any job starts. `after` controls when jobs start and, by default, lets the next worker read those results on demand. It does not change the working directory.

A dependent job waits without taking a worker slot or starting its deadline. By default, it ends as `skipped` if any dependency fails, times out, is cancelled, or is skipped. Set `onFailure: "run"` to run it anyway, with a short note about the failures. `delegate_status` shows `waiting` and the dependency IDs; `delegate_cancel` can cancel a waiting job.

### Read results on demand

With `features.artifacts` enabled (the default), a worker with `after` receives a list of the direct job IDs, short task descriptions and statuses. The worker can call `delegate_read_result({ "id": "w3" })` for any listed ID, including a failed job when `onFailure` is `"run"`. Use the ID in the list, not the task name.

```json
{
  "tasks": [
    { "name": "api", "role": "reviewer", "task": "Check the API contract" },
    { "name": "tests", "role": "reviewer", "task": "Check coverage" },
    { "role": "builder", "task": "Fix issues. Read each review as needed.", "after": ["api", "tests"] }
  ]
}
```

Reads return the stored result, including validated JSON or a validation error, without the inline input limits. Normal result capture limits still apply. The tool does not expose transcripts, unrelated jobs or indirect predecessors. A result can contain sensitive data. Adding `after` authorizes sharing it with the destination worker and its model provider if read.

Only explicit `after` entries grant access. Use `inputs` to preload content, or combine both for a short preview and an optional full read. Use `isolation.from` separately to share files. Explicit task and environment tool lists must each include `delegate_read_result` to allow reads. Otherwise the worker still waits, but gets no list or tool. Existing dependency failure notes still apply.

Each eligible process receives a private temporary file of authorized results, removed when the process closes. Child jobs get their own selection. This is not a filesystem sandbox. Read-only workers load only the dedicated result extension, with extension discovery and MCP still off.

### Pass job results as inputs

Set `inputs` to pass completed job results directly into a task. Each entry has an `id` reference in the same form as `after` and optional `maxChars` (200–32,000; default 8,000). Up to five inputs are allowed.

```json
{
  "tasks": [
    { "name": "find", "task": "Find the cause of the token refresh failure", "role": "investigator" },
    { "task": "Write a regression test", "role": "builder", "inputs": [{ "id": "find", "maxChars": 2000 }] }
  ]
}
```

References can name a task in the same call or an active or recent job ID from this session. Unknown references and cycles (including cycles combining `after` and `inputs`) reject the batch. An unfinished input is a dependency and waits just like `after`; if it fails, `onFailure` applies. A finished failed result is still supplied as data, and does not itself make the task fail.

At launch, each input appears after shared context. The source task is a quoted JSON string, separate from the result. Validated JSON appears once, before any distinct synthesis text.

If schema validation still fails after repair, the job can finish with `status: ok`. The input labels the result as failed validation and includes `structured_output_error` before the raw answer. Do not treat this answer as validated data. This does not trigger `onFailure`.

Content over `maxChars` ends with `[truncated]`. The error line and truncation marker count toward the limit; the task and labels do not. Total input content is capped at 48,000 characters. The last included input is clipped to fit if necessary, and later inputs are omitted.

Results list `inputs` as `{ id, chars }` entries, where `chars` is the content length used, and `omittedInputs` as the IDs omitted by the total cap. Set `features.artifacts` to `false` to disable both inputs and on-demand reads.

### Isolate write tasks in worktrees

Enable `features.worktree` (off by default) and set `isolation: "worktree"` on an `implementer` or `builder` task. The parent CWD must be inside a Git worktree. Only write roles can create a worktree, and a worker already in an isolated worktree cannot request another; its nested jobs inherit that worktree.

```json
{
  "tasks": [{ "task": "Implement the change", "role": "builder", "isolation": "worktree" }]
}
```

Workers start at the repository root at the parent's committed `HEAD`. They do not see uncommitted parent edits. Leave worker changes uncommitted: `delegate_apply` uses the diff against the worker's `HEAD`. Worktrees isolate edits, not filesystem access.

#### Continue in an existing worktree

Any role can use `isolation: { "from": "build" }` to wait for a job and use its uncommitted files. Use a same-call name or an earlier direct job ID. Omit `isolation` to use the caller's directory instead.

```json
{
  "tasks": [
    { "name": "build", "task": "Implement the change", "role": "builder", "isolation": "worktree" },
    { "name": "review", "task": "Review the modified files", "role": "reviewer", "isolation": { "from": "build" } },
    { "task": "Fix review findings", "role": "builder", "isolation": { "from": "review" }, "inputs": [{ "id": "review" }] }
  ]
}
```

All three jobs use one slot. Setup runs once. Readers can run together; writers have exclusive access. Ready jobs queue in order. Use dependencies to specify which edits a reader should see. This is a live directory, not a snapshot. A failed or cancelled follow-up can leave partial edits. Normal dependency failure rules apply, but even `onFailure: "run"` cannot launch without a retained tree.

Use the **original owner's ID** to inspect cumulative changes, apply, or release. All consumers, including waiting jobs, must finish or be cancelled first. Reserved owners are protected from history eviction. Avoid waiting for a second new worktree while reserving the last slot; cancel the waiting consumer to free its reservation if necessary.

#### Pool settings

The optional root `isolation` configuration object merges per field across scopes:

| Field | Default | Description |
| --- | --- | --- |
| `setupCommand` | `null` | Shell command run in the worktree before each job, with a 30-minute timeout. |
| `poolDir` | `null` | Pool location; null uses `<git-common-dir>/delegate-worktrees`. |
| `initialPoolSize` | `2` | Minimum total slots to pre-warm and retain; `0` disables pre-warming. |
| `maxPoolSize` | `8` | Maximum total slots shared by sessions. |
| `idleTimeoutMinutes` | `60` | Minimum idle age before a surplus slot can be removed. |
| `resetRemove` | `[]` | Extra paths removed during reset, including ignored paths. |

Pool sizes are integers, with `initialPoolSize >= 0`, `maxPoolSize >= 1`, and the minimum no greater than the maximum. The idle timeout is an integer of at least one minute. Configure `setupCommand` only in trusted configuration: it runs in a shell with `PI_DELEGATE_WORKTREE` set to the slot path.

Sessions share stable numbered slots in the pool. At session start, the extension recovers stale slots, removes eligible idle surplus, and pre-warms up to the shared minimum in the background. Jobs reuse free slots before growing the pool; when full, they remain queued with reason `no free worktree`. Preparing a slot does not consume an active worker slot. Preparation checks out the parent repository's launch commit, removes untracked files and `resetRemove` paths, and runs setup. Ignored files otherwise persist across jobs, so use `resetRemove` for caches or build output that must not leak.

A successful isolated result includes `worktree` and `changes.files`, with each changed path, its status (`added`, `modified`, or `removed`), and changed line ranges. The slot stays locked for inspection and review. Failed, timed-out, and cancelled creators release their slots immediately and do not return a worktree.

If a queued job needs a slot and this session holds completed worktrees, `delegate_wait` can return early. Apply or release a completed job, then wait again.

Use `delegate_apply` to apply the changes to the parent working tree. Supply repository-relative file paths. With the default `release: true`, unselected changes are discarded:

```json
{ "id": "w3", "files": ["src/example.ts"], "release": true }
```

Omit `files` to apply all changes, including binary and untracked files. Applying does not commit or stage changes. On conflict, nothing is applied and the slot stays available for inspection. `release` defaults to `true`; set it to `false` to keep the slot after a successful apply. Calling `delegate_cancel` on a finished isolated job releases its slot without changing its result. Slots are also released when jobs leave the last-50 history or the session ends. Cleanup runs at startup, after release, and at shutdown, not on a timer; surplus slots can remain past the idle timeout until the next cleanup.

### Consult an advisor

An eligible subagent can call `consult_advisor` with `{ "question": "Check this conclusion" }`. The default target is the next higher tier in its resolved model set. To jump to a specific higher tier, use `{ "question": "Check this conclusion", "target": "advisor" }`, where `target` is a tier ID. Subagents at the top tier have no advisor. Explicit global (`PI_DELEGATE_TOOLS`) and per-task (`tools`) allowlists remain authoritative: include `consult_advisor` in each explicit list that applies to enable it where eligible. It is not added to restricted lists automatically.

A consultation makes one blocking, tool-free model call with a five-minute timeout. It does not change the subagent's model or start another delegation. Advisors cannot call tools, consult another advisor, or recursively escalate.

The parent agent also has `consult_advisor`, controlled by `/advisor`. Set `features.advisor` to `false` to disable all consultations, for the parent and for subagents. The `/advisor` command and the tools are then not available, and a saved `/advisor` selection of `off` is no longer accepted.

- `/advisor <set>/<tier>` selects a named model-set tier, including a tier from another provider.
- `/advisor auto` uses the current parent model at its next supported thinking level, or the same level if there is no higher supported level. This is the default.
- `/advisor` with no arguments shows the saved selection and its current resolution.

The parent selection persists in `getAgentDir()/extensions/delegate-advisor.json` (`<agent-dir>/extensions/delegate-advisor.json`). Resolution is dynamic: changes to the active parent model or thinking level affect `auto` without changing the saved selection. Selecting or consulting an advisor never changes the parent session model. Parent selection is separate from subagent tier escalation.

Both parent and subagent consultations send the question and bounded recent text from the active conversation to the target model's provider. This includes tool-result text, but not tool arguments, images, or reasoning. Conversation text is not automatically redacted; choose advisor providers accordingly. A subagent tier or explicit parent selection can send this text to a different provider. Do not enable those routes for conversations you cannot share with that provider.

### Communicate with subagents

- `delegate_steer({ "id": "w2", "message": "Use the existing test fixture." })` queues a note for a running direct subagent. Pi can deliver it before the subagent's next model call, after its current tools finish. `queued` is not a delivery receipt; `handled` means an input handler intercepted the note. Steering does not restart jobs or interrupt tools.
- A direct subagent can call `delegate_report({ "kind": "finding", "message": "The fixture already covers this case." })`. The other kinds are `blocker` and `question`. Routine progress is visible in `/workers`. `delegate_report` is available by default to direct subagents only; explicit tool lists must include it to allow reporting.
- A question has an ID. The parent can answer with `delegate_reply({ "questionId": "…", "message": "Use the existing fixture." })`, ask the user, or cancel the job. A question with `required: true` waits for the reply, releases the subagent's active slot, and keeps its live slot. The subagent must reacquire active capacity before continuing. Pausing, cancellation, or timeout can close the question. An ordinary question does not block; its reply is queued as steering if the subagent is still running.
- The parent receives events at the next safe model boundary or through a pending `delegate_wait`, not both. Questions and terminal events start a continuation when the parent is idle. Idle findings and blockers enter the transcript without starting a turn. A continuation does not have to produce a user-facing progress update.

### Query job status

The main agent can call `delegate_status` with `{}` to list active jobs or with `{ "id": "w3" }` to look up one job. The tool returns a snapshot of direct jobs, not nested jobs. It includes the job ID, role, state, a short label, and progress or the current tool name when available. `cancelling` means a cancellation was requested but the job has not stopped yet.

Lookup by ID also covers the last 50 finished jobs in the current session. Session switches and reloads clear this history. A missing ID does not imply the job is still running.

### Inspect workers

The widget shows one line per active or queued worker: state icon, zero-padded job ID, role icon, combined `[profile · model set]` badge, task description, and live activity. A dim `│` separates the task from the activity. The widget shortens long tasks to reserve space for activity and hides activity on very narrow terminals. Each segment starts in the same column across the visible worker rows. `baseline` means no named model set is in use. The state icon and worker metadata use theme colors; the task description uses the normal text color. `/workers` shows the state name. Job IDs such as `w01` and `w01.02` are accepted by `/cancel-worker` and the delegate tools as `w1` and `w1.2`. The entire line fits in 100 characters or the available terminal width, whichever is smaller. A task may supply a `label` of 1–72 characters for a concise description. Otherwise the widget shortens the task text. The label does not change the prompt or the dependency `name`.

In the TUI, run **`/workers`** to see the same summary and two detail lines for each active or recent worker. Nested workers and replica reviews have their own rows.

- **↑/↓** selects a worker. **Enter** opens its read-only session.
- **↑/↓**, **PgUp/PgDn**, and **Home/End** scroll. **Esc** returns to the list or closes it.

The session shows inherited conversation text, worker prompts, visible replies, tool calls, and tool results. Nested sessions update as messages finish. Images and private reasoning are excluded. Prompts and tool output can contain sensitive data. The inspector keeps text in memory for active workers and the last 50 finished workers. It marks omitted history and truncated entries (512,000 characters per session, 256,000 per entry). Switching sessions or reloading clears the inspection history.

### Cancel, pause, and resume jobs

The main agent can call these top-level tools with a direct job ID, for example `{ "id": "w3" }`:

- `delegate_cancel` permanently cancels a queued or running agent job. It also cancels a job that is pausing, paused, or waiting to resume. Cancelling a parent also cancels its descendants. `/cancel-worker <id>` uses the same cancellation path.
- `delegate_pause` interrupts a running top-level background agent job and returns `pausing`. It does not support nested jobs or queued jobs. The job becomes `paused` only after the interrupted turn settles and its active slot is released.
- `delegate_resume` resumes a paused job and returns `resuming` while it waits for an active slot. It starts a new turn in the same worker process and session, with the same job ID. It does not resume an interrupted tool call or undo its side effects.

Repeated valid requests return the current state without repeating the action. Unsupported, finished, and unknown jobs are distinguished from accepted requests. Use `delegate_status` or the live widget to check the state.

Once a manually paused subagent releases its active slot, new top-level jobs wait until all manually paused subagents resume or end. Other running subagents and their children can continue. Resumes get active capacity before queued top-level launches. A paused subagent also retains its live-process capacity. Its deadline continues to run, including while it waits to resume. Paused jobs do not survive a session switch, reload, worker crash, or exit.

Resuming waits for interrupted nested calls to settle before the subagent starts a new turn.

### Wait for job results

By default, `delegate_wait` waits for all selected jobs. Use `{ "until": "any" }` to return results that are already available, or wait for the first completion. Use `{ "until": "event" }` to also return on a subagent finding, blocker, or question. A selected subagent's question can end any wait early so the parent can answer. Set `ids` to select specific jobs. Without `ids`, the tool selects direct jobs queued or running when the wait starts, plus finished results not yet collected. Jobs submitted later are not included.

With `until: "any"` or `"event"`, the result lists pending jobs in `pendingIds` and lists paused, blocked, or dependency-waiting jobs that it did not wait for in `skippedIds`. This does not change those jobs' state. With `until: "all"`, omit `ids` to wait for the full runnable pipeline. Explicitly selecting a job that is paused, blocked, or still waiting for dependencies is an error. If a selected job becomes blocked by a pause during the wait, the wait returns an error without collecting results.

Finished results are available by ID for the last 50 jobs in the session. The tool returns full results, including failures, cancellations, and timeouts. Cancelling only the wait does not cancel the jobs. Aborting the parent run also cancels its jobs.

## Tests

Run `npm test` and `npm run typecheck` for local checks. Neither starts real agents.

Run **`npm run test:live`** manually from the checkout to test artifact handoff, redundant reviews, and worktree isolation. The replica test runs two reviewers on the same model and checks their verdicts and structured data without arbitration. The builder edits two files in a temporary Git repository. The test checks that the parent stays clean until selective apply, that changes remain unstaged, and that release resets the slot. This uses model credits. It requires an authenticated `pi` on PATH (or `PI_DELEGATE_PI_BIN`). The suite uses the local scheduler and formatter, not a globally installed copy of this extension.

Live tests select the first available model in this order:

1. `PI_DELEGATE_LIVE_ARTIFACTS_MODEL`, `PI_DELEGATE_LIVE_REPLICAS_MODEL`, or `PI_DELEGATE_LIVE_WORKTREE_MODEL` for the specific test.
2. `PI_DELEGATE_LIVE_MODEL` for all live tests.
3. The global delegate configuration's `fast` profile, including its thinking level and any `defaultModelSet` override. There is no parent model for routing.
4. Pi's default model.

Explicit model overrides use `provider/model` IDs and do not inherit the profile's thinking level. For example:

```sh
PI_DELEGATE_LIVE_ARTIFACTS_MODEL=openai-codex/gpt-6-luna \
PI_DELEGATE_LIVE_WORKTREE_MODEL=openai-codex/gpt-5.6-terra npm run test:live
```

One producer returns valid JSON, one gets an impossible schema, and one intentionally times out. A consumer must see one JSON copy, report the validation error, and distinguish the timed-out task from its result. The timeout and failed validation are expected; failed assertions are not.

## Environment settings

- `PI_DELEGATE_PI_BIN` — worker pi binary/path (default: `pi`)
- `PI_DELEGATE_TOOLS` — comma-separated subagent tool allowlist (default: `read,write,edit,bash,codemode,tool_search,delegate_report,delegate_tasks` at depth one; `read,write,edit,bash,codemode,tool_search` at depth two, plus `consult_advisor` where eligible at either depth). Non-isolated depth-one workers that can delegate also get `delegate_apply` and `delegate_cancel` when `features.worktree` is enabled. Workers with explicit `after` entries also get `delegate_read_result` when artifacts are enabled. An explicit value replaces these defaults; include `consult_advisor` to permit eligible subagent consultations.
- `PI_DELEGATE_MAX_ACTIVE_WORKERS` — maximum concurrently running jobs in one parent session (default: `10`)
- `PI_DELEGATE_MAX_LIVE_WORKERS` — maximum live delegated jobs in one parent session, including subagents that yield their active slot (default: `30`; must be at least the active limit, and at least `2` for nesting or redundant reviews)
- `PI_DELEGATE_EXTRA_ARGS` — additional CLI arguments for write roles; read-only roles only accept `--offline` from this setting
- `PI_DELEGATE_WORKTREE` — absolute slot path set for setup and isolated workers, including nested jobs. Do not set it manually.
- `PI_DELEGATE_RESULTS` — internal: private predecessor snapshot for the current worker. Do not set it manually.
- `PI_DELEGATE_COORDINATOR_ENDPOINT`, `PI_DELEGATE_WORKER_TOKEN`, `PI_DELEGATE_WORKER_DEPTH`, `PI_DELEGATE_FEATURES`, `PI_DELEGATE_ADVISOR_TIERS` — internal: inherited by workers to use the parent's coordinator and feature flags; do not set them manually

When a resolved profile controls the model or thinking level, conflicting `--provider`, `--model`, and `--thinking` entries are removed from `PI_DELEGATE_EXTRA_ARGS`. Worker mode and session selection flags are ignored. When the task or launcher controls the tool list, conflicting `--tools` entries are removed so extra arguments cannot widen it.

## Notes

- Subagents run in the same CWD as the main session unless worktree isolation is requested.
- The session coordinator uses a private local socket (a named pipe on Windows). By default depth-one subagents can call `delegate_tasks`. Set `features.nesting` to `false` to disable nesting. The default subagent tool allowlist includes `delegate_tasks` at depth one; an explicit `PI_DELEGATE_TOOLS` or per-task `tools` list must include it to allow delegation. Depth-two subagents cannot delegate. An active subagent counts toward both limits; one waiting for children keeps its live-process slot but releases its active slot until its children finish. Root subagents reserve one live-process slot for children, so the live-process cap cannot prevent all nested work. Cancelling a parent stops its queued and running descendants. Parallel nested `delegate_tasks` calls in the same subagent are rejected; other tool calls must finish before that subagent releases its active slot. Top-level queued tasks appear in the parent's live widget and can be cancelled with `/cancel-worker <id>`. The live widget groups nested tasks immediately below their parent (for example, `w1`, `w1.1`, `w1.2`, `w2`); nested tasks also appear in their subagent's tool result. Cancelling a top-level parent also cancels its descendants. Results include `queue_wait_ms`. Closing the session stops its coordinator and subagents.
- Worker stderr retained for error reports is limited to its last 8,192 characters. Error messages indicate when earlier stderr was truncated.
- RPC stdout records are limited to 16 MiB each. An oversized record stops that worker and returns a protocol error instead of leaving its task waiting for completion.
- A worker cannot start another prompt until an aborted prompt has settled. Task cancellation and deadlines dispose the worker process.
- The parent extension captures at most the first 32,768 characters of investigation assistant text and 16,384 characters of synthesis assistant text. Clipped fallback or synthesis reports are marked. This does not limit the subagent's conversation context or tool results.
- Worker activity and session inspection are read-only. Use `/cancel-worker <id>` to stop one subagent without stopping the others.
- The parent UI queues subagent dialogs. When a worker process shuts down, the parent dismisses its open dialog and skips its queued dialogs. While a proxied dialog is open, the parent emits `herdr:blocked` so the authoritative TUI integration reports that it is waiting for input.
