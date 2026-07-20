import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import goalExtension from "../extensions/goal.ts";
import { createGoal } from "../extensions/goal-record.ts";
import { createPlan } from "../extensions/plan-record.ts";
import { parseGoalFile, writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { writeActivePlanFile } from "../extensions/storage/plan-files.ts";

function harness(sharedCwd?: string) {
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
			confirm(title: string) { confirmations.push(title); throw new Error("unexpected confirmation"); },
			select(title: string) { confirmations.push(title); throw new Error("unexpected selection"); },
			custom() { confirmations.push("custom"); throw new Error("unexpected custom dialog"); },
			theme: { fg: (_name: string, text: string) => text },
		},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => entries,
			getCwd: () => cwd,
			getSessionId: () => "test-session",
		},
		getSystemPrompt: () => "BASE",
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
	};

	goalExtension(pi as any);
	return {
		cwd, tools, commands, handlers, confirmations, sentMessages,
		get activeTools() { return activeTools; },
		ctx: ctx as any,
		cleanup() { if (ownsCwd) rmSync(cwd, { recursive: true, force: true }); },
	};
}

async function execute(tool: any, params: Record<string, unknown>, ctx: any) {
	return tool.execute("call-1", params, undefined, undefined, ctx);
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
		const files = readdirSync(path.join(h.cwd, ".pi/goals")).filter((name) => name.startsWith("active_goal_"));
		assert.equal(files.length, 1);
		const parsed = parseGoalFile(path.join(h.cwd, ".pi/goals", files[0]!));
		assert.equal(parsed?.objective, "Implement the durable planning workflow");
		assert.equal(parsed?.taskList?.tasks.length, 2);

		const checkpoint = h.tools.get("checkpoint_goal");
		await execute(checkpoint, { summary: "Storage implemented and tested", nextAction: "Run the full suite" }, h.ctx);
		const updated = parseGoalFile(path.join(h.cwd, ".pi/goals", files[0]!));
		assert.equal(updated?.checkpoint?.summary, "Storage implemented and tested");
		assert.equal(updated?.checkpoint?.nextAction, "Run the full suite");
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
		assert.deepEqual(h.confirmations, []);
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
		assert.deepEqual(h.confirmations, []);
		assert.equal(readdirSync(path.join(h.cwd, ".pi/plans")).some((name) => name.startsWith("active_plan_")), false);
		assert.equal(readdirSync(path.join(h.cwd, ".pi/plans/archived")).some((name) => name.startsWith("plan_")), true);
		const goalFiles = readdirSync(path.join(h.cwd, ".pi/goals")).filter((name) => name.startsWith("active_goal_"));
		const goal = parseGoalFile(path.join(h.cwd, ".pi/goals", goalFiles[0]!));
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
		writeActiveGoalFile({ cwd }, goal);

		const recovered = harness(cwd);
		const sessionStart = recovered.handlers.get("session_start")?.[0];
		assert.ok(sessionStart);
		await sessionStart({ reason: "resume" }, recovered.ctx);
		assert.equal(readdirSync(path.join(cwd, ".pi/plans")).some((name) => name.startsWith("active_plan_")), false);
		assert.equal(readdirSync(path.join(cwd, ".pi/plans/archived")).filter((name) => name.startsWith("plan_")).length, 1);
		assert.equal(readdirSync(path.join(cwd, ".pi/goals")).filter((name) => name.startsWith("active_goal_")).length, 1);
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

test("stale sessions cannot overwrite a plan replaced by another session", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-race-"));
	const first = harness(cwd);
	const second = harness(cwd);
	try {
		await execute(first.tools.get("start_plan"), { topic: "First plan" }, first.ctx);
		await execute(second.tools.get("start_plan"), { topic: "Second plan" }, second.ctx);
		const beforeCompact = first.handlers.get("session_before_compact")?.[0];
		assert.ok(beforeCompact);
		await beforeCompact({}, first.ctx);
		await assert.rejects(
			execute(first.tools.get("save_plan"), { plan: "Stale first plan" }, first.ctx),
			/requires an active plan|replaced by another session/,
		);
		await first.commands.get("plan-clear").handler("", first.ctx);
		const active = readdirSync(path.join(cwd, ".pi/plans")).filter((name) => name.startsWith("active_plan_"));
		assert.equal(active.length, 1);
		assert.match(readFileSync(path.join(cwd, ".pi/plans", active[0]!), "utf8"), /Second plan/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
