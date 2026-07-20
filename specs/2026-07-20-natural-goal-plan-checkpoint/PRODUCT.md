# Product

## Outcome

Extend pi-goal-x with a low-friction natural-language workflow:

- Explicit natural-language requests create goals immediately, without a confirmation dialog.
- Plan mode performs read-only investigation by instruction, writes a durable local Markdown plan, and waits for user approval before execution.
- Approved plans convert into a goal with structured tasks.
- Active goals keep a bounded durable checkpoint in their existing Markdown file.
- pi-safe-compaction remains the sole compaction-summary provider; goal and plan state are restored from local artifacts after compaction.

## Behavior

### Direct goals

When the user explicitly asks the assistant to create/start/set a goal, the assistant calls `create_goal`. The tool creates and focuses the goal immediately. It may include an initial task tree. No confirmation dialog is shown.

Ambiguous requests are clarified in normal conversation. Existing `/goals` and `/sisyphus` discussion commands remain available for users who explicitly choose the legacy drafting flow.

### Plan mode

When the user asks to investigate and plan before changing anything, the assistant calls `start_plan`.

Plan mode is a prompt-level contract, not a permission sandbox:

- investigate with read/search/diagnostic tools;
- do not modify project files or implement;
- save the resulting plan with `save_plan`;
- wait for explicit user approval;
- after approval, call `execute_plan` to create a goal and task list.

The extension does not disable tools or add a Bash allowlist.

### Checkpoints

During long goal execution, the assistant calls `checkpoint_goal` at meaningful boundaries. The goal file stores only the latest checkpoint:

- current state;
- next action;
- update time.

This is deliberately bounded. Older conversational detail remains recoverable through pi-safe-compaction recall history.

## Non-goals

- No second todo database.
- No hard read-only permission gate.
- No second compaction provider.
- No mandatory plan phase before goal execution.
- No confirmation dialog after explicit natural-language goal creation.
