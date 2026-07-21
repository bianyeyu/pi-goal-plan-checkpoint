import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { appendGoalEvent, goalLedgerPath, readGoalLedger } from "../extensions/goal-ledger.ts";
import { createGoal } from "../extensions/goal-record.ts";
import {
	archiveGoalFile,
	goalSessionId,
	goalsDirectoryForContext,
	migrateActiveGoalIntoSession,
	readActiveGoalPool,
	writeActiveGoalFile,
	type GoalFileContext,
} from "../extensions/storage/goal-files.ts";

function sessionContext(cwd: string, sessionId: string): GoalFileContext {
	return { cwd, sessionManager: { getSessionId: () => sessionId } };
}

test("same-cwd sessions have independent active goals, locks, archives, and ledgers", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-session-scope-"));
	const first = sessionContext(cwd, "session-a");
	const second = sessionContext(cwd, "session-b");
	try {
		let firstGoal = writeActiveGoalFile(first, createGoal({ objective: "First session only", autoContinue: true, sisyphus: false }));
		const secondGoal = writeActiveGoalFile(second, createGoal({ objective: "Second session only", autoContinue: true, sisyphus: false }));

		assert.match(firstGoal.activePath ?? "", /^\.pi\/goals\/sessions\/session-a\/active_goal_/);
		assert.match(secondGoal.activePath ?? "", /^\.pi\/goals\/sessions\/session-b\/active_goal_/);
		assert.deepEqual([...readActiveGoalPool(first).keys()], [firstGoal.id]);
		assert.deepEqual([...readActiveGoalPool(second).keys()], [secondGoal.id]);

		firstGoal = writeActiveGoalFile(first, {
			...firstGoal,
			checkpoint: { summary: "First advanced", nextAction: "First continues", updatedAt: new Date().toISOString() },
		});
		assert.equal(readActiveGoalPool(first).get(firstGoal.id)?.checkpoint?.summary, "First advanced");
		assert.equal(readActiveGoalPool(second).get(secondGoal.id)?.checkpoint, undefined);

		appendGoalEvent(first, { type: "goal_created", goalId: firstGoal.id, objective: firstGoal.objective, sisyphus: false, autoContinue: true, at: new Date().toISOString() });
		appendGoalEvent(second, { type: "goal_created", goalId: secondGoal.id, objective: secondGoal.objective, sisyphus: false, autoContinue: true, at: new Date().toISOString() });
		assert.notEqual(goalLedgerPath(first), goalLedgerPath(second));
		assert.deepEqual(readGoalLedger(first).events.map((event) => "goalId" in event ? event.goalId : null), [firstGoal.id]);
		assert.deepEqual(readGoalLedger(second).events.map((event) => "goalId" in event ? event.goalId : null), [secondGoal.id]);

		const archived = archiveGoalFile(first, { ...firstGoal, status: "complete" });
		assert.match(archived.archivedPath ?? "", /^\.pi\/goals\/sessions\/session-a\/archived\/goal_/);
		assert.equal(readActiveGoalPool(first).size, 0);
		assert.equal(readActiveGoalPool(second).size, 1);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("blank sessions ignore project goals while transcript-owned legacy goals migrate independently", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-session-migration-"));
	const legacyContext = { cwd };
	const first = sessionContext(cwd, "historical-a");
	const second = sessionContext(cwd, "historical-b");
	const blank = sessionContext(cwd, "brand-new");
	try {
		const legacy = writeActiveGoalFile(legacyContext, createGoal({ objective: "Legacy shared goal", autoContinue: true, sisyphus: false }));
		const legacyAbsolute = path.join(cwd, legacy.activePath!);

		assert.equal(readActiveGoalPool(blank).size, 0, "a new session must not auto-adopt a project-level goal");
		assert.equal(migrateActiveGoalIntoSession(blank, "unreferenced-goal"), null);

		const firstCopy = migrateActiveGoalIntoSession(first, legacy.id, legacy);
		const secondCopy = migrateActiveGoalIntoSession(second, legacy.id, legacy);
		assert.ok(firstCopy && secondCopy);
		assert.notEqual(firstCopy.activePath, secondCopy.activePath);
		assert.equal(firstCopy.objective, legacy.objective);
		assert.equal(secondCopy.objective, legacy.objective);
		assert.equal(existsSync(legacyAbsolute), true, "legacy source remains available for other historical sessions");

		const updatedFirst = writeActiveGoalFile(first, {
			...firstCopy,
			checkpoint: { summary: "Only A changed", nextAction: "A next", updatedAt: new Date().toISOString() },
		});
		assert.equal(readActiveGoalPool(first).get(updatedFirst.id)?.checkpoint?.summary, "Only A changed");
		assert.equal(readActiveGoalPool(second).get(secondCopy.id)?.checkpoint, undefined);
		assert.equal(readActiveGoalPool(blank).size, 0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("session storage uses a bounded safe namespace", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-session-id-"));
	try {
		const ctx = sessionContext(cwd, "session/with spaces:and?unsafe");
		assert.equal(goalSessionId(ctx), "session_with_spaces_and_unsafe");
		assert.equal(goalsDirectoryForContext(ctx), ".pi/goals/sessions/session_with_spaces_and_unsafe");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("session storage rejects symlinked namespace ancestors", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-session-symlink-"));
	const outside = mkdtempSync(path.join(tmpdir(), "pi-goal-session-outside-"));
	try {
		mkdirSync(path.join(cwd, ".pi", "goals"), { recursive: true });
		symlinkSync(outside, path.join(cwd, ".pi", "goals", "sessions"));
		const ctx = sessionContext(cwd, "isolated");
		assert.throws(
			() => writeActiveGoalFile(ctx, createGoal({ objective: "Must stay inside", autoContinue: true, sisyphus: false })),
			/symlink/,
		);
		assert.throws(
			() => appendGoalEvent(ctx, {
				type: "goal_created",
				goalId: "must-stay-inside",
				objective: "Must stay inside",
				sisyphus: false,
				autoContinue: true,
				at: new Date().toISOString(),
			}),
			/symlink/,
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});
