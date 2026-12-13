# Separate the source task from its result

Status: implemented in 0.25.1 as a follow-up to [artifact handoff](delegation-features.md#artifact-handoff).

## Live test results (0.25.0)

Seven read-only jobs tested structured output, dependencies, and artifact handoff.

- A worker waited for both `after` and `inputs`. It received only the input job's result, recovered the correct test title, and saw `[truncated]` within the 200-character limit.
- A mixed `after` and `inputs` cycle was rejected before launch.
- A 1 ms timeout skipped the default dependent. The `onFailure: "run"` dependent ran and reported the timeout, but quoted the source task as the result.
- A later batch used the completed timeout and a successful result as inputs. It returned the correct timeout and test title without `onFailure: "run"`.

All 202 automated tests and the TypeScript check passed.

## Follow-up live tests

- When explicitly asked for separate fields, a consumer quoted the task and timeout correctly. This did not reproduce the original mix-up.
- An impossible integer constraint (`minimum: 2`, `maximum: 1`) triggered repair. The job finished with `status: ok` and `structured_output_error`. A dependent with both `after` and `inputs` ran and received only `{"value":1}`, with no validation warning. Valid JSON is not proof of schema conformance.
- A successful structured result reached the next worker as two identical JSON objects (337 characters including the separator). The 0.25.0 formatter sent both serialized `data` and the synthesis text, which can consume the input budget twice.
- Pausing a worker blocked three new launches. Resuming it released the queue and the original job completed. A separate worker launched a child that read the package version and reported no delegation tool.

## Fix and verification (0.25.1)

`extensions/artifacts.ts` labels the source task, result, and validation failure separately. The dependency failure note stays separate. The formatter sends validated JSON once, retains distinct text, and applies character limits to the content sent. Job success and dependency scheduling are unchanged.

Run `npm test` for deterministic formatting checks and `npm run test:live` for the [manual agent suite](../../README.md#tests).

## Acceptance checks

- Test the rendered prompt with distinct task and result strings, including multiline text. Keep the existing content limits, truncation marker, and usage counts.
- Repeat the timeout test with `Intentional deadline test. Return OK.` as the source task. Ask the consumer to quote the task and result separately. The result must be `Job <id> timed out after 1 ms.`
- Repeat with a successful structured result. Check that the consumer receives one copy of the JSON as result data, not as instructions. Verify that distinct synthesis text is retained.
- Repeat with an impossible constraint. Check that the consumer can distinguish unvalidated text from validated JSON even if the body is truncated.
