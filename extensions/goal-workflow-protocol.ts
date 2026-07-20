import * as path from "node:path";

import type { GoalCheckpoint, GoalRecord, GoalStatus } from "./goal-record.ts";
import { isSafeExistingArchivedPlanPath, parsePlanFile } from "./storage/plan-files.ts";

/** Version 1 of the public pi-goal workflow bridge. All communication uses Pi's shared event bus. */
export const GOAL_WORKFLOW_PROTOCOL_VERSION = 1 as const;
export const GOAL_WORKFLOW_SNAPSHOT_REQUEST = "pi-goal:workflow:v1:snapshot:request";
export const GOAL_WORKFLOW_SNAPSHOT_RESPONSE = "pi-goal:workflow:v1:snapshot:response";
export const GOAL_WORKFLOW_CHECKPOINT_REQUEST = "pi-goal:workflow:v1:checkpoint:request";
export const GOAL_WORKFLOW_CHECKPOINT_RESPONSE = "pi-goal:workflow:v1:checkpoint:response";
export const GOAL_WORKFLOW_LIFECYCLE_PAUSED = "pi-goal:workflow:v1:lifecycle:paused";
export const GOAL_WORKFLOW_LIFECYCLE_ABORTED = "pi-goal:workflow:v1:lifecycle:aborted";
export const GOAL_WORKFLOW_LIFECYCLE_RESUMED = "pi-goal:workflow:v1:lifecycle:resumed";
export const GOAL_WORKFLOW_HOST_READY = "pi-goal:workflow:v1:host:ready";
export const GOAL_WORKFLOW_COMPLETION_GATE_REGISTRATION = "pi-goal:workflow:v1:completion-gate:registration";
export const GOAL_WORKFLOW_COMPLETION_GATE_REQUEST = "pi-goal:workflow:v1:completion-gate:request";
export const GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE = "pi-goal:workflow:v1:completion-gate:response";

export const MAX_WORKFLOW_CHECKPOINT_SUMMARY_LENGTH = 2_000;
export const MAX_WORKFLOW_CHECKPOINT_NEXT_ACTION_LENGTH = 1_000;
/** Maximum raw characters accepted for executor verification evidence. */
export const MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH = 20_000;
/** Maximum raw characters accepted for the concise executor completion claim. */
export const MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH = 5_000;
export const MAX_WORKFLOW_COMPLETION_GATE_REASON_LENGTH = 1_000;
export const COMPLETION_GATE_TIMEOUT_MS = 5_000;

export type SourcePlanValidation = "valid" | "invalid";
export interface GoalWorkflowSourcePlan {
	sourcePlanId?: string;
	sourcePlanRevision?: number;
	sourcePlanContentHash?: string;
	sourcePlanPath?: string;
	validation: SourcePlanValidation;
	invalidReason?: "partial_tuple" | "unsafe_or_missing_archive" | "archive_mismatch" | "archive_not_approved";
}

/** Deliberately excludes objective, tasks, usage, paths, and the private Plan approval token. */
export interface GoalWorkflowSnapshot {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	goalId: string;
	status: GoalStatus;
	revision: number;
	contentHash: string;
	checkpoint?: GoalCheckpoint;
	verificationContract?: string;
	sourcePlan?: GoalWorkflowSourcePlan;
}

export interface GoalWorkflowSnapshotRequest {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	requestId: string;
}
export interface GoalWorkflowSnapshotResponse {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	requestId: string;
	ok: boolean;
	snapshot?: GoalWorkflowSnapshot;
	error?: string;
}
export interface GoalWorkflowCheckpointRequest extends GoalWorkflowSnapshotRequest {
	goalId: string;
	expectedRevision: number;
	expectedContentHash: string;
	summary: string;
	nextAction: string;
}
export type GoalWorkflowCheckpointResponse = GoalWorkflowSnapshotResponse;

export interface GoalWorkflowLifecycleEvent {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	eventId: string;
	goalId: string;
	reason: "user" | "agent";
	at: string;
	action?: "aborted" | "cleared";
	snapshot?: GoalWorkflowSnapshot;
}
export type GoalWorkflowPausedEvent = GoalWorkflowLifecycleEvent & { action?: never };
export type GoalWorkflowAbortedEvent = GoalWorkflowLifecycleEvent & { action: "aborted" | "cleared" };
export type GoalWorkflowResumedEvent = GoalWorkflowLifecycleEvent & { action?: never };

export interface GoalWorkflowHostReady {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	sessionGeneration: number;
}
export interface GoalWorkflowCompletionGateRegistration {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	gateId: string;
	action: "register" | "unregister";
}
export interface GoalWorkflowCompletionGateRequest {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	requestId: string;
	gateId: string;
	snapshot: GoalWorkflowSnapshot;
	verificationSummary: string;
	completionSummary?: string;
}
export interface GoalWorkflowCompletionGateResponse {
	version: typeof GOAL_WORKFLOW_PROTOCOL_VERSION;
	requestId: string;
	gateId: string;
	approved: boolean;
	reason?: string;
}

interface EventBusLike {
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
}

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function nonemptyString(value: unknown, max = 500): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}
function positiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function parseGoalWorkflowSnapshot(value: unknown): GoalWorkflowSnapshot | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.goalId) || !positiveInteger(raw.revision)
		|| !nonemptyString(raw.contentHash, 128) || (raw.status !== "active" && raw.status !== "paused" && raw.status !== "complete")) return null;
	const snapshot: GoalWorkflowSnapshot = {
		version: 1, goalId: raw.goalId, status: raw.status, revision: raw.revision, contentHash: raw.contentHash,
	};
	if (raw.checkpoint !== undefined) {
		const checkpoint = record(raw.checkpoint);
		if (!checkpoint || !nonemptyString(checkpoint.summary, MAX_WORKFLOW_CHECKPOINT_SUMMARY_LENGTH)
			|| !nonemptyString(checkpoint.nextAction, MAX_WORKFLOW_CHECKPOINT_NEXT_ACTION_LENGTH) || !nonemptyString(checkpoint.updatedAt, 100)) return null;
		snapshot.checkpoint = { summary: checkpoint.summary, nextAction: checkpoint.nextAction, updatedAt: checkpoint.updatedAt };
	}
	if (raw.verificationContract !== undefined) {
		if (typeof raw.verificationContract !== "string") return null;
		snapshot.verificationContract = raw.verificationContract;
	}
	if (raw.sourcePlan !== undefined) {
		const source = record(raw.sourcePlan);
		if (!source || (source.validation !== "valid" && source.validation !== "invalid")) return null;
		if (source.sourcePlanId !== undefined && !nonemptyString(source.sourcePlanId)) return null;
		if (source.sourcePlanRevision !== undefined && !positiveInteger(source.sourcePlanRevision)) return null;
		if (source.sourcePlanContentHash !== undefined && !nonemptyString(source.sourcePlanContentHash, 128)) return null;
		if (source.sourcePlanPath !== undefined && !nonemptyString(source.sourcePlanPath, 1_000)) return null;
		if (source.invalidReason !== undefined && source.invalidReason !== "partial_tuple" && source.invalidReason !== "unsafe_or_missing_archive" && source.invalidReason !== "archive_mismatch" && source.invalidReason !== "archive_not_approved") return null;
		if (source.validation === "valid" && (!source.sourcePlanId || !source.sourcePlanRevision || !source.sourcePlanContentHash || !source.sourcePlanPath || source.invalidReason !== undefined)) return null;
		snapshot.sourcePlan = {
			sourcePlanId: source.sourcePlanId as string | undefined,
			sourcePlanRevision: source.sourcePlanRevision as number | undefined,
			sourcePlanContentHash: source.sourcePlanContentHash as string | undefined,
			sourcePlanPath: source.sourcePlanPath as string | undefined,
			validation: source.validation,
			invalidReason: source.invalidReason as GoalWorkflowSourcePlan["invalidReason"],
		};
	}
	return snapshot;
}

export function parseSnapshotRequest(value: unknown): GoalWorkflowSnapshotRequest | null {
	const raw = record(value);
	return raw?.version === GOAL_WORKFLOW_PROTOCOL_VERSION && nonemptyString(raw.requestId)
		? { version: 1, requestId: raw.requestId }
		: null;
}

export function parseSnapshotResponse(value: unknown): GoalWorkflowSnapshotResponse | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.requestId) || typeof raw.ok !== "boolean") return null;
	if (raw.ok) {
		if (raw.snapshot === undefined) return { version: 1, requestId: raw.requestId, ok: true };
		const snapshot = parseGoalWorkflowSnapshot(raw.snapshot);
		return snapshot ? { version: 1, requestId: raw.requestId, ok: true, snapshot } : null;
	}
	return typeof raw.error === "string" ? { version: 1, requestId: raw.requestId, ok: false, error: raw.error } : null;
}

export const parseCheckpointResponse = parseSnapshotResponse;

export function parseCheckpointRequest(value: unknown): GoalWorkflowCheckpointRequest | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.requestId) || !nonemptyString(raw.goalId)
		|| !positiveInteger(raw.expectedRevision) || !nonemptyString(raw.expectedContentHash, 128)
		|| !nonemptyString(raw.summary, MAX_WORKFLOW_CHECKPOINT_SUMMARY_LENGTH)
		|| !nonemptyString(raw.nextAction, MAX_WORKFLOW_CHECKPOINT_NEXT_ACTION_LENGTH)) return null;
	return {
		version: 1,
		requestId: raw.requestId,
		goalId: raw.goalId,
		expectedRevision: raw.expectedRevision,
		expectedContentHash: raw.expectedContentHash,
		summary: raw.summary.trim(),
		nextAction: raw.nextAction.trim(),
	};
}

export function parseLifecycleEvent(value: unknown): GoalWorkflowLifecycleEvent | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.eventId) || !nonemptyString(raw.goalId)
		|| (raw.reason !== "user" && raw.reason !== "agent") || !nonemptyString(raw.at, 100)
		|| (raw.action !== undefined && raw.action !== "aborted" && raw.action !== "cleared")) return null;
	const snapshot = raw.snapshot === undefined ? undefined : parseGoalWorkflowSnapshot(raw.snapshot);
	if (raw.snapshot !== undefined && !snapshot) return null;
	return { version: 1, eventId: raw.eventId, goalId: raw.goalId, reason: raw.reason, at: raw.at, action: raw.action as "aborted" | "cleared" | undefined, snapshot: snapshot ?? undefined };
}

export function parseCompletionGateRegistration(value: unknown): GoalWorkflowCompletionGateRegistration | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.gateId) || (raw.action !== "register" && raw.action !== "unregister")) return null;
	return { version: 1, gateId: raw.gateId, action: raw.action };
}

export function parseCompletionGateRequest(value: unknown): GoalWorkflowCompletionGateRequest | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.requestId) || !nonemptyString(raw.gateId)
		|| typeof raw.verificationSummary !== "string" || raw.verificationSummary.length > MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH
		|| (raw.completionSummary !== undefined && (typeof raw.completionSummary !== "string" || raw.completionSummary.length > MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH))) return null;
	const snapshot = parseGoalWorkflowSnapshot(raw.snapshot);
	return snapshot ? {
		version: 1,
		requestId: raw.requestId,
		gateId: raw.gateId,
		snapshot,
		verificationSummary: raw.verificationSummary,
		completionSummary: raw.completionSummary as string | undefined,
	} : null;
}

export function parseCompletionGateResponse(value: unknown): GoalWorkflowCompletionGateResponse | null {
	const raw = record(value);
	if (!raw || raw.version !== 1 || !nonemptyString(raw.requestId) || !nonemptyString(raw.gateId) || typeof raw.approved !== "boolean") return null;
	if (raw.reason !== undefined && (typeof raw.reason !== "string" || raw.reason.length > MAX_WORKFLOW_COMPLETION_GATE_REASON_LENGTH)) return null;
	return { version: 1, requestId: raw.requestId, gateId: raw.gateId, approved: raw.approved, reason: raw.reason as string | undefined };
}

export function buildGoalWorkflowSnapshot(cwd: string, goal: GoalRecord): GoalWorkflowSnapshot {
	if (!positiveInteger(goal.revision) || !nonemptyString(goal.contentHash, 128)) {
		throw new Error("The focused goal has no canonical revision fingerprint.");
	}
	const snapshot: GoalWorkflowSnapshot = {
		version: 1,
		goalId: goal.id,
		status: goal.status,
		revision: goal.revision,
		contentHash: goal.contentHash,
	};
	if (goal.checkpoint) snapshot.checkpoint = { ...goal.checkpoint };
	if (goal.verificationContract !== undefined) snapshot.verificationContract = goal.verificationContract;
	const sourceValues = [goal.sourcePlanId, goal.sourcePlanRevision, goal.sourcePlanContentHash, goal.sourcePlanPath];
	if (sourceValues.every((item) => item === undefined)) return snapshot;
	const sourcePlan: GoalWorkflowSourcePlan = {
		sourcePlanId: goal.sourcePlanId,
		sourcePlanRevision: goal.sourcePlanRevision,
		sourcePlanContentHash: goal.sourcePlanContentHash,
		sourcePlanPath: goal.sourcePlanPath,
		validation: "invalid",
	};
	if (!goal.sourcePlanId || !positiveInteger(goal.sourcePlanRevision) || !nonemptyString(goal.sourcePlanContentHash, 128) || !goal.sourcePlanPath) {
		sourcePlan.invalidReason = "partial_tuple";
		snapshot.sourcePlan = sourcePlan;
		return snapshot;
	}
	if (!isSafeExistingArchivedPlanPath({ cwd }, goal.sourcePlanPath)) {
		sourcePlan.invalidReason = "unsafe_or_missing_archive";
		snapshot.sourcePlan = sourcePlan;
		return snapshot;
	}
	const archived = parsePlanFile(path.resolve(cwd, goal.sourcePlanPath));
	if (!archived) {
		sourcePlan.invalidReason = "unsafe_or_missing_archive";
	} else if (archived.id !== goal.sourcePlanId || archived.revision !== goal.sourcePlanRevision || archived.contentHash !== goal.sourcePlanContentHash) {
		sourcePlan.invalidReason = "archive_mismatch";
	} else if (archived.status !== "awaiting_approval" || !archived.plan?.trim()) {
		sourcePlan.invalidReason = "archive_not_approved";
	} else {
		sourcePlan.validation = "valid";
	}
	snapshot.sourcePlan = sourcePlan;
	return snapshot;
}

export interface CompletionGateResult { ok: boolean; error?: string }

/** Requests every registered gate concurrently. Missing, malformed, or negative responses fail closed. */
export async function requestCompletionGates(
	events: EventBusLike,
	gateIds: readonly string[],
	snapshot: GoalWorkflowSnapshot,
	verificationSummary: string,
	timeoutMs = COMPLETION_GATE_TIMEOUT_MS,
	signal?: AbortSignal,
	completionSummary?: string,
): Promise<CompletionGateResult> {
	if (signal?.aborted) throw abortError();
	if (typeof verificationSummary !== "string" || verificationSummary.length > MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH) {
		return { ok: false, error: `Verification summary exceeds ${MAX_WORKFLOW_VERIFICATION_SUMMARY_LENGTH} characters.` };
	}
	if (completionSummary !== undefined && (typeof completionSummary !== "string" || completionSummary.length > MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH)) {
		return { ok: false, error: `Completion summary exceeds ${MAX_WORKFLOW_COMPLETION_SUMMARY_LENGTH} characters.` };
	}
	if (gateIds.length === 0) return { ok: true };
	const boundedTimeout = Math.max(1, Math.min(COMPLETION_GATE_TIMEOUT_MS, Math.floor(timeoutMs)));
	const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	const pending = new Set(gateIds);
	return new Promise((resolve, reject) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let unsubscribe: (() => void) | undefined;
		const cleanup = () => {
			if (timer !== undefined) clearTimeout(timer);
			unsubscribe?.();
			signal?.removeEventListener("abort", onAbort);
		};
		const finish = (result: CompletionGateResult) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(abortError());
		};
		unsubscribe = events.on(GOAL_WORKFLOW_COMPLETION_GATE_RESPONSE, (value) => {
			const response = parseCompletionGateResponse(value);
			if (!response || response.requestId !== requestId || !pending.has(response.gateId)) return;
			if (!response.approved) {
				finish({ ok: false, error: `Completion gate ${response.gateId} rejected${response.reason?.trim() ? `: ${response.reason.trim()}` : "."}` });
				return;
			}
			pending.delete(response.gateId);
			if (pending.size === 0) finish({ ok: true });
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}
		timer = setTimeout(() => finish({ ok: false, error: `Completion gate timeout; no approval from: ${[...pending].join(", ")}.` }), boundedTimeout);
		for (const gateId of gateIds) {
			if (settled) break;
			const request: GoalWorkflowCompletionGateRequest = {
				version: 1,
				requestId,
				gateId,
				snapshot,
				verificationSummary,
				...(completionSummary !== undefined ? { completionSummary } : {}),
			};
			events.emit(GOAL_WORKFLOW_COMPLETION_GATE_REQUEST, request);
		}
	});
}

function abortError(): Error {
	const error = new Error("Completion gate request aborted.");
	error.name = "AbortError";
	return error;
}
