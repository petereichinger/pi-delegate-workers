# Read predecessor results on demand

## Scope

`after` orders jobs and, when `features.artifacts` is on, authorizes reads of exactly those direct results. `inputs` remains bounded inline injection. Neither `inputs` nor `isolation.from` alone grants a read. Use both `after` and `inputs` for a preview plus access to the rest. No transitive lookup, session-wide search, transcript, private reasoning, or path-based access.

## Data flow

1. Keep resolved `after` IDs separate from the union of scheduling dependencies. Deduplicate IDs and use the existing dependency promises so history eviction cannot invalidate an accepted request. Preserve skip/run semantics and include failed results when explicitly running after failure.
2. Add a short, quoted manifest to the investigation prompt: ID, task label and terminal status. Tell the worker to treat results as data. Do not inject bodies unless requested via `inputs`. Reuse artifact formatting for validated JSON, distinct text and validation errors. The full stored synthesis is the upper bound; upstream capture limits still apply.
3. For each eligible worker, including nested workers and replicas, prepare a private temporary snapshot keyed by authorized IDs only. Use restrictive permissions like fork history. Pass only the snapshot location through the launch environment, never result bodies in arguments. Do not forward the caller's snapshot to children. Clean up after process close and on spawn errors. This is a tool boundary, not a filesystem sandbox.
4. Load a dedicated `delegate_read_result({id})` extension explicitly. Keep automatic extension loading and MCP disabled for read-only roles. Register no other tools there. Respect role, feature, global and per-task allowlists; do not offer the tool or write a snapshot when unavailable. Reject unknown IDs uniformly. Return status and result as data, not a new conversation instruction.

## Verification

Test multiple sources, duplicates, failed and invalid results, inline plus lazy access, and denial for unrelated jobs. Check that long bodies are absent from prompts, that task tool restrictions and disabled artifacts remove access, and that read-only CLI arguments do not enable other extensions. Verify temporary file cleanup and exercise actual Pi tool registration without a model call where possible. Update README and agent guidance, run typecheck and offline tests, then release with `npm version minor` and push main and the new tag together.
