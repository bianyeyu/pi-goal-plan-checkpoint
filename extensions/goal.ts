import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, visibleWidth } from "@earendil-works/pi-tui";
import {
	footerStatus,
	formatDuration,
	formatTokenValue,
	statusLabel,
	truncateText,
} from "./goal-core.ts";
import {
	buildDraftConfirmationText,
	buildTweakConfirmationText,
	extractVerificationContract,
	goalDraftingPrompt,
	renderConfirmationTasks,
	validateGoalDraftProposal,
	type GoalDraftingFocus,
} from "./goal-draft.ts";
import {
	runGoalCompletionAuditor,
} from "./goal-auditor.ts";
import {
	goalSettingsPath,
	isAuditorEnabledByDefault,
	loadGoalSettings,
	loadGoalSettingsFileConfig,
	saveGoalSettingsFileConfig,
	type GoalSettings,
} from "./goal-settings.ts";
import {
	proposalDialogFailureMessage,
	registerQuestionnaireTools,
	shouldAutoConfirmProposal,
	showProposalDialog,
} from "./goal-questionnaire.ts";
import {
	ABORT_GOAL_TOOL_NAME,
	ACTIVE_GOAL_TOOL_NAMES,
	CHECKPOINT_GOAL_TOOL_NAME,
	COMPLETE_TASK_TOOL_NAME,
	CREATE_GOAL_TOOL_NAME,
	EXECUTE_PLAN_TOOL_NAME,
	PLAN_TOOL_NAMES,
	POST_STOP_ALLOWED_TOOLS,
	PROPOSE_DRAFT_TOOL_NAME,
	PROPOSE_TASK_LIST_TOOL_NAME,
	PROPOSE_TWEAK_TOOL_NAME,
	QUESTIONNAIRE_TOOL_NAME,
	QUESTION_TOOL_NAME,
	SAVE_PLAN_TOOL_NAME,
	SISYPHUS_STEP_TOOL_NAME,
	START_PLAN_TOOL_NAME,
	GOAL_PROGRESS_TOOL_NAMES,
	lifecycleToolNamesForGoalStatus,
	SKIP_TASK_TOOL_NAME,
} from "./goal-tool-names.ts";
import {
	asRecord,
	cloneGoal,
	createGoal,
	goalFocusDetails,
	normalizeGoalRecord,
	normalizeGoalFocusEntry,
	normalizeTaskItem,
	nowIso,
	type AssistantMessageLike,
	type DraftingFocus,
	type GoalFocusEntry,
	type GoalFocusReason,
	type GoalCreationConfig,
	type GoalEventDetails,
	type GoalEventKind,
	type GoalRecord,
	type GoalStateEntry,
	type GoalStatus,
	type StopReason,
	type GoalTask,
	type GoalTaskList,
} from "./goal-record.ts";
import { buildCompactionSummary } from "./goal-compaction.ts";
import { ProviderErrorBreaker } from "./goal-error-breaker.ts";
import {
	archiveActiveGoalFileCas,
	archiveGoalFile,
	atomicWriteGoalFile,
	ensureDirectory,
	GOALS_DIR,
	mergeGoalPromptFromDisk,
	migrateActiveGoalIntoSession,
	readActiveGoalPool,
	readCompletedActiveGoalFiles,
	safeUnlinkGoalFile,
	sanitizeGoalPaths,
	serializeGoalFile,
	mutateActiveGoalFileCas,
	writeActiveGoalFile,
} from "./storage/goal-files.ts";
import {
	buildGoalListText,
	buildUnfocusedOpenGoalsSummary,
	focusedGoalFromPool,
	goalSelectorLabel,
	mergeFocusedGoalWithDisk,
	openGoalsFromPool,
	otherOpenGoalCount,
	resolveSessionFocus,
} from "./goal-pool.ts";
import {
	continuationPrompt,
	goalPrompt,
	goalTweakDraftingPrompt,
	staleContinuationPrompt,
	unfocusedOpenGoalsPrompt,
	untrustedObjectiveBlock,
} from "./prompts/goal-prompts.ts";
import { planModePrompt, planStatusText } from "./prompts/plan-prompts.ts";
import {
	createPlan,
	MAX_PLAN_LENGTH,
	revisePlan,
	samePlanRevision,
	type PlanRecord,
} from "./plan-record.ts";
import { PLAN_SESSION_STATE_ENTRY, planSessionReference, planSessionState } from "./plan-session-state.ts";
import {
	archivePlanFile,
	archivedPlanPathFor,
	readLatestActivePlan,
	withPlanLock,
	writeActivePlanFile,
} from "./storage/plan-files.ts";
import { buildGoalRunningNotification } from "./widgets/goal-notifications.ts";
import { GoalWidgetComponent, type AuditorWidgetProgress } from "./widgets/goal-widget.ts";
import { showEscapeDialog, type EscapeDialogResult } from "./widgets/goal-escape-dialog.ts";
import { showTaskListOverlay } from "./widgets/task-list-overlay.ts";
import { showPlanReviewDialog } from "./widgets/plan-review-dialog.ts";
import {
	buildGoalWorkflowSnapshot,
	GOAL_WORKFLOW_CHECKPOINT_REQUEST,
	GOAL_WORKFLOW_CHECKPOINT_RESPONSE,
	GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION,
	GOAL_WORKFLOW_HOST_READY,
	GOAL_WORKFLOW_LIFECYCLE_ABORTED,
	GOAL_WORKFLOW_LIFECYCLE_PAUSED,
	GOAL_WORKFLOW_LIFECYCLE_RESUMED,
	GOAL_WORKFLOW_SNAPSHOT_REQUEST,
	GOAL_WORKFLOW_SNAPSHOT_RESPONSE,
	MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH,
	MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH,
	parseCheckpointRequest,
	parseCompletionGateRegistration,
	parseSnapshotRequest,
	requestCompletionGates,
	type GoalWorkflowLifecycleEvent,
	type GoalWorkflowSnapshot,
	type GoalWorkflowSnapshotResponse,
} from "./goal-workflow-protocol.ts";

import { goalSessionReference, goalSessionState } from "./goal-session-state.ts";
import {
	abortGoalCommandMessage,
	buildAbortedByAgentGoal,
	buildCompletionReport,
	buildGoalCreatedReport,
	buildPausedByAgentGoal,
	buildTaskSummary,
	clearGoalCommandMessage,
	shouldArmPostCompactReminder,
	shouldInjectPostCompactReminder,
	taskCompletionBlockWarning,
	validateGoalAbort,
	validateGoalCompletion,
	validatePauseGoal,
	checkSubtasksComplete,
	findSubtaskDepthViolation,
	findTaskInTree,
	skipAllSubtasks,
	updateTaskInTree,
	validateResumeGoal,
	validateTaskCompletion,
	validateTaskListProposal,
	validateTaskSkip,
	validateVerificationSummary,
} from "./goal-policy.ts";

const STATE_ENTRY = "pi-goal-state";
const FOCUS_ENTRY = "pi-goal-focus";
const GOAL_EVENT_ENTRY = "pi-goal-event";
const GOAL_AUDIT_ENTRY = "pi-goal-audit-event";
const COMPLETE_STATUS = "complete";
const CONTINUATION_IDLE_RETRY_MS = 50;
const STATUS_REFRESH_MS = 1000;
const MAX_INITIAL_TASKS = 50;
const MAX_PLAN_TOPIC_LENGTH = 1_000;
const MAX_PLAN_OBJECTIVE_LENGTH = 2_000;
const MAX_PLAN_REVIEW_FEEDBACK_LENGTH = 10_000;
const PLAN_EXECUTE_REQUEST_ENTRY = "pi-goal-plan-execute-request";
const PLAN_EXECUTE_REQUEST_VERSION = 1;
type PlanSaveDecision = "approve" | "continue" | "save-only";

function isClearPlanApproval(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > 120) return false;
	const english = trimmed.toLowerCase().replace(/[.!]+$/g, "").trim();
	if (/^(?:approve|approved|i approve(?: this| the)? plan|this plan is approved|looks good(?: to me)?(?:,? (?:proceed|go ahead|execute|implement|ship it))?|yes(?:,? (?:please )?(?:proceed|go ahead|execute|implement|do it|ship it))?|(?:please )?(?:proceed|go ahead)(?: with the plan)?|execute (?:it|the plan)|implement (?:it|the plan)|ship it|you can proceed|let's proceed)$/.test(english)) return true;
	const chinese = trimmed.replace(/[\s，。！？!,.]/g, "");
	return new Set([
		"批准计划", "批准这个计划", "我批准这个计划", "同意执行这个计划",
		"同意开始执行", "可以按计划实施", "按计划执行", "开始执行",
	]).has(chinese);
}

function boundedPlanObjective(plan: PlanRecord): string {
	const prefix = `Execute the approved plan for: ${plan.topic}`;
	const body = plan.plan?.trim() ?? "";
	const combined = body ? `${prefix}\n\n${body}` : prefix;
	if (combined.length <= MAX_PLAN_OBJECTIVE_LENGTH) return combined;
	return `${combined.slice(0, MAX_PLAN_OBJECTIVE_LENGTH - 24).trimEnd()}\n\n[See linked plan file]`;
}

function sourcePlanMatches(goal: GoalRecord, plan: PlanRecord): boolean {
	if (goal.sourcePlanId !== plan.id) return false;
	const legacyIdOnly = goal.sourcePlanRevision === undefined && goal.sourcePlanContentHash === undefined;
	return legacyIdOnly || (
		goal.sourcePlanRevision === plan.revision
		&& goal.sourcePlanContentHash === plan.contentHash
	);
}
/**
 * Tools that count as "real work" toward the active goal. If a non-tool-use
 * turn ends without any of these having been called, we DO NOT queue the next
 * autoContinue — the agent was just chatting. This stops infinite chat loops.
 */
const GOAL_PROGRESS_TOOL_SET = new Set<string>(GOAL_PROGRESS_TOOL_NAMES);


/**
 * Tools that are NEVER blocked by the post-stop in-turn block. After pause_goal,
 * abort_goal, or complete_goal fires, the agent should
 * yield the turn; we block all subsequent tool calls except these read-only inspections.
 */
const POST_STOP_ALLOWED_TOOL_SET = new Set<string>(POST_STOP_ALLOWED_TOOLS);

/**
 * When non-null, /goal-tweak drafting is in progress for this goal id and the
 * agent is allowed to call propose_goal_tweak. Cleared after the tweak is applied
 * or when a user-driven turn arrives without a tweak follow-through. This is
 * the schema-level affordance gate that prevents the agent from "tweaking" via
 * arbitrary write/edit calls.
 */
let tweakDraftingFor: string | null = null;

/**
 * Thin session-local confirmation intent for /goals and /sisyphus.
 * It protects mode consistency and user confirmation without turning drafting
 * into a separate long-running runtime state machine.
 */
interface GoalConfirmationIntent {
	focus: GoalDraftingFocus;
	originalTopic: string;
	startedAt: number;
}
let confirmationIntent: GoalConfirmationIntent | null = null;


// ---------- summaries ----------

function usageLines(goal: GoalRecord): string[] {
	return [
		`Time spent: ${formatDuration(goal.usage.activeSeconds)}`,
		`Tokens used: ${formatTokenValue(goal.usage.tokensUsed)}`,
	];
}

function detailedSummary(goal: GoalRecord | null): string {
	if (!goal) return "No goal is set. Use /goals <topic> or /sisyphus <topic> to discuss, or /goals-set <objective> / /sisyphus-set <objective> to start immediately.";
	const lines = [
		`Goal: ${goal.objective}`,
		`Status: ${statusLabel(goal)}`,
		`Auto-continue: ${goal.autoContinue ? "on" : "off"}`,
		...usageLines(goal),
	];
	if (goal.sisyphus) {
		lines.push("Mode: Sisyphus (prompt/criteria variant; shared goal lifecycle)");
	}
	if (goal.taskList) {
		const taskSummary = buildTaskSummary(goal.taskList);
		lines.push(`Tasks: ${taskSummary}`);
		// Find first pending task at any depth (BFS)
		const queue = [...(goal.taskList.tasks ?? [])];
		let firstPending: { id: string; title: string } | undefined;
		while (queue.length > 0 && !firstPending) {
			const t = queue.shift()!;
			if (t.status === "pending") firstPending = t;
			else if (t.subtasks) queue.push(...t.subtasks);
		}
		if (firstPending) {
			lines.push(`Next pending task: ${firstPending.id} — ${firstPending.title}`);
		}
	}
	if (goal.checkpoint) {
		lines.push(`Checkpoint: ${goal.checkpoint.summary}`);
		lines.push(`Next action: ${goal.checkpoint.nextAction}`);
	}
	if (goal.activePath) lines.push(`File: ${goal.activePath}`);
	if (goal.archivedPath) lines.push(`Archive: ${goal.archivedPath}`);
	if (goal.stopReason) lines.push(`Stop reason: ${goal.stopReason}`);
	if (goal.pauseReason) lines.push(`Agent pause reason: ${goal.pauseReason}`);
	if (goal.pauseSuggestedAction) lines.push(`Agent suggests: ${goal.pauseSuggestedAction}`);
	return lines.join("\n");
}

function oneLineSummary(goal: GoalRecord | null): string {
	if (!goal) return "No goal is set.";
	const tail = goal.usage.tokensUsed > 0 ? ` [${formatTokenValue(goal.usage.tokensUsed).split(" ")[0]}]` : "";
	return `${statusLabel(goal)}${tail} - ${truncateText(goal.objective)}`;
}

// ---------- entry / render helpers ----------

function goalDetails(goal: GoalRecord | null): GoalStateEntry {
	return { version: 3, goal: goal ? cloneGoal(goal) : null };
}

function renderGoalResult(result: { details?: unknown; content: Array<{ type: string; text?: string }> }, theme: Theme): Text {
	const first = result.content.find((item) => item.type === "text" && typeof item.text === "string");
	const firstText = first?.text ?? "";
	const details = result.details as GoalStateEntry | undefined;
	if (!details || typeof details !== "object" || !("goal" in details)) {
		return new Text(firstText, 0, 0);
	}
	if (
		firstText.startsWith("Goal audit ")
		|| firstText.startsWith("Goal completion rejected")
		|| firstText.startsWith("Goal complete.")
		|| firstText.startsWith("Goal paused.")
		|| firstText.startsWith("Goal aborted.")
		|| firstText.startsWith("Goal confirmed and created.")
	) {
		return new Text(firstText, 0, 0);
	}
	return new Text(theme.fg("accent", "Goal ") + theme.fg("muted", oneLineSummary(details.goal)), 0, 0);
}

function normalizeGoalEventDetails(value: unknown): GoalEventDetails {
	const raw = asRecord(value);
	const kind: GoalEventKind = raw?.kind === "stale" ? "stale" : raw?.kind === "drafting" ? "drafting" : "checkpoint";
	const goalId = typeof raw?.goalId === "string" ? raw.goalId : "unknown";
	const focus: DraftingFocus | undefined = raw?.focus === "sisyphus" ? "sisyphus" : raw?.focus === "goal" ? "goal" : undefined;
	const status = raw?.status === "active" || raw?.status === "paused" || raw?.status === "complete" ? (raw.status as GoalStatus) : undefined;
	const currentStatus =
		raw?.currentStatus === "active" || raw?.currentStatus === "paused" || raw?.currentStatus === "complete"
			? (raw.currentStatus as GoalStatus)
			: raw?.currentStatus === null
				? null
				: undefined;
	return {
		kind,
		goalId,
		status,
		objective: typeof raw?.objective === "string" ? raw.objective : undefined,
		timestamp: typeof raw?.timestamp === "number" ? raw.timestamp : undefined,
		currentGoalId: typeof raw?.currentGoalId === "string" || raw?.currentGoalId === null ? raw.currentGoalId : undefined,
		currentStatus,
		focus,
	};
}

interface GoalAuditEventDetails {
	phase: "started" | "approved" | "rejected" | "skipped";
	goalId: string;
	auditor?: string;
}

function renderGoalEvent(message: { details?: GoalEventDetails }, options: { expanded: boolean }, theme: Theme): Text {
	const details = normalizeGoalEventDetails(message.details);
	const label =
		details.kind === "stale" ? "stale checkpoint"
			: details.kind === "drafting" ? (details.focus === "sisyphus" ? "sisyphus drafting" : "goal drafting")
				: "checkpoint";
	if (!options.expanded) {
		return new Text(theme.fg("customMessageLabel", "Goal ") + theme.fg("customMessageText", label), 0, 0);
	}
	const lines = [`Status: ${details.status === "active" ? "running" : details.status ?? "unknown"}`];
	if (details.objective) lines.push(`Objective: ${details.objective}`);
	lines.push(`Goal id: ${details.goalId}`);
	if (details.currentGoalId || details.currentStatus) {
		lines.push(`Current: ${details.currentGoalId ?? "none"}${details.currentStatus ? ` (${details.currentStatus})` : ""}`);
	}
	return new Text(
		theme.fg("customMessageLabel", `Goal ${label}`) + "\n" + theme.fg("customMessageText", lines.join("\n")),
		0,
		0,
	);
}

function renderGoalAuditEvent(message: { content?: unknown; details?: GoalAuditEventDetails }, _options: { expanded: boolean }, theme: Theme): Text {
	const phase = message.details?.phase ?? "started";
	const label = phase === "approved" ? "approved" : phase === "rejected" ? "rejected" : phase === "skipped" ? "skipped" : "started";
	const content = typeof message.content === "string" ? message.content : `Goal audit ${label}.`;
	return new Text(
		theme.fg("customMessageLabel", `Goal audit ${label}`) + "\n" + theme.fg("customMessageText", content),
		0,
		0,
	);
}

function extractGoalIdFromInjectedMessage(text: string): string | null {
	// Drafting messages (new goal, sisyphus, or tweak) have no continuation goalId and
	// must never be treated as stale-continuation triggers.
	if (/^\[GOAL (?:DRAFTING|TWEAK DRAFTING)\b/.test(text)) return null;
	// Phase 5 C1: structured outer marker `<pi_goal_continuation goal_id="..." kind="...">`.
	// Borrowed from pi-codex-goal. More robust than bare bracket text because
	// the angle brackets + attributes are nearly impossible for users to type
	// by accident, and the structure is grep-able / parse-able by external tooling.
	const xmlMatch = text.match(/^<pi_goal_continuation\s+goal_id=\"([^\"]+)\"/);
	if (xmlMatch) return xmlMatch[1] ?? null;
	const match = text.match(/^\[(?:GOAL CHECKPOINT|GOAL CONTINUATION|GOAL STALE) goalId=([^\]\s]+)\]/);
	return match?.[1] ?? null;
}

function goalEventMessageId(message: { customType?: string; details?: unknown; content?: unknown }): string | null {
	if (message.customType !== GOAL_EVENT_ENTRY) return null;
	const details = asRecord(message.details);
	// Drafting messages never correspond to a real goal id; they must not be staleness-checked.
	if (details?.kind === "drafting") return null;
	const goalId = details && typeof details.goalId === "string" ? details.goalId : null;
	if (goalId) return goalId;
	return typeof message.content === "string" ? extractGoalIdFromInjectedMessage(message.content) : null;
}

function isAbortedAssistantMessage(message: unknown): boolean {
	const raw = asRecord(message);
	return raw?.role === "assistant" && raw.stopReason === "aborted";
}

function isToolUseAssistantMessage(message: unknown): boolean {
	const raw = asRecord(message);
	return raw?.role === "assistant" && raw.stopReason === "toolUse";
}

function hasAbortedAssistantMessage(messages: unknown[]): boolean {
	return messages.some(isAbortedAssistantMessage);
}

function usageChannelTokens(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	return Math.max(0, Math.trunc(value));
}

function assistantTurnTokens(message: unknown): number {
	const raw = asRecord(message);
	if (!raw || raw.role !== "assistant") return 0;
	const usage = asRecord(raw.usage);
	if (!usage) return 0;
	return usageChannelTokens(usage.input) + usageChannelTokens(usage.output);
}

function normalizeDirectTasks(value: unknown): GoalTask[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const tasks = value
		.map((item) => item && typeof item === "object" ? normalizeTaskItem(item as Record<string, unknown>) : undefined)
		.filter((task): task is GoalTask => Boolean(task));
	return tasks.length > 0 ? tasks : undefined;
}

function firstDuplicateTaskId(tasks: GoalTask[]): string | undefined {
	const seen = new Set<string>();
	const queue = [...tasks];
	while (queue.length > 0) {
		const task = queue.shift()!;
		if (seen.has(task.id)) return task.id;
		seen.add(task.id);
		if (task.subtasks) queue.push(...task.subtasks);
	}
	return undefined;
}

function isMeaningfulProgressToolCall(toolName: string, args: unknown): boolean {
	if (!GOAL_PROGRESS_TOOL_SET.has(toolName)) return false;
		if (toolName === "read") {
			const path = asRecord(args)?.path;
			if (typeof path === "string" && (path === ".pi/goals" || path.startsWith(".pi/goals/"))) return false;
		}
		if (toolName === "bash") {
			const command = asRecord(args)?.command;
			if (typeof command === "string" && /^\s*echo\b/.test(command)) return false;
		}
	return true;
}

// ---------- extension entry point ----------

export default function goalExtension(pi: ExtensionAPI): void {
	let goalsById = new Map<string, GoalRecord>();
	let focusedGoalId: string | null = null;
	const state = {
		get goal(): GoalRecord | null {
			return focusedGoalFromPool(goalsById, focusedGoalId);
		},
		set goal(next: GoalRecord | null) {
			if (next) {
				goalsById.set(next.id, next);
				focusedGoalId = next.id;
				return;
			}
			if (focusedGoalId) goalsById.delete(focusedGoalId);
			focusedGoalId = null;
		},
	};
	let activePlan: PlanRecord | null = null;
	let planApproval: { planId: string; revision: number; contentHash: string; source: "user-turn" | "command" | "ui" } | null = null;
	let reviewedPlanRevision: { planId: string; revision: number; contentHash: string } | null = null;
	let continuationQueuedFor: string | null = null;
	let continuationScheduledFor: string | null = null;
	let continuationTimer: ReturnType<typeof setTimeout> | null = null;
	let runningGoalId: string | null = null;
	const providerErrorBreaker = new ProviderErrorBreaker();
	let terminalInputUnsubscribe: (() => void) | null = null;
	let statusRefreshTimer: ReturnType<typeof setInterval> | null = null;
	let statusRefreshCtx: ExtensionContext | null = null;
	let auditProgress: AuditorWidgetProgress | null = null;
	let auditAnimationTimer: ReturnType<typeof setInterval> | null = null;
	let auditAbortController: AbortController | null = null;
	let showingEscapeDialog = false;
	let debugMode = false;
	let debugGoalCounter = 0;
	let debugMockAuditTimer: ReturnType<typeof setInterval> | null = null;
	let workflowCtx: ExtensionContext | null = null;
	let workflowSessionGeneration = 0;
	let workflowSessionClosing = true;
	let workflowSessionAbortController: AbortController | null = null;
	const completionGateIds = new Set<string>();
	// Pi always supplies events; the fallback keeps older lightweight test/API mocks compatible.
	const workflowEvents = (pi as ExtensionAPI & { events?: ExtensionAPI["events"] }).events ?? {
		emit() {},
		on() { return () => {}; },
	};
	const DEBUG_GOALS_DIR = ".pi/goals/debug";

	function appendGoalState(goal: GoalRecord | null): void {
		pi.appendEntry(STATE_ENTRY, goalSessionState(goal));
	}

	function latestSessionPlanReference(ctx: ExtensionContext): ReturnType<typeof planSessionReference> {
		const entries = ctx.sessionManager.getBranch();
		for (let index = entries.length - 1; index >= 0; index--) {
			const entry = entries[index] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom" || entry.customType !== PLAN_SESSION_STATE_ENTRY) continue;
			const reference = planSessionReference(entry.data);
			if (reference !== undefined) return reference;
		}
		return undefined;
	}

	function sessionOwnsPlan(ctx: ExtensionContext, plan: PlanRecord): boolean {
		const reference = latestSessionPlanReference(ctx);
		return Boolean(reference
			&& reference.id === plan.id
			&& reference.revision === plan.revision
			&& reference.contentHash === plan.contentHash);
	}

	function markPlanReviewed(plan: PlanRecord): void {
		reviewedPlanRevision = { planId: plan.id, revision: plan.revision, contentHash: plan.contentHash };
	}

	function wasPlanReviewed(plan: PlanRecord): boolean {
		return reviewedPlanRevision?.planId === plan.id
			&& reviewedPlanRevision.revision === plan.revision
			&& reviewedPlanRevision.contentHash === plan.contentHash;
	}

	function clearPlanReview(): void {
		reviewedPlanRevision = null;
	}

	function workflowSnapshot(ctx: ExtensionContext): GoalWorkflowSnapshot | null {
		return state.goal ? buildGoalWorkflowSnapshot(ctx.cwd, state.goal) : null;
	}

	function emitWorkflowLifecycle(
		channel: string,
		ctx: ExtensionContext,
		goalId: string,
		reason: "user" | "agent",
		action?: "aborted" | "cleared",
		snapshot: GoalWorkflowSnapshot | null = workflowSnapshot(ctx),
	): void {
		const event: GoalWorkflowLifecycleEvent = {
			version: 1,
			eventId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
			goalId,
			reason,
			at: nowIso(),
			action,
			snapshot: snapshot ?? undefined,
		};
		workflowEvents.emit(channel, event);
	}

	workflowEvents.on(GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION, (value) => {
		const registration = parseCompletionGateRegistration(value);
		if (!registration) return;
		if (registration.action === "register") completionGateIds.add(registration.gateId);
		else completionGateIds.delete(registration.gateId);
	});

	workflowEvents.on(GOAL_WORKFLOW_SNAPSHOT_REQUEST, (value) => {
		const request = parseSnapshotRequest(value);
		if (!request) return;
		queueMicrotask(() => {
			const ctx = workflowCtx;
			let response: GoalWorkflowSnapshotResponse;
			try {
				if (!ctx) throw new Error("No active pi-goal session.");
				reconcileFocusedGoalFromDisk(ctx);
				const snapshot = workflowSnapshot(ctx);
				response = snapshot
					? { version: 1, requestId: request.requestId, ok: true, snapshot }
					: { version: 1, requestId: request.requestId, ok: true };
			} catch (error) {
				response = { version: 1, requestId: request.requestId, ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			workflowEvents.emit(GOAL_WORKFLOW_SNAPSHOT_RESPONSE, response);
		});
	});

	workflowEvents.on(GOAL_WORKFLOW_CHECKPOINT_REQUEST, (value) => {
		const request = parseCheckpointRequest(value);
		if (!request) return;
		queueMicrotask(() => {
			const ctx = workflowCtx;
			let response: GoalWorkflowSnapshotResponse;
			try {
				if (!ctx) throw new Error("No active pi-goal session.");
				reconcileFocusedGoalFromDisk(ctx);
				if (!state.goal || state.goal.status !== "active") throw new Error("Checkpoint requires a focused active goal.");
				if (state.goal.id !== request.goalId || state.goal.revision !== request.expectedRevision || state.goal.contentHash !== request.expectedContentHash) {
					throw new Error("Checkpoint expected revision/contentHash does not match the focused goal.");
				}
				const expected = state.goal;
				const updatedAt = nowIso();
				state.goal = mutateActiveGoalFileCas(ctx, expected, (latest) => ({
					...latest,
					checkpoint: { summary: request.summary, nextAction: request.nextAction, updatedAt },
					updatedAt,
				}));
				const committedSnapshot = workflowSnapshot(ctx)!;
				// The CAS is already durable. Session/UI notification failures must not
				// turn the committed checkpoint into a false failure response.
				try { appendGoalState(state.goal); } catch { /* best effort */ }
				try { syncGoalTools(); } catch { /* best effort */ }
				try { updateUI(ctx); } catch { /* best effort */ }
				response = { version: 1, requestId: request.requestId, ok: true, snapshot: committedSnapshot };
			} catch (error) {
				response = { version: 1, requestId: request.requestId, ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			workflowEvents.emit(GOAL_WORKFLOW_CHECKPOINT_RESPONSE, response);
		});
	});

	// Per-turn flags reset in turn_start (#4, C9 fix).
	// goalWorkToolCalledThisTurn: tracks whether a real goal-work tool was called.
	//   If false at turn_end, we don't queue another autoContinue (empty chat turn).
	// turnStoppedFor: set by pause_goal / complete_goal / propose_goal_tweak
	//   after their successful execute. Once set, pi.on("tool_call") blocks all
	//   subsequent in-turn tool calls except POST_STOP_ALLOWED_TOOLS. This is the
	//   schema fix for "agent keeps writing files after pause_goal".
	// turnSeq: lightweight generation counter, incremented at each turn start.
	//   Used to scope turnStoppedFor so stale markers from prior turns or sessions
	//   cannot poison a resumed active goal.
	// checkpointGoalId: remembers the incoming goal id from queued continuations.
	//   When set but the goal is no longer active/autoContinue, work tools are blocked.
	let goalWorkToolCalledThisTurn = false;
	let turnSeq = 0;
	let turnStoppedFor: { goalId: string; turnSeq: number } | null = null;
	let checkpointGoalId: string | null = null;

	// #5 post-compaction resync: when a compaction just happened, the next agent
	// turn gets an extra reminder block. Set in session_compact, consumed
	// (cleared) in before_agent_start.
	let postCompactReminderPending = false;

	const accounting = {
		activeGoalId: null as string | null,
		lastAccountedAt: null as number | null,
	};

	const goalExecutionWorkTools = ["read", "bash", "edit", "write"] as const;

	function syncGoalTools(): void {
		try {
			const initialTools = pi.getActiveTools();
			if (!Array.isArray(initialTools)) {
				console.error("[pi-goal] syncGoalTools: pi.getActiveTools() did not return an array, got", typeof initialTools);
				return;
			}
			const active = new Set(initialTools);
			for (const name of goalExecutionWorkTools) active.add(name);
			active.delete(QUESTION_TOOL_NAME);
			active.delete(QUESTIONNAIRE_TOOL_NAME);
			for (const name of ACTIVE_GOAL_TOOL_NAMES) active.delete(name);
			const phase = confirmationIntent !== null ? "drafting" : tweakDraftingFor !== null ? "tweakDrafting" : "normal";
			const lifecycleTools = lifecycleToolNamesForGoalStatus(state.goal?.status, phase);
			for (const name of lifecycleTools) active.add(name);
			// Sisyphus is now a prompt/criteria style, not a separate step-counter
			// mechanism. Keep step_complete registered for legacy transcripts, but do
			// not expose it as an active work tool.
			active.delete(SISYPHUS_STEP_TOOL_NAME);
			// propose_goal_tweak is always available for active/paused goals via lifecycle tools.
			// During a /goal-tweak drafting flow, additionally expose question tools.
			if (state.goal && tweakDraftingFor === state.goal.id) {
				active.add(PROPOSE_TWEAK_TOOL_NAME);
				active.add(QUESTION_TOOL_NAME);
				active.add(QUESTIONNAIRE_TOOL_NAME);
			}
			// Outside of active/paused states, remove propose_goal_tweak
			if (!state.goal || state.goal.status === "complete") {
				active.delete(PROPOSE_TWEAK_TOOL_NAME);
			}

			// Keep direct natural-language creation and plan lifecycle tools stable.
			// Explicit user language is sufficient authorization; these tools do not
			// add an additional confirmation dialog.
			active.add(CREATE_GOAL_TOOL_NAME);
			for (const name of PLAN_TOOL_NAMES) active.add(name);
			// Preserve the legacy /goals and /sisyphus drafting flow for users who
			// explicitly choose it.
			active.add(PROPOSE_DRAFT_TOOL_NAME);
			if (confirmationIntent !== null || activePlan !== null) {
				active.add(QUESTION_TOOL_NAME);
				active.add(QUESTIONNAIRE_TOOL_NAME);
			} else if (state.goal?.status === "active") {
				for (const name of goalExecutionWorkTools) active.add(name);
				active.add(QUESTION_TOOL_NAME);
				active.add(QUESTIONNAIRE_TOOL_NAME);
			}
			// Only push when the set actually differs. syncGoalTools runs from several
			// events per turn (turn_start, before_agent_start, tool_execution_end, ...) and
			// usually recomputes an identical set. Pushing an unchanged set still makes pi
			// reassemble the system prompt, which breaks extensions that track prompt
			// provenance: pi-claude-bridge records the prompt at before_agent_start and
			// aborts the turn when the prompt finally used no longer matches it.
			const nextTools = Array.from(active);
			const currentSignature = [...initialTools].sort().join("\u0000");
			const nextSignature = [...nextTools].sort().join("\u0000");
			if (currentSignature !== nextSignature) {
				pi.setActiveTools(nextTools);
			}
		} catch (err) {
			console.error("[pi-goal] syncGoalTools error:", err instanceof Error ? err.message : String(err));
		}
	}

	function stopAuditAnimation(): void {
		if (auditAnimationTimer) {
			clearInterval(auditAnimationTimer);
			auditAnimationTimer = null;
		}
	}

	function abortAudit(ctx: ExtensionContext): void {
		if (!auditAbortController || !auditProgress) return;
		const settings = loadGoalSettingsFileConfig(ctx.cwd);
		auditAbortController.abort();
		auditAbortController = null;
		stopAuditAnimation();
		auditProgress = null;
		goalWidgetComponent?.invalidate();
		if (state.goal) {
		}
	}

	function stopStatusRefresh(): void {
		if (statusRefreshTimer) {
			clearInterval(statusRefreshTimer);
			statusRefreshTimer = null;
		}
		statusRefreshCtx = null;
	}

	function syncStatusRefresh(ctx: ExtensionContext): void {
		if (!ctx.hasUI || state.goal?.status !== "active") {
			stopStatusRefresh();
			return;
		}
		statusRefreshCtx = ctx;
		if (statusRefreshTimer) return;
		statusRefreshTimer = setInterval(() => {
			if (!statusRefreshCtx || state.goal?.status !== "active") {
				stopStatusRefresh();
				return;
			}
			const displayGoal = goalForDisplay();
			if (displayGoal) {
				const otherCount = otherOpenGoalCount(goalsById, focusedGoalId);
				statusRefreshCtx.ui.setStatus("goal", `${footerStatus(displayGoal)}${otherCount > 0 ? ` (+${otherCount} open)` : ""}`);
			}
			// Live-tick the above-editor widget so duration/tokens update.
			goalWidgetComponent?.update();
		}, STATUS_REFRESH_MS);
		statusRefreshTimer.unref?.();
	}

	function clearContinuationTimer(): void {
		if (continuationTimer) {
			clearTimeout(continuationTimer);
			continuationTimer = null;
		}
		continuationScheduledFor = null;
	}

	function clearContinuationState(): void {
		clearContinuationTimer();
		continuationQueuedFor = null;
	}

	function clearActiveAccounting(): void {
		accounting.activeGoalId = null;
		accounting.lastAccountedAt = null;
	}

	function advanceTurnSeq(): void {
		turnSeq += 1;
		if (turnStoppedFor?.turnSeq !== turnSeq) turnStoppedFor = null;
	}

	function currentTurnStoppedGoalId(): string | null {
		if (!turnStoppedFor) return null;
		if (turnStoppedFor.turnSeq !== turnSeq) {
			turnStoppedFor = null;
			return null;
		}
		return turnStoppedFor.goalId;
	}

	function closingCompletionResult(): {
		content: Array<{ type: "text"; text: string }>;
		details: GoalStateEntry;
		terminate: true;
	} {
		clearContinuationState();
		if (state.goal) turnStoppedFor = { goalId: state.goal.id, turnSeq };
		return {
			content: [{ type: "text", text: "Goal completion stopped because the session is closing." }],
			details: goalDetails(state.goal),
			terminate: true,
		};
	}

	function isActionableContinuationGoal(goalId: string | null | undefined): goalId is string {
		return !!goalId && state.goal?.id === goalId && state.goal.status === "active" && state.goal.autoContinue;
	}

	function isStaleCheckpointBlockedToolCall(toolName: string): boolean {
		return !POST_STOP_ALLOWED_TOOL_SET.has(toolName);
	}

	function clearStoppedRuntimeState(): void {
		clearContinuationState();
		clearActiveAccounting();
	}


	const activeGetGoalTurnsByGoalId = new Map<string, number>();

	function resetGetGoalNudgeState(goalId: string | null | undefined): void {
		if (goalId) {
			activeGetGoalTurnsByGoalId.delete(goalId);
		}
	}

	function openGoals(): GoalRecord[] {
		return openGoalsFromPool(goalsById);
	}

	function reconcileFocusedGoalFromDisk(ctx: ExtensionContext, opts: { preserveMemoryUsage?: boolean } = { preserveMemoryUsage: true }): boolean {
		const current = state.goal;
		const fresh = readActiveGoalPool(ctx);
		if (!focusedGoalId) {
			goalsById = fresh;
			return true;
		}
		const diskGoal = fresh.get(focusedGoalId) ?? null;
		if (!diskGoal) {
			if (current && !current.activePath) {
				goalsById = fresh;
				goalsById.set(current.id, current);
				focusedGoalId = current.id;
				return true;
			}
			goalsById = fresh;
			focusedGoalId = null;
			clearStoppedRuntimeState();
			if (current) resetGetGoalNudgeState(current.id);
			if (tweakDraftingFor !== null) tweakDraftingFor = null;
			syncGoalTools();
			updateUI(ctx);
			return false;
		}
		const reconciled = current && opts.preserveMemoryUsage !== false
			? mergeFocusedGoalWithDisk({ memoryGoal: current, diskGoal })
			: diskGoal;
		goalsById = fresh;
		goalsById.set(reconciled.id, reconciled);
		focusedGoalId = reconciled.id;
		if (reconciled.status !== "active" || !reconciled.autoContinue) clearContinuationState();
		if (reconciled.status !== "active") clearActiveAccounting();
		return true;
	}

	function appendFocusEntry(goalId: string | null, reason: GoalFocusReason): void {
		pi.appendEntry(FOCUS_ENTRY, goalFocusDetails(goalId, reason));
	}

	function setFocusedGoalId(goalId: string | null, ctx: ExtensionContext, reason: GoalFocusReason): void {
		const previousGoalId = focusedGoalId;
		focusedGoalId = goalId && goalsById.has(goalId) ? goalId : null;
		if (previousGoalId !== focusedGoalId) {
			clearContinuationState();
			clearActiveAccounting();
			resetGetGoalNudgeState(previousGoalId);
			resetGetGoalNudgeState(focusedGoalId);
			if (tweakDraftingFor !== null && tweakDraftingFor !== focusedGoalId) tweakDraftingFor = null;
		}
		appendFocusEntry(focusedGoalId, reason);
		syncGoalTools();
		updateUI(ctx);
	}

	function updateFocusedGoal(next: GoalRecord, ctx: ExtensionContext, shouldPersist = true): void {
		const previousGoalId = focusedGoalId;
		goalsById.set(next.id, next);
		focusedGoalId = next.id;
		if (previousGoalId !== focusedGoalId) {
			resetGetGoalNudgeState(previousGoalId);
			resetGetGoalNudgeState(focusedGoalId);
		}
		if (shouldPersist) persist(ctx);
		else syncGoalTools();
		updateUI(ctx);
	}

	function armFocusedContinuation(ctx: ExtensionContext): void {
		beginAccounting();
		if (state.goal?.status === "active" && state.goal.autoContinue) queueContinuation(ctx, true);
	}

	function removeFocusedGoal(ctx: ExtensionContext, reason: GoalFocusReason): void {
		const previousGoalId = focusedGoalId;
		if (focusedGoalId) goalsById.delete(focusedGoalId);
		focusedGoalId = null;
		clearStoppedRuntimeState();
		resetGetGoalNudgeState(previousGoalId);
		appendFocusEntry(null, reason);
		syncGoalTools();
		updateUI(ctx);
	}

	function beginAccounting(): void {
		if (confirmationIntent !== null || tweakDraftingFor !== null || activePlan !== null) {
			clearActiveAccounting();
			return;
		}
		if (!state.goal || (state.goal.status !== "active")) {
			clearActiveAccounting();
			return;
		}
		accounting.activeGoalId = state.goal.id;
		accounting.lastAccountedAt = Date.now();
	}

	function goalForDisplay(): GoalRecord | null {
		if (!state.goal || state.goal.status !== "active" || accounting.activeGoalId !== state.goal.id || accounting.lastAccountedAt === null) {
			return state.goal;
		}
		const liveSeconds = Math.max(0, Math.floor((Date.now() - accounting.lastAccountedAt) / 1000));
		if (liveSeconds === 0) return state.goal;
		const live = cloneGoal(state.goal);
		live.usage.activeSeconds += liveSeconds;
		return live;
	}

	function accountProgress(_ctx: ExtensionContext, opts: { completedTurnTokens?: number } = {}): void {
		if (confirmationIntent !== null || tweakDraftingFor !== null || activePlan !== null) {
			clearActiveAccounting();
			return;
		}
		if (!state.goal || state.goal.status !== "active" || accounting.activeGoalId !== state.goal.id) {
			beginAccounting();
			return;
		}

		const now = Date.now();
		const elapsedSeconds = accounting.lastAccountedAt === null
			? 0
			: Math.max(0, Math.floor((now - accounting.lastAccountedAt) / 1000));
		accounting.lastAccountedAt = now;

		const tokens = Math.max(0, Math.trunc(opts.completedTurnTokens ?? 0));
		if (tokens === 0 && elapsedSeconds === 0) return;

		// Usage is advisory live telemetry. Keep it in memory on hot tool boundaries
		// and flush only with semantic mutations, compaction, or clean shutdown.
		const next = cloneGoal(state.goal);
		next.usage.tokensUsed += tokens;
		next.usage.activeSeconds += elapsedSeconds;
		next.updatedAt = nowIso();
		state.goal = next;
	}

	function syncGoalPromptFromDisk(ctx: ExtensionContext): boolean {
		if (!state.goal || state.goal.status === "complete") return false;
		const previousObjective = state.goal.objective;
		state.goal = mergeGoalPromptFromDisk(ctx, state.goal);
		return state.goal.objective !== previousObjective;
	}

	function commitExistingGoalMutation(ctx: ExtensionContext, proposed: GoalRecord, authoritativeObjective = false): GoalRecord {
		if (!proposed.activePath) throw new Error("Existing goal mutation requires an active goal path.");
		return mutateActiveGoalFileCas(ctx, proposed, (latest) => ({
			...proposed,
			activePath: latest.activePath,
			objective: authoritativeObjective ? proposed.objective : latest.objective,
			updatedAt: nowIso(),
		}));
	}

	function completionRelevantState(goal: GoalRecord): string {
		const comparable = cloneGoal(goal) as unknown as Record<string, unknown>;
		delete comparable.usage;
		delete comparable.updatedAt;
		delete comparable.revision;
		delete comparable.contentHash;
		return JSON.stringify(comparable);
	}

	function assertWorkflowCompletionOpen(_ctx: ExtensionContext, generation: number, signal: AbortSignal | undefined): void {
		// Pi may provide an equivalent but non-identical ExtensionContext object to
		// tool execution. Session generation + shutdown abort are the stable
		// identity boundary; object-reference equality would reject every real
		// completion even though the same session is still open.
		if (signal?.aborted || workflowSessionClosing || workflowCtx === null || workflowSessionGeneration !== generation) {
			const error = new Error("Goal completion aborted because the session is closing.");
			error.name = "AbortError";
			throw error;
		}
	}

	async function markGoalCompleteAfterAccounting(
		ctx: ExtensionContext,
		auditTarget: GoalRecord,
		verificationSummary: string,
		completionSummary: string | undefined,
		generation: number,
		signal: AbortSignal | undefined,
	): Promise<{ ok: true; goal: GoalRecord } | { ok: false; error: string }> {
		assertWorkflowCompletionOpen(ctx, generation, signal);
		accountProgress(ctx);
		assertWorkflowCompletionOpen(ctx, generation, signal);
		const gateTarget = state.goal;
		if (!gateTarget || gateTarget.id !== auditTarget.id || gateTarget.status !== "active") {
			throw new Error("The goal changed state while completion was being verified. Re-run completion against the current goal.");
		}
		// Accounting is the only state allowed to differ from the revision audited above.
		if (completionRelevantState(gateTarget) !== completionRelevantState(auditTarget)) {
			throw new Error("The goal changed while completion was being verified. Re-run the auditor against the current goal revision.");
		}

		const externalGate = await requestCompletionGates(
			workflowEvents,
			[...completionGateIds],
			buildGoalWorkflowSnapshot(ctx.cwd, gateTarget),
			verificationSummary,
			undefined,
			signal,
			completionSummary,
		);
		if (!externalGate.ok) return { ok: false, error: externalGate.error ?? "No approval received." };

		assertWorkflowCompletionOpen(ctx, generation, signal);
		reconcileFocusedGoalFromDisk(ctx);
		assertWorkflowCompletionOpen(ctx, generation, signal);
		const approvedTarget = state.goal;
		if (!approvedTarget || approvedTarget.id !== gateTarget.id || approvedTarget.status !== "active"
			|| approvedTarget.revision !== gateTarget.revision || approvedTarget.contentHash !== gateTarget.contentHash) {
			throw new Error("The goal changed after external completion approval. Re-run completion against the current goal revision.");
		}
		state.goal = mutateActiveGoalFileCas(ctx, gateTarget, (latest) => ({
			...latest,
			usage: { ...gateTarget.usage },
			status: "complete",
			stopReason: "agent",
			lastAuditRejection: undefined,
			updatedAt: nowIso(),
		}));
		return { ok: true, goal: state.goal };
	}

	function persist(ctx?: ExtensionContext): void {
		const current = state.goal;
		if (current) {
			state.goal = { ...current, updatedAt: nowIso() };
			// Completion archival has focus/pool side effects and therefore has one
			// owner: finalizeCompletedGoal(). Generic persistence must never archive.
			if (ctx && state.goal?.status !== "complete") {
				state.goal = commitExistingGoalMutation(ctx, state.goal);
			}
		}
		appendGoalState(state.goal);
		syncGoalTools();
		if (ctx) updateUI(ctx);
	}

	function refreshGoalDisplayFromDisk(ctx: ExtensionContext): void {
		if (!state.goal || state.goal.status === "complete") return;
		if (syncGoalPromptFromDisk(ctx)) {
			state.goal = { ...state.goal, updatedAt: nowIso() };
			appendGoalState(state.goal);
		}
		syncGoalTools();
		updateUI(ctx);
	}

	/**
	 * Live above-editor widget for the active goal. Inspired by rpiv-todo's
	 * TodoOverlay: register the widget once with a factory, read live state
	 * via the closure at render time, and call `tui.requestRender()` on every
	 * state change so the overlay refreshes without re-registration.
	 *
	 * Layout (sisyphus, running):
	 *   ◆ Sisyphus  [▰▰▰▱▱] 3/5
	 *   ├─ ⟡ extract validator … wire it … update tests.
	 *   ├─ Status: sisyphus running · auto-continue · 14m 21s · 24.3k tokens
	 *   └─ .pi/goals/sessions/<session-id>/active_goal_xxx.md
	 *
	 * Layout (paused with blocker):
	 *   ⊘ Goal paused
	 *   ├─ ⟡ improve benchmark coverage for the parser
	 *   ├─ Status: paused (agent) · 2m 14s · 12.4k tokens
	 *   ├─ Blocker: cannot find the tests directory
	 *   └─ Suggested: ask the user for the test location
	 */
	const GOAL_WIDGET_KEY = "goal";
	let widgetRegistered = false;
	let goalWidgetComponent: GoalWidgetComponent | null = null;

	function clearGoalWidget(ctx: ExtensionContext): void {
		ctx.ui.setStatus("goal", undefined);
		ctx.ui.setWidget(GOAL_WIDGET_KEY, undefined);
		widgetRegistered = false;
		goalWidgetComponent = null;
	}

	function updateUI(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		const totalOpen = openGoals().length;
		if (!state.goal && totalOpen === 0) {
			clearGoalWidget(ctx);
			stopStatusRefresh();
			return;
		}
		if (!state.goal) {
			ctx.ui.setStatus("goal", `goal: unfocused [${totalOpen} open] - /goal-focus`);
			if (!widgetRegistered) {
				ctx.ui.setWidget(
					GOAL_WIDGET_KEY,
					(tui, theme) => {
						goalWidgetComponent = new GoalWidgetComponent({
							tui,
							theme,
							getGoal: () => goalForDisplay() ?? state.goal,
							getOpenGoalCount: () => openGoals().length,
							getAuditorProgress: () => auditProgress,
							getSettings: () => loadGoalSettings(ctx.cwd),
							getDebugMode: () => debugMode,
						});
						return goalWidgetComponent;
					},
					{ placement: "aboveEditor" },
				);
				widgetRegistered = true;
			} else {
				goalWidgetComponent?.update();
			}
			stopStatusRefresh();
			return;
		}

		const displayGoal = goalForDisplay() ?? state.goal;
		const otherCount = otherOpenGoalCount(goalsById, focusedGoalId);
		ctx.ui.setStatus("goal", `${footerStatus(displayGoal)}${otherCount > 0 ? ` (+${otherCount} open)` : ""}`);

		if (!widgetRegistered) {
			ctx.ui.setWidget(
				GOAL_WIDGET_KEY,
				(tui, theme) => {
					goalWidgetComponent = new GoalWidgetComponent({
						tui,
						theme,
						getGoal: () => goalForDisplay() ?? state.goal,
						getOpenGoalCount: () => openGoals().length,
						getAuditorProgress: () => auditProgress,
						getSettings: () => loadGoalSettings(ctx.cwd),
						getDebugMode: () => debugMode,
					});
					return goalWidgetComponent;
				},
				{ placement: "aboveEditor" },
			);
			widgetRegistered = true;
		} else {
			goalWidgetComponent?.update();
		}

		if (state.goal.status === "complete") {
			stopStatusRefresh();
		} else {
			syncStatusRefresh(ctx);
		}
	}

	function loadState(ctx: ExtensionContext): void {
		// A prior completion may have written its deterministic archive but failed
		// to delete the completed active file. Retry that idempotent transition on
		// every startup before constructing the open-goal pool.
		for (const completed of readCompletedActiveGoalFiles(ctx)) {
			try {
				const archived = archiveGoalFile(ctx, completed);
			} catch (error) {
				console.warn(`[pi-goal] Failed to recover completed goal archive ${completed.id}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		goalsById = readActiveGoalPool(ctx);
		focusedGoalId = null;
		let focusEntry: GoalFocusEntry | null = null;
		let legacyGoal: GoalRecord | null = null;
		let legacyStateSeen = false;
		const transcriptGoalIds = new Set<string>();
		const transcriptGoalsById = new Map<string, GoalRecord>();
		const entries = ctx.sessionManager.getBranch();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i] as { type?: string; customType?: string; data?: unknown };
			if (entry.type !== "custom") continue;
			if (entry.customType === FOCUS_ENTRY) {
				const normalizedFocus = normalizeGoalFocusEntry(entry.data);
				if (!focusEntry) focusEntry = normalizedFocus;
				if (normalizedFocus?.focusedGoalId) transcriptGoalIds.add(normalizedFocus.focusedGoalId);
			}
			if (entry.customType === STATE_ENTRY) {
				const reference = goalSessionReference(entry.data);
				if (reference !== undefined) {
					if (!legacyStateSeen) legacyStateSeen = true;
					if (reference) transcriptGoalIds.add(reference.id);
					continue;
				}
				// Legacy v3 entries embedded the complete Goal and remain ownership /
				// migration hints for historical sessions.
				const entryGoal = normalizeGoalRecord(asRecord(entry.data)?.goal);
				if (!legacyStateSeen) {
					legacyGoal = entryGoal;
					legacyStateSeen = true;
				}
				if (entryGoal) {
					transcriptGoalIds.add(entryGoal.id);
					if (!transcriptGoalsById.has(entryGoal.id)) transcriptGoalsById.set(entryGoal.id, entryGoal);
				}
			}
		}
		for (const goalId of transcriptGoalIds) {
			if (goalsById.has(goalId)) continue;
			const migrated = migrateActiveGoalIntoSession(ctx, goalId, transcriptGoalsById.get(goalId));
			if (migrated) goalsById.set(migrated.id, migrated);
		}
		if (legacyGoal && legacyGoal.status !== "complete") {
			legacyGoal = goalsById.get(legacyGoal.id)
				?? sanitizeGoalPaths(ctx, mergeGoalPromptFromDisk(ctx, legacyGoal));
		}
		focusedGoalId = resolveSessionFocus({ pool: goalsById, focusEntry, legacyGoal });
		if (!focusEntry && focusedGoalId) {
			try {
				appendFocusEntry(focusedGoalId, legacyGoal?.id === focusedGoalId ? "migrated" : "selected");
			} catch {}
		}
		for (const [id, current] of goalsById) {
			if (current.status === "complete") {
				goalsById.delete(id);
			}
		}
		clearStoppedRuntimeState();
		runningGoalId = null;
		updateUI(ctx);
	}

	function setGoal(next: GoalRecord | null, ctx: ExtensionContext, shouldPersist = true, focusReason?: GoalFocusReason): void {
		const previousGoalId = state.goal?.id ?? null;
		state.goal = next;
		const focusChanged = previousGoalId !== focusedGoalId;
		if (focusChanged) {
			clearContinuationState();
			clearActiveAccounting();
			resetGetGoalNudgeState(previousGoalId);
			resetGetGoalNudgeState(focusedGoalId);
		}
		if (focusReason && focusChanged) appendFocusEntry(focusedGoalId, focusReason);
		if (!state.goal || (state.goal.status !== "active") || !state.goal.autoContinue) {
			clearContinuationState();
		}
		if (!state.goal || state.goal.status === "paused" || state.goal.status === "complete") {
			clearActiveAccounting();
		}
		if (!state.goal || state.goal.id !== previousGoalId) {
			// Drop any stale tweak-edit-gate that didn't belong to this goal.
			if (tweakDraftingFor !== null && tweakDraftingFor !== state.goal?.id) tweakDraftingFor = null;
		}
		if (shouldPersist) persist(ctx);
		else syncGoalTools();
		updateUI(ctx);
	}

	function archiveCurrentGoal(ctx: ExtensionContext, reason: StopReason | undefined): GoalRecord | null {
		if (!state.goal) return null;
		const expected = state.goal;
		let archived = mergeGoalPromptFromDisk(ctx, expected);
		archived = { ...archived, status: archived.status === "complete" ? "complete" : "paused", stopReason: reason };
		return archiveActiveGoalFileCas(ctx, expected, archived);
	}

	function finalizeCompletedGoal(ctx: ExtensionContext): boolean {
		const completedGoal = state.goal;
		if (!completedGoal || completedGoal.status !== "complete" || !completedGoal.activePath || completedGoal.archivedPath) return false;
		const archived = archiveGoalFile(ctx, completedGoal);
		resetGetGoalNudgeState(completedGoal.id);
		goalsById.delete(completedGoal.id);
		focusedGoalId = null;
		appendFocusEntry(null, "completed");
		syncGoalTools();
		updateUI(ctx);
		return true;
	}

	function stopActiveGoal(status: Exclude<GoalStatus, "active">, reason: StopReason | undefined, ctx: ExtensionContext): void {
		if (!state.goal) return;
		let next = mergeGoalPromptFromDisk(ctx, state.goal);
		next = { ...next, status, stopReason: reason, updatedAt: nowIso() };
		setGoal(next, ctx);
		if (status === "paused") {
			emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_PAUSED, ctx, next.id, reason === "agent" ? "agent" : "user");
		}
	}

	function pauseActiveGoal(ctx: ExtensionContext): void {
		if (!state.goal || state.goal.status !== "active") return;
		const pausedGoalId = state.goal.id;
		// User-initiated pause (Esc / aborted turn). Clear any stale agent pause reason.
		state.goal = { ...state.goal, autoContinue: false, pauseReason: undefined, pauseSuggestedAction: undefined };
		stopActiveGoal("paused", "user", ctx);
		resetGetGoalNudgeState(pausedGoalId);
		ctx.ui.notify("Goal paused.", "info");
	}

	function pauseGoalForProviderErrors(ctx: ExtensionContext, errorCount: number): void {
		if (!state.goal || state.goal.status !== "active") return;
		const pausedGoalId = state.goal.id;
		state.goal = {
			...state.goal,
			autoContinue: false,
			pauseReason: `${errorCount} consecutive provider-error turns`,
			pauseSuggestedAction: "Check provider status/quota, then resume the goal.",
		};
		stopActiveGoal("paused", "agent", ctx);
		resetGetGoalNudgeState(pausedGoalId);
		ctx.ui.notify(`Goal paused after ${errorCount} consecutive provider errors. Resume it once the provider recovers.`, "error");
	}

	function syncTerminalInputPause(ctx: ExtensionContext): void {
		if (!ctx.hasUI) return;
		terminalInputUnsubscribe?.();
		terminalInputUnsubscribe = ctx.ui.onTerminalInput((data) => {
			// If an audit is running, Escape aborts the audit instead of pausing.
			// Must return { consume: true } so the TUI doesn't also process the key
			// and abort the running tool execution, which would cascade into pausing
			// the entire goal (agent_end sees ctx.signal?.aborted and calls pauseActiveGoal).
			if (showingEscapeDialog) return undefined;
			if (matchesKey(data, "escape") && auditProgress) {
				abortAudit(ctx);
				return { consume: true };
			}
			if (matchesKey(data, "escape") && state.goal?.status === "active" && state.goal.autoContinue) {
				pauseActiveGoal(ctx);
				return { consume: true };
			}

			// Ctrl+Shift+T — show task list overlay for all open goals
			if (matchesKey(data, "ctrl+shift+t")) {
				showTaskListOverlay(ctx, goalsById, focusedGoalId);
				return { consume: true };
			}

			// ── Debug mode keybindings (hidden from normal view) ────────────────

			// Ctrl+Shift+X — toggle debug mode on/off
			if (matchesKey(data, "ctrl+shift+x")) {
				debugMode = !debugMode;
				ctx.ui.notify(debugMode ? "Debug mode ON" : "Debug mode OFF", "info");
				goalWidgetComponent?.invalidate();
				return { consume: true };
			}

			// Only process the following debug keybindings when debug mode is active
			if (!debugMode) return undefined;

			// Ctrl+Shift+N — create a test goal
			if (matchesKey(data, "ctrl+shift+n")) {
				createDebugGoal(ctx);
				return { consume: true };
			}

			// Ctrl+Shift+T — inject sample tasks into current goal
			if (matchesKey(data, "ctrl+shift+t")) {
				injectDebugTasks(ctx);
				return { consume: true };
			}

			// Ctrl+Shift+R — start mock completion audit
			if (matchesKey(data, "ctrl+shift+r")) {
				startMockAudit(ctx);
				return { consume: true };
			}

			// Ctrl+Shift+O — open proposal dialog with sample data
			if (matchesKey(data, "ctrl+shift+o")) {
				openDebugProposal(ctx);
				return { consume: true };
			}

			return undefined;
		});

		/** Toggle a test goal: create (first press) or remove (second press) */
		function createDebugGoal(ctx: ExtensionContext): void {
			const prev = state.goal;
			if (prev && prev.id.startsWith("debug-")) {
				// Toggle off — remove debug goal entirely (no archive, full delete)
				const filePath = `${DEBUG_GOALS_DIR}/debug_goal.md`;
				try {
					safeUnlinkGoalFile({ cwd: ctx.cwd }, DEBUG_GOALS_DIR, filePath);
				} catch {}
				const prevId = prev.id;
				state.goal = null;
				if (focusedGoalId === prevId) {
					goalsById.delete(prevId);
					focusedGoalId = null;
				}
				clearStoppedRuntimeState();
				syncGoalTools();
				updateUI(ctx);
				ctx.ui.notify("Debug goal removed", "info");
				return;
			}

			// Toggle on — create a new debug goal, write to temp dir
			debugGoalCounter++;
			const goal = createGoal({
				objective: "=== Goal ===\nObjective: Debug test goal",
				autoContinue: true,
				sisyphus: false,
			});
			goal.id = `debug-${nowIso().replace(/[:.]/g, "-")}-${debugGoalCounter}`;
			goal.createdAt = nowIso();
			goal.updatedAt = nowIso();
			goal.activePath = `${DEBUG_GOALS_DIR}/debug_goal.md`;
			const gfc = { cwd: ctx.cwd };
			ensureDirectory(gfc, DEBUG_GOALS_DIR);
			atomicWriteGoalFile(gfc, DEBUG_GOALS_DIR, goal.activePath, serializeGoalFile(goal));
			setGoal(goal, ctx, false, "created"); // no persist (we already wrote the file)
			ctx.ui.notify(`Debug goal created: ${goal.id}`, "info");
		}

		/** Inject 3-4 sample tasks into the current goal */
		function injectDebugTasks(ctx: ExtensionContext): void {
			if (!state.goal) {
				ctx.ui.notify("No goal to inject tasks into; create one first (Ctrl+Shift+N)", "warning");
				return;
			}
			const now = nowIso();
			const tasks: GoalTask[] = [
				{
					id: "t1",
					title: "Set up project structure",
					status: "complete",
					completedAt: now,
					subtasks: [
						{ id: "t1a", title: "Initialize repo", status: "complete", completedAt: now },
						{ id: "t1b", title: "Add build config", status: "pending" },
					],
				},
				{
					id: "t2",
					title: "Implement core feature",
					status: "pending",
				},
				{
					id: "t3",
					title: "Write tests",
					status: "pending",
				},
			];
			const next = cloneGoal(state.goal);
			next.taskList = { tasks, blockCompletion: false, proposedAt: now };
			next.updatedAt = now;
			setGoal(next, ctx);
			ctx.ui.notify("Sample tasks injected (3 tasks, 1 completed)", "info");
		}

		/** Stop mock audit timer if running */
		function stopMockAuditTimer(): void {
			if (debugMockAuditTimer) {
				clearInterval(debugMockAuditTimer);
				debugMockAuditTimer = null;
			}
		}

		/** Start a mock completion audit that transitions through phases */
		function startMockAudit(ctx: ExtensionContext): void {
			stopMockAuditTimer();
			const startedAt = Date.now();
			const phases: { phase: AuditorWidgetProgress["phase"]; atMs: number; label: string; percentage: number }[] = [
				{ phase: "tool_executing", atMs: 0, label: "Checking test results...", percentage: 10 },
				{ phase: "tool_executing", atMs: 800, label: "Verifying requirements...", percentage: 30 },
				{ phase: "thinking", atMs: 1800, label: "Evaluating completion criteria...", percentage: 60 },
				{ phase: "producing_report", atMs: 3200, label: "Writing audit report...", percentage: 85 },
				{ phase: "done", atMs: 4800, label: "Audit complete", percentage: 100 },
			];
			auditProgress = {
				recentOutput: [],
				phase: "running",
				elapsedMs: 0,
			};
			goalWidgetComponent?.invalidate();

			debugMockAuditTimer = setInterval(() => {
				const elapsed = Date.now() - startedAt;
				let currentPhase: AuditorWidgetProgress["phase"] = "done";
				let currentLabel = "Audit complete";
				let currentPct = 100;
				for (let i = phases.length - 1; i >= 0; i--) {
					if (elapsed >= phases[i].atMs) {
						currentPhase = phases[i].phase;
						currentLabel = phases[i].label;
						currentPct = phases[i].percentage;
						break;
					}
				}
				auditProgress = {
					phase: currentPhase,
					label: currentLabel,
					percentage: currentPct,
					elapsedMs: elapsed,
					recentOutput: auditProgress?.recentOutput ?? [],
				};
				if (currentPhase === "done") {
					if (auditProgress) auditProgress.recentOutput = [
						"✓ All requirements verified",
						"✓ Tests pass: 310/310",
						"✓ No truncation cap remaining",
					];
					stopMockAuditTimer();
					// Auto-clear audit after 3 more seconds
					setTimeout(() => {
						auditProgress = null;
						goalWidgetComponent?.invalidate();
					}, 3000);
				}
				goalWidgetComponent?.invalidate();
			}, 100);
			debugMockAuditTimer.unref?.();
		}

		/** Render task lines exactly like propose_task_list does */
		function renderDebugTaskLines(tasks: GoalTask[], indent = 0): string[] {
			const prefix = "  ".repeat(indent);
			const lines: string[] = [];
			for (const t of tasks) {
				const marker = t.status === "complete" ? "[x]" : t.status === "skipped" ? "[~]" : "[ ]";
				const lw = t.lightweightSubtasks ? " (lightweight)" : "";
				lines.push(`${prefix}${marker} ${t.id}: ${t.title}${lw}`);
				if (t.subtasks && t.subtasks.length > 0) {
					lines.push(...renderDebugTaskLines(t.subtasks, indent + 1));
				}
			}
			return lines;
		}

		/** Show the proposal dialog using real goal state — no hardcoded text */
		function openDebugProposal(ctx: ExtensionContext): void {
			// Build a fresh debug goal + tasks in memory for the dialog
			debugGoalCounter++;
			const goal = createGoal({
				objective: `=== Goal ===
Objective: Add collapsible task sections to the goal widget so large task lists are navigable

Success criteria:
- Tasks are grouped into sections by status (pending, active, complete) with visible section headers
- Each section header is toggleable — clicking it expands or collapses that section
- When collapsed, the section shows a header line only with a task count badge
- When expanded, tasks render with normal indentation and per-line styling
- Default state: pending section expanded, active and complete sections collapsed
- Section state is tracked per-render (no persistence needed)
- All 310 existing tests still pass

Boundaries:
- In scope: GoalWidgetComponent.render() grouping logic, section header toggling, expand/collapse state per render cycle
- Out of scope: task reordering, drag-and-drop, keyboard navigation for sections, persistence of section state across pi restarts
- Out of scope: modifying GoalTask or GoalRecord types

Constraints:
- Render width must respect the existing width parameter — no hardcoded widths
- Section collapse state is a render-only map, not stored in goal record
- Collapse toggle must be keyboard-accessible via existing widget interaction model
- Do not change the GoalWidgetComponent public API (constructor options, render signature)
- Section headers must use theme.fg("accent", ...) consistent with existing render patterns

Verification contract:
- Run npm test and confirm 310/310 pass (0 failures)
- Read render method and confirm task grouping logic exists
- Read expand/collapse toggle handler and confirm it inverts section state
- Confirm collapsed sections only render the header line with task count
- Confirm expanded sections render tasks with correct indentation and styling`,
				autoContinue: true,
				sisyphus: false,
			});
			goal.id = `debug-${nowIso().replace(/[:.]/g, "-")}-${debugGoalCounter}`;
			goal.createdAt = nowIso();
			goal.updatedAt = nowIso();

			const now = nowIso();
			const tasks: GoalTask[] = [
				{
					id: "t1",
					title: "Set up project structure",
					status: "complete",
					completedAt: now,
					subtasks: [
						{ id: "t1a", title: "Initialize repo", status: "complete", completedAt: now },
						{ id: "t1b", title: "Add build config", status: "pending" },
					],
				},
				{
					id: "t2",
					title: "Implement core feature",
					status: "pending",
					subtasks: [
						{ id: "t2a", title: "Status grouping logic", status: "pending" },
						{ id: "t2b", title: "Section header component", status: "pending" },
						{ id: "t2c", title: "Expand/collapse state", status: "pending" },
						{ id: "t2d", title: "Task count badge", status: "pending" },
					],
				},
				{ id: "t3", title: "Update tests", status: "pending" },
				{ id: "t4", title: "Manual TUI verification", status: "pending" },
			];
			goal.taskList = { tasks, blockCompletion: false, proposedAt: now };

			// Build proposal from goal state — exactly like the real flow
			const confirmationText = buildDraftConfirmationText({
				focus: "goal",
				originalTopic: "Refactor the goal widget component to support collapsible task sections",
				objective: goal.objective,
				autoContinue: goal.autoContinue,
			});

			// Append task proposal — exactly like propose_task_list would
			const taskLines = renderDebugTaskLines(tasks).map((l) => `│   ${l}`);
			const taskProposal = [
				"",
				"│ Proposed task list:",
				"",
				...taskLines,
			].join("\n");

			showProposalDialog(ctx, confirmationText + taskProposal, "goal", true);
		}
	}

	function sendQueuedContinuation(ctx: ExtensionContext, goalId: string): void {
		continuationTimer = null;
		continuationScheduledFor = null;
		syncGoalTools();
		if (!isActionableContinuationGoal(goalId)) {
			if (continuationQueuedFor === goalId) continuationQueuedFor = null;
			return;
		}
		const currentGoal = state.goal;
		if (!currentGoal) return;

		let ready: boolean;
		try {
			ready = !ctx.hasPendingMessages() && ctx.isIdle();
		} catch {
			if (continuationQueuedFor === goalId) continuationQueuedFor = null;
			return;
		}

		if (!ready) {
			continuationScheduledFor = goalId;
			continuationTimer = setTimeout(() => sendQueuedContinuation(ctx, goalId), CONTINUATION_IDLE_RETRY_MS);
			continuationTimer.unref?.();
			return;
		}
		continuationQueuedFor = goalId;
		const settings = loadGoalSettings(ctx.cwd);
		pi.sendMessage<GoalEventDetails>(
			{
				customType: GOAL_EVENT_ENTRY,
				content: continuationPrompt(currentGoal, settings),
				display: false,
				details: {
					kind: "checkpoint",
					goalId: currentGoal.id,
					status: currentGoal.status,
					timestamp: Date.now(),
				},
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}


	function queueContinuation(ctx: ExtensionContext, force = false, minDelayMs = 0): void {
		if (confirmationIntent !== null || tweakDraftingFor !== null) return;
		if (!state.goal || state.goal.status !== "active" || !state.goal.autoContinue) return;
		const goalId = state.goal.id;
		if (!force && (continuationQueuedFor === goalId || continuationScheduledFor === goalId)) return;
		clearContinuationTimer();
		let delay = CONTINUATION_IDLE_RETRY_MS;
		try {
			delay = ctx.isIdle() && !ctx.hasPendingMessages() ? 0 : CONTINUATION_IDLE_RETRY_MS;
		} catch {
			return;
		}
		delay = Math.max(delay, minDelayMs);
		continuationScheduledFor = goalId;
		continuationTimer = setTimeout(() => sendQueuedContinuation(ctx, goalId), delay);
		continuationTimer.unref?.();
	}

	function replaceGoal(config: GoalCreationConfig, ctx: ExtensionContext, startNow = true, verificationContract?: string, taskList?: GoalTaskList, sourcePlan?: PlanRecord): void {
		const goal = createGoal(config);
		if (verificationContract) goal.verificationContract = verificationContract;
		if (taskList) goal.taskList = taskList;
		if (sourcePlan) {
			goal.sourcePlanId = sourcePlan.id;
			goal.sourcePlanRevision = sourcePlan.revision;
			goal.sourcePlanContentHash = sourcePlan.contentHash;
			goal.sourcePlanPath = sourcePlan.archivedPath ?? sourcePlan.activePath;
		}
		// Persist the complete record before changing in-memory/session focus. This
		// keeps failed goal writes from leaving a phantom focused goal.
		const persistedGoal = writeActiveGoalFile(ctx, goal);
		setGoal(persistedGoal, ctx, false, "created");
		appendGoalState(state.goal);
		beginAccounting();
		// Reset continuation nudge state — this is a fresh goal.
		resetGetGoalNudgeState(state.goal?.id);
		providerErrorBreaker.reset();
		// A goal was committed — clear pending confirmation intent if any.
		confirmationIntent = null;
		ctx.ui.notify(buildGoalRunningNotification(config), "info");
		if (startNow && state.goal?.autoContinue) queueContinuation(ctx, true);
	}

	async function startGoalTweakDrafting(hint: string, ctx: ExtensionContext): Promise<void> {
		reconcileFocusedGoalFromDisk(ctx);
		clearContinuationState();
		clearActiveAccounting();
		if (!state.goal) {
			if (openGoals().length > 0) {
				const selected = await chooseOpenGoal(ctx, "Tweak which open goal?");
				if (!selected) return;
			} else {
				ctx.ui.notify("No goal is set. Use /goals or /sisyphus to discuss, or /goals-set / /sisyphus-set to start immediately.", "warning");
				return;
			}
		}
		const currentGoal = state.goal;
		if (!currentGoal) return;
		if (currentGoal.status === "complete") {
			ctx.ui.notify("Goal is complete. Use /goals to discuss a new one or /goals-set to start immediately.", "warning");
			return;
		}
		syncGoalPromptFromDisk(ctx);
		persist(ctx);
		const trimmed = hint.trim();
		const focused = state.goal;
		if (!focused) return;
		const sisyphusOn = focused.sisyphus;
		const label = sisyphusOn ? "Sisyphus tweak drafting" : "Goal tweak drafting";
		// Activate the tweak edit-gate so propose_goal_tweak is callable.
		tweakDraftingFor = focused.id;
		syncGoalTools();
		ctx.ui.notify(
			`${label} started${trimmed ? `: ${truncateText(trimmed, 60)}` : ""}. The agent will interview you and then propose the revision for you to Confirm.`,
			"info",
		);
		const draftId = `tweak-${focused.id}-${Date.now().toString(36)}`;
		try {
			pi.sendMessage<GoalEventDetails>(
				{
					customType: GOAL_EVENT_ENTRY,
					content: goalTweakDraftingPrompt(focused, trimmed),
					display: false,
					details: {
						kind: "drafting",
						goalId: draftId,
						objective: trimmed,
						focus: sisyphusOn ? "sisyphus" : "goal",
						timestamp: Date.now(),
					},
				},
				{ triggerTurn: true, deliverAs: ctx.isIdle() ? "followUp" : "steer" },
			);
		} catch (err) {
			tweakDraftingFor = null;
			syncGoalTools();
			ctx.ui.notify(`Could not start goal tweak: ${(err as Error).message}`, "error");
		}
	}

	function startGoalDrafting(topic: string, focus: DraftingFocus, ctx: ExtensionContext): void {
		clearContinuationState();
		clearActiveAccounting();
		const trimmed = topic.trim();
		const label = focus === "sisyphus" ? "Sisyphus intent discussion" : "Goal intent discussion";
		const hint = focus === "sisyphus"
			? "The agent will research or grill the ordered plan as needed, then propose a draft for you to Confirm. No skipping, no rushing."
			: "The agent will clarify, research, or grill assumptions as needed, then propose a draft for you to Confirm.";
		ctx.ui.notify(
			`${label} started${trimmed ? `: ${truncateText(trimmed, 60)}` : ""}. ${hint}`,
			"info",
		);

		confirmationIntent = {
			focus,
			originalTopic: trimmed,
			startedAt: Date.now(),
		};
		syncGoalTools();
		try {
			pi.sendUserMessage(goalDraftingPrompt(trimmed, focus), { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
		} catch (err) {
			ctx.ui.notify(`Could not start ${label.toLowerCase()}: ${(err as Error).message}`, "error");
		}
	}

	async function chooseOpenGoal(ctx: ExtensionContext, title: string): Promise<GoalRecord | null> {
		reconcileFocusedGoalFromDisk(ctx);
		if (state.goal && state.goal.status !== "complete") return state.goal;
		const open = openGoals();
		if (open.length === 0) return null;
		if (open.length === 1) {
			const only = open[0];
			if (!only) return null;
			setFocusedGoalId(only.id, ctx, "selected");
			return state.goal;
		}
		if (!ctx.hasUI) {
			ctx.ui.notify(buildUnfocusedOpenGoalsSummary(open.length), "warning");
			return null;
		}
		const labels = open.map((item) => goalSelectorLabel(item, focusedGoalId));
		const byLabel = new Map(labels.map((label, index) => [label, open[index]?.id]));
		const selected = await ctx.ui.select(title, labels);
		const selectedId = selected ? byLabel.get(selected) : undefined;
		if (!selectedId) {
			ctx.ui.notify("Goal focus unchanged.", "info");
			return null;
		}
		setFocusedGoalId(selectedId, ctx, "selected");
		return state.goal;
	}

	async function focusGoalCommand(ctx: ExtensionContext): Promise<void> {
		const open = openGoals();
		if (open.length === 0) {
			ctx.ui.notify("No open goals. Use /goals or /sisyphus to discuss, or /goals-set / /sisyphus-set to start immediately.", "warning");
			return;
		}
		if (open.length === 1) {
			const only = open[0];
			if (!only) return;
			setFocusedGoalId(only.id, ctx, "selected");
			armFocusedContinuation(ctx);
			ctx.ui.notify(`Focused goal: ${oneLineSummary(only)}`, "info");
			return;
		}
		if (!ctx.hasUI) {
			ctx.ui.notify(buildGoalListText(goalsById, focusedGoalId), "info");
			return;
		}
		const labels = open.map((item) => goalSelectorLabel(item, focusedGoalId));
		const byLabel = new Map(labels.map((label, index) => [label, open[index]?.id]));
		const selected = await ctx.ui.select("Focus open goal", labels);
		const selectedId = selected ? byLabel.get(selected) : undefined;
		if (!selectedId) {
			ctx.ui.notify("Goal focus unchanged.", "info");
			return;
		}
		setFocusedGoalId(selectedId, ctx, "selected");
		armFocusedContinuation(ctx);
		ctx.ui.notify(`Focused goal: ${oneLineSummary(state.goal)}`, "info");
	}

	async function handleGoalCommandTopic(rawTopic: string, ctx: ExtensionContext, focus: DraftingFocus, opts: { replace: boolean }): Promise<void> {
		const topic = rawTopic.trim();
		if (opts.replace) {
			const replacementTarget = await chooseOpenGoal(ctx, "Replace which open goal?");
			if (openGoals().length > 0 && !replacementTarget) return;
			const clearedGoal = state.goal;
			const clearedSnapshot = clearedGoal ? workflowSnapshot(ctx) : null;
			const archived = archiveCurrentGoal(ctx, "user");
			setGoal(null, ctx, true, "cleared");
			if (archived && clearedGoal) emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_ABORTED, ctx, clearedGoal.id, "user", "cleared", clearedSnapshot);
		}
		startGoalDrafting(topic, focus, ctx);
	}

	function handleDirectGoalSet(rawObjective: string, ctx: ExtensionContext, focus: DraftingFocus): void {
		const raw = rawObjective.trim();
		if (!raw) {
			const command = focus === "sisyphus" ? "/sisyphus-set" : "/goals-set";
			ctx.ui.notify(`No objective provided. Use ${command} <objective>.`, "warning");
			return;
		}
		const { objective, verificationContract } = extractVerificationContract(raw);
		clearContinuationState();
		clearActiveAccounting();
		confirmationIntent = null;
		syncGoalTools();
		replaceGoal({ objective, autoContinue: true, sisyphus: focus === "sisyphus" }, ctx, true, verificationContract);
	}

	function reconcilePlanAtBoundary(ctx: ExtensionContext): void {
		const localPlan = activePlan;
		withPlanLock(ctx, () => {
			const diskPlan = readLatestActivePlan(ctx);
			if (!samePlanRevision(diskPlan, localPlan)) {
				// Another session replaced, cleared, or revised this plan. This stale
				// session relinquishes Plan Mode instead of overwriting newer state.
				activePlan = null;
				clearPlanReview();
				return;
			}
			// Plan transitions are already atomic on disk. Lifecycle boundaries
			// reconcile ownership only; they must not rewrite unchanged content,
			// advance updatedAt, or append duplicate session state.
			activePlan = diskPlan;
		});
	}

	async function handleSavedPlanDecision(ctx: ExtensionContext, plan: PlanRecord): Promise<PlanSaveDecision> {
		const review = await showPlanReviewDialog(ctx, plan, "handoff");
		if (review.reviewed) markPlanReviewed(plan);
		const decision: PlanSaveDecision = review.decision === "approve"
			? "approve"
			: review.decision === "continue"
				? "continue"
				: "save-only";

		if (decision === "approve") {
			planApproval = { planId: plan.id, revision: plan.revision, contentHash: plan.contentHash, source: "ui" };
			try {
				pi.sendMessage(
					{
						customType: PLAN_EXECUTE_REQUEST_ENTRY,
						content: `[PI PLAN APPROVED planId=${plan.id} revision=${plan.revision}]\nThe user approved this exact saved Plan revision through the Plan handoff dialog. Call execute_plan with a faithful bounded objective and task list before doing implementation work.`,
						display: true,
						details: {
							version: PLAN_EXECUTE_REQUEST_VERSION,
							planId: plan.id,
							revision: plan.revision,
							contentHash: plan.contentHash,
						},
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
				return "approve";
			} catch (error) {
				planApproval = null;
				ctx.ui.notify(`Plan approval was not queued: ${(error as Error).message}`, "warning");
				return "save-only";
			}
		}

		if (decision === "continue") {
			let feedback: string | undefined;
			try {
				feedback = await ctx.ui.editor("What should be revised or discussed?", "");
			} catch {
				feedback = undefined;
			}
			const trimmed = feedback?.trim() ?? "";
			if (trimmed.length > MAX_PLAN_REVIEW_FEEDBACK_LENGTH) {
				ctx.ui.notify(`Plan feedback exceeds ${MAX_PLAN_REVIEW_FEEDBACK_LENGTH} characters and was not queued.`, "warning");
				return "continue";
			}
			if (trimmed) {
				try {
					pi.sendUserMessage(trimmed, { deliverAs: "followUp" });
				} catch (error) {
					ctx.ui.notify(`Plan feedback was not queued: ${(error as Error).message}`, "warning");
				}
			}
			return "continue";
		}

		return "save-only";
	}

	function loadPlanState(ctx: ExtensionContext): void {
		clearPlanReview();
		const loadedPlan = readLatestActivePlan(ctx);
		activePlan = null;
		if (!loadedPlan) return;

		// A goal in this session that already carries the exact Plan tuple is proof
		// of a crash-interrupted conversion, even if the final session reference was
		// not appended. Finish that idempotent transition before ownership checks.
		const convertedGoal = Array.from(goalsById.values()).find((goal) => sourcePlanMatches(goal, loadedPlan));
		if (convertedGoal) {
			try {
				const archived = withPlanLock(ctx, () => {
					const diskPlan = readLatestActivePlan(ctx);
					if (!diskPlan || !sourcePlanMatches(convertedGoal, diskPlan)) return null;
					return archivePlanFile(ctx, diskPlan);
				});
				if (!archived) return;
				pi.appendEntry(PLAN_SESSION_STATE_ENTRY, planSessionState(null));
			} catch (error) {
				ctx.ui.notify(`Could not finish recovered plan conversion: ${(error as Error).message}`, "warning");
			}
			return;
		}

		// Plans are still one-per-cwd, but ownership is session-local. A session
		// must have emitted the exact bounded reference before it may mutate the
		// disk Plan; unrelated sessions ignore it instead of adopting it.
		if (sessionOwnsPlan(ctx, loadedPlan)) activePlan = loadedPlan;
	}

	function startPlan(topic: string, ctx: ExtensionContext): PlanRecord {
		const trimmed = topic.trim();
		if (!trimmed) throw new Error("Plan topic must not be empty.");
		if (trimmed.length > MAX_PLAN_TOPIC_LENGTH) throw new Error(`Plan topic exceeds the ${MAX_PLAN_TOPIC_LENGTH}-character limit.`);
		const next = withPlanLock(ctx, () => {
			const diskPlan = readLatestActivePlan(ctx);
			if (diskPlan) {
				if (!activePlan || !samePlanRevision(diskPlan, activePlan) || !sessionOwnsPlan(ctx, diskPlan)) {
					throw new Error("Another pi session owns the active Plan in this workspace. Finish or clear it in that session before starting a new Plan.");
				}
				archivePlanFile(ctx, diskPlan);
			}
			return writeActivePlanFile(ctx, createPlan(trimmed));
		});
		clearContinuationState();
		clearActiveAccounting();
		confirmationIntent = null;
		tweakDraftingFor = null;
		planApproval = null;
		clearPlanReview();
		activePlan = next;
		pi.appendEntry(PLAN_SESSION_STATE_ENTRY, planSessionState(activePlan));
		syncGoalTools();
		updateUI(ctx);
		return activePlan;
	}

	function clearPlan(ctx: ExtensionContext): PlanRecord | null {
		const localPlanId = activePlan?.id;
		const archived = withPlanLock(ctx, () => {
			const diskPlan = readLatestActivePlan(ctx);
			if (!diskPlan) return null;
			if (!localPlanId || diskPlan.id !== localPlanId) {
				throw new Error("The active plan was replaced by another session. Reload before clearing it.");
			}
			return archivePlanFile(ctx, diskPlan);
		});
		activePlan = null;
		planApproval = null;
		clearPlanReview();
		pi.appendEntry(PLAN_SESSION_STATE_ENTRY, planSessionState(null));
		syncGoalTools();
		updateUI(ctx);
		if (state.goal?.status === "active" && state.goal.autoContinue) {
			beginAccounting();
			queueContinuation(ctx, true);
		}
		return archived;
	}

	function currentPlanRevision(ctx: ExtensionContext, requireSaved = false): PlanRecord {
		return withPlanLock(ctx, () => {
			const diskPlan = readLatestActivePlan(ctx);
			if (!activePlan || !samePlanRevision(diskPlan, activePlan)) {
				throw new Error("No current Plan revision is available. Reload Plan Mode and try again.");
			}
			if (requireSaved && (diskPlan?.status !== "awaiting_approval" || !diskPlan.plan)) {
				throw new Error("No current saved Plan revision is available to approve.");
			}
			return diskPlan!;
		});
	}

	async function showGoalStatus(ctx: ExtensionContext): Promise<void> {
		reconcileFocusedGoalFromDisk(ctx);
		if (state.goal) syncGoalPromptFromDisk(ctx);
		const view = goalForDisplay() ?? state.goal;
		const otherCount = otherOpenGoalCount(goalsById, focusedGoalId);
		const extra = view && otherCount > 0 ? `\nOther open goals: ${otherCount} (run /goal-list or /goal-focus)` : "";
		const text = view ? `${detailedSummary(view)}${extra}` : openGoals().length > 0 ? buildUnfocusedOpenGoalsSummary(openGoals().length) : detailedSummary(null);
		ctx.ui.notify(text, "info");
		updateUI(ctx);
	}

	async function handleGoalPause(ctx: ExtensionContext): Promise<void> {
		reconcileFocusedGoalFromDisk(ctx);
		if (!state.goal) {
			if (openGoals().length > 0) {
				const selected = await chooseOpenGoal(ctx, "Pause which open goal?");
				if (!selected) return;
			} else {
				ctx.ui.notify("No goal is set.", "warning");
				return;
			}
		}
		const currentGoal = state.goal;
		if (!currentGoal) return;
		if (currentGoal.status === "complete") {
			ctx.ui.notify("Goal is complete.", "warning");
			return;
		}
		if (currentGoal.status === "paused") {
			ctx.ui.notify("Goal is already paused. Use /goal-resume to continue.", "info");
			return;
		}
		pauseActiveGoal(ctx);
	}

	async function handleGoalResume(ctx: ExtensionContext): Promise<void> {
		reconcileFocusedGoalFromDisk(ctx);
		if (!state.goal && openGoals().length > 0) {
			const selected = await chooseOpenGoal(ctx, "Resume or focus open goal");
			if (!selected) return;
			if (selected.status === "active") {
				armFocusedContinuation(ctx);
				ctx.ui.notify(`Goal focused: ${oneLineSummary(selected)}`, "info");
				return;
			}
		}
		const resumeGate = validateResumeGoal(state.goal);
		if (!resumeGate.ok) {
			const level = resumeGate.message.includes("already running") ? "info" : "warning";
			ctx.ui.notify(resumeGate.message, level);
			return;
		}
		if (!state.goal) throw new Error("Goal disappeared during resume validation.");
		setGoal(
			{
				...mergeGoalPromptFromDisk(ctx, state.goal),
				status: "active",
				autoContinue: true,
				stopReason: undefined,
				pauseReason: undefined,
				pauseSuggestedAction: undefined,
			},
			ctx,
		);
		beginAccounting();
		resetGetGoalNudgeState(state.goal.id);
		providerErrorBreaker.reset();
		ctx.ui.notify("Goal resumed.", "info");
		emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_RESUMED, ctx, state.goal.id, "user");
		queueContinuation(ctx, true);
	}

	function settingsValue(config: GoalSettings, key: keyof GoalSettings): string {
		if (key === "disabled") return config.disabled === true ? "true" : "false";
		if (key === "disableTasks") return config.disableTasks === true ? "true" : "false";
		if (key === "disableContracts") return config.disableContracts === true ? "true" : "false";
		if (key === "subtaskDepth") return config.subtaskDepth !== undefined ? String(config.subtaskDepth) : "1";
		return config[key] ?? "(default)";
	}

	function settingsLines(config: GoalSettings): string[] {
		return [
			`disabled: ${settingsValue(config, "disabled")}`,
			`provider: ${settingsValue(config, "provider")}`,
			`model: ${settingsValue(config, "model")}`,
			`thinking_level: ${settingsValue(config, "thinkingLevel")}`,
			`disableTasks: ${settingsValue(config, "disableTasks")}`,
			`disableContracts: ${settingsValue(config, "disableContracts")}`,
			`subtaskDepth: ${settingsValue(config, "subtaskDepth")}`,
		];
	}

	async function handleSettingsMenu(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI) {
			ctx.ui.notify(`Settings file: ${goalSettingsPath(ctx.cwd)}`, "info");
			return;
		}
		const editorKeys = ["disabled", "provider", "model", "thinking_level", "subtaskDepth"] as const;
		while (true) {
			const config = loadGoalSettingsFileConfig(ctx.cwd);
			const options = settingsLines(config).map((line) => `  ${line}`);
			options.unshift("─── Settings ───");
			options.push("Done");
			const selected = await ctx.ui.select("Goal settings", options);
			if (!selected || selected === "Done" || selected === "─── Settings ───") return;
			// Strip leading spaces from selection
			const selectedTrimmed = selected.trim();
			const colon = selectedTrimmed.indexOf(":");
			if (colon === -1) continue;
			const field = selectedTrimmed.slice(0, colon).trim();
			const editorKey = field === "thinking_level" ? "thinkingLevel" : field;
			if (!(editorKeys as readonly string[]).includes(editorKey)) continue;
			const key = editorKey as keyof GoalSettings;
			if (key === "disabled") {
				const next = { ...config, disabled: !config.disabled };
				saveGoalSettingsFileConfig(ctx.cwd, next);
				ctx.ui.notify(`Settings saved:\n${settingsLines(loadGoalSettingsFileConfig(ctx.cwd)).join("\n")}`, "info");
				continue;
			}
			if (key === "subtaskDepth") {
				const input = await ctx.ui.input("Set subtaskDepth", String(config.subtaskDepth ?? 1));
				if (input === undefined) continue;
				const n = parseInt(input.trim(), 10);
				if (isNaN(n) || n < 1) {
					ctx.ui.notify("subtaskDepth must be a positive integer", "warning");
					continue;
				}
				const next = { ...config, subtaskDepth: n };
				saveGoalSettingsFileConfig(ctx.cwd, next);
				ctx.ui.notify(`Settings saved:\n${settingsLines(loadGoalSettingsFileConfig(ctx.cwd)).join("\n")}`, "info");
				continue;
			}
			const currentValue = settingsValue(config, key);
			const input = await ctx.ui.input(`Set ${field}`, currentValue === "(default)" ? "Leave empty for default" : currentValue);
			if (input === undefined) continue;
			const next: GoalSettings = { ...config };
			const inputTrimmed = input.trim();
			if (!inputTrimmed) {
				delete next[key];
			} else if (key === "thinkingLevel") {
				if (!["off", "minimal", "low", "medium", "high", "xhigh"].includes(inputTrimmed)) {
					ctx.ui.notify("thinking_level must be one of: off, minimal, low, medium, high, xhigh", "warning");
					continue;
				}
				next.thinkingLevel = inputTrimmed as GoalSettings["thinkingLevel"];
			} else if (key === "provider" || key === "model") {
				next[key] = inputTrimmed;
			}
			saveGoalSettingsFileConfig(ctx.cwd, next);
			ctx.ui.notify(`Settings saved:\n${settingsLines(loadGoalSettingsFileConfig(ctx.cwd)).join("\n")}`, "info");
		}
	}

	async function handleGoalClear(ctx: ExtensionContext): Promise<void> {
		if (confirmationIntent !== null || tweakDraftingFor !== null) {
			confirmationIntent = null;
			tweakDraftingFor = null;
			syncGoalTools();
			updateUI(ctx);
			ctx.ui.notify(clearGoalCommandMessage({ archived: false, wasDrafting: true }), "info");
			return;
		}
		reconcileFocusedGoalFromDisk(ctx);
		if (!state.goal && openGoals().length > 0) {
			const selected = await chooseOpenGoal(ctx, "Clear which open goal?");
			if (!selected) return;
		}
		const clearedGoal = state.goal;
		const clearedSnapshot = clearedGoal ? workflowSnapshot(ctx) : null;
		const archived = archiveCurrentGoal(ctx, "user");
		const didArchive = !!archived;
		resetGetGoalNudgeState(state.goal?.id);
		setGoal(null, ctx, true, "cleared");
		if (didArchive && clearedGoal) emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_ABORTED, ctx, clearedGoal.id, "user", "cleared", clearedSnapshot);
		// Phase 5 D: also abort any in-flight drafting so the agent's next turn
		// doesn't try to propose into a cleared slot.
		const wasDrafting = confirmationIntent !== null;
		confirmationIntent = null;
		syncGoalTools();
		const msg = clearGoalCommandMessage({ archived: didArchive, wasDrafting });
		ctx.ui.notify(msg, didArchive || wasDrafting ? "info" : "warning");
	}

	async function handleGoalAbort(ctx: ExtensionContext): Promise<void> {
		if (confirmationIntent !== null || tweakDraftingFor !== null) {
			confirmationIntent = null;
			tweakDraftingFor = null;
			syncGoalTools();
			updateUI(ctx);
			ctx.ui.notify(abortGoalCommandMessage({ archived: false, wasDrafting: true }), "info");
			return;
		}
		reconcileFocusedGoalFromDisk(ctx);
		if (!state.goal && openGoals().length > 0) {
			const selected = await chooseOpenGoal(ctx, "Abort which open goal?");
			if (!selected) return;
		}
		const abortedGoal = state.goal;
		const abortedSnapshot = abortedGoal ? workflowSnapshot(ctx) : null;
		const archived = archiveCurrentGoal(ctx, "user");
		const didArchive = !!archived;
		resetGetGoalNudgeState(state.goal?.id);
		setGoal(null, ctx, true, "aborted");
		if (didArchive && abortedGoal) emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_ABORTED, ctx, abortedGoal.id, "user", "aborted", abortedSnapshot);
		const wasDrafting = confirmationIntent !== null;
		confirmationIntent = null;
		syncGoalTools();
		const msg = abortGoalCommandMessage({ archived: didArchive, wasDrafting });
		ctx.ui.notify(msg, didArchive || wasDrafting ? "info" : "warning");
	}

	pi.registerMessageRenderer<GoalEventDetails>(GOAL_EVENT_ENTRY, renderGoalEvent);
	pi.registerMessageRenderer<GoalAuditEventDetails>(GOAL_AUDIT_ENTRY, renderGoalAuditEvent);

	// /goal and /goal-status: read-only status display.
	const statusCommand = {
		description: "Show the current goal: objective, status, sisyphus mode, usage.",
		handler: async (_rawArgs: string, ctx: ExtensionContext) => {
			await showGoalStatus(ctx);
		},
	};
	pi.registerCommand("goal", {
		description: "Show focused goal status. Discuss with /goals or /sisyphus; direct-start with /goals-set or /sisyphus-set; manage with /goal-list, /goal-focus, /goal-settings, /goal-tweak, /goal-clear, /goal-abort, /goal-pause, /goal-resume.",
		handler: statusCommand.handler,
	});
	pi.registerCommand("goal-status", statusCommand);
	pi.registerCommand("goal-list", {
		description: "List all open pi goals and show which one this session is focused on.",
		handler: async (_rawArgs, ctx) => {
			reconcileFocusedGoalFromDisk(ctx);
			ctx.ui.notify(buildGoalListText(goalsById, focusedGoalId), "info");
			updateUI(ctx);
		},
	});
	pi.registerCommand("goal-focus", {
		description: "Choose which open goal this session should focus on.",
		handler: async (_rawArgs, ctx) => {
			await focusGoalCommand(ctx);
		},
	});
	pi.registerCommand("goal-settings", {
		description: "Open pi-goal settings, including auditor provider/model/thinking_level.",
		handler: async (_rawArgs, ctx) => {
			await handleSettingsMenu(ctx);
		},
	});

	pi.registerCommand("plan", {
		description: "Start prompt-guided read-only investigation and produce a durable plan for approval.",
		handler: async (rawArgs, ctx) => {
			const topic = rawArgs.trim();
			if (!topic) {
				ctx.ui.notify(activePlan ? planStatusText(activePlan) : "Use /plan <topic> to start planning.", "info");
				return;
			}
			const plan = startPlan(topic, ctx);
			ctx.ui.notify(`Plan Mode started: ${plan.activePath}`, "info");
			pi.sendUserMessage(planModePrompt(plan), { deliverAs: ctx.isIdle() ? "followUp" : "steer" });
		},
	});
	pi.registerCommand("plan-status", {
		description: "Show active Plan metadata and how to review the exact body.",
		handler: async (_rawArgs, ctx) => {
			const text = activePlan ? `${planStatusText(activePlan)}\nRun /plan-view to review the exact saved body.` : planStatusText(null);
			ctx.ui.notify(text, "info");
		},
	});
	pi.registerCommand("plan-view", {
		description: "Open the exact current Plan revision in a read-only scrollable review.",
		handler: async (_rawArgs, ctx) => {
			if (!activePlan) {
				ctx.ui.notify("No active Plan.", "info");
				return;
			}
			try {
				const current = currentPlanRevision(ctx);
				const review = await showPlanReviewDialog(ctx, current, "view");
				if (review.reviewed) markPlanReviewed(current);
			} catch (error) {
				ctx.ui.notify((error as Error).message, "warning");
			}
		},
	});
	pi.registerCommand("plan-approve", {
		description: "Review and explicitly approve the exact current saved Plan revision for one execution.",
		handler: async (_rawArgs, ctx) => {
			const candidate = currentPlanRevision(ctx, true);
			if (ctx.hasUI) {
				const review = await showPlanReviewDialog(ctx, candidate, "approve");
				if (review.reviewed) markPlanReviewed(candidate);
				if (review.decision !== "approve") {
					ctx.ui.notify("Plan approval cancelled; the saved Plan remains unchanged.", "info");
					return;
				}
			}
			const approved = currentPlanRevision(ctx, true);
			if (!samePlanRevision(approved, candidate)) {
				throw new Error("The Plan changed while it was being reviewed. Review the new revision before approving.");
			}
			planApproval = {
				planId: approved.id,
				revision: approved.revision,
				contentHash: approved.contentHash,
				source: ctx.hasUI ? "ui" : "command",
			};
			ctx.ui.notify(`Approved Plan ${approved.id} revision ${approved.revision} for one execution.`, "info");
		},
	});
	pi.registerCommand("plan-clear", {
		description: "Archive and clear the active plan without creating a goal.",
		handler: async (_rawArgs, ctx) => {
			if (!activePlan) {
				ctx.ui.notify("No active plan.", "info");
				return;
			}
			clearPlan(ctx);
			ctx.ui.notify("Plan archived and cleared.", "info");
		},
	});

	// /goals <topic>: discussion/research/grilling -> confirmed normal goal draft.
	pi.registerCommand("goals", {
		description: "Discuss a new goal. The agent clarifies, researches, or grills assumptions, then proposes a draft for confirmation.",
		handler: async (rawArgs, ctx) => {
			await handleGoalCommandTopic(rawArgs, ctx, "goal", { replace: false });
		},
	});

	// /sisyphus <topic>: discussion/grilling -> confirmed Sisyphus goal draft.
	pi.registerCommand("sisyphus", {
		description: "Discuss a Sisyphus goal. The agent grills ordered steps, done criteria, blockers, and boundaries before proposing a draft.",
		handler: async (rawArgs: string, ctx: ExtensionContext) => {
			await handleGoalCommandTopic(rawArgs, ctx, "sisyphus", { replace: false });
		},
	});

	// /goals-set <objective> and /sisyphus-set <objective>: direct creation, no drafting discussion.
	pi.registerCommand("goals-set", {
		description: "Immediately create and start a normal goal from the supplied objective. No draft discussion.",
		handler: async (rawArgs, ctx) => {
			handleDirectGoalSet(rawArgs, ctx, "goal");
		},
	});
	pi.registerCommand("sisyphus-set", {
		description: "Immediately create and start a Sisyphus goal from the supplied objective. No draft discussion.",
		handler: async (rawArgs, ctx) => {
			handleDirectGoalSet(rawArgs, ctx, "sisyphus");
		},
	});

	// /goal-tweak [hint]: drafting on top of the current goal -> edits the active goal file.
	pi.registerCommand("goal-tweak", {
		description: "Refine the current goal via a drafting interview. The agent asks what to change, then edits the active goal file with the revised objective.",
		handler: async (rawArgs, ctx) => {
			await startGoalTweakDrafting(rawArgs, ctx);
		},
	});

	// /goal-clear: archive the current goal.
	pi.registerCommand("goal-clear", {
		description: "Archive the current goal.",
		handler: async (_rawArgs, ctx) => {
			await handleGoalClear(ctx);
		},
	});

	// /goal-abort: abandon and archive the current goal, or cancel drafting.
	pi.registerCommand("goal-abort", {
		description: "Abort the current goal and archive it, or cancel an in-progress drafting flow.",
		handler: async (_rawArgs, ctx) => {
			await handleGoalAbort(ctx);
		},
	});

	// /goal-pause: pause the currently running goal.
	pi.registerCommand("goal-pause", {
		description: "Pause the currently running goal. Esc also pauses while a goal is running.",
		handler: async (_rawArgs, ctx) => {
			await handleGoalPause(ctx);
		},
	});

	// /goal-resume: resume a paused goal.
	pi.registerCommand("goal-resume", {
		description: "Resume a paused goal.",
		handler: async (_rawArgs, ctx) => {
			await handleGoalResume(ctx);
		},
	});


	registerQuestionnaireTools(pi);

	pi.registerTool(defineTool({
		name: "get_goal",
		label: "Get Goal",
		description: "Get the current pi goal for this session: objective, status, auto-continue, usage, and local file paths.",
		promptSnippet: "Read the active pi goal state for the current session.",
		promptGuidelines: [
			"Use get_goal when you need the current goal before deciding whether to continue or mark it complete.",
			"Before marking a goal complete, compare every explicit requirement with concrete evidence from the workspace/session.",
			"If the returned goal has sisyphus mode on, you must execute strictly step-by-step in the order written in the objective; do not skip, combine, or rush steps, and stop to ask the user when blocked or unclear.",
		],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			if (state.goal) syncGoalPromptFromDisk(ctx);
			syncGoalTools();
			const view = goalForDisplay() ?? state.goal;
			const otherCount = otherOpenGoalCount(goalsById, focusedGoalId);
			let nudge = "";
			if (view && view.status === "active" && view.id) {
				const prior = activeGetGoalTurnsByGoalId.get(view.id) ?? 0;
				if (prior >= 2) {
					nudge = "\n\n[NUDGE] You have called get_goal multiple times this turn. Prefer concrete work tools (write/read/bash/edit) to advance the goal.";
				}
			}
			const lifecycleHint = view && (view.status === "active" || view.status === "paused")
				? "\nLifecycle tools: if evidence proves the objective is satisfied, call complete_goal({verificationSummary: \"evidence\"}); if blocked, call pause_goal({reason, suggestedAction?}); if abandoned/obsolete/unsafe, call abort_goal({reason}). For file or shell work, use the normal work tools directly (write/read/bash/edit); do not call get_goal repeatedly just to look for tools."
				: "";
			const text = view
				? `${detailedSummary(view)}${lifecycleHint}${nudge}${otherCount > 0 ? `\nOther open goals: ${otherCount} (human can run /goal-list or /goal-focus)` : ""}`
				: openGoals().length > 0
					? buildUnfocusedOpenGoalsSummary(openGoals().length)
					: detailedSummary(null);
			return {
				content: [{ type: "text", text }],
				details: goalDetails(view),
			};
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", "get_goal"), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: START_PLAN_TOOL_NAME,
		label: "Start Plan",
		description: "Enter durable Plan Mode only when the user explicitly requests an implementation plan or approval boundary before implementation. Do not use it for answer-only analysis.",
		promptSnippet: "Start durable Plan Mode only for explicit planning and approval intent.",
		promptGuidelines: [
			"Call start_plan only when the user explicitly requests Plan Mode, a durable implementation plan, or a plan/review/approval step before implementation.",
			"Do not call start_plan for answer-only investigation, analysis, audit, comparison, recommendation, or 'look into this' requests; handle those read-only in normal conversation unless the user also asks for an implementation plan.",
			"If a high-risk task might benefit from planning but the user did not request Plan Mode, clarify in normal conversation rather than starting Plan Mode automatically.",
			"Plan Mode is instruction-guided: use tools read-only, do not modify project files, and save the finished plan with save_plan.",
		],
		parameters: Type.Object({ topic: Type.String({ maxLength: MAX_PLAN_TOPIC_LENGTH, description: `What to investigate and plan (maximum ${MAX_PLAN_TOPIC_LENGTH} characters).` }) }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const plan = startPlan(params.topic, ctx);
			return {
				content: [{ type: "text", text: `${planModePrompt(plan)}\n\nDurable plan file: ${plan.activePath}` }],
				details: { plan },
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", "start_plan ") + theme.fg("muted", args?.topic ?? ""), 0, 0);
		},
	}));

	pi.registerTool(defineTool({
		name: SAVE_PLAN_TOOL_NAME,
		label: "Save Plan",
		description: "Persist the complete investigated plan and yield to the user for approval.",
		promptSnippet: "Save the complete plan to Markdown and wait for user approval.",
		promptGuidelines: [
			"Call save_plan only after enough read-only investigation to produce a reliable implementation plan.",
			"In interactive mode save_plan displays the exact saved Plan body before presenting Approve, Continue/revise, and Save-only choices. It always ends the planning turn; do not implement before execute_plan converts an approved revision.",
		],
		parameters: Type.Object({ plan: Type.String({ maxLength: MAX_PLAN_LENGTH, description: `Complete Markdown implementation plan (maximum ${MAX_PLAN_LENGTH} characters), including evidence, risks, steps, and verification.` }) }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!activePlan) throw new Error("save_plan requires an active plan. Call start_plan first.");
			const planText = params.plan.trim();
			if (!planText) throw new Error("save_plan requires non-empty plan text.");
			if (planText.length > MAX_PLAN_LENGTH) throw new Error(`save_plan plan exceeds the ${MAX_PLAN_LENGTH}-character limit.`);
			const expectedPlan = activePlan;
			activePlan = withPlanLock(ctx, () => {
				const diskPlan = readLatestActivePlan(ctx);
				if (!samePlanRevision(diskPlan, expectedPlan)) {
					throw new Error("The active plan changed in another session. Re-open Plan Mode before saving.");
				}
				return writeActivePlanFile(ctx, revisePlan(diskPlan!, { status: "awaiting_approval", plan: planText }));
			});
			planApproval = null;
			clearPlanReview();
			pi.appendEntry(PLAN_SESSION_STATE_ENTRY, planSessionState(activePlan));
			const decision = await handleSavedPlanDecision(ctx, activePlan);
			const handoff = decision === "approve"
				? "Approved; Goal conversion has been queued."
				: decision === "continue"
					? "Saved; review/revision remains active."
					: "Saved only; waiting for a later approval or revision.";
			return {
				content: [{ type: "text", text: `Plan saved for approval: ${activePlan.activePath} (revision ${activePlan.revision}, sha256 ${activePlan.contentHash})\n${handoff}` }],
				details: { planId: activePlan.id, path: activePlan.activePath, revision: activePlan.revision, contentHash: activePlan.contentHash, decision },
				terminate: true,
			};
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", "save_plan"), 0, 0);
		},
	}));

	pi.registerTool(defineTool({
		name: EXECUTE_PLAN_TOOL_NAME,
		label: "Execute Plan",
		description: "After revision-bound user or UI approval, archive the active plan and convert it into a focused goal with tasks.",
		promptSnippet: "Convert an approved durable plan into an executable goal and task list.",
		promptGuidelines: [
			"Call execute_plan only after the user explicitly approves the saved plan or clearly says to execute it.",
			"Translate the approved plan faithfully into tasks. Do not silently broaden or rewrite it.",
		],
		parameters: Type.Object({
			objective: Type.Optional(Type.String({ maxLength: MAX_PLAN_OBJECTIVE_LENGTH, description: `Goal objective (maximum ${MAX_PLAN_OBJECTIVE_LENGTH} characters). Defaults to a bounded summary linked to the approved plan.` })),
			tasks: Type.Optional(Type.Array(Type.Object({
				id: Type.String(),
				title: Type.String(),
				verificationContract: Type.Optional(Type.String()),
				lightweightSubtasks: Type.Optional(Type.Boolean()),
				subtasks: Type.Optional(Type.Any()),
			}), { maxItems: MAX_INITIAL_TASKS })),
			sisyphus: Type.Optional(Type.Boolean()),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!activePlan || activePlan.status !== "awaiting_approval" || !activePlan.plan) {
				planApproval = null;
				throw new Error("execute_plan requires a saved plan awaiting user approval.");
			}
			const approvedPlan = activePlan;

			// Validate every conversion parameter before asking the user. Any invalid
			// attempt expires prior approval, including command/current-turn tokens.
			let objective: string;
			let tasks: GoalTask[] | undefined;
			try {
				const explicitObjective = params.objective?.trim();
				if (explicitObjective && explicitObjective.length > MAX_PLAN_OBJECTIVE_LENGTH) {
					throw new Error(`execute_plan objective exceeds the ${MAX_PLAN_OBJECTIVE_LENGTH}-character limit.`);
				}
				objective = explicitObjective || boundedPlanObjective(approvedPlan);
				if (objective.length > MAX_PLAN_OBJECTIVE_LENGTH) throw new Error(`execute_plan objective exceeds the ${MAX_PLAN_OBJECTIVE_LENGTH}-character limit.`);
				if (Array.isArray(params.tasks) && params.tasks.length > MAX_INITIAL_TASKS) throw new Error(`Task list cannot exceed ${MAX_INITIAL_TASKS} tasks.`);
				tasks = normalizeDirectTasks(params.tasks);
				const settings = loadGoalSettings(ctx.cwd);
				const depthViolation = tasks ? findSubtaskDepthViolation(tasks, settings.subtaskDepth ?? 1) : undefined;
				if (depthViolation) throw new Error(depthViolation);
				const duplicateId = tasks ? firstDuplicateTaskId(tasks) : undefined;
				if (duplicateId) throw new Error(`Duplicate task id: ${duplicateId}`);
			} catch (error) {
				planApproval = null;
				throw error;
			}

			const tokenMatches = planApproval?.planId === approvedPlan.id
				&& planApproval.revision === approvedPlan.revision
				&& planApproval.contentHash === approvedPlan.contentHash;
			const reviewedToken = tokenMatches && (
				!ctx.hasUI
				|| planApproval?.source === "ui"
				|| wasPlanReviewed(approvedPlan)
			);
			if (!tokenMatches || !reviewedToken) {
				planApproval = null;
				if (!ctx.hasUI) throw new Error("execute_plan requires explicit approval of this exact plan revision; headless execution fails closed.");
				const review = await showPlanReviewDialog(ctx, approvedPlan, "approve");
				if (review.reviewed) markPlanReviewed(approvedPlan);
				if (review.decision !== "approve") {
					planApproval = null;
					throw new Error("execute_plan requires explicit approval of this exact plan revision.");
				}
				planApproval = { planId: approvedPlan.id, revision: approvedPlan.revision, contentHash: approvedPlan.contentHash, source: "ui" };
			}

			const taskList = tasks && tasks.length > 0
				? { tasks, blockCompletion: false, proposedAt: nowIso() }
				: undefined;
			let archivedPlan: PlanRecord;
			try {
				archivedPlan = withPlanLock(ctx, () => {
					const diskPlan = readLatestActivePlan(ctx);
				if (!samePlanRevision(diskPlan, approvedPlan) || diskPlan?.status !== "awaiting_approval") {
					planApproval = null;
					throw new Error("The approved plan revision was replaced, revised, or cleared by another session.");
				}
				if (planApproval?.planId !== diskPlan.id || planApproval.revision !== diskPlan.revision || planApproval.contentHash !== diskPlan.contentHash) {
					throw new Error("Approval for this plan revision is missing or was already consumed.");
				}
				planApproval = null;
				const conversionPlan = { ...diskPlan, archivedPath: archivedPlanPathFor(ctx, diskPlan) };
				const currentPool = readActiveGoalPool(ctx);
				const existingGoal = Array.from(currentPool.values()).find((goal) => sourcePlanMatches(goal, diskPlan));
				if (existingGoal) {
					goalsById.set(existingGoal.id, existingGoal);
					setFocusedGoalId(existingGoal.id, ctx, "selected");
				} else {
					replaceGoal(
						{ objective, autoContinue: true, sisyphus: params.sisyphus === true },
						ctx,
						false,
						undefined,
						taskList,
						conversionPlan,
					);
				}
				// The complete goal now exists durably. If the process exits before
				// this archive, loadPlanState will detect sourcePlanId and finish the
				// transition without creating a duplicate goal.
					return archivePlanFile(ctx, conversionPlan);
				});
			} catch (error) {
				planApproval = null;
				throw error;
			}
			if (!state.goal) throw new Error("Plan conversion failed to create a goal.");
			activePlan = null;
			planApproval = null;
			clearPlanReview();
			pi.appendEntry(PLAN_SESSION_STATE_ENTRY, planSessionState(null));
			beginAccounting();
			return {
				content: [{ type: "text", text: `Approved plan converted to goal.\nPlan archived: ${archivedPlan.archivedPath}\n${detailedSummary(state.goal)}` }],
				details: goalDetails(state.goal),
			};
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", "execute_plan"), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: CREATE_GOAL_TOOL_NAME,
		label: "Create Goal",
		description: "Immediately create and focus a durable goal after the user explicitly asks in natural language. No confirmation dialog.",
		promptSnippet: "Directly create a persistent goal from an explicit natural-language user request.",
		promptGuidelines: [
			"Call create_goal when the user explicitly asks to create, set, start, or keep working toward a long-running goal. Their explicit language is authorization; do not ask for redundant confirmation.",
			"If the request is ambiguous, clarify in normal conversation before calling create_goal.",
			"Include tasks when the goal naturally decomposes into trackable milestones. Do not create a task list for a simple single-step goal.",
			"Creating a new goal focuses it and leaves other open goals untouched. Do not archive or replace another goal unless the user explicitly asks.",
			"Do not call create_goal while Plan Mode is active. After approval, use execute_plan instead.",
		],
		parameters: Type.Object({
			objective: Type.String({ description: "Concrete objective to pursue." }),
			autoContinue: Type.Optional(Type.Boolean({ description: "Whether pi should keep sending continuation prompts until complete. Defaults to true." })),
			sisyphus: Type.Optional(Type.Boolean({ description: "Use the Sisyphus ordered-execution style. Default false." })),
			verificationContract: Type.Optional(Type.String({ description: "Optional evidence required before completion." })),
			tasks: Type.Optional(Type.Array(Type.Object({
				id: Type.String({ description: "Short stable task id" }),
				title: Type.String({ description: "Human-readable task title" }),
				verificationContract: Type.Optional(Type.String()),
				lightweightSubtasks: Type.Optional(Type.Boolean()),
				subtasks: Type.Optional(Type.Any()),
			}), { maxItems: MAX_INITIAL_TASKS })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const objective = params.objective.trim();
			if (!objective) throw new Error("create_goal requires a non-empty objective.");
			if (Array.isArray(params.tasks) && params.tasks.length > MAX_INITIAL_TASKS) throw new Error(`Task list cannot exceed ${MAX_INITIAL_TASKS} tasks.`);
			if (activePlan) {
				return {
					content: [{ type: "text", text: "Plan Mode is active. Save and execute the plan after user approval, or /plan-clear before creating an unrelated goal." }],
					details: goalDetails(state.goal),
				};
			}

			const tasks = normalizeDirectTasks(params.tasks);
			const settings = loadGoalSettings(ctx.cwd);
			const depthViolation = tasks ? findSubtaskDepthViolation(tasks, settings.subtaskDepth ?? 1) : undefined;
			if (depthViolation) throw new Error(depthViolation);
			const duplicateId = tasks ? firstDuplicateTaskId(tasks) : undefined;
			if (duplicateId) throw new Error(`Duplicate task id: ${duplicateId}`);

			clearContinuationState();
			clearActiveAccounting();
			confirmationIntent = null;
			const taskList = tasks && tasks.length > 0
				? { tasks, blockCompletion: false, proposedAt: nowIso() }
				: undefined;
			replaceGoal(
				{ objective, autoContinue: params.autoContinue ?? true, sisyphus: params.sisyphus === true },
				ctx,
				false,
				params.verificationContract?.trim() || undefined,
				taskList,
			);
			if (!state.goal) throw new Error("Goal creation failed.");
			beginAccounting();
			return {
				content: [{ type: "text", text: buildGoalCreatedReport({ objective, detailedSummary: detailedSummary(state.goal) }) }],
				details: goalDetails(state.goal),
			};
		},
		renderCall(args, theme) {
			const prefix = args?.sisyphus ? "create_goal sisyphus " : "create_goal ";
			return new Text(theme.fg("toolTitle", prefix) + theme.fg("muted", args?.objective ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	// Agent's goal-confirmation entry point. Shows the user a full plain-text
	// draft report with two choices: [Confirm] (creates the goal) or
	// [Continue Chatting] (returns control to the agent for more clarification).
	// Schema gates enforce focus-vs-sisyphus consistency; draftId is ignored for
	// one-release compatibility with older prompt residue.
	// In headless mode (no UI), auto-confirms — harness-friendly.
	pi.registerTool(defineTool({
		name: PROPOSE_DRAFT_TOOL_NAME,
		label: "Propose Goal Draft",
		description: "Legacy opt-in drafting path for explicit /goals or /sisyphus discussions. Shows Confirm / Continue Chatting before creation.",
		promptSnippet: "Propose the drafted goal to the user with a full plain-text Confirm / Continue Chatting dialog.",
		promptGuidelines: [
			"Call propose_goal_draft when a /goals or /sisyphus intent discussion has enough information to write a concrete goal. Ask a focused question only when the request is still ambiguous.",
			"If an answer exposes ambiguity, keep interviewing the user — do not propose prematurely.",
			"The user will see a full plain-text draft report plus a [Confirm] / [Continue Chatting] choice. Confirm creates the goal; Continue Chatting returns control to you to ask follow-up questions.",
			"If the tool returns 'continue chatting', ask the user what they want changed. Do NOT propose again immediately with the same content; iterate based on their feedback first.",
			"The sisyphus field must match the user's confirmation focus: /sisyphus -> sisyphus=true, /goals -> sisyphus=false. The schema enforces this; mismatched proposals are REJECTED.",
			"For sisyphus goals, preserve the user's requested ordered style and completion standard. Do not add reconnaissance/preflight steps, merge steps, reorder steps, or change the mode without explicit user confirmation.",
			"This confirmation flow applies only when the user explicitly invoked /goals or /sisyphus. For an explicit natural-language request to create a goal directly, use create_goal without an extra confirmation dialog.",
			"You may include a Verification contract: section in the objective to specify what verification evidence is required before the goal can be completed. This is optional — if omitted, no per-goal contract enforcement applies.",
		],
		parameters: Type.Object({
			objective: Type.String({ description: "Full goal text. For Sisyphus goals this MUST include the user's numbered steps + per-step done criteria, taken faithfully from the user's input." }),
			autoContinue: Type.Optional(Type.Boolean({ description: "Whether pi should keep sending continuation prompts until complete. Default true." })),
			sisyphus: Type.Optional(Type.Boolean({ description: "Must equal true for /sisyphus discussion, false for /goals discussion. Schema-enforced via B1 gate." })),
			tasks: Type.Optional(Type.Array(Type.Object({
				id: Type.String({ description: "Short stable slug e.g. 'task-1'" }),
				title: Type.String({ description: "Human-readable task title" }),
				verificationContract: Type.Optional(Type.String({ description: "Optional verification contract for this task." })),
				lightweightSubtasks: Type.Optional(Type.Boolean({ description: "If true, subtasks are lightweight (no completion enforcement). Default false." })),
				subtasks: Type.Optional(Type.Any({ description: "Optional recursive array of sub-tasks (same shape as parent)." })),
			}), { description: "Optional task list to confirm together with the goal in a single step. Each task supports recursive subtasks." })),
			draftId: Type.Optional(Type.String({ description: "Deprecated compatibility field. It is accepted but ignored; current goal confirmation no longer depends on hidden draft ids." })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const validation = validateGoalDraftProposal({
				intent: confirmationIntent,
				hasUnfinishedGoal: !!state.goal && state.goal.status !== "complete",
				objective: params.objective,
				sisyphus: params.sisyphus,
				draftId: params.draftId,
			});
			if (!validation.ok) {
				if (validation.clearDrafting) {
					confirmationIntent = null;
					syncGoalTools();
				}
				return {
					content: [{ type: "text", text: validation.message }],
					details: goalDetails(state.goal),
				};
			}
			const activeIntent = confirmationIntent;
			if (!activeIntent) throw new Error("Goal confirmation intent disappeared during proposal validation.");

			// All schema gates passed. Decide how to confirm.
			const objective = validation.objective;
			const autoContinueFlag = params.autoContinue ?? true;
			const sisyphusFlag = validation.expectedSisyphus;
			// Build confirmation text: goal + optional task list
			let taskSummarySection = "";
			let tasksToCreate: GoalTask[] | undefined;
			if (params.tasks && params.tasks.length > 0) {
				tasksToCreate = params.tasks.map((t) => {
					const task: GoalTask = {
						id: (t as Record<string, unknown>).id as string,
						title: (t as Record<string, unknown>).title as string,
						status: "pending",
						verificationContract: (t as Record<string, unknown>).verificationContract as string | undefined,
						lightweightSubtasks: (t as Record<string, unknown>).lightweightSubtasks === true ? true : undefined,
					};
					const rawSubtasks = (t as Record<string, unknown>).subtasks;
					if (Array.isArray(rawSubtasks) && rawSubtasks.length > 0) {
						task.subtasks = rawSubtasks.map((s) => normalizeTaskItem(s as Record<string, unknown>)).filter((s): s is GoalTask => !!s);
					}
					return task;
				});
				// Validate subtask depth BEFORE showing dialog (consistent with propose_task_list)
				const settings = loadGoalSettings(ctx.cwd);
				const depthViolation = findSubtaskDepthViolation(tasksToCreate, settings.subtaskDepth ?? 1);
				if (depthViolation) {
					return {
						content: [{ type: "text", text: depthViolation }],
						details: goalDetails(state.goal),
					};
				}
				const taskLines = renderConfirmationTasks(tasksToCreate, 0);
				taskSummarySection = `\n\n┌─ TASKS ─────────────────────────────────────┐\n${taskLines.join("\n")}\n└──────────────────────────────────────────────┘`;
			}

			const draftSummary = buildDraftConfirmationText({
				focus: activeIntent.focus,
				originalTopic: activeIntent.originalTopic,
				// Tasks section appears FIRST in the context so it stays visible
				// even when the dialog caps long context lines.
				objective: taskSummarySection ? `${taskSummarySection}

${objective}` : objective,
				autoContinue: autoContinueFlag,
			});

			const headless = shouldAutoConfirmProposal({ hasUI: ctx.hasUI, autoConfirmEnv: process.env.PI_GOAL_AUTO_CONFIRM });

			let decision: { decision: "confirm" | "continue"; auditorEnabled: boolean };
			const auditorDefault = isAuditorEnabledByDefault(loadGoalSettings(ctx.cwd));
			if (headless) {
				// Headless: auto-confirm (tests and non-TUI sessions).
				decision = { decision: "confirm", auditorEnabled: auditorDefault };
			} else {
				// TUI: show overlay dialog.
				try {
					decision = await showProposalDialog(ctx, draftSummary, activeIntent.focus, auditorDefault);
				} catch (err) {
					const message = proposalDialogFailureMessage(err);
					ctx.ui.notify(message, "error");
					return {
						content: [{ type: "text", text: message }],
						details: goalDetails(state.goal),
					};
				}
			}

			if (decision.decision === "confirm") {
				// Extract verification contract from objective before creation
				const { objective: cleanedObjective, verificationContract } = extractVerificationContract(objective);
				const config: GoalCreationConfig = {
					objective: cleanedObjective,
					autoContinue: autoContinueFlag,
					sisyphus: sisyphusFlag,
				};
				confirmationIntent = null;
				replaceGoal(config, ctx, false, verificationContract);

				// Set skipAuditor on the goal if user toggled auditor off
				if (!decision.auditorEnabled && state.goal) {
					state.goal = { ...state.goal, skipAuditor: true };
					setGoal(state.goal, ctx);
				}

				// Set task list if provided
				if (tasksToCreate && tasksToCreate.length > 0 && state.goal) {
					const now = nowIso();
					state.goal = {
						...state.goal,
						taskList: {
							tasks: tasksToCreate,
							blockCompletion: false,
							proposedAt: now,
						},
						updatedAt: now,
					};
					setGoal(state.goal, ctx);
					syncGoalTools();
					updateUI(ctx);
				}

				syncGoalTools();
				return {
					content: [{ type: "text", text: buildGoalCreatedReport({ objective, detailedSummary: detailedSummary(state.goal) }) }],
					details: goalDetails(state.goal),
					terminate: true,
				};
			}
			// "continue" — user wants to keep chatting. Drafting state stays armed.
			return {
				content: [{
					type: "text",
					text: "Goal draft refinement requested (Continue Chatting). The goal was not created — drafting remains active. Ask the user what they want changed about the draft (objective, scope, criteria, steps), then revise and call propose_goal_draft again. Do not re-propose the same content — wait for the user's input first.",
				}],
				details: goalDetails(state.goal),
			};
		},
		renderCall(args, theme) {
			const prefix = args?.sisyphus ? "propose_goal_draft sisyphus " : "propose_goal_draft ";
			return new Text(theme.fg("toolTitle", prefix) + theme.fg("muted", truncateText(args?.objective ?? "", 80)), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: PROPOSE_TWEAK_TOOL_NAME,
		label: "Propose Goal Tweak",
		description: "Propose a goal tweak or auto-start the /goal-tweak drafting flow. When a goal is active or paused and no /goal-tweak flow is active, calling this auto-starts the drafting interview; inside an active flow it presents the revised goal for confirmation.",
		promptSnippet: "Propose the revised goal to the user with a Confirm / Continue Chatting dialog.",
		promptGuidelines: [
			"Always callable when a goal is active or paused. Calling outside a /goal-tweak flow automatically starts one — the tool enters a drafting interview so you can clarify the change before proposing.",
			"newObjective must be the FULL revised objective text, formatted the same way as the original (=== Goal === or === Sisyphus Goal === block). Do NOT pass a diff or partial patch; pass the whole new objective.",
			"For Sisyphus goals: preserve the Sisyphus style and ordered-plan wording unless the user explicitly asks to remove it.",
			"changeSummary is a one-sentence description of WHAT changed (for the confirmation dialog, activity log, and tweak log). When auto-starting a tweak flow, this is used as the hint for the drafting interview.",
			"The user will see a full plain-text report plus a [Confirm] / [Continue Chatting] choice. Confirm applies the tweak; Continue Chatting returns control to you to ask follow-up questions.",
			"If the tool returns 'continue chatting', ask the user what they want changed. Do NOT re-propose the same content immediately; iterate based on their feedback first.",
			"Do NOT use write/edit/bash to modify the active goal file directly. propose_goal_tweak is the only sanctioned channel.",
			"tasks (optional): an array of task objects to REPLACE the current goal's task list. When omitted,",
			"  the existing task list is inherited as-is. When provided, the full task list is replaced with",
			"  the new tasks — add/remove/change tasks by passing the complete updated list.",
			"  Each task has: {id, title, verificationContract?, lightweightSubtasks?, subtasks?}.",
			"  Subtasks use the same shape recursively. The task list is displayed in the confirmation",
			"  dialog alongside the objective diff, matching propose_goal_draft's rendering format.",
			"Start from the current goal's objective text and task list (the inheritance defaults), then",
			"  edit/rewrite them directly rather than composing a goal from scratch.",
		],
		parameters: Type.Object({
			newObjective: Type.String({ description: "The complete revised objective text. For Sisyphus goals, preserve the Sisyphus style unless the user explicitly changes it." }),
			changeSummary: Type.String({ description: "One-sentence description of what was changed (used in confirmation dialog, activity log, and tweak log)." }),
			tasks: Type.Optional(Type.Array(Type.Object({
				id: Type.String({ description: "Short stable slug e.g. 'task-1'" }),
				title: Type.String({ description: "Human-readable task title" }),
				verificationContract: Type.Optional(Type.String({ description: "Optional verification contract for this task." })),
				lightweightSubtasks: Type.Optional(Type.Boolean({ description: "If true, subtasks are lightweight (no completion enforcement). Default false." })),
				subtasks: Type.Optional(Type.Any({ description: "Optional recursive array of sub-tasks (same shape as parent)." })),
			}), { description: "Optional task list to replace the current goal's tasks. When omitted the existing task list is inherited. Each task supports recursive subtasks." })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			if (!state.goal) {
				return {
					content: [{ type: "text", text: "No goal is set; propose_goal_tweak is a no-op." }],
					details: goalDetails(state.goal),
				};
			}
			if (state.goal.status !== "active" && state.goal.status !== "paused") {
				return {
					content: [{ type: "text", text: `Goal is ${statusLabel(state.goal)}; cannot apply a tweak.` }],
					details: goalDetails(state.goal),
				};
			}
			const newObjective = params.newObjective.trim();
			if (!newObjective) throw new Error("propose_goal_tweak requires a non-empty newObjective.");
			const changeSummary = params.changeSummary.trim();
			if (!changeSummary) throw new Error("propose_goal_tweak requires a non-empty changeSummary.");

			// Resolve tasks: inherit from current goal if not provided, or normalize/validate the passed tasks.
			let tweakTasks: GoalTask[] | undefined;
			if (params.tasks && Array.isArray(params.tasks) && params.tasks.length > 0) {
				tweakTasks = params.tasks.map((t: Record<string, unknown>) => {
					const task: GoalTask = {
						id: t.id as string,
						title: t.title as string,
						status: "pending",
						verificationContract: t.verificationContract as string | undefined,
						lightweightSubtasks: t.lightweightSubtasks === true ? true : undefined,
					};
					const rawSubtasks = t.subtasks;
					if (Array.isArray(rawSubtasks) && rawSubtasks.length > 0) {
						task.subtasks = rawSubtasks
							.map((s: Record<string, unknown>) => normalizeTaskItem(s))
							.filter((s: GoalTask | undefined): s is GoalTask => !!s);
					}
					return task;
				});
				// Validate task list
				if (tweakTasks.length > 50) {
					return { content: [{ type: "text", text: "Task list cannot exceed 50 tasks." }], details: goalDetails(state.goal) };
				}
				const settings = loadGoalSettings(ctx.cwd);
				const depthViolation = findSubtaskDepthViolation(tweakTasks, settings.subtaskDepth ?? 1);
				if (depthViolation) {
					return { content: [{ type: "text", text: depthViolation }], details: goalDetails(state.goal) };
				}
			} else {
				// Inherit current task list when no tasks parameter provided
				if (state.goal.taskList && state.goal.taskList.tasks.length > 0) {
					tweakTasks = state.goal.taskList.tasks;
				}
			}

			// Auto-start the tweak drafting flow if not already active.
			if (tweakDraftingFor !== state.goal.id) {
				await startGoalTweakDrafting(changeSummary, ctx);
				return {
					content: [{
						type: "text",
						text: "Tweak drafting flow auto-started. The drafting interview prompt will arrive in a new turn. " +
							"Ask the user clarifying questions as needed, refine the proposal, then call propose_goal_tweak again with the complete revision.",
					}],
					details: goalDetails(state.goal),
				};
			}

			// Build the confirmation dialog text.
			const draftSummary = buildTweakConfirmationText({
				currentObjective: state.goal.objective,
				newObjective,
				changeSummary,
				sisyphus: !!state.goal.sisyphus,
				tasks: tweakTasks,
			});

			const headless = shouldAutoConfirmProposal({ hasUI: ctx.hasUI, autoConfirmEnv: process.env.PI_GOAL_AUTO_CONFIRM });

			let decision: { decision: "confirm" | "continue"; auditorEnabled: boolean };
			if (headless) {
				decision = { decision: "confirm", auditorEnabled: !state.goal.skipAuditor };
			} else {
				try {
					decision = await showProposalDialog(ctx, draftSummary, state.goal.sisyphus ? "sisyphus" : "goal", !state.goal.skipAuditor);
				} catch (err) {
					const message = proposalDialogFailureMessage(err);
					ctx.ui.notify(message, "error");
					return {
						content: [{ type: "text", text: message }],
						details: goalDetails(state.goal),
					};
				}
			}

			if (decision.decision === "confirm") {
				// Persist any auditor toggle change
				if (state.goal) {
					state.goal = { ...state.goal, skipAuditor: !decision.auditorEnabled };
				}
				// Extract verification contract from revised objective
				const { objective: cleanedObjective, verificationContract } = extractVerificationContract(newObjective);
				// Apply the tweak: write the new objective to disk authoritatively.
				const next: GoalRecord = {
					...state.goal,
					objective: cleanedObjective,
					verificationContract: verificationContract,
					updatedAt: nowIso(),
					// Clear any prior agent pause reason — the user has redefined the work.
					pauseReason: undefined,
					pauseSuggestedAction: undefined,
					taskList: tweakTasks && tweakTasks.length > 0
						? { tasks: tweakTasks, blockCompletion: false, proposedAt: nowIso() }
						: undefined,
				};
				// IMPORTANT: bypass setGoal() / persist() here. persist() calls
				// syncGoalPromptFromDisk() which would RE-READ the stale objective
				// from the still-old goal file on disk and clobber our new objective
				// before writing. propose_goal_tweak is the authoritative source for
				// objective changes — the disk is downstream, not upstream. Do the
				// minimal state update manually:
				//   1) write the new record to disk authoritatively
				//   2) update in-memory `goal` to the canonical post-write record
				//   3) append the state entry and re-sync tools
				//   4) clear the tweak drafting gate so propose_goal_tweak can't be re-used
				state.goal = writeActiveGoalFile(ctx, next);
				appendGoalState(state.goal);
				tweakDraftingFor = null;
				// Reset autoContinue counter — plan changed, agent gets a fresh chain.
				resetGetGoalNudgeState(state.goal.id);
				// Mark turn-stopped so subsequent in-turn tool calls are blocked.
				turnStoppedFor = { goalId: state.goal.id, turnSeq };
				syncGoalTools();
				updateUI(ctx);
				ctx.ui.notify(`Goal tweaked: ${truncateText(changeSummary, 160)}`, "info");
				return {
					content: [{
						type: "text",
						text: `Goal tweak applied. ${changeSummary}\nStop now; the next continuation will arrive automatically if the goal is active.`,
					}],
					details: goalDetails(state.goal),
					terminate: true,
				};
			}

			// "continue" — user wants to keep chatting. Drafting state stays armed.
			return {
				content: [{
					type: "text",
					text: "Goal tweak refinement requested (Continue Chatting). The tweak was not applied — drafting remains active. Ask the user what they want changed about the revision, then revise and call propose_goal_tweak again. Do not re-propose the same content — wait for the user's input first.",
				}],
				details: goalDetails(state.goal),
			};
		},
		renderCall(args, theme) {
			const summary = typeof args?.changeSummary === "string" ? truncateText(args.changeSummary, 80) : "";
			return new Text(theme.fg("toolTitle", "propose_goal_tweak ") + theme.fg("muted", summary), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: "complete_goal",
		label: "Complete Goal",
		description: "Mark the current active or paused pi goal complete. Only call this when the goal objective is actually achieved — no required work remains.",
		promptSnippet: "Mark the active or paused pi goal complete — only when every requirement is satisfied.",
		promptGuidelines: [
			"Call complete_goal only when the pi goal objective has actually been achieved and no required work remains.",
			"Before calling complete_goal, you MUST provide a verificationSummary that addresses every success criterion and any verification contract on the goal. Fold all verification evidence (test output, grep results, requirements coverage) into this single field.",
			"The auditor is authoritative: completion is archived only if the auditor report ends with <approved/>. If it ends with <disapproved/> or no approval marker, complete_goal is rejected and the goal remains open.",
			"Do NOT call complete_goal if any work remains, even if substantial progress was made. Do not use it merely because work is stopping, tests passed, or you are blocked.",
			"Do not use complete_goal=complete as an escape hatch when you are blocked. If you are blocked, call pause_goal({reason, suggestedAction?}) instead so the user can intervene.",
			"For sisyphus goals, do not mark complete until every numbered step has been executed and individually verified against its done criterion.",
			"The goal objective is immutable. The agent MUST NOT modify the goal objective on its own initiative. If the user gives requirements, feedback, or corrections that differ from the goal objective, ask the user to run /goal-tweak to revise the goal. Use goal_question to confirm when the change is ambiguous.",
			"If the goal has a verificationContract, your verificationSummary must address every item in the contract. The auditor will cross-check your claims against real artifacts.",
		],
		parameters: Type.Object({
			status: Type.Optional(StringEnum([COMPLETE_STATUS] as const, { description: "Set to complete only when the objective is achieved." })),
			completionSummary: Type.Optional(Type.String({ maxLength: MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH, description: "Concise completion claim and evidence summary passed to the independent auditor agent." })),
			verificationSummary: Type.String({ maxLength: MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH, description: "Required verification evidence showing what was checked before declaring completion. Must address every success criterion and any verification contract on the goal. Examples: 'Ran npm test (0 failures), re-read requirements and confirmed A1-A3 complete, grepped for remaining STP references (none found).' The exact requirements depend on the specific goal." }),
			confirmBypassAuditor: Type.Optional(Type.Boolean({ description: "Set to true to confirm bypassing the independent auditor when it is disabled in settings." })),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (typeof params.verificationSummary !== "string" || params.verificationSummary.length > MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH) {
				throw new Error(`complete_goal verificationSummary must not exceed ${MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH} characters.`);
			}
			if (params.completionSummary !== undefined && (typeof params.completionSummary !== "string" || params.completionSummary.length > MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH)) {
				throw new Error(`complete_goal completionSummary must not exceed ${MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH} characters.`);
			}
			if (workflowSessionClosing || workflowSessionAbortController?.signal.aborted) return closingCompletionResult();
			reconcileFocusedGoalFromDisk(ctx);

			// -- Phase 2: Status validation --
			const effectiveStatus = params.status ?? COMPLETE_STATUS;
			if (effectiveStatus !== COMPLETE_STATUS) {
				throw new Error("complete_goal requires status=complete when marking a goal complete.");
			}

			// -- Phase 3: Completion --
			const completionGate = validateGoalCompletion({ goal: state.goal, runningGoalId });
			if (!completionGate.ok) {
				return {
					content: [{ type: "text", text: completionGate.message }],
					details: goalDetails(state.goal),
				};
			}
			if (!state.goal) throw new Error("Goal disappeared during completion validation.");

			// Task gate: warn if blockCompletion is enabled and tasks remain pending
			const disableTasksSettings = loadGoalSettings(ctx.cwd).disableTasks;
			if (!disableTasksSettings) {
				const taskWarning = state.goal.taskList ? taskCompletionBlockWarning(state.goal.taskList) : null;
				if (taskWarning) {
					return {
						content: [{ type: "text", text: taskWarning }],
						details: goalDetails(state.goal),
					};
				}
			}

			// Verification contract gate: if the goal has a contract, verificationSummary must be non-empty
			const disableContractsSettings = loadGoalSettings(ctx.cwd).disableContracts;
			if (!disableContractsSettings) {
				const contractGate = validateVerificationSummary({
					verificationContract: state.goal.verificationContract,
					verificationSummary: params.verificationSummary,
				});
				if (!contractGate.ok) {
					return {
						content: [{ type: "text", text: contractGate.message }],
						details: goalDetails(state.goal),
					};
				}
			}

			const auditTarget = mergeGoalPromptFromDisk(ctx, state.goal);
			const completionSessionGeneration = workflowSessionGeneration;
			const sessionSignal = workflowSessionAbortController?.signal;
			const completionSignal = signal && sessionSignal
				? AbortSignal.any([signal, sessionSignal])
				: signal ?? sessionSignal;
			assertWorkflowCompletionOpen(ctx, completionSessionGeneration, completionSignal);
			const commitCompletion = async () => {
				try {
					const completion = await markGoalCompleteAfterAccounting(
						ctx,
						auditTarget,
						params.verificationSummary,
						params.completionSummary,
						completionSessionGeneration,
						completionSignal,
					);
					return completion.ok ? null : {
						content: [{ type: "text" as const, text: `Goal completion rejected by external completion gate.\n${completion.error}` }],
						details: goalDetails(state.goal),
					};
				} finally {
					stopAuditAnimation();
					auditProgress = null;
					goalWidgetComponent?.invalidate();
				}
			};
			const settings = loadGoalSettingsFileConfig(ctx.cwd);
			const auditorLabel = settings.provider || settings.model || settings.thinkingLevel
				? `${settings.provider ?? "default"}/${settings.model ?? "default"}${settings.thinkingLevel ? `:${settings.thinkingLevel}` : ""}`
				: "default";

			// Check if auditor is disabled per-goal (user toggled it off during goal confirmation)
			if (auditTarget.skipAuditor) {
				const externalRejection = await commitCompletion();
				if (externalRejection) return externalRejection;
				pi.sendMessage<GoalAuditEventDetails>({
					customType: GOAL_AUDIT_ENTRY,
					content: `Goal completed — per-goal auditor disabled.`,
					display: true,
					details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
				});
				appendGoalState(state.goal);
				turnStoppedFor = state.goal ? { goalId: state.goal.id, turnSeq } : null;
				resetGetGoalNudgeState(state.goal?.id);
				syncGoalTools();
				updateUI(ctx);
				return {
					content: [{
						type: "text",
						text: buildCompletionReport({
							detailedSummary: detailedSummary(state.goal),
							completionSummary: params.completionSummary,
							auditSkippedReason: "per-goal auditor disabled",
							taskSummary: state.goal?.taskList ? buildTaskSummary(state.goal.taskList) : null,
						}),
					}],
					details: goalDetails(state.goal),
					terminate: true,
				};
			}

			// Check if auditor is disabled in settings
			if (settings.disabled === true) {
				if (params.confirmBypassAuditor !== true) {
					return {
						content: [{ type: "text", text: [
							"The completion auditor is disabled in settings.",
							"",
							`Use \`goal_question\` to ask the user: "The independent completion auditor is disabled. Bypass independent verification and mark the goal complete?"`,  
							"If the user confirms, call complete_goal again with confirmBypassAuditor: true.",
						].join("\n") }],
						details: goalDetails(state.goal),
					};
				}
				// Auditor disabled and confirmed — completion messaging follows the final
				// external gate and completion CAS.
				const externalRejection = await commitCompletion();
				if (externalRejection) return externalRejection;
				pi.sendMessage<GoalAuditEventDetails>({
					customType: GOAL_AUDIT_ENTRY,
					content: `Goal completed — auditor disabled in settings.`,
					display: true,
					details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
				});
				appendGoalState(state.goal);
				turnStoppedFor = state.goal ? { goalId: state.goal.id, turnSeq } : null;
				resetGetGoalNudgeState(state.goal?.id);
				syncGoalTools();
				updateUI(ctx);
				return {
					content: [{
						type: "text",
						text: buildCompletionReport({
							detailedSummary: detailedSummary(state.goal),
							completionSummary: params.completionSummary,
							auditSkippedReason: "auditor disabled in settings",
							taskSummary: state.goal?.taskList ? buildTaskSummary(state.goal.taskList) : null,
						}),
					}],
					details: goalDetails(state.goal),
					terminate: true,
				};
			}

			// Auditor is enabled — run the normal audit flow
			await pi.sendMessage<GoalAuditEventDetails>({
				customType: GOAL_AUDIT_ENTRY,
				content: [
					"Auditor: I am starting the independent completion audit.",
					`Goal id: ${auditTarget.id}`,
					`Auditor model: ${auditorLabel}`,
					params.completionSummary?.trim() ? `Completion claim: ${params.completionSummary.trim()}` : undefined,
				].filter((line): line is string => line !== undefined).join("\n"),
				display: true,
				details: { phase: "started", goalId: auditTarget.id, auditor: auditorLabel },
			}, { triggerTurn: true });
			assertWorkflowCompletionOpen(ctx, completionSessionGeneration, completionSignal);
			// Set up auditor progress display (before createAgentSession)
			const auditStartedAt = Date.now();
			auditProgress = {
				recentOutput: [],
				phase: "running",
				elapsedMs: 0,
			};
			// Start animation timer for the spinner in the auditor widget
			stopAuditAnimation();
			auditAnimationTimer = setInterval(() => {
				if (!auditProgress) {
					stopAuditAnimation();
					return;
				}
				auditProgress.elapsedMs = Date.now() - auditStartedAt;
				goalWidgetComponent?.invalidate();
			}, 80);
			auditAnimationTimer.unref?.();

			// Create a dedicated AbortController for the audit so it can be interrupted via Escape
			auditAbortController?.abort(); // Clean up any stale controller
			auditAbortController = new AbortController();
			const auditSignal = completionSignal
				? AbortSignal.any([auditAbortController.signal, completionSignal])
				: auditAbortController.signal;

			const auditor = await runGoalCompletionAuditor({
				ctx,
				goal: auditTarget,
				completionSummary: params.completionSummary,
				detailedSummary: detailedSummary(auditTarget),
				verificationSummary: params.verificationSummary,
				settings: loadGoalSettings(ctx.cwd),
				signal: auditSignal,
				onProgress: (progress) => {
					// The auditor reports `done` before the additive external gates and
					// exact completion CAS run. Never expose that as the widget's success
					// checkmark; keep it in a non-success finalizing state until commit.
					const safeProgress = progress.phase === "done"
						? { ...progress, phase: "producing_report" as const, label: "Finalizing audit verdict" }
						: progress;
					auditProgress = {
						...safeProgress,
						elapsedMs: Date.now() - auditStartedAt,
					};
					goalWidgetComponent?.invalidate();
				},
			});
			// Clear abort controller — audit finished on its own
			auditAbortController = null;
			// Clear auditor progress display
			stopAuditAnimation();
			assertWorkflowCompletionOpen(ctx, completionSessionGeneration, completionSignal);

			// If the audit was aborted by the user (Esc), show a TUI dialog letting
			// the user choose: mark complete without audit, or continue working.
			if (auditor.error === "Auditor aborted.") {
				auditProgress = null;
				goalWidgetComponent?.invalidate();
				updateUI(ctx);

				showingEscapeDialog = true;
				const userChoice: EscapeDialogResult = await showEscapeDialog(ctx, auditTarget.objective);
				showingEscapeDialog = false;
				assertWorkflowCompletionOpen(ctx, completionSessionGeneration, completionSignal);

				if (userChoice === "complete_without_audit") {
					// ── Mark complete without audit ────────────────────────────
					const externalRejection = await commitCompletion();
					if (externalRejection) return externalRejection;
					pi.sendMessage<GoalAuditEventDetails>({
						customType: GOAL_AUDIT_ENTRY,
						content: `Goal completed — user bypassed audit via Escape.`,
						display: true,
						details: { phase: "skipped", goalId: auditTarget.id, auditor: auditorLabel },
					});
					appendGoalState(state.goal);
					turnStoppedFor = state.goal ? { goalId: state.goal.id, turnSeq } : null;
					resetGetGoalNudgeState(state.goal?.id);
					syncGoalTools();
					updateUI(ctx);
					return {
						content: [{
							type: "text",
							text: [
								"User chose to mark the goal complete (bypassed audit via Escape).",
								"",
								"The goal is complete. Provide a final summary of what was accomplished.",
							].join("\n"),
						}],
						details: goalDetails(state.goal),
					};
				} else {
					// ── Continue working → pause the goal ──────────────
					pauseActiveGoal(ctx);
					turnStoppedFor = state.goal ? { goalId: state.goal.id, turnSeq } : null;
					return {
						content: [{ type: "text", text: "Goal paused — user chose to continue working after skipping audit." }],
						details: state.goal ? goalDetails(state.goal) : undefined,
					};
				}
			}

			// Keep an approved audit visibly pending until external gates and the
			// exact final CAS succeed. `done` renders as an audit-complete checkmark,
			// so publishing it before commitCompletion would be a false success state.
			if (auditProgress && auditor.output) {
				const outputLines = auditor.output.split("\n").slice(0, 8);
				auditProgress = {
					...auditProgress,
					phase: auditor.approved ? "producing_report" : "done",
					label: auditor.approved ? "Waiting for external completion gates" : auditProgress.label,
					recentOutput: outputLines,
					elapsedMs: Date.now() - auditStartedAt,
				};
				goalWidgetComponent?.invalidate();
			}
			if (!auditor.approved) {
				const verdict = auditor.error ? "error" : "disapproved" as const;
				const rejectionAt = nowIso();
				const rejectionReport = (auditor.output || auditor.error || "Auditor produced no output.").trim().slice(0, 1_000);
				if (state.goal?.id === auditTarget.id && state.goal.status === "active") {
					try {
						state.goal = commitExistingGoalMutation(ctx, {
							...state.goal,
							lastAuditRejection: { report: rejectionReport, at: rejectionAt },
						});
						appendGoalState(state.goal);
					} catch {
						// The audit rejection remains visible in this turn; a concurrent Goal
						// mutation wins rather than being overwritten for diagnostic metadata.
						reconcileFocusedGoalFromDisk(ctx, { preserveMemoryUsage: true });
					}
				}
				// Clear auditor progress to restore normal widget state
				auditProgress = null;
				goalWidgetComponent?.invalidate();
				const rejectionText = [
					"Goal audit rejected.",
					"",
					"Goal completion rejected by independent auditor.",
					auditor.model ? `Auditor model: ${auditor.model}${auditor.thinkingLevel ? `:${auditor.thinkingLevel}` : ""}` : undefined,
					auditor.error ? `Auditor error: ${auditor.error}` : undefined,
					"",
					auditor.output || "Auditor produced no approval marker.",
				].filter((line): line is string => line !== undefined).join("\n");
				pi.sendMessage<GoalAuditEventDetails>({
					customType: GOAL_AUDIT_ENTRY,
					content: rejectionText,
					display: true,
					details: { phase: "rejected", goalId: auditTarget.id, auditor: auditor.model },
				});
				return {
					content: [{ type: "text", text: rejectionText }],
					details: goalDetails(state.goal),
				};
			}
			const approvalText = [
				"Auditor: I approve this completion claim.",
				auditor.model ? `Auditor model: ${auditor.model}${auditor.thinkingLevel ? `:${auditor.thinkingLevel}` : ""}` : undefined,
				"",
				auditor.output || "Auditor approved completion.",
			].filter((line): line is string => line !== undefined).join("\n");
			// Account for any remaining elapsed time, then complete the exact
			// semantically-audited goal revision. Do not publish approval until the
			// external gates and final completion CAS have both succeeded.
			const externalRejection = await commitCompletion();
			if (externalRejection) return externalRejection;
			pi.sendMessage<GoalAuditEventDetails>({
				customType: GOAL_AUDIT_ENTRY,
				content: approvalText,
				display: true,
				details: { phase: "approved", goalId: auditTarget.id, auditor: auditor.model },
			});
			appendGoalState(state.goal);
			turnStoppedFor = state.goal ? { goalId: state.goal.id, turnSeq } : null;
			resetGetGoalNudgeState(state.goal?.id);
			syncGoalTools();
			updateUI(ctx);
			return {
				content: [{
					type: "text",
					text: buildCompletionReport({
						detailedSummary: detailedSummary(state.goal),
						completionSummary: params.completionSummary,
						auditorReport: auditor.output,
						taskSummary: state.goal?.taskList ? buildTaskSummary(state.goal.taskList) : null,
					}),
				}],
				details: goalDetails(state.goal),
				terminate: true,
			};
		},
		renderCall(args, theme) {
			const label = args?.status ?? "";
			return new Text(theme.fg("toolTitle", "complete_goal ") + theme.fg("success", label), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: "pause_goal",
		label: "Pause Goal",
		description: "Pause the active pi goal and report a blocker to the user. The user must /goal-resume, /goal-tweak, or /goal-clear before work continues.",
		promptSnippet: "Pause the active pi goal and report a concrete blocker so the user can intervene.",
		promptGuidelines: [
			"Use pause_goal when you have hit a real blocker that you cannot resolve with one more reasonable next step: missing credentials, ambiguous or contradictory spec, a file or permission you cannot access, a sisyphus step whose precondition is not in the plan, or any irreversible / dangerous operation that requires explicit user approval.",
			"Do NOT use pause_goal to escape a merely hard problem; first try one concrete next step. Do not use pause_goal as a softer substitute for complete_goal \u2014 if the objective is achieved, complete it; if it is not, do not complete it.",
			"Never silently invent a workaround, fake completion, or quietly redefine the objective. Pause and report instead.",
			"Always pass a concrete one-sentence reason. When you know how the user can unblock you, pass suggestedAction (e.g. 'Set FOO_API_KEY env var and /goal-resume', or 'Use /goal-tweak to insert a precondition step before step 3').",
			"After pause_goal returns, stop. Do not call other tools in the same turn.",
			"For sisyphus goals: if any step is unclear, blocked, fails, or seems wrong, pause_goal is the correct action \u2014 do not skip the step or invent a workaround.",
		],
		parameters: Type.Object({
			reason: Type.String({ description: "One-sentence concrete blocker description. Plain language, not an apology." }),
			suggestedAction: Type.Optional(Type.String({ description: "Optional concrete suggestion for how the user can unblock (e.g. command to run, value to provide, /goal-tweak hint)." })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			const reason = params.reason.trim();
			if (!reason) throw new Error("pause_goal requires a non-empty reason.");
			const pauseGate = validatePauseGoal({ goal: state.goal, runningGoalId, reason });
			if (!pauseGate.ok) {
				return {
					content: [{ type: "text", text: pauseGate.message }],
					details: goalDetails(state.goal),
				};
			}
			if (!state.goal) throw new Error("Goal disappeared during pause validation.");
			const suggested = params.suggestedAction?.trim() || undefined;

			// Account for any remaining elapsed time before stopping the run.
			accountProgress(ctx);
			state.goal = mergeGoalPromptFromDisk(ctx, state.goal);
			const next = buildPausedByAgentGoal(state.goal, { reason, suggestedAction: suggested, updatedAt: nowIso() });
			setGoal(next, ctx);
			resetGetGoalNudgeState(next.id);
			emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_PAUSED, ctx, next.id, "agent");
			// C9 fix: mark turn-stopped so subsequent in-turn tool calls are blocked.
			// This is the schema-level closure of "agent kept writing files after pause_goal".
			turnStoppedFor = { goalId: state.goal.id, turnSeq };

			const suggestionLine = suggested ? `\nSuggested: ${truncateText(suggested, 160)}` : "";
			ctx.ui.notify(
				`Goal paused by agent.\nReason: ${truncateText(reason, 200)}${suggestionLine}\n\nUse /goal-resume to continue, /goal-tweak to revise, or /goal-clear to abandon.`,
				"warning",
			);
			return {
				content: [{
					type: "text",
					text: `Goal paused. Reason: ${reason}${suggested ? `\nSuggested: ${suggested}` : ""}\nWaiting for user to /goal-resume, /goal-tweak, or /goal-clear. Stop now; do not start another tool call.`,
				}],
				details: goalDetails(state.goal),
				terminate: true,
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", "pause_goal ") + theme.fg("warning", truncateText(args?.reason ?? "", 80)), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: ABORT_GOAL_TOOL_NAME,
		label: "Abort Goal",
		description: "Abort the current active or paused pi goal and archive it without marking it complete.",
		promptSnippet: "Abort the current pi goal only when the user asks to abandon it or the objective is obsolete/impossible.",
		promptGuidelines: [
			"Use abort_goal only when the user explicitly asks to abandon/cancel the current goal, or when the goal is impossible, obsolete, or unsafe to continue and should not be marked complete.",
			"Do not use abort_goal as a substitute for complete_goal. If the objective is achieved, complete it instead.",
			"Do not use abort_goal for ordinary blockers that the user can resolve; use pause_goal({reason, suggestedAction?}) for that case.",
			"Always pass a concrete one-sentence reason. After abort_goal returns, stop and do not call other tools in the same turn.",
		],
		parameters: Type.Object({
			reason: Type.String({ description: "One-sentence reason for abandoning the current goal. Plain language, not an apology." }),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			const reason = params.reason.trim();
			if (!reason) throw new Error("abort_goal requires a non-empty reason.");
			const abortGate = validateGoalAbort({ goal: state.goal, runningGoalId, reason });
			if (!abortGate.ok) {
				return {
					content: [{ type: "text", text: abortGate.message }],
					details: goalDetails(state.goal),
				};
			}
			if (!state.goal) throw new Error("Goal disappeared during abort validation.");
			const abortedGoalId = state.goal.id;

			// Account for any remaining elapsed time before abandoning the run.
			accountProgress(ctx);
			state.goal = mergeGoalPromptFromDisk(ctx, state.goal);
			const abortedSnapshot = workflowSnapshot(ctx);
			state.goal = buildAbortedByAgentGoal(state.goal, { reason, updatedAt: nowIso() });
			const archived = archiveCurrentGoal(ctx, "agent");
			resetGetGoalNudgeState(abortedGoalId);
			setGoal(null, ctx, true, "aborted");
			emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_ABORTED, ctx, abortedGoalId, "agent", "aborted", abortedSnapshot);
			turnStoppedFor = { goalId: abortedGoalId, turnSeq };

			const archiveLine = archived?.archivedPath ? `\nArchive: ${archived.archivedPath}` : "";
			ctx.ui.notify(
				`Goal aborted by agent.\nReason: ${truncateText(reason, 200)}${archiveLine}`,
				"warning",
			);
			return {
				content: [{
					type: "text",
					text: `Goal aborted. Reason: ${reason}${archiveLine}\nThe goal has been archived and cleared. Stop now; do not start another tool call.`,
				}],
				details: goalDetails(state.goal),
				terminate: true,
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", "abort_goal ") + theme.fg("warning", truncateText(args?.reason ?? "", 80)), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: SISYPHUS_STEP_TOOL_NAME,
		label: "Sisyphus Step Complete (Legacy)",
		description: "Legacy compatibility tool. Current Sisyphus mode is a prompt/criteria style and no longer uses schema-tracked step completion.",
		promptSnippet: "Legacy no-op: Sisyphus no longer requires step_complete.",
		promptGuidelines: [
			"Do not call this in normal operation. Sisyphus mode shares the normal goal lifecycle and completion gate.",
			"Call complete_goal only when the full objective is actually satisfied.",
		],
		parameters: Type.Object({
			stepIndex: Type.Integer({ minimum: 1, description: "Legacy step index. Ignored." }),
			evidence: Type.String({ description: "Legacy evidence text. Ignored by the schema." }),
			verifyCommand: Type.Optional(Type.String({ description: "Legacy field. Not executed." })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			return {
				content: [{ type: "text", text: "step_complete is no longer required. Sisyphus is now a prompt/criteria style that uses the normal goal lifecycle. Continue working from the objective, or call complete_goal only when the full objective is actually satisfied." }],
				details: goalDetails(state.goal),
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", "step_complete legacy ") + theme.fg("muted", `#${args?.stepIndex ?? "?"}`), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.registerTool(defineTool({
		name: CHECKPOINT_GOAL_TOOL_NAME,
		label: "Checkpoint Goal",
		description: "Persist the latest bounded execution checkpoint in the focused goal Markdown file.",
		promptSnippet: "Save the current goal state and next action to its durable Markdown checkpoint.",
		promptGuidelines: [
			"Call checkpoint_goal at meaningful boundaries in long work: after a phase, before likely context churn, or when the next action changes materially.",
			"Keep checkpoint_goal concise and factual. It replaces the previous checkpoint; it is not an append-only work log.",
			"Do not call checkpoint_goal after every trivial tool call.",
		],
		parameters: Type.Object({
			summary: Type.String({ description: "Concise current state, including verified outcomes and blockers." }),
			nextAction: Type.String({ description: "The next concrete action to take." }),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			if (!state.goal || state.goal.status !== "active") {
				return { content: [{ type: "text", text: "checkpoint_goal requires a focused active goal." }], details: goalDetails(state.goal) };
			}
			const summary = params.summary.trim();
			const nextAction = params.nextAction.trim();
			if (!summary || !nextAction) throw new Error("checkpoint_goal requires non-empty summary and nextAction.");
			const now = nowIso();
			const expectedGoal = state.goal;
			state.goal = mutateActiveGoalFileCas(ctx, expectedGoal, (latest) => ({
				...latest,
				checkpoint: { summary: summary.slice(0, 2000), nextAction: nextAction.slice(0, 1000), updatedAt: now },
				updatedAt: now,
			}));
			appendGoalState(state.goal);
			syncGoalTools();
			updateUI(ctx);
			return {
				content: [{ type: "text", text: `Checkpoint saved. Next: ${truncateText(nextAction, 160)}` }],
				details: goalDetails(state.goal),
			};
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", "checkpoint_goal"), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	// ── propose_task_list ──────────────────────────────────────────────────
	pi.registerTool(defineTool({
		name: PROPOSE_TASK_LIST_TOOL_NAME,
		label: "Propose Task List",
		description: "Propose a structured task list for the current goal. Mirrors the propose_goal_tweak pattern: shows a confirmation dialog and stops the turn.",
		promptSnippet: "Propose a task list with confirmation. Stops the turn after confirmation.",
		promptGuidelines: [
			"Use propose_task_list after a goal is confirmed, on the first continuation turn, if the objective naturally decomposes into trackable milestones.",
			"Do not add a task list for simple, single-step goals.",
			"If a task list already exists on the goal, only call propose_task_list to restructure it when (a) the user explicitly asks for a change, or (b) the goal objective or requirements have structurally changed. Do not restructure the task list autonomously.",
			"Existing tasks with matching IDs preserve their status/evidence/timestamps; new IDs start as pending; removed IDs are gone.",
			"After confirmation the turn stops; the next continuation will arrive automatically.",
			"You may optionally specify a verificationContract per task to define what verification evidence is required before completing that task.",
		],
		parameters: Type.Object({
			tasks: Type.Array(Type.Object({
				id: Type.String({ description: "Short stable slug e.g. 'task-1'" }),
				title: Type.String({ description: "Human-readable task title" }),
				verificationContract: Type.Optional(Type.String({ description: "Optional verification contract for this task — what evidence is required before marking it complete." })),
				lightweightSubtasks: Type.Optional(Type.Boolean({ description: "If true, subtasks are lightweight (no completion enforcement). Default false (full subtasks)." })),
				subtasks: Type.Optional(Type.Any({ description: "Optional recursive array of sub-tasks (same shape as parent). Nested up to subtaskDepth (default 1, from settings)." })),
			}), { description: "Array of task objects with id, title, optional subtasks" }),
			blockCompletion: Type.Optional(Type.Boolean({ description: "If true, warns when pending tasks remain during complete_goal. Default false." })),
			changeSummary: Type.Optional(Type.String({ description: "Optional summary of the task list proposal" })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			if (!state.goal) {
				return {
					content: [{ type: "text", text: "No goal is set; propose_task_list requires an active goal." }],
					details: goalDetails(state.goal),
				};
			}
			// Reject if task lists are disabled via settings
			if (loadGoalSettings(ctx.cwd).disableTasks) {
				return {
					content: [{ type: "text", text: "propose_task_list is disabled by settings (disableTasks: true)." }],
					details: goalDetails(state.goal),
				};
			}
			const settings = loadGoalSettings(ctx.cwd);
			const gate = validateTaskListProposal({ goal: state.goal, tasks: params.tasks as GoalTask[], maxSubtaskDepth: settings.subtaskDepth });
			if (!gate.ok) {
				return {
					content: [{ type: "text", text: gate.message }],
					details: goalDetails(state.goal),
				};
			}
			const blockCompletion = params.blockCompletion === true;
			const now = nowIso();
			const existingTasks = state.goal.taskList?.tasks ?? [];
			const existingById = new Map(existingTasks.map((t) => [t.id, t]));

			// Merge: existing tasks with matching IDs preserve status/timestamps
			function mergeTask(input: GoalTask): GoalTask {
				const existing = existingById.get(input.id);
				const base: GoalTask = existing
					? {
						...existing,
						title: input.title,
						verificationContract: input.verificationContract ?? existing.verificationContract,
						lightweightSubtasks: input.lightweightSubtasks ?? existing.lightweightSubtasks,
					}
					: {
						id: input.id,
						title: input.title,
						status: "pending" as const,
						verificationContract: input.verificationContract || undefined,
						lightweightSubtasks: input.lightweightSubtasks || undefined,
					};
				if (input.subtasks && input.subtasks.length > 0) {
					base.subtasks = input.subtasks.map((child) => mergeTask(child));
				}
				return base;
			}
			const mergedTasks = params.tasks.map((p) => mergeTask(p as GoalTask));

			const taskList: GoalTaskList = {
				tasks: mergedTasks,
				blockCompletion,
				proposedAt: now,
			};

			// Show full proposed task list in confirmation dialog (with subtasks)
			function renderTaskLines(tasks: GoalTask[], indent = 0): string[] {
				const prefix = "  ".repeat(indent);
				const lines: string[] = [];
				for (const t of tasks) {
					const marker = t.status === "complete" ? "[x]" : t.status === "skipped" ? "[~]" : "[ ]";
					const lw = t.lightweightSubtasks ? " (lightweight)" : "";
					lines.push(`${prefix}${marker} ${t.id}: ${t.title}${lw}`);
					if (t.subtasks && t.subtasks.length > 0) {
						lines.push(...renderTaskLines(t.subtasks, indent + 1));
					}
				}
				return lines;
			}
			const taskLines = renderTaskLines(taskList.tasks);
			const gateLabel = blockCompletion ? " (blockCompletion enabled)" : "";
			const proposalText = [`Proposed task list${gateLabel}:`, "", ...taskLines].join("\n");

			const dialogResult = await showProposalDialog(ctx, proposalText, "goal", !state.goal?.skipAuditor);
			if (dialogResult.decision !== "confirm") {
				return {
					content: [{ type: "text", text: "Task list proposal declined." }],
					details: goalDetails(state.goal),
				};
			}
			// Persist any auditor toggle change
			if (state.goal) {
				state.goal = { ...state.goal, skipAuditor: !dialogResult.auditorEnabled };
			}

			// Apply
			state.goal = mergeGoalPromptFromDisk(ctx, state.goal);
			if (!state.goal) {
				return {
					content: [{ type: "text", text: "Goal disappeared during task list proposal." }],
					details: goalDetails(null),
				};
			}
			state.goal = { ...state.goal, taskList, updatedAt: now };
			setGoal(state.goal, ctx);
			turnStoppedFor = { goalId: state.goal.id, turnSeq };
			resetGetGoalNudgeState(state.goal.id);
			syncGoalTools();
			updateUI(ctx);

			return {
				content: [{ type: "text", text: `Task list proposed and confirmed. ${taskList.tasks.length} task${taskList.tasks.length === 1 ? "" : "s"} set.${gateLabel}` }],
				details: goalDetails(state.goal),
				terminate: true,
			};
		},
		renderCall(args, theme) {
			const summary = args?.changeSummary ? truncateText(args.changeSummary, 80) : `${args?.tasks?.length ?? 0} tasks`;
			return new Text(theme.fg("toolTitle", "propose_task_list ") + theme.fg("muted", summary), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	// ── complete_task ─────────────────────────────────────────────────────
	pi.registerTool(defineTool({
		name: COMPLETE_TASK_TOOL_NAME,
		label: "Complete Task",
		description: "Mark a task as complete within the current goal's task list. Does NOT stop the turn — the agent can continue working.",
		promptSnippet: "Mark a task done and continue. Does not stop the turn.",
		promptGuidelines: [
			"Use complete_task to mark a task as complete with optional evidence text (max 200 characters).",
			"The turn does NOT stop after complete_task — you may continue with other work.",
			"If the task has a verificationContract, you MUST provide a verificationSummary that addresses it.",
		],
		parameters: Type.Object({
			taskId: Type.String({ description: "Task id to mark as complete" }),
			evidence: Type.Optional(Type.String({ description: "Optional evidence note (max 200 characters)" })),
			verificationSummary: Type.Optional(Type.String({ description: "Verification evidence for this task. Required if the task has a verificationContract." })),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			if (loadGoalSettings(ctx.cwd).disableTasks) {
				return {
					content: [{ type: "text", text: "complete_task is disabled by settings (disableTasks: true)." }],
					details: goalDetails(state.goal),
				};
			}
			const gate = validateTaskCompletion({ goal: state.goal, taskId: params.taskId });
			if (!gate.ok) {
				return {
					content: [{ type: "text", text: gate.message }],
					details: goalDetails(state.goal),
				};
			}
			if (!state.goal?.taskList) throw new Error("Task list disappeared during task completion.");

			// Check verification contract for the task (skip if contracts disabled)
			const settings = loadGoalSettings(ctx.cwd);
			const taskToComplete = findTaskInTree(state.goal.taskList.tasks, params.taskId);
			if (!settings.disableContracts) {
				const contractGate = validateVerificationSummary({
					verificationContract: taskToComplete?.verificationContract,
					verificationSummary: params.verificationSummary,
				});
				if (!contractGate.ok) {
					return {
						content: [{ type: "text", text: contractGate.message }],
						details: goalDetails(state.goal),
					};
				}
			}

			// Check subtask completion (full subtasks only)
			if (taskToComplete) {
				const subtaskGate = checkSubtasksComplete(taskToComplete);
				if (subtaskGate) {
					return {
						content: [{ type: "text", text: subtaskGate }],
						details: goalDetails(state.goal),
					};
				}
			}

			const now = nowIso();
			const evidence = params.evidence?.trim().slice(0, 200) || undefined;
			const updatedTasks = updateTaskInTree(state.goal.taskList.tasks, params.taskId, (t) => ({
				...t,
				status: "complete" as const,
				completedAt: now,
				evidence,
			}));
			state.goal = mergeGoalPromptFromDisk(ctx, state.goal);
			if (!state.goal || !state.goal.taskList) throw new Error("Goal disappeared during task completion.");
			state.goal = {
				...state.goal,
				taskList: { ...state.goal.taskList, blockCompletion: state.goal.taskList.blockCompletion, tasks: updatedTasks },
				updatedAt: now,
			};
			setGoal(state.goal, ctx);
			syncGoalTools();
			updateUI(ctx);

			const taskSummary = buildTaskSummary(state.goal.taskList!);
			return {
				content: [{ type: "text", text: `${params.taskId} complete. ${taskSummary}.` }],
				details: goalDetails(state.goal),
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", "complete_task ") + theme.fg("success", args?.taskId ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	// ── skip_task ─────────────────────────────────────────────────────────
	pi.registerTool(defineTool({
		name: SKIP_TASK_TOOL_NAME,
		label: "Skip Task",
		description: "Skip a pending task in the current goal's task list. Does NOT stop the turn — the agent can continue working.",
		promptSnippet: "Skip a task with a reason. Does not stop the turn.",
promptGuidelines: [
			"Use skip_task to mark a task as skipped with a required reason.",
			"The turn does NOT stop after skip_task — you may continue with other work.",
			"Only skip a task when the user explicitly asks you to, or when the task directly contradicts a hard constraint (e.g. an impossible requirement).",
			"Do NOT autonomously skip tasks to avoid work, or because they look optional, inconvenient, or out of scope. When in doubt, ask the user first.",
			"If skip_task is called on an already-skipped task, it toggles back to pending (unskip).",
		],
		parameters: Type.Object({
			taskId: Type.String({ description: "Task id to skip" }),
			reason: Type.String({ description: "Non-empty reason for skipping this task" }),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			reconcileFocusedGoalFromDisk(ctx);
			if (loadGoalSettings(ctx.cwd).disableTasks) {
				return {
					content: [{ type: "text", text: "skip_task is disabled by settings (disableTasks: true)." }],
					details: goalDetails(state.goal),
				};
			}
			const gate = validateTaskSkip({ goal: state.goal, taskId: params.taskId, reason: params.reason });
			if (!gate.ok) {
				return {
					content: [{ type: "text", text: gate.message }],
					details: goalDetails(state.goal),
				};
			}
			if (!state.goal?.taskList) throw new Error("Task list disappeared during task skip.");
			const now = nowIso();
			const wasAlreadySkipped = findTaskInTree(state.goal.taskList.tasks, params.taskId)?.status === "skipped";

			const updatedTasks = updateTaskInTree(state.goal.taskList.tasks, params.taskId, (t) => {
				if (t.status === "skipped") {
					// Toggle back to pending — clear skip state, do NOT cascade to subtasks
					const { skippedAt, skipReason, ...rest } = t;
					return { ...rest, status: "pending" as const };
				}
				// First-time skip: cascade to all subtasks (full subtasks only)
				const base = { ...t, status: "skipped" as const, skippedAt: now, skipReason: params.reason.trim() };
				if (t.subtasks && t.subtasks.length > 0 && !t.lightweightSubtasks) {
					return skipAllSubtasks(base, now, params.reason.trim());
				}
				return base;
			});
			state.goal = mergeGoalPromptFromDisk(ctx, state.goal);
			if (!state.goal || !state.goal.taskList) throw new Error("Goal disappeared during task skip.");
			state.goal = {
				...state.goal,
				taskList: { ...state.goal.taskList, blockCompletion: state.goal.taskList.blockCompletion, tasks: updatedTasks },
				updatedAt: now,
			};
			setGoal(state.goal, ctx);
			syncGoalTools();
			updateUI(ctx);

			const taskSummary = buildTaskSummary(state.goal.taskList!);
			const action = wasAlreadySkipped ? "unsikpped" : "skipped";
			return {
				content: [{ type: "text", text: `${params.taskId} ${action}. ${taskSummary}.` }],
				details: goalDetails(state.goal),
			};
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", "skip_task ") + theme.fg("warning", args?.taskId ?? ""), 0, 0);
		},
		renderResult(result, _options, theme) {
			return renderGoalResult(result, theme);
		},
	}));

	pi.on("input", async (event) => {
		if (event.source === "extension") return { action: "continue" as const };
		if (activePlan?.status === "awaiting_approval" && isClearPlanApproval(event.text)) {
			planApproval = {
				planId: activePlan.id,
				revision: activePlan.revision,
				contentHash: activePlan.contentHash,
				source: "user-turn",
			};
		} else if (planApproval?.source === "user-turn") {
			planApproval = null;
		}
		return { action: "continue" as const };
	});

	pi.on("context", async (event): Promise<{ messages: typeof event.messages } | undefined> => {
		let changed = false;
		const latestGoalEventIndex = new Map<string, number>();
		event.messages.forEach((message, index) => {
			const queuedGoalId = goalEventMessageId(message as { customType?: string; details?: unknown; content?: unknown });
			if (queuedGoalId) latestGoalEventIndex.set(queuedGoalId, index);
		});

		const messages = event.messages.map((message, index) => {
			const candidate = message as { customType?: string; details?: unknown; content?: unknown };
			const queuedGoalId = goalEventMessageId(candidate);
			if (!queuedGoalId) return message;
			if (
				state.goal?.id === queuedGoalId
				&& (state.goal.status === "active")
				&& state.goal.autoContinue
				&& latestGoalEventIndex.get(queuedGoalId) === index
			) return message;
			changed = true;
			const details = asRecord(candidate.details) ?? {};
			return {
				...message,
				content: staleContinuationPrompt(queuedGoalId, state.goal),
				display: false,
				details: {
					...details,
					kind: "stale",
					goalId: queuedGoalId,
					currentGoalId: state.goal?.id ?? null,
					currentStatus: state.goal?.status ?? null,
				},
			} as typeof message;
		});
		return changed ? { messages } : undefined;
	});

	pi.on("turn_start", async (_event, ctx) => {
		// Per-turn flag resets (#4 + C9 fix).
		advanceTurnSeq();
		goalWorkToolCalledThisTurn = false;
		syncGoalTools();
		beginAccounting();
		updateUI(ctx);
	});

	// #4 + C9 fix + Phase 5 C3: gate in-turn tool calls based on lifecycle state.
	pi.on("tool_call", async (event, ctx) => {
		if (workflowSessionClosing && event.toolName !== "get_goal") {
			return {
				block: true,
				reason: "The pi session is closing. Do not call more tools or retry Goal completion.",
			};
		}
		const stoppedGoalId = currentTurnStoppedGoalId();
		// Post-stop in-turn block (C9 0ad8 fix): after pause_goal / abort_goal /
		// complete_goal / propose_goal_tweak fires in this turn, block all subsequent tool calls except
		// read-only inspection. Forces the agent to yield the turn instead of "fixing"
		// the situation by creating extra files etc.
		if (stoppedGoalId !== null && !POST_STOP_ALLOWED_TOOL_SET.has(event.toolName)) {
			return {
				block: true,
				reason: `The goal was already stopped earlier in this turn (goalId=${stoppedGoalId}). ` +
					`Do not call more tools; end the turn with a brief summary and yield to the user.`,
			};
		}
		// Stale checkpoint guard: if the turn was triggered by a queued continuation
		// for a goal that is no longer active/autoContinue, block work tools.
		if (checkpointGoalId !== null && !isActionableContinuationGoal(checkpointGoalId) && isStaleCheckpointBlockedToolCall(event.toolName)) {
			// Block the tool call with a stale-checkpoint message.
			return {
				block: true,
				reason: `Cannot call ${event.toolName}: the goal checkpoint that triggered this turn is no longer active. ` +
					`Goal ${checkpointGoalId} has been paused, cleared, or replaced. ` +
					`End the turn with a brief summary and yield to the user.`,
			};
		}
		// Phase 5 soft gate relaxation: active-goal question block and repeated get_goal
		// block are removed. The agent is trusted to prefer work tools; prompts nudge
		// toward concrete work without hard-stopping the turn.
		if (confirmationIntent === null && tweakDraftingFor === null && state.goal?.status === "active") {
			if (event.toolName === "get_goal") {
				const prior = activeGetGoalTurnsByGoalId.get(state.goal.id) ?? 0;
				activeGetGoalTurnsByGoalId.set(state.goal.id, prior + 1);
				// Nudge only: do not hard-block, but warn in tool response via get_goal execute
			}
		}
		// Track for #4 empty-turn gate.
		if (isMeaningfulProgressToolCall(event.toolName, asRecord(event)?.args)) {
			if (state.goal?.id) activeGetGoalTurnsByGoalId.delete(state.goal.id);
			goalWorkToolCalledThisTurn = true;
		}
		return;
	});

	pi.on("tool_execution_end", async (_event, ctx) => {
		accountProgress(ctx);
	});

	pi.on("turn_end", async (event, ctx) => {
		const message = event.message as AssistantMessageLike;
		if (activePlan !== null && planApproval?.source === "user-turn") planApproval = null;
		if (confirmationIntent !== null || tweakDraftingFor !== null || activePlan !== null) return;
		const tokens = assistantTurnTokens(message);
		accountProgress(ctx, { completedTurnTokens: tokens });

		if (isAbortedAssistantMessage(message)) {
			pauseActiveGoal(ctx);
			return;
		}
		refreshGoalDisplayFromDisk(ctx);

		// The agent has seen the completion result; finalize the one authoritative
		// archive transition and its focus/pool cleanup.
		finalizeCompletedGoal(ctx);

		// If the assistant ended a turn without queuing more tool calls, push a continuation right away.
		// #4: only queue if some real work was done this turn — otherwise the model is
		// just chatting and we should not keep firing turns on noise.
		if (
			!isToolUseAssistantMessage(message)
			&& state.goal?.status === "active"
			&& state.goal.autoContinue
			&& goalWorkToolCalledThisTurn
		) {
			queueContinuation(ctx);
		}
	});

	pi.on("message_end", async (event, ctx) => {
		if (isAbortedAssistantMessage(event.message)) pauseActiveGoal(ctx);
		const raw = asRecord(event.message);
		if (raw?.role === "custom" && raw.customType === GOAL_EVENT_ENTRY && raw.display !== false) {
			return { message: { ...event.message, display: false } as typeof event.message };
		}
	});

	pi.on("session_start", async (event, ctx) => {
		workflowSessionAbortController?.abort();
		workflowSessionGeneration++;
		workflowSessionClosing = false;
		workflowSessionAbortController = new AbortController();
		completionGateIds.clear();
		workflowCtx = ctx;
		loadState(ctx);
		loadPlanState(ctx);
		syncGoalTools();
		syncTerminalInputPause(ctx);
		workflowEvents.emit(GOAL_WORKFLOW_HOST_READY, {
			version: 1,
			sessionGeneration: workflowSessionGeneration,
		});
		if (event.reason === "resume" && !state.goal && openGoals().length > 1 && ctx.hasUI) {
			await focusGoalCommand(ctx);
		}
		// Codex behavior: prompt before reactivating a paused goal on resume.
		if (event.reason === "resume" && !activePlan && state.goal?.status === "paused" && ctx.hasUI) {
			const current = state.goal;
			const shouldResume = await ctx.ui.confirm("Resume paused goal?", `Goal: ${current.objective}`);
			if (shouldResume) {
				setGoal({ ...current, status: "active", autoContinue: true, stopReason: undefined, pauseReason: undefined, pauseSuggestedAction: undefined }, ctx);
				providerErrorBreaker.reset();
				emitWorkflowLifecycle(GOAL_WORKFLOW_LIFECYCLE_RESUMED, ctx, current.id, "user");
			}
		}
		if (!activePlan) {
			beginAccounting();
			queueContinuation(ctx, true);
		}
	});

	pi.on("session_before_compact", async (_event, ctx) => {
		accountProgress(ctx);
		if (activePlan) reconcilePlanAtBoundary(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		if (confirmationIntent !== null || tweakDraftingFor !== null) return;
		if (state.goal) persist(ctx);
		if (activePlan) reconcilePlanAtBoundary(ctx);
		if (!activePlan) beginAccounting();
		// Arm a deterministic compaction summary for the next agent turn.
		// This replaces the generic reminder with artifact-backed state.
		if (shouldArmPostCompactReminder(state.goal)) {
			postCompactReminderPending = true;
		}
		if (!activePlan) queueContinuation(ctx, true);
	});

	pi.on("session_tree", async (_event, ctx) => {
		loadState(ctx);
		loadPlanState(ctx);
		syncTerminalInputPause(ctx);
		if (!activePlan) {
			beginAccounting();
			queueContinuation(ctx, true);
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		advanceTurnSeq();
		syncGoalTools();
		const currentSystemPrompt = () => ctx.getSystemPrompt?.() || event.systemPrompt;
		const incomingGoalId = extractGoalIdFromInjectedMessage(event.prompt ?? "");

		if (confirmationIntent !== null) {
			checkpointGoalId = null;
			clearContinuationState();
			clearActiveAccounting();
			runningGoalId = null;
			return { systemPrompt: currentSystemPrompt() };
		}

		if (tweakDraftingFor !== null) {
			checkpointGoalId = null;
			clearContinuationState();
			clearActiveAccounting();
			runningGoalId = null;
			return { systemPrompt: currentSystemPrompt() };
		}

		if (activePlan !== null) {
			checkpointGoalId = null;
			clearContinuationState();
			clearActiveAccounting();
			runningGoalId = null;
			return { systemPrompt: `${currentSystemPrompt()}\n\n${planModePrompt(activePlan)}` };
		}

		// If this turn was triggered by a hidden goal checkpoint that no longer
		// matches the active goal, abort the whole turn instead of letting the
		// model act on a stale instruction.
		if (incomingGoalId !== null) {
			// Reconcile from disk to pick up any external state changes before
			// evaluating whether the checkpoint is actionable.
			reconcileFocusedGoalFromDisk(ctx);
			checkpointGoalId = incomingGoalId;
			clearContinuationState();
			if (!isActionableContinuationGoal(incomingGoalId)) {
				try {
					ctx.abort?.();
				} catch {}
				updateUI(ctx);
				return {
					systemPrompt: `${currentSystemPrompt()}\n\n${staleContinuationPrompt(incomingGoalId, state.goal)}`,
				};
			}
			checkpointGoalId = null;
		} else {
			// A user-driven turn — clear any queued continuation so we don't
			// double-fire after the user's own message returns. Also reset the
			// autoContinue nudge state so the user always gets a fresh chain.
			checkpointGoalId = null;
			clearContinuationState();
			resetGetGoalNudgeState(state.goal?.id);
		}

		if (!state.goal) {
			runningGoalId = null;
			const openCount = openGoals().length;
			if (openCount > 0) {
				return { systemPrompt: `${currentSystemPrompt()}\n\n${unfocusedOpenGoalsPrompt(openCount)}` };
			}
			return;
		}
		reconcileFocusedGoalFromDisk(ctx);
		if (!state.goal) {
			runningGoalId = null;
			const openCount = openGoals().length;
			if (openCount > 0) return { systemPrompt: `${currentSystemPrompt()}\n\n${unfocusedOpenGoalsPrompt(openCount)}` };
			return;
		}
		runningGoalId = state.goal.status === "active" ? state.goal.id : null;
		if (state.goal.status === "complete") return;
		if (state.goal.status === "paused") {
			const current = state.goal;
			const pauseExtras: string[] = [];
			if (current.stopReason === "agent") {
				pauseExtras.push("");
				pauseExtras.push(`Pause reason (you set this in a prior turn via pause_goal): ${current.pauseReason ?? "(unknown)"}`);
				if (current.pauseSuggestedAction) pauseExtras.push(`You suggested: ${current.pauseSuggestedAction}`);
			}
			const auditorExtra = current.lastAuditRejection
				? `\n\n[AUDITOR REJECTION] ${current.lastAuditRejection.report.slice(0, 300)}\nAddress it before requesting completion again.`
				: "";
			return {
				systemPrompt: `${currentSystemPrompt()}\n\n[PI GOAL PAUSED goalId=${current.id}]\n${untrustedObjectiveBlock(current)}${pauseExtras.join("\n")}${auditorExtra}\n\nThe goal is paused. Do not autonomously continue substantive work unless the user resumes it with /goal-resume. If the user explicitly asks to finish or abandon the paused goal, or the objective is already satisfied based on available evidence, you may call complete_goal or abort_goal without resuming. Do not call pause_goal again.`,
			};
		}
		const activeGoal = state.goal;
		const settings = loadGoalSettings(ctx.cwd);
		let prompt = goalPrompt(activeGoal, settings);
		if (activeGoal.lastAuditRejection) {
			prompt = `${prompt}\n\n[AUDITOR REJECTION goalId=${activeGoal.id}]\n${activeGoal.lastAuditRejection.report.slice(0, 300)}\nAddress it before requesting completion again.`;
		}
		if (shouldInjectPostCompactReminder({ pending: postCompactReminderPending, goal: activeGoal })) {
			postCompactReminderPending = false;
			const compaction = buildCompactionSummary({ goalsById, focusedGoalId, includeFocusedGoal: false });
			prompt = `${prompt}\n\n[POST-COMPACTION RESYNC goalId=${activeGoal.id}]\n${compaction}`;
		}
		return { systemPrompt: `${currentSystemPrompt()}\n\n${prompt}` };
	});

	pi.on("agent_end", async (event, ctx) => {
		if (confirmationIntent !== null || tweakDraftingFor !== null || activePlan !== null) return;
		const endedGoalId = runningGoalId;
		runningGoalId = null;

		// Account for any tokens from aborted in-flight assistant messages so
		// they are not silently lost (but charge them to the original goal).
		const abortedTokens = event.messages
			.filter(isAbortedAssistantMessage)
			.reduce((sum, message) => sum + assistantTurnTokens(message), 0);
		if (abortedTokens > 0 && endedGoalId && state.goal?.id === endedGoalId) {
			accountProgress(ctx, { completedTurnTokens: abortedTokens });
		}

		continuationQueuedFor = null;
		if (!state.goal || state.goal.status !== "active" || !state.goal.autoContinue) return;
		if (endedGoalId && state.goal.id !== endedGoalId) return;
		if (!reconcileFocusedGoalFromDisk(ctx, { preserveMemoryUsage: true })) return;
		if (hasAbortedAssistantMessage(event.messages) || ctx.signal?.aborted) {
			pauseActiveGoal(ctx);
			return;
		}
		const breakerDecision = providerErrorBreaker.observeTurn(event.messages);
		if (breakerDecision.action === "pause") {
			pauseGoalForProviderErrors(ctx, breakerDecision.consecutiveErrors);
			return;
		}
		if (breakerDecision.action === "backoff") {
			ctx.ui.notify(
				`Provider error (${breakerDecision.consecutiveErrors} in a row); retrying goal continuation in ${Math.round(breakerDecision.delayMs / 1000)}s.`,
				"warning",
			);
			updateUI(ctx);
			queueContinuation(ctx, true, breakerDecision.delayMs);
			return;
		}
		updateUI(ctx);
		queueContinuation(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		workflowSessionClosing = true;
		clearContinuationTimer();
		if (state.goal) turnStoppedFor = { goalId: state.goal.id, turnSeq };
		try { ctx.abort?.(); } catch {}
		workflowSessionAbortController?.abort();
		workflowSessionAbortController = null;
		auditAbortController?.abort();
		workflowCtx = null;
		completionGateIds.clear();
		if (state.goal?.status === "active") accountProgress(ctx);
		if (activePlan) reconcilePlanAtBoundary(ctx);
		finalizeCompletedGoal(ctx);
		stopStatusRefresh();
		terminalInputUnsubscribe?.();
		terminalInputUnsubscribe = null;
		if (state.goal && state.goal.status !== "complete") persist(ctx);
	});
}
