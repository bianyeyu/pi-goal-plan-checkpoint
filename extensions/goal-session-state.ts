import { asRecord, normalizeRelPath, safeIdPart, type GoalRecord, type GoalStatus } from "./goal-record.ts";

export const GOAL_SESSION_STATE_VERSION = 4 as const;

export interface GoalSessionReference {
	id: string;
	status: GoalStatus;
	revision: number;
	contentHash: string;
	path?: string;
}

export interface GoalSessionStateV4 {
	version: typeof GOAL_SESSION_STATE_VERSION;
	goal: GoalSessionReference | null;
}

/** Session history owns only a bounded pointer; the Goal Markdown is authoritative. */
export function goalSessionState(goal: GoalRecord | null): GoalSessionStateV4 {
	if (!goal) return { version: GOAL_SESSION_STATE_VERSION, goal: null };
	return {
		version: GOAL_SESSION_STATE_VERSION,
		goal: {
			id: safeIdPart(goal.id),
			status: goal.status,
			revision: goal.revision ?? 1,
			contentHash: goal.contentHash ?? "",
			path: goal.activePath ?? goal.archivedPath,
		},
	};
}

/** `undefined` means unrecognized/corrupt; `null` is an explicit no-Goal state. */
export function goalSessionReference(value: unknown): GoalSessionReference | null | undefined {
	const raw = asRecord(value);
	if (!raw || raw.version !== GOAL_SESSION_STATE_VERSION) return undefined;
	if (raw.goal === null) return null;
	const goal = asRecord(raw.goal);
	if (!goal) return undefined;
	const id = typeof goal.id === "string" && goal.id.trim() ? safeIdPart(goal.id) : "";
	const status: GoalStatus | undefined = goal.status === "active" || goal.status === "paused" || goal.status === "complete" ? goal.status : undefined;
	const revision = typeof goal.revision === "number" && Number.isSafeInteger(goal.revision) && goal.revision > 0 ? goal.revision : undefined;
	const contentHash = typeof goal.contentHash === "string" && /^[a-f0-9]{64}$/.test(goal.contentHash) ? goal.contentHash : undefined;
	if (!id || !status || revision === undefined || !contentHash) return undefined;
	return {
		id,
		status,
		revision,
		contentHash,
		path: typeof goal.path === "string" ? normalizeRelPath(goal.path) : undefined,
	};
}
