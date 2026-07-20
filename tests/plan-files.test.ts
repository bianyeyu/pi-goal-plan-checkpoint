import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createPlan, normalizePlanRecord } from "../extensions/plan-record.ts";
import {
	archivePlanFile,
	parsePlanFile,
	readLatestActivePlan,
	serializePlanFile,
	withPlanLock,
	writeActivePlanFile,
} from "../extensions/storage/plan-files.ts";

function fixture(): { cwd: string } {
	return { cwd: mkdtempSync(path.join(tmpdir(), "pi-goal-plan-")) };
}

test("legacy v1 plan records derive a revision/content hash", () => {
	const legacy = normalizePlanRecord({
		version: 1,
		id: "legacy-plan",
		topic: "Legacy topic",
		status: "awaiting_approval",
		plan: "Legacy body",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	});
	assert.equal(legacy?.version, 2);
	assert.equal(legacy?.revision, 1);
	assert.match(legacy?.contentHash ?? "", /^[a-f0-9]{64}$/);
});

test("plan files persist investigation and approval state in Markdown", () => {
	const ctx = fixture();
	try {
		let plan = writeActivePlanFile(ctx, createPlan("Inspect auth before changing it", Date.UTC(2026, 6, 20, 12)));
		assert.match(plan.activePath ?? "", /^\.pi\/plans\/active_plan_/);
		assert.match(readFileSync(path.join(ctx.cwd, plan.activePath!), "utf8"), /Investigation in progress/);

		plan = writeActivePlanFile(ctx, { ...plan, status: "awaiting_approval", plan: "1. Inspect callers\n2. Refactor safely" });
		const parsed = parsePlanFile(path.join(ctx.cwd, plan.activePath!));
		assert.ok(parsed);
		assert.equal(parsed.status, "awaiting_approval");
		assert.match(parsed.plan ?? "", /Refactor safely/);
		assert.equal(readLatestActivePlan(ctx)?.id, plan.id);
		assert.match(serializePlanFile(plan), /## Plan/);
	} finally {
		rmSync(ctx.cwd, { recursive: true, force: true });
	}
});

test("plan mutations use an exclusive project lock", () => {
	const ctx = fixture();
	try {
		assert.throws(
			() => withPlanLock(ctx, () => withPlanLock(ctx, () => undefined)),
			/Another pi-goal session is updating/,
		);
	} finally {
		rmSync(ctx.cwd, { recursive: true, force: true });
	}
});

test("an orphaned plan lock is never stolen automatically", () => {
	const ctx = fixture();
	try {
		withPlanLock(ctx, () => undefined);
		const lockPath = path.join(ctx.cwd, ".pi/plans/.plan.lock");
		mkdirSync(lockPath);
		assert.throws(
			() => withPlanLock(ctx, () => undefined),
			/verify no plan update is running, then remove \.pi\/plans\/\.plan\.lock/,
		);
		assert.equal(existsSync(lockPath), true);
	} finally {
		rmSync(ctx.cwd, { recursive: true, force: true });
	}
});

test("archiving a plan removes the active file and preserves the plan", () => {
	const ctx = fixture();
	try {
		const active = writeActivePlanFile(ctx, { ...createPlan("Plan migration"), status: "awaiting_approval", plan: "Migrate in three phases." });
		const activeAbsolute = path.join(ctx.cwd, active.activePath!);
		const archived = archivePlanFile(ctx, active);
		assert.equal(existsSync(activeAbsolute), false);
		assert.match(archived.archivedPath ?? "", /^\.pi\/plans\/archived\/plan_/);
		assert.match(readFileSync(path.join(ctx.cwd, archived.archivedPath!), "utf8"), /Migrate in three phases/);
	} finally {
		rmSync(ctx.cwd, { recursive: true, force: true });
	}
});
