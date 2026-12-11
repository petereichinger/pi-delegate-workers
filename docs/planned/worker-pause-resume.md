# Worker pause and resume plan

This is the original design. See [the README](../../README.md#cancel-pause-and-resume-jobs) for current behavior; top-level delegation no longer has a blocking mode.

Pause aborts the current turn and keeps the worker process and its in-memory Pi session. Resume starts a new turn in the same session and keeps the job ID. It does not resume an interrupted tool call or undo side effects. A pause request starts interruption immediately, but the job becomes `paused` only after Pi confirms that the turn has settled and the coordinator releases its active slot.

## Scope and controls

Support running, top-level background agent jobs first. The main agent already receives their IDs and can control them without waiting for a blocking `delegate_tasks` call. Exclude shell commands, nested jobs, and queued jobs. A queued job has no context to preserve; holding it before launch is a separate feature.

- `delegate_pause({ id })` accepts one direct job in the current session and returns `pausing`. `delegate_status` and the live widget show `paused` once the job is idle and has released its active slot.
- `delegate_resume({ id })` accepts a paused job and returns `resuming` while it waits for an active slot. Send no new prompt before the coordinator grants the slot.
- Repeated requests return the current state without sending duplicate RPC commands or acquiring extra slots. Distinguish unsupported, finished, and unknown jobs from accepted requests.
- Add `delegate_cancel({ id })` using the same cancellation path as `/cancel-worker`. Cancellation is permanent and works while a job is pausing, paused, or waiting to resume. Cancelling a parent retains the existing descendant cancellation behavior.
- While a worker is pausing or paused and needs user action to resume, `delegate_wait` with no IDs skips and reports those workers and queued launches. Explicit waits for either return an error. If a selected job becomes blocked during a wait, return control without cancelling jobs or marking unreturned results as collected.
- Reject blocking delegation while any job is pausing or paused. Reject pause while a blocking batch is in flight, to avoid deadlock.

## RPC interruption

In `extensions/rpc-worker.ts`, add an awaitable interruption operation separate from terminal cancellation. Today abort rejects the prompt immediately, and `runTask()` then disposes of the process. Resumable interruption must keep the process alive and observe settlement.

1. Block new prompts as soon as pause is accepted. Track the current prompt's RPC ID and acceptance state. If abort acknowledges during preflight and Pi later accepts the prompt as `started`, interrupt the started run too. A rejected or `handled` prompt may never emit a settle event; handle those outcomes explicitly.
2. Clear queued steering and follow-up inputs before abort so Pi cannot continue automatically. Cancel dialogs for the interrupted attempt and prevent stale dialog responses from reaching the next turn.
3. For a started run, wait for the correlated `abort` response and `agent_settled`. `agent_end` is too early because Pi can still retry or continue. Keep collecting bounded output and usage through settlement.
4. Bound the stop handshake. If the worker exits, the handshake fails, or the timeout expires, end the job with a clear error and tear it down. Never report `paused` or send a continuation prompt when the worker state is uncertain.

See the [Pi RPC command reference](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md) for `prompt`, `clear_queue`, and `abort`.

## Job state and continuation

In `extensions/index.ts`, separate the job lifetime from each prompt attempt. Retain the process, in-memory session, job ID, model, tools, and single final result. Use a fresh interruption signal for each resumed attempt. Keep the execution phase separate from the pause state so racing RPC events cannot overwrite `pausing` or `paused`.

| Pause point | Resume behavior |
| --- | --- |
| During investigation | Send a new prompt to continue the original task using completed tool results and a bounded excerpt of useful partial output. |
| Between investigation and synthesis | Keep the finished investigation and start synthesis without rerunning it. |
| During synthesis | Keep the finished investigation and request a fresh synthesis. Do not concatenate an interrupted draft with the final answer. |

Pi may omit aborted assistant messages from the next model request. Preserve useful partial text explicitly and label it incomplete. Tell the worker to inspect current files or tool state before repeating an interrupted action. Do not automatically replay tools: a command may already have written files or changed an external system.

Keep usage cumulative across attempts and report it once. Preserve `timeoutMs`: the clock starts at launch and keeps running during pause and queued resume. Expiry is terminal. A job that has already finished keeps its result.

## Scheduler and cleanup

Use the active/live capacity split in `extensions/coordinator.ts`. Release the active slot only after settlement, but retain the live-process slot and lease to keep the session in memory. Once a manually paused worker yields, launch no new jobs until all manually paused workers resume and get active slots, or end. Background submissions may queue, and existing running jobs continue. Grant resumes active capacity before queued launches. Paused jobs can also fill the live-process limit.

Cancellation, timeout, and session shutdown interrupt both the pause handshake and queued resume. Paused jobs do not survive a session switch, reload, worker crash, or exit. Keep nesting out of v1: nested delegation automatically reacquires the parent's active slot after its children finish. Future support must coordinate that reacquisition with manual pause.

## Implementation and verification

1. **Verify the RPC contract.** On supported Pi versions, abort and start a new prompt in the same `--no-session` process. Check which completed tool results and aborted output the next prompt can see.
2. **Implement the lifecycle.** Separate job, attempt, and lease lifetimes. Add the phase checkpoints, settlement handshake, and coordinator transitions before exposing the controls.
3. **Expose the controls.** Add the tools, status and widget states, wait behavior, and README documentation.
4. **Test the failure paths.** Cover prompt preflight races, late settlement, partial output, both resumed phases, stale dialogs, duplicate requests, and stop failure with the fake RPC worker. Cover active-slot release, live-cap retention, queued resume, wait behavior, cancellation, deadline expiry, shutdown, and one final result without double-counted usage. Run `npm test` and `npm run typecheck`.

**Acceptance test:** Pause a worker mid-investigation and queue a second job. Verify the second job does not start while the worker remains paused, and starts only after the worker resumes and gets an active slot or is cancelled. When resuming, finish the original ID using evidence collected before the pause.
