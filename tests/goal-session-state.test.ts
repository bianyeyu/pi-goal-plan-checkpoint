import assert from "node:assert/strict";
import test from "node:test";

import { createGoal } from "../extensions/goal-record.ts";
import { GOAL_SESSION_STATE_VERSION, goalSessionReference, goalSessionState } from "../extensions/goal-session-state.ts";

test("Goal session state is a bounded reference without objective, tasks, or checkpoint", () => {
	const goal = {
		...createGoal({ objective: "PRIVATE_OBJECTIVE", autoContinue: true, sisyphus: false }),
		revision: 42,
		contentHash: "a".repeat(64),
		activePath: ".pi/goals/sessions/session/active_goal_example.md",
		taskList: { tasks: [{ id: "secret", title: "PRIVATE_TASK", status: "pending" as const }], blockCompletion: false, proposedAt: "2026-01-01T00:00:00.000Z" },
		checkpoint: { summary: "PRIVATE_CHECKPOINT", nextAction: "PRIVATE_NEXT", updatedAt: "2026-01-01T00:00:00.000Z" },
	};
	const state = goalSessionState(goal);
	const serialized = JSON.stringify(state);
	assert.equal(state.version, GOAL_SESSION_STATE_VERSION);
	assert.ok(Buffer.byteLength(serialized) <= 512);
	for (const marker of ["PRIVATE_OBJECTIVE", "PRIVATE_TASK", "PRIVATE_CHECKPOINT", "PRIVATE_NEXT"]) {
		assert.equal(serialized.includes(marker), false);
	}
	assert.deepEqual(goalSessionReference(state), state.goal);
});

test("Goal session reference distinguishes explicit null from malformed state", () => {
	assert.equal(goalSessionReference({ version: 4, goal: null }), null);
	assert.equal(goalSessionReference({ version: 3, goal: null }), undefined);
	assert.equal(goalSessionReference({ version: 4, goal: { id: "g", status: "active", revision: 1, contentHash: "bad" } }), undefined);
});
