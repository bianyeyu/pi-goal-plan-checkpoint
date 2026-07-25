import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import goalExtension from "../extensions/goal.ts";

const APPROVE_CHOICE = "Approve and execute as a Goal";
const CONTINUE_CHOICE = "Continue reviewing or revise";
const SAVE_ONLY_CHOICE = "Save only";

function harness(options: { hasUI?: boolean; selections?: Array<string | undefined>; editorAnswers?: Array<string | undefined> } = {}) {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-plan-handoff-"));
	const tools = new Map<string, any>();
	const handlers = new Map<string, Function[]>();
	const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
	const sentMessages: Array<{ message: unknown; options: unknown }> = [];
	const sentUserMessages: Array<{ message: unknown; options: unknown }> = [];
	const selections: string[] = [];
	const selectionTitles: string[] = [];
	let activeTools = ["read", "bash", "edit", "write"];
	const selectionQueue = [...(options.selections ?? [])];
	const editorQueue = [...(options.editorAnswers ?? [])];
	const pi = {
		registerTool(def: any) { tools.set(def.name, def); },
		registerCommand() {},
		registerMessageRenderer() {},
		on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
		appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
		getActiveTools() { return [...activeTools]; },
		setActiveTools(names: string[]) { activeTools = [...names]; },
		sendMessage(message: unknown, messageOptions: unknown) { sentMessages.push({ message, options: messageOptions }); },
		sendUserMessage(message: unknown, messageOptions: unknown) { sentUserMessages.push({ message, options: messageOptions }); },
		events: { on() { return () => {}; }, emit() {} },
	};
	const ctx = {
		cwd,
		hasUI: options.hasUI ?? false,
		mode: options.hasUI ? "tui" : "rpc",
		ui: {
			notify() {}, setStatus() {}, setWidget() {}, onTerminalInput() { return () => {}; },
			async select(title: string, choices: string[]) {
				selectionTitles.push(title);
				selections.push(...choices);
				return selectionQueue.shift();
			},
			async confirm() { return false; },
			async editor() { return editorQueue.shift(); },
			theme: { fg: (_name: string, text: string) => text },
		},
		sessionManager: {
			getBranch: () => entries,
			getEntries: () => entries,
			getCwd: () => cwd,
			getSessionId: () => "plan-handoff-session",
		},
		getSystemPrompt: () => "BASE",
		isIdle: () => true,
		hasPendingMessages: () => false,
		abort() {},
	};
	goalExtension(pi as any);
	return {
		cwd, tools, handlers, entries, sentMessages, sentUserMessages, selections, selectionTitles,
		ctx: ctx as any,
		activeTools: () => [...activeTools],
		cleanup: () => rmSync(cwd, { recursive: true, force: true }),
	};
}

async function execute(h: ReturnType<typeof harness>, name: string, params: Record<string, unknown>) {
	return h.tools.get(name).execute("call", params, undefined, undefined, h.ctx);
}

function activePlanFile(cwd: string): string {
	const name = readdirSync(path.join(cwd, ".pi", "plans")).find((item) => item.startsWith("active_plan_"));
	assert.ok(name);
	return path.join(cwd, ".pi", "plans", name);
}

test("Plan Mode exposes the built-in question UI without exposing Goal mutation tools", async () => {
	const h = harness();
	try {
		await execute(h, "start_plan", { topic: "Clarify the handoff" });
		assert.ok(h.activeTools().includes("goal_question"));
		assert.ok(h.activeTools().includes("goal_questionnaire"));
		assert.match(h.tools.get("goal_question").description, /Plan/i);
		assert.match(h.tools.get("goal_questionnaire").description, /Plan/i);
		assert.equal(h.activeTools().includes("complete_goal"), false);
		assert.equal(h.activeTools().includes("checkpoint_goal"), false);
	} finally { h.cleanup(); }
});

test("Plan session entries are bounded references and compaction hooks do not duplicate or rewrite them", async () => {
	const h = harness();
	try {
		const topicMarker = "PRIVATE_TOPIC_MUST_NOT_ENTER_SESSION_STATE";
		const planMarker = "FULL_PLAN_BODY_MUST_NOT_ENTER_SESSION_STATE";
		await execute(h, "start_plan", { topic: topicMarker });
		await execute(h, "save_plan", { plan: `# Plan\n\n${planMarker}` });

		const stateEntries = h.entries.filter((entry) => entry.customType === "pi-goal-plan-state");
		assert.ok(stateEntries.length >= 2);
		for (const entry of stateEntries) {
			const serialized = JSON.stringify(entry.data);
			assert.equal(serialized.includes(topicMarker), false);
			assert.equal(serialized.includes(planMarker), false);
			assert.equal((entry.data as any).version, 2);
		}

		const file = activePlanFile(h.cwd);
		const beforeText = readFileSync(file, "utf8");
		const beforeMtime = statSync(file).mtimeMs;
		const beforeEntryCount = stateEntries.length;
		await h.handlers.get("session_before_compact")?.[0]?.({}, h.ctx);
		await h.handlers.get("session_compact")?.[0]?.({}, h.ctx);
		assert.equal(h.entries.filter((entry) => entry.customType === "pi-goal-plan-state").length, beforeEntryCount);
		assert.equal(readFileSync(file, "utf8"), beforeText);
		assert.equal(statSync(file).mtimeMs, beforeMtime);
	} finally { h.cleanup(); }
});

test("interactive save offers three choices and approval queues exact-revision Plan execution", async () => {
	const h = harness({ hasUI: true, selections: [APPROVE_CHOICE] });
	try {
		await execute(h, "start_plan", { topic: "Approve from save" });
		const saved = await execute(h, "save_plan", { plan: "1. Implement safely" });
		assert.equal(saved.details.decision, "approve");
		assert.deepEqual(h.selections, [SAVE_ONLY_CHOICE, CONTINUE_CHOICE, APPROVE_CHOICE]);
		assert.match(h.selectionTitles[0] ?? "", /1\. Implement safely/, "fallback UI must include the exact saved Plan body");
		assert.equal(h.sentMessages.length, 1);
		assert.equal((h.sentMessages[0].options as any).triggerTurn, true);
		const request = h.sentMessages[0].message as any;
		assert.equal(request.customType, "pi-goal-plan-execute-request");
		assert.equal(request.details.version, 1);
		assert.equal(request.details.planId, saved.details.planId);
		assert.equal(request.details.revision, saved.details.revision);
		assert.equal(request.details.contentHash, saved.details.contentHash);
		assert.equal(JSON.stringify(request).includes("1. Implement safely"), false);
		assert.match(JSON.stringify(request), /execute_plan/);

		const converted = await execute(h, "execute_plan", { objective: "Approved handoff" });
		assert.match(converted.content[0].text, /Approved plan converted to goal/);
	} finally { h.cleanup(); }
});

test("continue, save-only, dismissal, and headless saves never manufacture approval", async () => {
	const continueReview = harness({ hasUI: true, selections: [CONTINUE_CHOICE], editorAnswers: ["Please simplify step two."] });
	try {
		await execute(continueReview, "start_plan", { topic: "Continue review" });
		const saved = await execute(continueReview, "save_plan", { plan: "1. Wait" });
		assert.equal(saved.details.decision, "continue");
		assert.equal(continueReview.sentMessages.length, 0);
		assert.equal(continueReview.sentUserMessages.length, 1);
		assert.equal(continueReview.sentUserMessages[0].message, "Please simplify step two.");
		await assert.rejects(execute(continueReview, "execute_plan", {}), /explicit approval/);
	} finally { continueReview.cleanup(); }

	for (const choice of [SAVE_ONLY_CHOICE, undefined]) {
		const h = harness({ hasUI: true, selections: [choice] });
		try {
			await execute(h, "start_plan", { topic: `No approval ${choice ?? "dismiss"}` });
			const saved = await execute(h, "save_plan", { plan: "1. Wait" });
			assert.equal(saved.details.decision, "save-only");
			assert.equal(h.sentMessages.length, 0);
			assert.equal(h.sentUserMessages.length, 0);
			await assert.rejects(execute(h, "execute_plan", {}), /explicit approval/);
		} finally { h.cleanup(); }
	}

	const headless = harness();
	try {
		await execute(headless, "start_plan", { topic: "Headless save" });
		const saved = await execute(headless, "save_plan", { plan: "1. Wait" });
		assert.equal(saved.details.decision, "save-only");
		assert.equal(headless.sentMessages.length, 0);
		await assert.rejects(execute(headless, "execute_plan", {}), /headless execution fails closed/);
	} finally { headless.cleanup(); }
});
