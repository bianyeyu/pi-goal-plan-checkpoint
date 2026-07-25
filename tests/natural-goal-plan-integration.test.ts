import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import goalExtension from "../extensions/goal.ts";
import { createGoal } from "../extensions/goal-record.ts";
import { createPlan } from "../extensions/plan-record.ts";
import { goalsDirectoryForContext, parseGoalFile, readActiveGoalPool, writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { writeActivePlanFile } from "../extensions/storage/plan-files.ts";

function harness(sharedCwd?: string, sessionId = "test-session") {
	const cwd = sharedCwd ?? mkdtempSync(path.join(tmpdir(), "pi-goal-natural-"));
	const ownsCwd = sharedCwd === undefined;
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function[]>();
	const confirmations: string[] = [];
	let activeTools = ["read", "bash", "edit", "write"];
	const entries: unknown[] = [];
	const sentMessages: unknown[] = [];

	const pi = {
		registerTool(def: any) { tools.set(def.name, def); },
		registerCommand(name: string, def: any) { commands.set(name, def); },
		registerMessageRenderer() {},
		on(event: string, handler: Function) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		getActiveTools() { return [...activeTools]; },
		setActiveTools(names: string[]) { activeTools = [...names]; },
		sendMessage(message: unknown) { sentMessages.push(message); },
		sendUserMessage(message: unknown) { sentMessages.push(message); },
	};

	const ctx = {
		cwd,
		hasUI: true,
		mode: "tui",
		ui: {
			notify() {},
			setStatus() {},
			setWidget() {},
			onTerminalInput() { return () => {}; },
			confirm(title: string) { confirmations.push(title); return true; },
			select(title: string) { confirmations.push(title); return "Save only"; },
			custom() { confirmations.push("custom"); throw new Error("mock custom UI unavailable"); },
			theme: { fg: (_name: string, text: string) => text },
		},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => entries,
			getCwd: () => cwd,
			getSessionId: () => sessionId,
		},
		getSystemPrompt: () => "BASE",
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
	};

	goalExtension(pi as any);
	return {
		cwd, tools, commands, handlers, confirmations, sentMessages, entries,
		get activeTools() { return activeTools; },
		ctx: ctx as any,
		cleanup() { if (ownsCwd) rmSync(cwd, { recursive: true, force: true }); },
	};
}

async function execute(tool: any, params: Record<string, unknown>, ctx: any) {
	return tool.execute("call-1", params, undefined, undefined, ctx);
}

function sessionGoalsDir(ctx: { cwd: string; sessionManager?: { getSessionId?: () => string } }): string {
	return path.join(ctx.cwd, goalsDirectoryForContext(ctx));
}

test("explicit natural-language create_goal writes goal and tasks without confirmation", async () => {
	const h = harness();
	try {
		const create = h.tools.get("create_goal");
		assert.ok(create);
		const result = await execute(create, {
			objective: "Implement the durable planning workflow",
			tasks: [
				{ id: "storage", title: "Add plan storage" },
				{ id: "tests", title: "Verify the workflow" },
			],
		}, h.ctx);
		assert.equal(result.terminate, undefined, "direct creation should continue into execution");
		assert.deepEqual(h.confirmations, []);
		const goalsDir = sessionGoalsDir(h.ctx);
		const files = readdirSync(goalsDir).filter((name) => name.startsWith("active_goal_"));
		assert.equal(files.length, 1);
		const parsed = parseGoalFile(path.join(goalsDir, files[0]!));
		assert.equal(parsed?.objective, "Implement the durable planning workflow");
		assert.equal(parsed?.taskList?.tasks.length, 2);
		const stateEntries = h.entries.filter((entry: any) => entry.customType === "pi-goal-state");
		assert.ok(stateEntries.length > 0);
		for (const entry of stateEntries as any[]) {
			const serialized = JSON.stringify(entry.data);
			assert.equal(entry.data.version, 4);
			assert.ok(Buffer.byteLength(serialized) <= 512, `Goal state reference was ${Buffer.byteLength(serialized)} bytes`);
			assert.equal(serialized.includes("Implement the durable planning workflow"), false);
			assert.equal(serialized.includes("Add plan storage"), false);
		}

		const checkpoint = h.tools.get("checkpoint_goal");
		await execute(checkpoint, { summary: "Storage implemented and tested", nextAction: "Run the full suite" }, h.ctx);
		const updated = parseGoalFile(path.join(goalsDir, files[0]!));
		assert.equal(updated?.checkpoint?.summary, "Storage implemented and tested");
		assert.equal(updated?.checkpoint?.nextAction, "Run the full suite");
	} finally {
		h.cleanup();
	}
});

test("ordinary tool accounting stays in memory until clean shutdown flush", async () => {
	const h = harness();
	const realDateNow = Date.now;
	try {
		await execute(h.tools.get("create_goal"), { objective: "Measure accounting writes" }, h.ctx);
		const goalsDir = sessionGoalsDir(h.ctx);
		const file = path.join(goalsDir, readdirSync(goalsDir).find((name) => name.startsWith("active_goal_"))!);
		const before = readFileSync(file, "utf8");
		const beforeGoal = parseGoalFile(file)!;
		const beforeEntries = h.entries.filter((entry: any) => entry.customType === "pi-goal-state").length;
		const start = realDateNow();
		Date.now = () => start + 2_500;

		await h.handlers.get("tool_execution_end")?.[0]?.({ toolName: "read" }, h.ctx);
		assert.equal(readFileSync(file, "utf8"), before, "tool_execution_end must not write the Goal file");
		assert.equal(h.entries.filter((entry: any) => entry.customType === "pi-goal-state").length, beforeEntries);

		await h.handlers.get("session_shutdown")?.[0]?.({}, h.ctx);
		const flushed = parseGoalFile(file)!;
		assert.ok(flushed.usage.activeSeconds >= 2);
		assert.ok((flushed.revision ?? 0) > (beforeGoal.revision ?? 0));
	} finally {
		Date.now = realDateNow;
		h.cleanup();
	}
});

test("post-compaction injection represents the focused objective and checkpoint exactly once", async () => {
	const h = harness();
	try {
		const objective = "UNIQUE_POST_COMPACT_OBJECTIVE";
		const checkpointSummary = "UNIQUE_POST_COMPACT_CHECKPOINT";
		const nextAction = "UNIQUE_POST_COMPACT_NEXT";
		await execute(h.tools.get("create_goal"), { objective }, h.ctx);
		await execute(h.tools.get("checkpoint_goal"), { summary: checkpointSummary, nextAction }, h.ctx);
		await h.handlers.get("session_before_compact")?.[0]?.({}, h.ctx);
		await h.handlers.get("session_compact")?.[0]?.({}, h.ctx);
		const injected = await h.handlers.get("before_agent_start")?.[0]?.({ systemPrompt: "BASE", prompt: "continue" }, h.ctx);
		const prompt = injected?.systemPrompt ?? "";
		assert.match(prompt, /POST-COMPACTION RESYNC/);
		for (const marker of [objective, checkpointSummary, nextAction]) {
			assert.equal(prompt.split(marker).length - 1, 1, `${marker} must appear exactly once`);
		}
	} finally {
		h.cleanup();
	}
});

test("startup migrates only transcript-owned legacy goals and leaves a blank same-cwd session empty", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-session-owned-migration-"));
	const owner = harness(cwd, "owner-session");
	const blank = harness(cwd, "blank-session");
	try {
		const first = writeActiveGoalFile({ cwd }, createGoal({ objective: "Owner first", autoContinue: true, sisyphus: false }));
		const second = writeActiveGoalFile({ cwd }, createGoal({ objective: "Owner second", autoContinue: true, sisyphus: false }));
		owner.entries.push(
			{ type: "custom", customType: "pi-goal-state", data: { version: 3, goal: first } },
			{ type: "custom", customType: "pi-goal-focus", data: { version: 1, focusedGoalId: first.id, reason: "created" } },
			{ type: "custom", customType: "pi-goal-state", data: { version: 3, goal: second } },
			{ type: "custom", customType: "pi-goal-focus", data: { version: 1, focusedGoalId: second.id, reason: "created" } },
			{ type: "custom", customType: "pi-goal-focus", data: { version: 1, focusedGoalId: first.id, reason: "selected" } },
		);

		await owner.handlers.get("session_start")?.[0]?.({ reason: "resume" }, owner.ctx);
		await blank.handlers.get("session_start")?.[0]?.({ reason: "startup" }, blank.ctx);

		assert.deepEqual([...readActiveGoalPool(owner.ctx).keys()].sort(), [first.id, second.id].sort());
		assert.equal(readActiveGoalPool(blank.ctx).size, 0);
		const ownerStatus = await execute(owner.tools.get("get_goal"), {}, owner.ctx);
		assert.equal(ownerStatus.details.goal.id, first.id);
		const blankStatus = await execute(blank.tools.get("get_goal"), {}, blank.ctx);
		assert.match(blankStatus.content[0].text, /No goal is set/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("start_plan guidance requires explicit durable planning intent and excludes answer-only analysis", () => {
	const h = harness();
	try {
		const start = h.tools.get("start_plan");
		assert.ok(start);
		const guidance = [
			start.description,
			start.promptSnippet,
			...(start.promptGuidelines ?? []),
		].join("\n");

		assert.match(guidance, /explicit(?:ly)? requests?.*(?:Plan Mode|implementation plan|planning)/i);
		assert.match(guidance, /approval (?:step|boundary)/i);
		assert.match(guidance, /Do not call start_plan for answer-only investigation, analysis, audit, comparison, recommendation/i);
		assert.match(guidance, /handle those read-only in normal conversation/i);
		assert.match(guidance, /did not request Plan Mode.*clarify in normal conversation/i);
		assert.doesNotMatch(guidance, /asks to investigate, analyze, or plan before implementation/i);
	} finally {
		h.cleanup();
	}
});

test("Plan Mode stays prompt-guided, saves Markdown, and converts approved plan to a goal", async () => {
	const h = harness();
	try {
		const start = h.tools.get("start_plan");
		const save = h.tools.get("save_plan");
		const executePlan = h.tools.get("execute_plan");
		assert.ok(start && save && executePlan);

		const started = await execute(start, { topic: "Investigate the auth architecture before editing" }, h.ctx);
		assert.match(started.content[0].text, /prompt-level contract, not a permission sandbox/);
		assert.ok(h.activeTools.includes("edit"), "Plan Mode must not disable tools with a hard gate");

		const before = h.handlers.get("before_agent_start")?.[0];
		assert.ok(before);
		const injected = await before({ prompt: "continue", systemPrompt: "BASE", systemPromptOptions: {} }, h.ctx);
		assert.match(injected.systemPrompt, /PI PLAN MODE ACTIVE/);

		const planText = "## Findings\nAuth is centralized.\n\n## Steps\n1. Add validation\n2. Add tests";
		const saved = await execute(save, { plan: planText }, h.ctx);
		assert.equal(saved.terminate, true);
		assert.equal(h.confirmations[0], "custom");
		assert.match(h.confirmations[1] ?? "", /Auth is centralized/, "fallback Plan handoff must display the saved body");
		const planFiles = readdirSync(path.join(h.cwd, ".pi/plans")).filter((name) => name.startsWith("active_plan_"));
		assert.equal(planFiles.length, 1);
		assert.match(readFileSync(path.join(h.cwd, ".pi/plans", planFiles[0]!), "utf8"), /awaiting_approval/);

		const input = h.handlers.get("input")?.[0];
		assert.ok(input);
		await input({ source: "interactive", text: "Approved" }, h.ctx);
		const converted = await execute(executePlan, {
			objective: "Implement the approved auth plan",
			tasks: [
				{ id: "validation", title: "Add validation" },
				{ id: "tests", title: "Add tests" },
			],
		}, h.ctx);
		assert.equal(converted.terminate, undefined, "approved plans should continue directly into execution");
		assert.match(converted.content[0].text, /Plan archived: \.pi\/plans\/archived\/plan_/);
		assert.equal(h.confirmations.length, 2, "reviewed natural-language approval should not add a blind second prompt");
		assert.equal(readdirSync(path.join(h.cwd, ".pi/plans")).some((name) => name.startsWith("active_plan_")), false);
		assert.equal(readdirSync(path.join(h.cwd, ".pi/plans/archived")).some((name) => name.startsWith("plan_")), true);
		const goalsDir = sessionGoalsDir(h.ctx);
		const goalFiles = readdirSync(goalsDir).filter((name) => name.startsWith("active_goal_"));
		const goal = parseGoalFile(path.join(goalsDir, goalFiles[0]!));
		assert.equal(goal?.objective, "Implement the approved auth plan");
		assert.deepEqual(goal?.taskList?.tasks.map((task) => task.id), ["validation", "tests"]);
	} finally {
		h.cleanup();
	}
});

test("clearing Plan Mode resumes a previously active auto-continue goal", async () => {
	const h = harness();
	try {
		await execute(h.tools.get("create_goal"), { objective: "Existing goal" }, h.ctx);
		await execute(h.tools.get("start_plan"), { topic: "Investigate a side change" }, h.ctx);
		const beforeClear = h.sentMessages.length;
		await h.commands.get("plan-clear").handler("", h.ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.ok(h.sentMessages.length > beforeClear, "clearing the plan should queue goal continuation");
		assert.equal(readdirSync(path.join(h.cwd, ".pi/plans")).some((name) => name.startsWith("active_plan_")), false);
	} finally {
		h.cleanup();
	}
});

test("session start finishes a crash-interrupted plan conversion without duplicating the goal", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-recovery-"));
	try {
		const plan = writeActivePlanFile({ cwd }, { ...createPlan("Recover conversion"), status: "awaiting_approval", plan: "1. Implement" });
		const goal = createGoal({ objective: "Implement recovered plan", autoContinue: true, sisyphus: false });
		goal.sourcePlanId = plan.id;
		const recovered = harness(cwd);
		writeActiveGoalFile(recovered.ctx, goal);
		const sessionStart = recovered.handlers.get("session_start")?.[0];
		assert.ok(sessionStart);
		await sessionStart({ reason: "resume" }, recovered.ctx);
		assert.equal(readdirSync(path.join(cwd, ".pi/plans")).some((name) => name.startsWith("active_plan_")), false);
		assert.equal(readdirSync(path.join(cwd, ".pi/plans/archived")).filter((name) => name.startsWith("plan_")).length, 1);
		assert.equal(readdirSync(sessionGoalsDir(recovered.ctx)).filter((name) => name.startsWith("active_goal_")).length, 1);
		await new Promise((resolve) => setTimeout(resolve, 20));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("compaction persistence cannot revert a newer revision of the same plan", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-revision-"));
	const first = harness(cwd);
	const stale = harness(cwd);
	try {
		await execute(first.tools.get("start_plan"), { topic: "Shared plan" }, first.ctx);
		const staleStart = stale.handlers.get("session_start")?.[0];
		assert.ok(staleStart);
		await staleStart({ reason: "startup" }, stale.ctx);

		await execute(first.tools.get("save_plan"), { plan: "New approved revision" }, first.ctx);
		const staleBeforeCompact = stale.handlers.get("session_before_compact")?.[0];
		assert.ok(staleBeforeCompact);
		await staleBeforeCompact({}, stale.ctx);
		await assert.rejects(
			execute(stale.tools.get("save_plan"), { plan: "Stale overwrite" }, stale.ctx),
			/requires an active plan/,
		);
		const active = readdirSync(path.join(cwd, ".pi/plans")).find((name) => name.startsWith("active_plan_"));
		assert.ok(active);
		const text = readFileSync(path.join(cwd, ".pi/plans", active), "utf8");
		assert.match(text, /New approved revision/);
		assert.doesNotMatch(text, /Stale overwrite/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("a foreign same-cwd session cannot adopt, replace, approve, clear, or execute an active Plan", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-race-"));
	const first = harness(cwd, "plan-owner");
	const second = harness(cwd, "plan-foreign");
	try {
		await execute(first.tools.get("start_plan"), { topic: "First plan" }, first.ctx);
		await second.handlers.get("session_start")?.[0]?.({ reason: "startup" }, second.ctx);

		await assert.rejects(
			execute(second.tools.get("start_plan"), { topic: "Second plan" }, second.ctx),
			/another pi session owns the active plan/i,
		);
		await assert.rejects(execute(second.tools.get("save_plan"), { plan: "Foreign overwrite" }, second.ctx), /requires an active plan/i);
		await assert.rejects(execute(second.tools.get("execute_plan"), { objective: "Foreign conversion" }, second.ctx), /requires (?:an active|a saved) plan/i);
		await assert.rejects(second.commands.get("plan-approve").handler("", second.ctx), /no current plan revision/i);
		await second.commands.get("plan-clear").handler("", second.ctx);

		const active = readdirSync(path.join(cwd, ".pi/plans")).filter((name) => name.startsWith("active_plan_"));
		assert.equal(active.length, 1);
		assert.match(readFileSync(path.join(cwd, ".pi/plans", active[0]!), "utf8"), /First plan/);

		// The owning session can still revise and replace its own Plan.
		await execute(first.tools.get("save_plan"), { plan: "Owner revision" }, first.ctx);
		await execute(first.tools.get("start_plan"), { topic: "Owner replacement" }, first.ctx);
		const replacement = readdirSync(path.join(cwd, ".pi/plans")).filter((name) => name.startsWith("active_plan_"));
		assert.equal(replacement.length, 1);
		assert.match(readFileSync(path.join(cwd, ".pi/plans", replacement[0]!), "utf8"), /Owner replacement/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
