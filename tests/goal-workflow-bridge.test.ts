import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import goalExtension from "../extensions/goal.ts";
import { createGoal } from "../extensions/goal-record.ts";
import {
	buildGoalWorkflowSnapshot,
	GOAL_WORKFLOW_CHECKPOINT_REQUEST,
	GOAL_WORKFLOW_CHECKPOINT_RESPONSE,
	GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION,
	GOAL_WORKFLOW_COMPLETION_GATE_REQUEST,
	GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE,
	GOAL_WORKFLOW_HOST_READY,
	GOAL_WORKFLOW_LIFECYCLE_ABORTED,
	GOAL_WORKFLOW_LIFECYCLE_PAUSED,
	GOAL_WORKFLOW_LIFECYCLE_RESUMED,
	GOAL_WORKFLOW_SNAPSHOT_REQUEST,
	GOAL_WORKFLOW_SNAPSHOT_RESPONSE,
	MAX_WORKFLOW_COMPLETION_GATE_REASON_LENGTH,
	MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH,
	MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH,
	parseCompletionGateRequest,
	parseCompletionGateResponse,
	requestCompletionGates,
	type GoalWorkflowCompletionGateRequest,
	type GoalWorkflowSnapshot,
} from "../extensions/goal-workflow-protocol.ts";
import { createPlan, revisePlan } from "../extensions/plan-record.ts";
import { readGoalLedger } from "../extensions/goal-ledger.ts";
import { goalsDirectoryForContext, parseGoalFile, writeActiveGoalFile } from "../extensions/storage/goal-files.ts";
import { archivePlanFile, writeActivePlanFile } from "../extensions/storage/plan-files.ts";

class TestEvents {
	private handlers = new Map<string, Set<(data: unknown) => void>>();
	on(channel: string, handler: (data: unknown) => void): () => void {
		const handlers = this.handlers.get(channel) ?? new Set();
		handlers.add(handler);
		this.handlers.set(channel, handlers);
		return () => handlers.delete(handler);
	}
	emit(channel: string, data: unknown): void {
		for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(data);
	}
	handlerCount(channel: string): number {
		return this.handlers.get(channel)?.size ?? 0;
	}
}

function makeSnapshot(): GoalWorkflowSnapshot {
	return { version: 1, goalId: "g1", status: "active", revision: 1, contentHash: "a".repeat(64) };
}

function harness() {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-workflow-"));
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const handlers = new Map<string, Function[]>();
	const entries: Array<{ type: string; customType: string; data: unknown }> = [];
	const messages: any[] = [];
	const events = new TestEvents();
	let activeTools: string[] = [];
	let failNextAppendEntry = false;
	const pi = {
		events,
		registerTool(def: any) { tools.set(def.name, def); },
		registerCommand(name: string, def: any) { commands.set(name, def); },
		registerMessageRenderer() {},
		on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
		appendEntry(customType: string, data: unknown) {
			if (failNextAppendEntry) {
				failNextAppendEntry = false;
				throw new Error("appendEntry failed");
			}
			entries.push({ type: "custom", customType, data });
		},
		getActiveTools() { return activeTools; },
		setActiveTools(value: string[]) { activeTools = value; },
		sendMessage(message: unknown) { messages.push(message); }, sendUserMessage() {},
	};
	const ctx = {
		cwd, hasUI: false, mode: "rpc",
		ui: { notify() {}, setStatus() {}, setWidget() {}, onTerminalInput() { return () => {}; }, confirm: async () => false, theme: { fg: (_n: string, text: string) => text } },
		sessionManager: { getBranch: () => entries, getEntries: () => entries, getCwd: () => cwd, getSessionId: () => "workflow" },
		getSystemPrompt: () => "BASE", isIdle: () => true, hasPendingMessages: () => false, abort() {},
	};
	goalExtension(pi as any);
	return {
		cwd, tools, commands, handlers, entries, messages, events, ctx: ctx as any,
		async start() { await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx); },
		async shutdown() { await handlers.get("session_shutdown")?.[0]?.({}, ctx); },
		async execute(name: string, params: Record<string, unknown>, signal?: AbortSignal) { return tools.get(name).execute("call", params, signal, undefined, ctx); },
		failNextAppendEntry() { failNextAppendEntry = true; },
		cleanup() { rmSync(cwd, { recursive: true, force: true }); },
	};
}

function seedGoal(h: ReturnType<typeof harness>, changes: Record<string, unknown> = {}) {
	return writeActiveGoalFile(h.ctx, { ...createGoal({ objective: "Bridge goal", autoContinue: true, sisyphus: false }), skipAuditor: true, ...changes });
}

function activeGoal(ctx: { cwd: string; sessionManager?: { getSessionId?: () => string } }) {
	const goals = path.join(ctx.cwd, goalsDirectoryForContext(ctx));
	const name = readdirSync(goals).find((item) => item.startsWith("active_goal_"));
	return name ? parseGoalFile(path.join(goals, name)) : null;
}

async function nextEvent(events: TestEvents, channel: string, trigger: () => void): Promise<any> {
	return new Promise((resolve) => {
		const off = events.on(channel, (value) => { off(); resolve(value); });
		trigger();
	});
}

test("snapshot validates the exact archived source-plan tuple and exposes no private approval data", () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-source-snapshot-"));
	try {
		let plan = writeActivePlanFile({ cwd }, createPlan("Source plan"));
		plan = writeActivePlanFile({ cwd }, revisePlan(plan, { plan: "1. Implement", status: "awaiting_approval" }));
		const archived = archivePlanFile({ cwd }, plan);
		const base = createGoal({ objective: "Secret objective", autoContinue: true, sisyphus: false });
		const exact = writeActiveGoalFile({ cwd }, {
			...base,
			sourcePlanId: archived.id,
			sourcePlanRevision: archived.revision,
			sourcePlanContentHash: archived.contentHash,
			sourcePlanPath: archived.archivedPath,
			verificationContract: "Run tests",
		});
		const valid = buildGoalWorkflowSnapshot(cwd, exact);
		assert.equal(valid.sourcePlan?.validation, "valid");
		assert.deepEqual(Object.keys(valid).sort(), ["checkpoint", "contentHash", "goalId", "revision", "sourcePlan", "status", "verificationContract", "version"].filter((key) => valid[key as keyof typeof valid] !== undefined).sort());
		assert.equal("objective" in valid, false);
		assert.equal("approval" in valid, false);

		assert.equal(buildGoalWorkflowSnapshot(cwd, { ...exact, sourcePlanRevision: exact.sourcePlanRevision! + 1 }).sourcePlan?.invalidReason, "archive_mismatch");
		assert.equal(buildGoalWorkflowSnapshot(cwd, { ...exact, sourcePlanContentHash: undefined }).sourcePlan?.invalidReason, "partial_tuple");
		assert.equal(buildGoalWorkflowSnapshot(cwd, { ...exact, sourcePlanPath: ".pi/plans/archived/plan_missing.md" }).sourcePlan?.invalidReason, "unsafe_or_missing_archive");

		let investigating = writeActivePlanFile({ cwd }, createPlan("Unapproved source"));
		investigating = writeActivePlanFile({ cwd }, revisePlan(investigating, { plan: "Still investigating", status: "investigating" }));
		const investigatingArchive = archivePlanFile({ cwd }, investigating);
		assert.equal(buildGoalWorkflowSnapshot(cwd, {
			...exact,
			sourcePlanId: investigatingArchive.id,
			sourcePlanRevision: investigatingArchive.revision,
			sourcePlanContentHash: investigatingArchive.contentHash,
			sourcePlanPath: investigatingArchive.archivedPath,
		}).sourcePlan?.invalidReason, "archive_not_approved");
	} finally { rmSync(cwd, { recursive: true, force: true }); }
});

test("source-plan validation rejects symlinked archive ancestors", () => {
	for (const ancestor of [".pi", ".pi/plans", ".pi/plans/archived"]) {
		const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-source-symlink-"));
		try {
			let plan = writeActivePlanFile({ cwd }, createPlan("Source plan"));
			plan = writeActivePlanFile({ cwd }, revisePlan(plan, { plan: "1. Implement", status: "awaiting_approval" }));
			const archived = archivePlanFile({ cwd }, plan);
			const exact = writeActiveGoalFile({ cwd }, {
				...createGoal({ objective: "Source goal", autoContinue: true, sisyphus: false }),
				sourcePlanId: archived.id,
				sourcePlanRevision: archived.revision,
				sourcePlanContentHash: archived.contentHash,
				sourcePlanPath: archived.archivedPath,
			});
			assert.equal(buildGoalWorkflowSnapshot(cwd, exact).sourcePlan?.validation, "valid");

			const linkPath = path.join(cwd, ancestor);
			const targetPath = `${linkPath}-real`;
			renameSync(linkPath, targetPath);
			symlinkSync(targetPath, linkPath, "dir");
			const snapshot = buildGoalWorkflowSnapshot(cwd, exact);
			assert.equal(snapshot.sourcePlan?.validation, "invalid", ancestor);
			assert.equal(snapshot.sourcePlan?.invalidReason, "unsafe_or_missing_archive", ancestor);
		} finally { rmSync(cwd, { recursive: true, force: true }); }
	}
});

test("event checkpoint requires exact CAS fingerprint and responds asynchronously with the new snapshot", async () => {
	const h = harness();
	try {
		const goal = seedGoal(h);
		await h.start();
		const response = await nextEvent(h.events, GOAL_WORKFLOW_CHECKPOINT_RESPONSE, () => h.events.emit(GOAL_WORKFLOW_CHECKPOINT_REQUEST, {
			version: 1, requestId: "checkpoint-1", goalId: goal.id,
			expectedRevision: goal.revision, expectedContentHash: goal.contentHash,
			summary: "Phase verified", nextAction: "Run final check",
		}));
		assert.equal(response.ok, true);
		assert.equal(response.snapshot.checkpoint.summary, "Phase verified");
		assert.ok(response.snapshot.revision > goal.revision!);
		assert.equal(activeGoal(h.ctx)?.checkpoint?.nextAction, "Run final check");
		assert.ok(h.entries.some((entry) => entry.customType === "pi-goal-state"));

		const stale = await nextEvent(h.events, GOAL_WORKFLOW_CHECKPOINT_RESPONSE, () => h.events.emit(GOAL_WORKFLOW_CHECKPOINT_REQUEST, {
			version: 1, requestId: "checkpoint-stale", goalId: goal.id,
			expectedRevision: goal.revision, expectedContentHash: goal.contentHash,
			summary: "Stale", nextAction: "Must fail",
		}));
		assert.equal(stale.ok, false);
		assert.match(stale.error, /expected revision\/contentHash/);
	} finally { h.cleanup(); }
});

test("checkpoint reports the committed snapshot when appendEntry notification fails", async () => {
	const h = harness();
	try {
		const goal = seedGoal(h);
		await h.start();
		h.failNextAppendEntry();
		const response = await nextEvent(h.events, GOAL_WORKFLOW_CHECKPOINT_RESPONSE, () => h.events.emit(GOAL_WORKFLOW_CHECKPOINT_REQUEST, {
			version: 1, requestId: "checkpoint-append-failure", goalId: goal.id,
			expectedRevision: goal.revision, expectedContentHash: goal.contentHash,
			summary: "Durably committed", nextAction: "Continue from committed state",
		}));
		assert.equal(response.ok, true);
		assert.equal(response.snapshot.checkpoint.summary, "Durably committed");
		assert.equal(activeGoal(h.ctx)?.checkpoint?.summary, "Durably committed");
	} finally { h.cleanup(); }
});

test("snapshot preserves the no-focused-goal success shape and shutdown clears workflow context", async () => {
	const h = harness();
	try {
		await h.start();
		const empty = await nextEvent(h.events, GOAL_WORKFLOW_SNAPSHOT_RESPONSE, () => h.events.emit(GOAL_WORKFLOW_SNAPSHOT_REQUEST, {
			version: 1, requestId: "empty-snapshot",
		}));
		assert.deepEqual(empty, { version: 1, requestId: "empty-snapshot", ok: true });
		await h.shutdown();
		const closed = await nextEvent(h.events, GOAL_WORKFLOW_SNAPSHOT_RESPONSE, () => h.events.emit(GOAL_WORKFLOW_SNAPSHOT_REQUEST, {
			version: 1, requestId: "closed-snapshot",
		}));
		assert.equal(closed.ok, false);
		assert.match(closed.error, /No active pi-goal session/);
	} finally { h.cleanup(); }
});

test("lifecycle events emit once for successful pause/resume/abort and not for no-op pause", async () => {
	const h = harness();
	try {
		seedGoal(h);
		await h.start();
		const paused: any[] = [];
		const resumed: any[] = [];
		const aborted: any[] = [];
		h.events.on(GOAL_WORKFLOW_LIFECYCLE_PAUSED, (value) => paused.push(value));
		h.events.on(GOAL_WORKFLOW_LIFECYCLE_RESUMED, (value) => resumed.push(value));
		h.events.on(GOAL_WORKFLOW_LIFECYCLE_ABORTED, (value) => aborted.push(value));
		await h.commands.get("goal-pause").handler("", h.ctx);
		await h.commands.get("goal-pause").handler("", h.ctx);
		assert.equal(paused.length, 1);
		await h.commands.get("goal-resume").handler("", h.ctx);
		assert.equal(resumed.length, 1);
		await h.execute("abort_goal", { reason: "Obsolete" });
		assert.equal(aborted.length, 1);
		assert.equal(aborted[0].reason, "agent");
		assert.equal(aborted[0].action, "aborted");
	} finally { h.cleanup(); }
});

test("agent pause and user clear emit their successful lifecycle transitions", async () => {
	const agentPause = harness();
	try {
		seedGoal(agentPause);
		await agentPause.start();
		const paused: any[] = [];
		agentPause.events.on(GOAL_WORKFLOW_LIFECYCLE_PAUSED, (value) => paused.push(value));
		await agentPause.execute("pause_goal", { reason: "Need user input", suggestedAction: "Provide input" });
		assert.equal(paused.length, 1);
		assert.equal(paused[0].reason, "agent");
	} finally { agentPause.cleanup(); }

	const userClear = harness();
	try {
		seedGoal(userClear);
		await userClear.start();
		const aborted: any[] = [];
		userClear.events.on(GOAL_WORKFLOW_LIFECYCLE_ABORTED, (value) => aborted.push(value));
		await userClear.commands.get("goal-clear").handler("", userClear.ctx);
		assert.equal(aborted.length, 1);
		assert.equal(aborted[0].reason, "user");
		assert.equal(aborted[0].action, "cleared");
	} finally { userClear.cleanup(); }
});

test("completion gate helper approves all gates, rejects, times out, and preserves no-gate behavior", async () => {
	const events = new TestEvents();
	assert.deepEqual(await requestCompletionGates(events, [], makeSnapshot(), "verified", 5), { ok: true });
	events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
		const request = value as GoalWorkflowCompletionGateRequest;
		events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, { version: 1, requestId: request.requestId, gateId: request.gateId, approved: true });
	});
	assert.deepEqual(await requestCompletionGates(events, ["approve"], makeSnapshot(), "verified", 20), { ok: true });

	const rejectEvents = new TestEvents();
	rejectEvents.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
		const request = value as GoalWorkflowCompletionGateRequest;
		rejectEvents.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, { version: 1, requestId: request.requestId, gateId: request.gateId, approved: false, reason: "workflow still running" });
	});
	const rejected = await requestCompletionGates(rejectEvents, ["reject"], makeSnapshot(), "verified", 20);
	assert.equal(rejected.ok, false);
	assert.match(rejected.error ?? "", /workflow still running/);

	const timeout = await requestCompletionGates(new TestEvents(), ["silent"], makeSnapshot(), "verified", 5);
	assert.equal(timeout.ok, false);
	assert.match(timeout.error ?? "", /timeout.*silent/i);
});

test("completion gate responses bound reason length and malformed oversize responses fail closed", async () => {
	const reason = "r".repeat(MAX_WORKFLOW_COMPLETION_GATE_REASON_LENGTH);
	assert.ok(parseCompletionGateResponse({ version: 1, requestId: "r1", gateId: "g1", approved: false, reason }));
	assert.equal(parseCompletionGateResponse({ version: 1, requestId: "r1", gateId: "g1", approved: false, reason: `${reason}x` }), null);

	const events = new TestEvents();
	events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
		const request = value as GoalWorkflowCompletionGateRequest;
		events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, {
			version: 1, requestId: request.requestId, gateId: request.gateId, approved: true,
			reason: "x".repeat(MAX_WORKFLOW_COMPLETION_GATE_REASON_LENGTH + 1),
		});
	});
	const result = await requestCompletionGates(events, ["oversize"], makeSnapshot(), "verified", 5);
	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /timeout.*oversize/i);
});

test("completion request summaries accept exact boundaries and reject oversize payloads before emission", async () => {
	const verificationSummary = "v".repeat(MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH);
	const completionSummary = "c".repeat(MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH);
	const base = {
		version: 1,
		requestId: "bounded-request",
		gateId: "bounded-gate",
		snapshot: makeSnapshot(),
		verificationSummary,
		completionSummary,
	};
	assert.ok(parseCompletionGateRequest(base));
	assert.equal(parseCompletionGateRequest({ ...base, verificationSummary: `${verificationSummary}x` }), null);
	assert.equal(parseCompletionGateRequest({ ...base, completionSummary: `${completionSummary}x` }), null);

	const events = new TestEvents();
	const emitted: GoalWorkflowCompletionGateRequest[] = [];
	events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
		const request = value as GoalWorkflowCompletionGateRequest;
		emitted.push(request);
		events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, {
			version: 1, requestId: request.requestId, gateId: request.gateId, approved: true,
		});
	});
	assert.deepEqual(await requestCompletionGates(events, ["bounded-gate"], makeSnapshot(), verificationSummary, 20, undefined, completionSummary), { ok: true });
	assert.equal(emitted[0]?.verificationSummary.length, MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH);
	assert.equal(emitted[0]?.completionSummary?.length, MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH);

	emitted.length = 0;
	const rejected = await requestCompletionGates(events, ["bounded-gate"], makeSnapshot(), `${verificationSummary}x`, 20);
	assert.equal(rejected.ok, false);
	assert.match(rejected.error ?? "", /verification summary exceeds/i);
	assert.equal(emitted.length, 0);
	const completionRejected = await requestCompletionGates(events, ["bounded-gate"], makeSnapshot(), "verified", 20, undefined, `${completionSummary}x`);
	assert.equal(completionRejected.ok, false);
	assert.match(completionRejected.error ?? "", /completion summary exceeds/i);
	assert.equal(emitted.length, 0);
});

test("complete_goal schema and runtime enforce summary bounds", async () => {
	const h = harness();
	try {
		seedGoal(h);
		await h.start();
		const schema = h.tools.get("complete_goal").parameters;
		assert.equal(schema.properties.verificationSummary.maxLength, MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH);
		assert.equal(schema.properties.completionSummary.maxLength, MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH);
		await assert.rejects(h.execute("complete_goal", {
			status: "complete",
			verificationSummary: "v".repeat(MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH + 1),
		}), /verificationSummary.*must not exceed/i);
		await assert.rejects(h.execute("complete_goal", {
			status: "complete",
			verificationSummary: "verified",
			completionSummary: "c".repeat(MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH + 1),
		}), /completionSummary.*must not exceed/i);
		assert.equal(activeGoal(h.ctx)?.status, "active");
		const boundary = await h.execute("complete_goal", {
			status: "complete",
			verificationSummary: "v".repeat(MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH),
			completionSummary: "c".repeat(MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH),
		});
		assert.match(boundary.content[0].text, /Goal complete\./);
		assert.equal(activeGoal(h.ctx)?.status, "complete");
	} finally { h.cleanup(); }
});

test("completion gate request abort rejects and removes its response listener", async () => {
	const events = new TestEvents();
	const controller = new AbortController();
	const pending = requestCompletionGates(events, ["pending"], makeSnapshot(), "verified", 100, controller.signal);
	assert.equal(events.handlerCount(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE), 1);
	controller.abort();
	await assert.rejects(pending, (error: Error) => error.name === "AbortError");
	assert.equal(events.handlerCount(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE), 0);
});

test("host-ready handshake restores a gate registered before session_start regardless of handler order", async () => {
	const h = harness();
	try {
		seedGoal(h);
		h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, { version: 1, gateId: "early", action: "register" });
		h.events.on(GOAL_WORKFLOW_HOST_READY, () => {
			h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, { version: 1, gateId: "early", action: "register" });
		});
		let requests = 0;
		h.events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
			requests++;
			const request = value as GoalWorkflowCompletionGateRequest;
			h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, {
				version: 1, requestId: request.requestId, gateId: request.gateId, approved: true,
			});
		});
		await h.start();
		const result = await h.execute("complete_goal", { status: "complete", verificationSummary: "Tests passed" });
		assert.match(result.content[0].text, /Goal complete\./);
		assert.equal(requests, 1);
	} finally { h.cleanup(); }
});

test("registered completion gate is additional to complete_goal and no registration leaves behavior unchanged", async () => {
	for (const mode of ["approve", "reject", "none"] as const) {
		const h = harness();
		try {
			seedGoal(h);
			await h.start();
			if (mode !== "none") {
				h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, { version: 1, gateId: mode, action: "register" });
				h.events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
					const request = value as GoalWorkflowCompletionGateRequest;
					h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, {
						version: 1, requestId: request.requestId, gateId: request.gateId,
						approved: mode === "approve", reason: mode === "reject" ? "bound run incomplete" : undefined,
					});
				});
			}
			const result = await h.execute("complete_goal", { status: "complete", completionSummary: "Done", verificationSummary: "Tests passed" });
			if (mode === "reject") {
				assert.match(result.content[0].text, /external completion gate.*bound run incomplete/is);
				assert.equal(activeGoal(h.ctx)?.status, "active");
				assert.equal(h.messages.some((message) => /goal completed|approve this completion claim/i.test(String(message?.content))), false);
				const successEvents = readGoalLedger({ cwd: h.cwd }).events.filter((event) =>
					event.type === "goal_completed"
					|| event.type === "audit_skipped"
					|| (event.type === "audit_result" && event.verdict === "approved"));
				assert.deepEqual(successEvents, []);
			} else {
				assert.match(result.content[0].text, /Goal complete\./);
			}
		} finally { h.cleanup(); }
	}
});

test("completion accepts Pi tool contexts that are equivalent but not reference-identical to session_start", async () => {
	const h = harness();
	try {
		seedGoal(h);
		await h.start();
		const distinctToolContext = {
			...h.ctx,
			ui: { ...h.ctx.ui },
			sessionManager: { ...h.ctx.sessionManager },
		};
		assert.notEqual(distinctToolContext, h.ctx);
		const result = await h.tools.get("complete_goal").execute(
			"distinct-context-call",
			{ status: "complete", completionSummary: "Done", verificationSummary: "Tests passed" },
			undefined,
			undefined,
			distinctToolContext,
		);
		assert.match(result.content[0].text, /Goal complete\./);
	} finally { h.cleanup(); }
});

test("delayed gate approval cannot complete a concurrently mutated goal fingerprint", async () => {
	const h = harness();
	try {
		seedGoal(h);
		await h.start();
		h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, { version: 1, gateId: "delayed", action: "register" });
		h.events.on(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, (value) => {
			const request = value as GoalWorkflowCompletionGateRequest;
			const latest = activeGoal(h.ctx);
			assert.ok(latest);
			writeActiveGoalFile(h.ctx, {
				...latest,
				checkpoint: { summary: "Concurrent mutation", nextAction: "Re-verify", updatedAt: new Date().toISOString() },
			});
			setTimeout(() => h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, {
				version: 1, requestId: request.requestId, gateId: request.gateId, approved: true,
			}), 10);
		});
		await assert.rejects(h.execute("complete_goal", {
			status: "complete", completionSummary: "Done", verificationSummary: "Tests passed",
		}), /changed after external completion approval/i);
		assert.equal(activeGoal(h.ctx)?.status, "active");
		assert.equal(h.messages.some((message) => /goal completed|approve this completion claim/i.test(String(message?.content))), false);
		assert.equal(readGoalLedger({ cwd: h.cwd }).events.some((event) => event.type === "goal_completed" || (event.type === "audit_result" && event.verdict === "approved")), false);
	} finally { h.cleanup(); }
});

test("session closing stops fresh completion retries before auditor or gate work", async () => {
	const h = harness();
	try {
		seedGoal(h);
		await h.start();
		await h.shutdown();
		const beforeMessages = h.messages.length;
		const result = await h.execute("complete_goal", {
			status: "complete", completionSummary: "Done", verificationSummary: "Tests passed",
		});
		assert.equal(result.terminate, true);
		assert.match(result.content[0].text, /session is closing/i);
		assert.equal(h.messages.length, beforeMessages, "closing completion must not start an auditor");
		assert.equal(activeGoal(h.ctx)?.status, "active");
		const toolGate = await h.handlers.get("tool_call")?.[0]?.({ toolName: "complete_goal", args: {} }, h.ctx);
		assert.equal(toolGate?.block, true);
		assert.match(toolGate?.reason ?? "", /session is closing/i);
	} finally { h.cleanup(); }
});

test("shutdown finalizes an already committed completion exactly once", async () => {
	const h = harness();
	try {
		seedGoal(h);
		await h.start();
		const complete = await h.execute("complete_goal", {
			status: "complete", completionSummary: "Done", verificationSummary: "Tests passed",
		});
		assert.match(complete.content[0].text, /Goal complete\./);
		assert.equal(activeGoal(h.ctx)?.status, "complete");
		await h.shutdown();
		await h.shutdown();
		assert.equal(activeGoal(h.ctx), null);
		const archiveDir = path.join(h.cwd, goalsDirectoryForContext(h.ctx), "archived");
		assert.equal(readdirSync(archiveDir).filter((name) => name.startsWith("goal_")).length, 1);
	} finally { h.cleanup(); }
});

test("tool abort and session shutdown cancel pending gates without completing", async () => {
	for (const mode of ["tool", "shutdown"] as const) {
		const h = harness();
		try {
			seedGoal(h);
			await h.start();
			h.events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, { version: 1, gateId: mode, action: "register" });
			const controller = new AbortController();
			let completion!: Promise<any>;
			await nextEvent(h.events, GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, () => {
				completion = h.execute("complete_goal", {
					status: "complete", completionSummary: "Done", verificationSummary: "Tests passed",
				}, controller.signal);
			});
			if (mode === "tool") controller.abort();
			else await h.shutdown();
			await assert.rejects(completion, (error: Error) => error.name === "AbortError");
			assert.equal(activeGoal(h.ctx)?.status, "active");
			assert.equal(h.events.handlerCount(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE), 0);
		} finally { h.cleanup(); }
	}
});
