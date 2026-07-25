# Technical Design

## 1. Bounded Plan session reference

Replace full `PlanRecord` session entries with a versioned reference:

```ts
interface PlanSessionReferenceV2 {
  version: 2;
  plan: null | {
    id: string;
    status: "investigating" | "awaiting_approval";
    revision: number;
    contentHash: string;
    path?: string;
  };
}
```

A single helper appends this shape on actual Plan transitions: start, save/revise, clear, and conversion. The Markdown file remains authoritative and is loaded from disk on session start/tree navigation.

`session_before_compact` and `session_compact` reconcile the in-memory Plan with disk but do not rewrite an unchanged Plan, advance `updatedAt`, or append another copy of its state.

## 2. Planning questions

Reuse `goal_question` and `goal_questionnaire`; do not add a second UI runtime. `syncGoalTools()` exposes them while any Plan is active and their descriptions explicitly cover Plan investigation/review as well as Goal drafting.

## 3. Body-visible review and save decision

After the locked CAS save succeeds, interactive TUI `save_plan` opens one reusable `ctx.ui.custom()` Plan review component. The component renders the exact saved `PlanRecord.plan` as Markdown from memory/disk without appending the body to session state. It has a bounded viewport with Up/Down, j/k, PageUp/PageDown, Home/End scrolling and fixed action controls:

- approve and execute as a Goal;
- continue reviewing/revise;
- save only.

The selected/default and Escape result is save only. Approval sets the existing in-memory one-shot token for the saved id/revision/hash and queues one bounded custom message with `customType: "pi-goal-plan-execute-request"`, protocol version 1, and the exact id/revision/hash. It contains no Plan body and instructs the next agent turn to call `execute_plan` with faithful tasks. The queued message is not treated as user input and cannot manufacture approval by itself.

Continue/revise opens `ctx.ui.editor()` for bounded feedback and, when non-empty, queues that text as an extension-originated user follow-up. Save-only and cancelled/failed UI queue nothing. `/plan-view` uses the same component without mutation actions. `/plan-approve` and `execute_plan` fallback approval use its approve/cancel mode and revalidate the exact revision after the dialog closes. A natural-language approval token may proceed directly only when that same revision was already displayed in this runtime; otherwise `execute_plan` shows the review first. Non-TUI UI modes receive the exact body in their ordinary select/confirm payload; headless behavior remains fail-closed unless an explicit headless command path already authorizes the revision.

`save_plan` remains terminating: no implementation tool may run in the same turn.

## 4. Durable compaction boundary

`pi-safe-compaction` recognizes the latest `pi-goal-plan-state` version-2 custom entry only when:

- it contains `status: "awaiting_approval"`;
- no later user or assistant prose message exists on the active branch;
- no later Plan state transition clears or replaces it.

At that exact boundary it returns the deterministic summary and records semantic-refine details with `used: false` and `skipReason: "durable_plan_handoff"`. It still:

- preserves Pi's prepared `firstKeptEntryId` and token count;
- writes bounded recall shards;
- runs enabled Shadow Mode fail-open;
- clears progress UI in `finally`.

A user/assistant review message after the saved marker disables the shortcut so later compactions use normal semantic refinement.

## 5. Verification

### Goal/Plan extension

- Plan state entries contain no `topic` or `plan` body.
- Compaction hooks do not append duplicate Plan state or rewrite unchanged Plan files.
- Question tools are active during Plan Mode and remain lifecycle-gated elsewhere.
- The exact saved Plan body is visible in the TUI before all three save choices, supports scrolling, and is absent from session/control markers.
- Cancel/UI failure/headless save only; approve queues one execution turn and binds approval to the exact revision.
- `/plan-view`, `/plan-approve`, natural-language approval after resume, and `execute_plan` fallback never present a body-blind TUI approval.
- Existing natural-language, command, direct Goal, and crash-recovery tests remain green.

### Safe compaction

- The immediate durable Plan handoff reports semantic refinement `attempted: false`, never enters the semantic-refine progress stage, and uses the deterministic checkpoint.
- The deterministic summary, recall shards, enabled shadow output, and `firstKeptEntryId` are still produced.
- Actual save ordering is covered: save tool call → v2 state reference → queued custom request/tool result → compaction.
- Adding later user or assistant prose re-enables semantic refinement.
- A later clear/replacement state, multiple markers whose latest state is not awaiting approval, malformed references, non-awaiting status, and legacy/full Plan state entries never trigger the shortcut.
- The full existing test and quality suites pass.

### Deployment

Validate each source repository first. Then copy only the verified `pi-safe-compaction` files into the deployed global extension, compare hashes, reload Pi, and run an interactive Plan-save smoke test. Do not commit or package unrelated dirty files.
