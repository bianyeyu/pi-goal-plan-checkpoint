# Technical Design

## Goal record

Add an optional bounded checkpoint:

```ts
interface GoalCheckpoint {
  summary: string;
  nextAction: string;
  updatedAt: string;
}
```

`checkpoint_goal` updates the focused goal atomically. Serialization, active/continuation prompts, and post-compaction goal summaries include it.

## Direct creation

Activate the existing `create_goal` tool and make its executor create/focus a goal immediately. Add optional recursive `tasks` and `verificationContract` parameters. Preserve `/goals` and `/sisyphus` as explicit legacy drafting commands.

## Plan record

Store one active project plan under `.pi/plans/`:

```ts
interface PlanRecord {
  version: 1;
  id: string;
  topic: string;
  status: "investigating" | "awaiting_approval";
  plan?: string;
  createdAt: string;
  updatedAt: string;
  activePath?: string;
  archivedPath?: string;
}
```

Add safe atomic Markdown storage parallel to goal storage. Restore the latest safe active plan on session start/tree navigation.

## Plan tools

- `start_plan(topic)` creates/replaces the active plan and returns the investigation contract.
- `save_plan(plan)` persists the finished plan and enters `awaiting_approval`.
- `execute_plan(objective?, tasks?)` requires an awaiting plan, archives it, and creates/focuses a goal immediately.
- `/plan`, `/plan-status`, and `/plan-clear` provide user controls.

Plan state is injected from `before_agent_start`; tools remain available. No tool-call permission interceptor is added.

## Compaction boundary

Do not return a `compaction` object from this extension. Existing `session_before_compact` persists state. Existing `session_compact`/`before_agent_start` resync is extended to include current checkpoint and plan state. `pi-safe-compaction` remains untouched.

## Verification

- Unit tests for checkpoint normalization, cloning, file roundtrip, prompt injection, and compaction summary.
- Unit tests for plan file lifecycle and prompt text.
- Integration tests for direct `create_goal`, plan-to-goal conversion, tool visibility, and no confirmation UI.
- `npm test`
- `npm run check`
- Local Pi smoke test after switching the configured package path.
