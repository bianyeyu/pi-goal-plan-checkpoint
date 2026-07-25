import { asRecord, normalizeRelPath, safeIdPart } from "./goal-record.ts";
import { normalizePlanRecord, type PlanRecord } from "./plan-record.ts";

export const PLAN_SESSION_STATE_ENTRY = "pi-goal-plan-state";
export const PLAN_SESSION_STATE_VERSION = 2 as const;

export interface PlanSessionReference {
	id: string;
	status: PlanRecord["status"];
	revision: number;
	contentHash: string;
	path?: string;
}

export interface PlanSessionStateV2 {
	version: typeof PLAN_SESSION_STATE_VERSION;
	plan: PlanSessionReference | null;
}

/** `undefined` means unrecognized/corrupt; `null` is an explicit no-Plan state. */
export function planSessionReference(value: unknown): PlanSessionReference | null | undefined {
	const raw = asRecord(value);
	if (!raw || (raw.version !== 1 && raw.version !== PLAN_SESSION_STATE_VERSION)) return undefined;
	if (raw.plan === null) return null;
	const planRaw = asRecord(raw.plan);
	if (!planRaw) return undefined;

	// Legacy v1 entries embedded the complete Plan. Normalize them once and keep
	// using only their bounded ownership fingerprint.
	if (raw.version === 1) {
		const legacy = normalizePlanRecord(planRaw);
		if (!legacy) return undefined;
		return {
			id: legacy.id,
			status: legacy.status,
			revision: legacy.revision,
			contentHash: legacy.contentHash,
			path: legacy.activePath ?? legacy.archivedPath,
		};
	}

	const id = typeof planRaw.id === "string" && planRaw.id.trim() ? safeIdPart(planRaw.id) : "";
	const status = planRaw.status === "awaiting_approval" ? "awaiting_approval" : planRaw.status === "investigating" ? "investigating" : undefined;
	const revision = typeof planRaw.revision === "number" && Number.isSafeInteger(planRaw.revision) && planRaw.revision > 0 ? planRaw.revision : undefined;
	const contentHash = typeof planRaw.contentHash === "string" && /^[a-f0-9]{64}$/.test(planRaw.contentHash) ? planRaw.contentHash : undefined;
	if (!id || !status || revision === undefined || !contentHash) return undefined;
	return {
		id,
		status,
		revision,
		contentHash,
		path: typeof planRaw.path === "string" ? normalizeRelPath(planRaw.path) : undefined,
	};
}

/**
 * Session history needs only a bounded pointer. The Markdown file under
 * .pi/plans remains authoritative and contains the topic and complete Plan.
 */
export function planSessionState(plan: PlanRecord | null): PlanSessionStateV2 {
	if (!plan) return { version: PLAN_SESSION_STATE_VERSION, plan: null };
	return {
		version: PLAN_SESSION_STATE_VERSION,
		plan: {
			id: plan.id,
			status: plan.status,
			revision: plan.revision,
			contentHash: plan.contentHash,
			path: plan.activePath ?? plan.archivedPath,
		},
	};
}
