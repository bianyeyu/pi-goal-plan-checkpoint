import assert from "node:assert/strict";
import test from "node:test";

import { buildCompactionSummary, buildGoalCompactSummary } from "../extensions/goal-compaction.ts";
import { type GoalRecord } from "../extensions/goal-record.ts";

function goal(overrides: Partial<GoalRecord> = {}): GoalRecord {
	return {
		id: "g-test",
		objective: "=== Goal ===\nObjective: Build tests",
		status: "active",
		autoContinue: true,
		usage: { activeSeconds: 120, tokensUsed: 5000 },
		sisyphus: false,
		createdAt: "2024-01-01T00:00:00.000Z",
		updatedAt: "2024-01-01T00:00:00.000Z",
		...overrides,
	};
}

test("buildGoalCompactSummary includes current status, objective, and usage without an event ledger", () => {
	const summary = buildGoalCompactSummary(goal({ id: "g1" }));
	assert.match(summary, /g1/);
	assert.match(summary, /running/);
	assert.match(summary, /Build tests/);
	assert.match(summary, /5K \(5,000\) tokens/);
	assert.doesNotMatch(summary, /Recent events|TERMINAL GOALS/);
});

test("buildGoalCompactSummary includes the latest durable checkpoint", () => {
	const summary = buildGoalCompactSummary(goal({
		checkpoint: {
			summary: "Repository survey complete",
			nextAction: "Implement direct goal creation",
			updatedAt: "2026-07-20T12:00:00.000Z",
		},
	}));
	assert.match(summary, /Checkpoint: Repository survey complete/);
	assert.match(summary, /Next action: Implement direct goal creation/);
	assert.match(summary, /2026-07-20T12:00:00.000Z/);
});

test("buildGoalCompactSummary includes only the bounded latest auditor rejection", () => {
	const summary = buildGoalCompactSummary(goal({
		lastAuditRejection: { report: "Tests are missing. Coverage is 0%.", at: "2024-01-01T00:00:01.000Z" },
	}));
	assert.match(summary, /Auditor rejection/);
	assert.match(summary, /Tests are missing/);
});

test("buildCompactionSummary produces a current session snapshot", () => {
	const g1 = goal({ id: "g1", objective: "Goal A", status: "active" });
	const g2 = goal({ id: "g2", objective: "Goal B", status: "paused", pauseReason: "blocked" });
	const goalsById = new Map<string, GoalRecord>([["g1", g1], ["g2", g2]]);
	const summary = buildCompactionSummary({ goalsById, focusedGoalId: "g1" });
	assert.match(summary, /FOCUSED GOAL/);
	assert.match(summary, /Goal A/);
	assert.match(summary, /OTHER OPEN GOALS/);
	assert.match(summary, /Goal B/);
	assert.doesNotMatch(summary, /TERMINAL GOALS/);
	assert.match(summary, /Continue from the focused Goal/);
});

test("post-compaction fragment omits focused Goal data already present in the active prompt", () => {
	const focused = goal({
		id: "g1",
		objective: "UNIQUE_FOCUSED_OBJECTIVE",
		checkpoint: {
			summary: "UNIQUE_FOCUSED_CHECKPOINT",
			nextAction: "UNIQUE_FOCUSED_NEXT",
			updatedAt: "2026-07-20T12:00:00.000Z",
		},
	});
	const other = goal({ id: "g2", objective: "Other goal", status: "paused" });
	const summary = buildCompactionSummary({
		goalsById: new Map([[focused.id, focused], [other.id, other]]),
		focusedGoalId: focused.id,
		includeFocusedGoal: false,
	});
	assert.doesNotMatch(summary, /UNIQUE_FOCUSED_OBJECTIVE|UNIQUE_FOCUSED_CHECKPOINT|UNIQUE_FOCUSED_NEXT|FOCUSED GOAL/);
	assert.match(summary, /Other goal/);
	assert.match(summary, /Continue from the focused Goal above/);
});

test("buildCompactionSummary handles no goals", () => {
	const summary = buildCompactionSummary({ goalsById: new Map(), focusedGoalId: null });
	assert.match(summary, /NO GOALS/);
});

test("buildCompactionSummary caps open goals", () => {
	const goalsById = new Map<string, GoalRecord>();
	for (let i = 0; i < 25; i++) {
		const item = goal({ id: `g${i}`, objective: `Goal ${i}`, status: "active" });
		goalsById.set(item.id, item);
	}
	const summary = buildCompactionSummary({ goalsById, focusedGoalId: "g0", capOpenGoals: 5 });
	assert.match(summary, /and 19 more/);
});

test("buildCompactionSummary handles focused goal with pause reason", () => {
	const summary = buildGoalCompactSummary(goal({
		id: "g1", status: "paused", pauseReason: "missing dependency", pauseSuggestedAction: "install libfoo",
	}));
	assert.match(summary, /Pause reason: missing dependency/);
	assert.match(summary, /Suggested action: install libfoo/);
});
