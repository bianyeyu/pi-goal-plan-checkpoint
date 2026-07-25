import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import goalExtension from "../extensions/goal.ts";
import { createGoal } from "../extensions/goal-record.ts";
import {
	GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION,
	GOAL_WORKFLOW_COMPLETION_GATE_REQUEST,
	GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE,
	type GoalWorkflowCompletionGateRequest,
} from "../extensions/goal-workflow-protocol.ts";
import { createPlan, MAX_PLAN_LENGTH, revisePlan } from "../extensions/plan-record.ts";
import { planSessionState } from "../extensions/plan-session-state.ts";
import { goalsDirectoryForContext, parseGoalFile, withGoalMutationLock, writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { readLatestActivePlan, withPlanLock, writeActivePlanFile } from "../extensions/storage/plan-files.ts";

function harness(
	cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-foundation-")),
	hasUI = false,
	confirmationAnswers: boolean[] = [],
) {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function[]>();
	const entries: unknown[] = [];
	const confirmations: string[] = [];
	const confirmationBodies: string[] = [];
	const notifications: string[] = [];
	const eventHandlers = new Map<string, Set<(value: unknown) => void>>();
	const events = {
		on(channel: string, handler: (value: unknown) => void) {
			const listeners = eventHandlers.get(channel) ?? new Set();
			listeners.add(handler);
			eventHandlers.set(channel, listeners);
			return () => listeners.delete(handler);
		},
		emit(channel: string, value: unknown) {
			for (const handler of [...(eventHandlers.get(channel) ?? [])]) handler(value);
		},
	};
	let activeTools: string[] = [];
	const pi = {
		events,
		registerTool(def: any) { tools.set(def.name, def); },
		registerCommand(name: string, def: any) { commands.set(name, def); },
		registerMessageRenderer() {},
		on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		getActiveTools() { return activeTools; },
		setActiveTools(value: string[]) { activeTools = value; },
		sendMessage() {}, sendUserMessage() {},
	};
	const ctx = {
		cwd, hasUI, mode: hasUI ? "tui" : "rpc",
		ui: { notify(message: string) { notifications.push(message); }, setStatus() {}, setWidget() {}, onTerminalInput() { return () => {}; }, confirm: async (title: string, body: string) => { confirmations.push(title); confirmationBodies.push(body); return confirmationAnswers.shift() ?? false; }, theme: { fg: (_n: string, text: string) => text } },
		sessionManager: { getBranch: () => entries, getEntries: () => entries, getCwd: () => cwd, getSessionId: () => "foundation" },
		getSystemPrompt: () => "BASE", isIdle: () => true, hasPendingMessages: () => false, abort() {},
	};
	goalExtension(pi as any);
	return { cwd, tools, commands, handlers, entries, confirmations, confirmationBodies, notifications, events, ctx: ctx as any };
}

async function execute(h: ReturnType<typeof harness>, name: string, params: Record<string, unknown>) {
	return h.tools.get(name).execute("call", params, undefined, undefined, h.ctx);
}
async function startSession(h: ReturnType<typeof harness>) {
	await h.handlers.get("session_start")?.[0]?.({ reason: "startup" }, h.ctx);
}
async function approve(h: ReturnType<typeof harness>, text = "Approved", source: "interactive" | "rpc" | "extension" = "interactive") {
	await h.handlers.get("input")?.[0]?.({ source, text }, h.ctx);
}

function activeGoal(ctx: { cwd: string; sessionManager?: { getSessionId?: () => string } }) {
	const goalsDir = goalsDirectoryForContext(ctx);
	const name = readdirSync(path.join(ctx.cwd, goalsDir)).find((item) => item.startsWith("active_goal_"));
	assert.ok(name);
	return parseGoalFile(path.join(ctx.cwd, goalsDir, name));
}

test("execute_plan fails closed immediately after save without user approval", async () => {
	const h = harness();
	try {
		await execute(h, "start_plan", { topic: "Secure conversion" });
		await execute(h, "save_plan", { plan: "1. Implement safely" });
		await assert.rejects(execute(h, "execute_plan", {}), /explicit approval.*headless/i);
	} finally { rmSync(h.cwd, { recursive: true, force: true }); }
});

test("plan-view and plan-approve expose the exact saved body before command approval", async () => {
	const h = harness(undefined, true, [true]);
	try {
		const marker = "COMMAND_REVIEW_EXACT_PLAN_BODY";
		await execute(h, "start_plan", { topic: "Review command surfaces" });
		await execute(h, "save_plan", { plan: marker });
		await h.commands.get("plan-view").handler("", h.ctx);
		assert.ok(h.notifications.some((message) => message.includes(marker)), "/plan-view fallback must show the exact Plan body");
		await h.commands.get("plan-approve").handler("", h.ctx);
		assert.match(h.confirmationBodies.at(-1) ?? "", new RegExp(marker), "/plan-approve must show the exact Plan body");
		const beforeExecuteConfirmations = h.confirmations.length;
		await execute(h, "execute_plan", { objective: "Execute reviewed command plan" });
		assert.equal(h.confirmations.length, beforeExecuteConfirmations, "reviewed command approval must be consumed without another blind prompt");
	} finally { rmSync(h.cwd, { recursive: true, force: true }); }
});

test("resumed TUI natural-language approval reviews the exact saved body before execution", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-resumed-plan-review-"));
	const writer = harness(cwd);
	const resumed = harness(cwd, true, [true]);
	try {
		const marker = "RESUMED_TUI_EXACT_PLAN_BODY";
		await execute(writer, "start_plan", { topic: "Resume and review" });
		await execute(writer, "save_plan", { plan: marker });
		resumed.entries.push(...structuredClone(writer.entries));
		await startSession(resumed);
		await approve(resumed, "Approved", "interactive");
		await execute(resumed, "execute_plan", { objective: "Execute resumed reviewed Plan" });
		assert.match(resumed.confirmationBodies[0] ?? "", new RegExp(marker));
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("Plan revision changes during visible approval are rejected after the dialog closes", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-review-race-"));
	const writer = harness(cwd);
	const resumed = harness(cwd, true);
	try {
		const marker = "VISIBLE_BEFORE_CONCURRENT_REPLACEMENT";
		await execute(writer, "start_plan", { topic: "Concurrent review" });
		await execute(writer, "save_plan", { plan: marker });
		resumed.entries.push(...structuredClone(writer.entries));
		await startSession(resumed);
		await approve(resumed, "Approved", "interactive");
		(resumed.ctx.ui as any).confirm = async (title: string, body: string) => {
			resumed.confirmations.push(title);
			resumed.confirmationBodies.push(body);
			withPlanLock({ cwd }, () => {
				const current = readLatestActivePlan({ cwd });
				assert.ok(current);
				writeActivePlanFile({ cwd }, revisePlan(current, { plan: "A newer concurrent revision" }));
			});
			return true;
		};
		await assert.rejects(
			execute(resumed, "execute_plan", { objective: "Must reject stale review" }),
			/replaced, revised, or cleared/,
		);
		assert.match(resumed.confirmationBodies[0] ?? "", new RegExp(marker));
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("same-plan save CAS and revision-bound approval reject stale races", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-cas-"));
	const first = harness(cwd);
	const stale = harness(cwd);
	try {
		await execute(first, "start_plan", { topic: "Shared revision" });
		stale.entries.push(...structuredClone(first.entries));
		await startSession(stale);
		await execute(first, "save_plan", { plan: "Revision two" });
		await assert.rejects(execute(stale, "save_plan", { plan: "Stale overwrite" }), /changed in another session/i);

		stale.entries.splice(0, stale.entries.length, ...structuredClone(first.entries));
		await startSession(stale);
		await approve(first);
		await execute(stale, "save_plan", { plan: "Revision three" });
		await assert.rejects(execute(first, "execute_plan", {}), /revision was replaced|exact plan revision/i);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("save_plan and initial tasks enforce bounds and save result is bounded", async () => {
	const h = harness();
	try {
		await execute(h, "start_plan", { topic: "Bound output" });
		const text = "x".repeat(MAX_PLAN_LENGTH);
		const result = await execute(h, "save_plan", { plan: text });
		assert.ok(result.content[0].text.length < 500);
		assert.equal("plan" in result.details, false);
		assert.equal(typeof result.details.contentHash, "string");
		await assert.rejects(execute(h, "save_plan", { plan: "x".repeat(MAX_PLAN_LENGTH + 1) }), /character limit/);
		const tasks = Array.from({ length: 51 }, (_, index) => ({ id: `t${index}`, title: `Task ${index}` }));
		await assert.rejects(execute(h, "create_goal", { objective: "Too many", tasks }), /cannot exceed 50/);
		await approve(h);
		await assert.rejects(execute(h, "execute_plan", { tasks }), /cannot exceed 50/);
		await assert.rejects(execute(h, "execute_plan", {}), /explicit approval.*headless/i);
		await approve(h);
		await execute(h, "execute_plan", {});
		const goal = activeGoal(h.ctx);
		assert.ok((goal?.objective.length ?? Infinity) <= 2_000);
		assert.equal(typeof goal?.sourcePlanId, "string");
		assert.match(goal?.sourcePlanPath ?? "", /^\.pi\/plans\/archived\/plan_/);
	} finally { rmSync(h.cwd, { recursive: true, force: true }); }
});

test("concurrent checkpoint sessions reconcile under per-goal CAS without clobbering unrelated fields", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-checkpoint-cas-"));
	const first = harness(cwd);
	const second = harness(cwd);
	try {
		await execute(first, "create_goal", { objective: "Preserve this objective" });
		await startSession(second);
		await execute(first, "checkpoint_goal", { summary: "First boundary", nextAction: "First next" });
		await execute(second, "checkpoint_goal", { summary: "Second boundary", nextAction: "Second next" });
		const goal = activeGoal(first.ctx);
		assert.equal(goal?.objective, "Preserve this objective");
		assert.equal(goal?.checkpoint?.summary, "Second boundary");
		assert.ok((goal?.revision ?? 0) >= 3);
		assert.equal(typeof goal?.contentHash, "string");
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("checkpoint and task mutation contend on the same per-goal lock", async () => {
	const h = harness();
	try {
		await execute(h, "create_goal", { objective: "Shared lock", tasks: [{ id: "one", title: "One" }] });
		const goal = activeGoal(h.ctx)!;
		let taskAttempt!: Promise<unknown>;
		withGoalMutationLock(h.ctx, goal.id, () => {
			taskAttempt = execute(h, "complete_task", { taskId: "one", evidence: "done" });
		});
		await assert.rejects(taskAttempt, /Another pi-goal process or branch is updating goal/);
		let checkpointAttempt!: Promise<unknown>;
		withGoalMutationLock(h.ctx, goal.id, () => {
			checkpointAttempt = execute(h, "checkpoint_goal", { summary: "Blocked checkpoint", nextAction: "Retry" });
		});
		await assert.rejects(checkpointAttempt, /Another pi-goal process or branch is updating goal/);
		await execute(h, "checkpoint_goal", { summary: "Safe checkpoint", nextAction: "Complete one" });
		const updated = activeGoal(h.ctx);
		assert.equal(updated?.taskList?.tasks[0]?.status, "pending");
		assert.equal(updated?.checkpoint?.summary, "Safe checkpoint");
	} finally { rmSync(h.cwd, { recursive: true, force: true }); }
});

test("interactive and RPC English/Chinese approvals work while extension input never approves", async () => {
	const cases: Array<["interactive" | "rpc", string]> = [
		["interactive", "I approve this plan"],
		["interactive", "批准这个计划"],
		["rpc", "同意，开始执行"],
		["rpc", "可以，按计划实施"],
		["rpc", "Please proceed with the plan"],
	];
	for (const [source, phrase] of cases) {
		const h = harness();
		try {
			await execute(h, "start_plan", { topic: `Approval ${phrase}` });
			await execute(h, "save_plan", { plan: "1. Execute" });
			await approve(h, phrase, source);
			await execute(h, "execute_plan", { objective: "Approved objective" });
		} finally { rmSync(h.cwd, { recursive: true, force: true }); }
	}
	const extension = harness();
	try {
		await execute(extension, "start_plan", { topic: "Extension cannot approve" });
		await execute(extension, "save_plan", { plan: "1. Execute" });
		await approve(extension, "批准这个计划", "extension");
		await assert.rejects(execute(extension, "execute_plan", {}), /headless execution fails closed/);
	} finally { rmSync(extension.cwd, { recursive: true, force: true }); }
});

test("UI accept/reject, command approval, turn expiry, and validation expiry are one-shot", async () => {
	const rejected = harness(undefined, true, [false]);
	try {
		await execute(rejected, "start_plan", { topic: "Reject UI" });
		await execute(rejected, "save_plan", { plan: "1. Execute" });
		await assert.rejects(execute(rejected, "execute_plan", {}), /explicit approval/);
		assert.equal(rejected.confirmations.length, 1);
	} finally { rmSync(rejected.cwd, { recursive: true, force: true }); }

	const accepted = harness(undefined, true, [true]);
	try {
		await execute(accepted, "start_plan", { topic: "Accept UI" });
		await execute(accepted, "save_plan", { plan: "1. Execute" });
		const tooMany = Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, title: `T${i}` }));
		await assert.rejects(execute(accepted, "execute_plan", { tasks: tooMany }), /cannot exceed 50/);
		assert.equal(accepted.confirmations.length, 0, "invalid parameters must not prompt");
		await execute(accepted, "execute_plan", {});
		assert.equal(accepted.confirmations.length, 1);
		assert.match(accepted.confirmationBodies[0] ?? "", /1\. Execute/, "execute_plan fallback approval must show the exact Plan body");
	} finally { rmSync(accepted.cwd, { recursive: true, force: true }); }

	const lockFailure = harness();
	try {
		await execute(lockFailure, "start_plan", { topic: "Failed attempt expiry" });
		await execute(lockFailure, "save_plan", { plan: "1. Execute" });
		await lockFailure.commands.get("plan-approve").handler("", lockFailure.ctx);
		let blockedAttempt!: Promise<unknown>;
		withPlanLock({ cwd: lockFailure.cwd }, () => {
			blockedAttempt = execute(lockFailure, "execute_plan", {});
		});
		await assert.rejects(blockedAttempt, /Another pi-goal session is updating/);
		await assert.rejects(execute(lockFailure, "execute_plan", {}), /headless execution fails closed/);
	} finally { rmSync(lockFailure.cwd, { recursive: true, force: true }); }

	const command = harness();
	try {
		await execute(command, "start_plan", { topic: "Command approval" });
		await execute(command, "save_plan", { plan: "1. Execute" });
		await command.commands.get("plan-approve").handler("", command.ctx);
		await execute(command, "execute_plan", {});
	} finally { rmSync(command.cwd, { recursive: true, force: true }); }

	const expired = harness();
	try {
		await execute(expired, "start_plan", { topic: "Turn expiry" });
		await execute(expired, "save_plan", { plan: "1. Execute" });
		await approve(expired);
		await expired.handlers.get("turn_end")?.[0]?.({ message: { role: "assistant" } }, expired.ctx);
		await assert.rejects(execute(expired, "execute_plan", {}), /headless execution fails closed/);
	} finally { rmSync(expired.cwd, { recursive: true, force: true }); }
});

test("plan topic and explicit converted objective are bounded", async () => {
	const h = harness();
	try {
		await assert.rejects(execute(h, "start_plan", { topic: "x".repeat(1_001) }), /1000-character limit/);
		await execute(h, "start_plan", { topic: "x".repeat(1_000) });
		await execute(h, "save_plan", { plan: "1. Execute" });
		await approve(h);
		await assert.rejects(execute(h, "execute_plan", { objective: "x".repeat(2_001) }), /2000-character limit/);
		await assert.rejects(execute(h, "execute_plan", { objective: "valid" }), /headless execution fails closed/, "validation failure expires approval");
	} finally { rmSync(h.cwd, { recursive: true, force: true }); }
});

test("an actual legacy v1 plan file can be saved, approved, and executed", async () => {
	const h = harness();
	try {
		mkdirSync(path.join(h.cwd, ".pi/plans"), { recursive: true });
		const legacyPlan = {
			version: 1,
			id: "legacy-file",
			topic: "Legacy file conversion",
			status: "investigating",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		};
		writeFileSync(path.join(h.cwd, ".pi/plans/active_plan_legacy.md"), `${JSON.stringify(legacyPlan)}\n\n# Plan Topic\n\nLegacy file conversion\n`, "utf8");
		h.entries.push({ type: "custom", customType: "pi-goal-plan-state", data: { version: 1, plan: legacyPlan } });
		await startSession(h);
		const saved = await execute(h, "save_plan", { plan: "1. Convert legacy file" });
		assert.equal(saved.details.revision, 2);
		await approve(h, "I approve this plan", "rpc");
		await execute(h, "execute_plan", {});
		assert.equal(activeGoal(h.ctx)?.sourcePlanRevision, 2);
	} finally { rmSync(h.cwd, { recursive: true, force: true }); }
});

test("recovery keeps a newer same-id plan active and conversion does not deduplicate against an old fingerprint", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-crash-mismatch-"));
	try {
		const base = createPlan("Crash mismatch");
		const oldGoal = createGoal({ objective: "Old converted revision", autoContinue: true, sisyphus: false });
		oldGoal.sourcePlanId = base.id;
		oldGoal.sourcePlanRevision = base.revision;
		oldGoal.sourcePlanContentHash = base.contentHash;
		const h = harness(cwd);
		writeActiveGoalFile(h.ctx, oldGoal);
		const newer = writeActivePlanFile({ cwd }, revisePlan(base, { status: "awaiting_approval", plan: "Newer approved revision" }));
		h.entries.push({ type: "custom", customType: "pi-goal-plan-state", data: planSessionState(newer) });

		await startSession(h);
		await approve(h, "I approve the plan", "rpc");
		await execute(h, "execute_plan", { objective: "New converted revision" });
		const goalsDir = goalsDirectoryForContext(h.ctx);
		const goals = readdirSync(path.join(cwd, goalsDir)).filter((name) => name.startsWith("active_goal_"));
		assert.equal(goals.length, 2, "mismatched old conversion must not suppress the new goal");
		const parsed = goals.map((name) => parseGoalFile(path.join(cwd, goalsDir, name))).filter(Boolean);
		assert.ok(parsed.some((goal) => goal?.sourcePlanRevision === newer.revision && goal.sourcePlanContentHash === newer.contentHash));
		assert.equal(readdirSync(path.join(cwd, ".pi/plans")).some((name) => name.startsWith("active_plan_")), false);
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("completion uses the post-accounting revision instead of self-conflicting with goal CAS", async () => {
	const h = harness();
	const realDateNow = Date.now;
	try {
		await execute(h, "create_goal", { objective: "Finish after accounting" });
		const current = activeGoal(h.ctx);
		assert.ok(current);
		writeActiveGoalFile(h.ctx, { ...current, skipAuditor: true });
		await startSession(h);
		const accountingStart = realDateNow();
		Date.now = () => accountingStart + 2_500;

		const result = await execute(h, "complete_goal", {
			status: "complete",
			completionSummary: "Verified complete",
			verificationSummary: "Checked the objective and its concrete result.",
		});
		assert.match(result.content[0].text, /Goal complete\./);
		const completed = activeGoal(h.ctx);
		assert.equal(completed?.status, "complete");
		assert.ok((completed?.usage.activeSeconds ?? 0) >= 2);
	} finally {
		Date.now = realDateNow;
		rmSync(h.cwd, { recursive: true, force: true });
	}
});

test("completion rejects a semantic goal change made after its target revision was captured", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-completion-race-"));
	const h = harness(cwd);
	try {
		await execute(h, "create_goal", { objective: "Do not complete stale work" });
		const current = activeGoal(h.ctx);
		assert.ok(current);
		writeActiveGoalFile(h.ctx, { ...current, skipAuditor: true });
		await startSession(h);
		h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, { version: 1, gateId: "mutator", action: "register" });
		h.events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
			const request = value as GoalWorkflowCompletionGateRequest;
			const latest = activeGoal(h.ctx);
			assert.ok(latest);
			writeActiveGoalFile(h.ctx, {
				...latest,
				checkpoint: { summary: "New concurrent requirement", nextAction: "Verify the new state", updatedAt: new Date().toISOString() },
			});
			h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, {
				version: 1, requestId: request.requestId, gateId: request.gateId, approved: true,
			});
		});

		await assert.rejects(execute(h, "complete_goal", {
			status: "complete",
			completionSummary: "Stale completion attempt",
			verificationSummary: "Only the prior revision was checked.",
		}), /goal changed after external completion approval/i);
		assert.equal(activeGoal(h.ctx)?.status, "active");
	} finally {
		rmSync(h.cwd, { recursive: true, force: true });
	}
});
