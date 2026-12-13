# Live test model picker

Status: Feature idea. Not implemented.

Use one model set and profile for the entire manual live suite. Let the user check the resolved model and thinking level before spending credits, without changing production settings.

## Selection

`npm run test:live` reads `PI_DELEGATE_LIVE_MODEL_SET` and `PI_DELEGATE_LIVE_PROFILE` before starting the Node test runner.

| Model set | Profile | Behavior |
| --- | --- | --- |
| Not set | Not set | Open the terminal picker with the first configured model set and `fast` selected. |
| Set | Not set | Skip the picker. Use the specified model set and `fast`. |
| Not set | Set | Skip the picker. Use the first configured model set and the specified profile. |
| Set | Set | Skip the picker. Use both supplied values. |

“First” means the first model set in the merged configuration, not `defaultModelSet`. Resolve the model and thinking level through the same profile and tier rules as normal delegation. Reject unknown names before launching any workers.

## Terminal picker

```text
Live tests

  Model set   ‹ gpt ›
  Profile     ‹ fast ›
  Model         openai-codex/gpt-6-luna
  Thinking      low

  Enter: Run suite    Esc: Cancel
```

Update the model and thinking level when either selection changes. Confirm once for the whole suite, not once per test file. Cancellation must start no workers. Print the resolved selection in the test output for both interactive and scripted runs.

## Scripted examples

```sh
PI_DELEGATE_LIVE_PROFILE=balanced npm run test:live
PI_DELEGATE_LIVE_MODEL_SET=gpt PI_DELEGATE_LIVE_PROFILE=deep npm run test:live
```

## Open decisions

- If no model sets exist, offer the baseline profiles or require a configured set?
- If neither variable is set and there is no interactive terminal, use the picker defaults or require an explicit choice to avoid unexpected charges?
- Should `PI_DELEGATE_LIVE_MODEL` remain a direct override? Decide how to handle existing per-test overrides so a test cannot silently use a different model from the one shown.
