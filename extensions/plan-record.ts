import { asRecord, normalizeRelPath, nowIso, safeIdPart } from "./goal-record.ts";

export type PlanStatus = "investigating" | "awaiting_approval";

export interface PlanRecord {
	version: 1;
	id: string;
	topic: string;
	status: PlanStatus;
	plan?: string;
	createdAt: string;
	updatedAt: string;
	activePath?: string;
	archivedPath?: string;
}

export function newPlanId(): string {
	return `plan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createPlan(topic: string, now = Date.now()): PlanRecord {
	const timestamp = nowIso(now);
	return {
		version: 1,
		id: newPlanId(),
		topic: topic.trim(),
		status: "investigating",
		createdAt: timestamp,
		updatedAt: timestamp,
	};
}

export function normalizePlanRecord(value: unknown): PlanRecord | null {
	const raw = asRecord(value);
	if (!raw || raw.version !== 1) return null;
	const topic = typeof raw.topic === "string" ? raw.topic.trim() : "";
	if (!topic) return null;
	const status: PlanStatus = raw.status === "awaiting_approval" ? "awaiting_approval" : "investigating";
	const plan = typeof raw.plan === "string" && raw.plan.trim() ? raw.plan.trim() : undefined;
	return {
		version: 1,
		id: typeof raw.id === "string" && raw.id ? safeIdPart(raw.id) : newPlanId(),
		topic,
		status: status === "awaiting_approval" && !plan ? "investigating" : status,
		plan,
		createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
		updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
		activePath: typeof raw.activePath === "string" ? normalizeRelPath(raw.activePath) : undefined,
		archivedPath: typeof raw.archivedPath === "string" ? normalizeRelPath(raw.archivedPath) : undefined,
	};
}
