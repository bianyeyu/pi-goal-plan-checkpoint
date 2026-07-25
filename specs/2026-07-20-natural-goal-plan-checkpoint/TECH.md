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

All existing-active-goal writes use a storage-level wrapper that enters the per-goal mutation lock and checks revision/content-hash CAS; checkpoint, task, pause/resume, tweak, accounting, completion-state, and archive/delete paths cannot bypass it. New goal creation writes directly because its id/path is fresh, while archival uses a dedicated locked CAS protocol to avoid nested-lock deadlocks. `checkpoint_goal` applies its update only to the matching disk revision so unrelated newer fields survive or the stale mutation rejects. Serialization, active/continuation prompts, and post-compaction goal summaries include it.

## Direct creation

Activate the existing `create_goal` tool and make its executor create/focus a goal immediately. Add optional recursive `tasks` and `verificationContract` parameters. Preserve `/goals` and `/sisyphus` as explicit legacy drafting commands.

## Plan record

Store one active project plan under `.pi/plans/`:

```ts
interface PlanRecord {
  version: 2;
  id: string;
  topic: string;
  status: "investigating" | "awaiting_approval";
  plan?: string;
  revision: number;
  contentHash: string;
  createdAt: string;
  updatedAt: string;
  activePath?: string;
  archivedPath?: string;
}
```

Add safe atomic Markdown storage parallel to goal storage. Restore the latest safe active plan on session start/tree navigation.

## Plan tools

- `start_plan(topic)` accepts at most 1,000 characters, creates/replaces the active plan, and returns the investigation contract. Its `description`, `promptSnippet`, and `promptGuidelines` require explicit durable planning/approval intent and explicitly exclude answer-only investigation, analysis, audit, comparison, recommendation, and “look into this” requests. This is a prompt-routing contract rather than a brittle natural-language regex gate; `/plan <topic>` remains an explicit command path.
- `save_plan(plan)` rejects content over 100,000 characters, CAS-persists the finished plan, and enters `awaiting_approval`; its result is a bounded id/path/revision/hash acknowledgement.
- `execute_plan(objective?, tasks?)` validates all parameters before prompting, limits explicit or derived objectives to 2,000 characters, requires one-shot approval for the exact id/revision/hash, CAS-archives that revision, and creates/focuses a goal immediately. Any failed attempt clears approval. Recovery and deduplication match id+revision+hash, with id-only fallback only for links where both fingerprint fields are absent.
- Bounded clear English and Chinese natural-language approval is captured only from Pi's `input` event with `interactive`/`rpc` origin in the current turn; extension input never approves. `/plan-approve` and an interactive UI prompt are explicit alternatives; headless paths fail closed.
- `/plan`, `/plan-status`, `/plan-approve`, and `/plan-clear` provide user controls.

Legacy v1 plan files remain readable and receive a derived revision 1/content hash in memory.

Plan state is injected from `before_agent_start`; tools remain available. No tool-call permission interceptor is added.

## Compaction boundary

Do not return a `compaction` object from this extension. Existing `session_before_compact` persists state. Existing `session_compact`/`before_agent_start` resync is extended to include current checkpoint and plan state. `pi-safe-compaction` remains untouched.

## Verification

- Tool-metadata regression coverage proves `start_plan` requires explicit durable planning/approval intent, carries answer-only negative cases, and no longer exposes the old broad investigate/analyze trigger.
- Unit tests for checkpoint normalization, cloning, file roundtrip, prompt injection, and compaction summary.
- Unit tests for plan file lifecycle and prompt text.
- Integration tests for direct `create_goal`, plan-to-goal conversion, tool visibility, and no confirmation UI.
- `npm test`
- `npm run check`
- Local Pi smoke test after switching the configured package path.
