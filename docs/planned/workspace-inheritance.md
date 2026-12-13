# Workspace inheritance

## Contract

Keep three choices. Omit `isolation` for the caller's directory. Use `"worktree"` for a new detached checkout at committed HEAD (write roles only). Use `{"from":"build"}` for the live, uncommitted tree of a preceding job (all roles). Gate both explicit choices with `features.worktree`. Inside an isolated worker, children still inherit its directory automatically and cannot select another tree.

## Planning and execution

1. Validate the object strictly. Resolve `from` as a same-call name (including forward references) or earlier direct job ID, using the dependency graph for cycle detection across `after`, `inputs`, and `from`. Reject unknown, shared, or released sources before launch. Resolve a chain to one original owner, not to a pathname supplied by the agent.
2. Reserve the owner for each consumer at submission. Wait for the immediate source and other dependencies before requesting access. Apply normal failure policy. Even with `onFailure: run`, never fall back to the caller's directory when the tree is unavailable. A failed borrower can leave partial edits; an explicit recovery job can use them while the owner retains the tree.
3. Queue ready consumers per owner. Grant consecutive readers together and a writer exclusively, without letting readers pass a waiting writer. Hold no worker slot while waiting. A replica group holds one read grant through both reviews. Use the existing isolated launch path, without checkout, cleanup or setup. Keep the grant through worker disposal and change inspection; release on every exit path, including cancellation before launch.
4. Keep apply and release on the original ID. Reject either while reserved, and prevent a new reservation during apply/reset. Protect reserved owners from history cleanup. Refresh change metadata after writes, even failed ones. The diff is cumulative; no rollback, commit, implicit merge or per-job snapshot. Explicitly order consumers when the version they see matters.

## Verification

Test malformed references, forward chains and mixed cycles. With a one-slot pool, verify the reader sees the original edits, a writer continues them, and only the owner can apply. Exercise simultaneous readers, writer fairness, cancellation, release guards, failed sources and cleanup. Document how to avoid holding one slot while waiting for another when the pool is full. Run typecheck and the offline suite before starting result access.
