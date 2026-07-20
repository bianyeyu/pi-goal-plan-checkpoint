import { createHash } from "node:crypto";

import { asRecord, normalizeRelPath, nowIso, safeIdPart } from "./goal-record.ts";

export const MAX_PLAN_LENGTH = 100_000;
export type PlanStatus = "investigating" | "awaiting_approval";

export interface PlanRecord {
	version: 2;
	id: string;
	topic: string;
	status: PlanStatus;
	plan?: string;
	revision: number;
	contentHash: string;
	createdAt: string;
	updatedAt: string;
	activePath?: string;
	archivedPath?: string;
}

export function planContentHash(plan: Pick<PlanRecord, "id" | "topic" | "status" | "plan">): string {
	return createHash("sha256").update(JSON.stringify({
		id: plan.id,
		topic: plan.topic,
		status: plan.status,
		plan: plan.plan ?? null,
	})).digest("hex");
}

export function samePlanRevision(a: PlanRecord | null | undefined, b: PlanRecord | null | undefined): boolean {
	return Boolean(a && b && a.id === b.id && a.revision === b.revision && a.contentHash === b.contentHash);
}

export function revisePlan(plan: PlanRecord, changes: Partial<Pick<PlanRecord, "topic" | "status" | "plan">>): PlanRecord {
	const next = { ...plan, ...changes, version: 2 as const, revision: plan.revision + 1, updatedAt: nowIso() };
	return { ...next, contentHash: planContentHash(next) };
}

export function newPlanId(): string {
	return `plan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createPlan(topic: string, now = Date.now()): PlanRecord {
	const timestamp = nowIso(now);
	const plan = {
		version: 2 as const,
		id: newPlanId(),
		topic: topic.trim(),
		status: "investigating" as const,
		revision: 1,
		contentHash: "",
		createdAt: timestamp,
		updatedAt: timestamp,
	};
	return { ...plan, contentHash: planContentHash(plan) };
}

/** Reads both current v2 records and legacy v1 files, deriving a v2 CAS fingerprint for v1. */
export function normalizePlanRecord(value: unknown): PlanRecord | null {
	const raw = asRecord(value);
	if (!raw || (raw.version !== 1 && raw.version !== 2)) return null;
	const topic = typeof raw.topic === "string" ? raw.topic.trim() : "";
	if (!topic) return null;
	const status: PlanStatus = raw.status === "awaiting_approval" ? "awaiting_approval" : "investigating";
	const planText = typeof raw.plan === "string" && raw.plan.trim() ? raw.plan.trim() : undefined;
	const normalizedStatus = status === "awaiting_approval" && !planText ? "investigating" : status;
	const base = {
		version: 2 as const,
		id: typeof raw.id === "string" && raw.id ? safeIdPart(raw.id) : newPlanId(),
		topic,
		status: normalizedStatus,
		plan: planText,
		revision: typeof raw.revision === "number" && Number.isSafeInteger(raw.revision) && raw.revision > 0 ? raw.revision : 1,
		contentHash: "",
		createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
		activePath: typeof raw.activePath === "string" ? normalizeRelPath(raw.activePath) : undefined,
		archivedPath: typeof raw.archivedPath === "string" ? normalizeRelPath(raw.archivedPath) : undefined,
	};
	const calculated = planContentHash(base);
	return { ...base, contentHash: typeof raw.contentHash === "string" && raw.contentHash === calculated ? raw.contentHash : calculated };
}
