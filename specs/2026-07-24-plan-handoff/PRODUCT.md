# Product

## Outcome

Make the end of Pi Plan Mode feel like an explicit handoff instead of a silent stop, while keeping the existing revision-bound Plan → Goal safety model.

The user can answer blocking planning questions in the TUI, review the exact saved Plan revision before making any approval decision, choose what happens next, and regain control quickly even when the save crosses Pi's automatic compaction threshold.

## Behavior

### Planning questions

While a durable Plan is active, the existing built-in question and questionnaire UI is available to the agent for decisions that materially affect the plan. Ordinary discussion can remain plain chat. Cancelling a question never authorizes execution.

### Save handoff

`save_plan` still writes the complete plan first and binds all later approval to its exact id, revision, and content hash. In interactive TUI mode it then opens a scrollable Markdown review of that exact saved body before presenting three choices:

1. **Approve and execute as a Goal** — record one-shot approval for that exact revision and queue the normal `execute_plan` turn.
2. **Continue reviewing or revise** — keep the Plan in `awaiting_approval`, open a bounded feedback editor, and queue the entered feedback as the next Plan-review turn; empty/cancelled feedback simply yields to normal chat.
3. **Save only** — keep the Plan in `awaiting_approval` and return control without queuing another turn, for a later natural-language, `/plan-approve`, or UI decision.

The review defaults to **Save only**; dismissal, UI failure, and headless mode fail closed to **Save only**. `/plan-view` reopens the exact current revision read-only. In TUI mode `/plan-approve` and any `execute_plan` fallback approval reuse the same body-visible review surface. Natural-language approval remains supported; if the current revision has not been reviewed in this runtime, execution first shows it for confirmation.

### Plan and Goal ownership

Planning remains optional. A direct Goal does not require a Plan, and a Plan may be saved or cleared without creating a Goal. The canonical execution path for an approved Plan remains `execute_plan`, which archives the exact Plan revision and creates one linked Goal with optional Tasks.

### Durable state and compaction

The Plan Markdown file under `.pi/plans/` is authoritative. Session custom entries carry only a bounded reference: id, status, revision, content hash, and safe relative path. They never duplicate the full topic or Plan body.

When automatic compaction occurs immediately after saving a Plan for approval, `pi-safe-compaction` may use its deterministic checkpoint without waiting for semantic refinement. Recall indexing, shadow observation, redaction, and the production `firstKeptEntryId` remain unchanged. Normal compactions and later Plan-review conversation still use the configured semantic-refine path.

## Non-goals

- No second Plan implementation or second Goal store.
- No execution path that bypasses Goal creation while Plan Mode remains active.
- No relaxation of revision-bound approval or one-shot consumption.
- No full Plan content in session-state or cross-extension control markers; the full body is rendered ephemerally from the authoritative Plan record.
- No global disabling of semantic refinement.
- No automatic approval in headless mode.
