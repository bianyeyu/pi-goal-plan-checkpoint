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

When the user explicitly requests Plan Mode, a durable implementation plan, or a plan/review/approval step before changing anything, the assistant calls `start_plan`. Plan topics are limited to 1,000 characters, and the final converted goal objective (derived or explicit) is limited to 2,000 characters.

Answer-only requests to investigate, analyze, audit, compare, recommend, judge whether something is worthwhile, or “look into this” remain ordinary read-only conversation unless the user also asks for an implementation plan or approval boundary. If a high-risk task might benefit from planning but the user did not request Plan Mode, the assistant clarifies in normal conversation instead of escalating automatically. `/plan <topic>` remains an explicit Plan Mode entry point.

Plan mode is a prompt-level contract, not a permission sandbox:

- investigate with read/search/diagnostic tools;
- do not modify project files or implement;
- save the resulting plan with `save_plan` (maximum 100,000 characters);
- wait for explicit user approval bound to the saved plan id, revision, and content hash;
- accept a bounded clear English or Chinese approval phrase from interactive/RPC input in the current user turn without a duplicate prompt, or an explicit `/plan-approve`/UI confirmation; extension-originated input never approves;
- consume approval once during the locked conversion; headless execution fails closed without explicit approval;
- after approval, call `execute_plan` to create a goal and task list (maximum 50 initial tasks).

The extension does not disable tools or add a Bash allowlist.

### Checkpoints

During long goal execution, the assistant calls `checkpoint_goal` at meaningful boundaries. The goal file stores only the latest checkpoint:

- current state;
- next action;
- update time.

This is deliberately bounded. Every mutation of an existing active goal—including checkpoints, tasks, pause/resume, tweaks, accounting, completion state, and archival—uses the same per-goal lock and optimistic revision/content-hash CAS so concurrent sessions reject stale writes and preserve unrelated newer fields. Older conversational detail remains recoverable through pi-safe-compaction recall history.

## Non-goals

- No second todo database.
- No hard read-only permission gate.
- No second compaction provider.
- No mandatory plan phase before goal execution.
- No durable Plan state for answer-only research, analysis, audit, comparison, or recommendation.
- No confirmation dialog after explicit natural-language goal creation.
