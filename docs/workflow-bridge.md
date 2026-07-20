# Optional Workflow Bridge (protocol v1)

`pi-goal-x` exposes an optional integration surface on Pi's shared `pi.events` bus. It does not import, detect, or call any workflow implementation directly. Clients should import the constants and TypeScript payload types from `extensions/goal-workflow-protocol.ts` and must set `version: 1` on every payload.

## Channels

| Channel constant | Direction | Purpose |
| --- | --- | --- |
| `GOAL_WORKFLOW_SNAPSHOT_REQUEST` / `..._RESPONSE` | client → goal / goal → client | Read the focused canonical goal snapshot. |
| `GOAL_WORKFLOW_CHECKPOINT_REQUEST` / `..._RESPONSE` | client → goal / goal → client | CAS-update the focused active goal checkpoint. |
| `GOAL_WORKFLOW_LIFECYCLE_PAUSED` | goal → clients | A user or agent successfully paused a goal. |
| `GOAL_WORKFLOW_LIFECYCLE_ABORTED` | goal → clients | A user or agent successfully aborted or cleared a goal. `action` distinguishes `aborted` and `cleared`. |
| `GOAL_WORKFLOW_LIFECYCLE_RESUMED` | goal → clients | A user successfully resumed a paused goal. |
| `GOAL_WORKFLOW_HOST_READY` | goal → clients | Announces that session state is loaded and gate registration may be replayed, making startup ordering irrelevant. |
| `GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION` | client → goal | Register or unregister a session-local external completion gate by `gateId`. |
| `GOAL_WORKFLOW_COMPLETION_GATE_REQUEST` / `..._RESPONSE` | goal → client / client → goal | Request an additional completion verdict. |

Request/response pairs carry a caller-generated `requestId`. Responses are emitted asynchronously. Consumers should ignore responses and gate requests whose `requestId` or `gateId` they do not own.

## Snapshot

A successful snapshot response may omit `snapshot` when the session has no focused Goal; this is a normal empty state, not a protocol failure.

A present snapshot contains only:

- `goalId`, `status`, `revision`, and `contentHash`;
- the current bounded `checkpoint`, when present;
- `verificationContract`, when present; and
- the source-plan tuple and its validation result, when any source-plan field is present.

It intentionally excludes the objective, task list, usage, general goal paths, and all Plan approval state. In particular, the private revision-bound approval token used by `execute_plan` is never exposed or reconstructed.

For Plan-derived goals, `sourcePlan.validation` is `valid` only when all four source fields are present and the archive at `sourcePlanPath` is a safe archived-plan path whose parsed `id`, `revision`, and `contentHash` exactly match **and** whose status is `awaiting_approval` with nonempty Plan content. The `.pi`, `.pi/plans`, `.pi/plans/archived`, and leaf path components must all be real directories/files rather than symlinks. Partial tuples, missing/unsafe archives, tuple mismatches, and investigating/empty archives are returned as `invalid`; `archive_not_approved` distinguishes the latter case. Clients must not treat absence of validation evidence as approval.

## Checkpoint CAS

A checkpoint request supplies `goalId`, `expectedRevision`, `expectedContentHash`, `summary`, and `nextAction`. The goal must be focused and active. Summary and next action must be nonempty and no longer than 2,000 and 1,000 characters respectively. The expected fingerprint must exactly match the canonical focused record.

The bridge then uses the same per-goal lock and `mutateActiveGoalFileCas` path as native goal tools. Once the CAS commits, the response reports success with that new snapshot even if the best-effort `pi-goal-state`, tool, or UI refresh notification fails. It never performs an unlocked or last-writer-wins update.

## Completion gates

Registration is session-local and idempotent by `gateId`. A client must register on its own `session_start` and re-register whenever `GOAL_WORKFLOW_HOST_READY` is emitted; this handshake makes extension handler order irrelevant:

```ts
pi.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, {
  version: 1,
  gateId: "my-workflow",
  action: "register",
});
```

Immediately before the final completion CAS—after independent auditing (when enabled) and final usage accounting—`complete_goal` concurrently requests every registered gate. Every auditor-disabled, confirmed-bypass, Escape-bypass, and auditor-approved path uses this same finalization helper. Each request contains the exact accounted snapshot, the caller-provided `verificationSummary`, and the optional `completionSummary`. Verification summaries are bounded to 20,000 raw characters and completion summaries to 5,000 raw characters (`MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH` and `MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH`); these limits apply at the tool schema, runtime, protocol parser, and request emitter. Each gate must answer on the response channel with the same `requestId` and `gateId` and `approved: true` within five seconds. A rejection, malformed/missing response, reason longer than 1,000 characters, timeout, tool abort, or session shutdown fails closed. Completion/approval messages and success ledger records are emitted only after the gate and final CAS succeed. After approval the bridge reconciles from disk and requires the exact same goal revision and `contentHash` before the completion CAS, so approval cannot be reused after any intervening mutation. With no registered gates, completion behavior is unchanged.

External approval is additive only. It cannot bypass pending task checks, verification-summary/contract checks, goal CAS consistency, auditor policy, or the independent auditor. Pending gate requests are abortable and are cancelled during session shutdown; workflow context and registered gate IDs are also cleared at shutdown. Unregister a gate when its client stops; otherwise its missing response intentionally continues to fail completion closed.

## Threat and safety boundaries

- The Pi event bus is an in-process coordination mechanism, not an authenticated security boundary. Any loaded extension can observe or forge public events. Only load trusted extensions.
- Exact goal and source-plan hashes bind evidence to revisions; they do not prove that an external workflow executed correctly.
- Source-plan validation proves only that the goal records the exact archived Plan revision consumed by `execute_plan`. It does not disclose or replace user approval.
- Gate IDs are routing labels, not identities. Duplicate registrations collapse to one gate ID; a response must match both request and gate IDs.
- Registered gates fail closed, but a malicious extension can unregister a gate or forge its response because the shared bus has no authentication.
- Payload validators reject malformed and over-bounded requests. Invalid requests are ignored when no safe response correlation ID can be established.
