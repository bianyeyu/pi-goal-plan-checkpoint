import * as fs from "node:fs";
import * as path from "node:path";

import { normalizeRelPath, nowIso, safeIdPart } from "../goal-record.ts";
import { normalizePlanRecord, type PlanRecord } from "../plan-record.ts";
import { timestampForFile } from "./goal-files.ts";

export const PLANS_DIR = ".pi/plans";
export const ARCHIVED_PLANS_DIR = ".pi/plans/archived";

export interface PlanFileContext {
	cwd: string;
}

export function withPlanLock<T>(ctx: PlanFileContext, fn: () => T): T {
	ensureDirectory(ctx, PLANS_DIR);
	const lockPath = path.resolve(ctx.cwd, PLANS_DIR, ".plan.lock");
	try {
		// mkdir is the ownership record: it is atomic and has no partially written
		// metadata window. We deliberately never steal locks automatically because
		// stale-lock recovery cannot be made compare-and-swap safe with portable fs.
		fs.mkdirSync(lockPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error(
				"Another pi-goal session is updating the active plan. Retry after it finishes. "
				+ "If that process crashed, verify no plan update is running, then remove .pi/plans/.plan.lock.",
			);
		}
		throw error;
	}
	try {
		return fn();
	} finally {
		fs.rmdirSync(lockPath);
	}
}

function ensureDirectory(ctx: PlanFileContext, relPath: string): void {
	const absolutePath = path.resolve(ctx.cwd, relPath);
	fs.mkdirSync(absolutePath, { recursive: true });
	if (fs.lstatSync(absolutePath).isSymbolicLink()) throw new Error(`Plan directory is a symlink: ${relPath}`);
}

function isSafeRelativeUnder(ctx: PlanFileContext, rootRel: string, relPath: string | undefined): relPath is string {
	if (!relPath || path.isAbsolute(relPath) || relPath.includes("\0")) return false;
	const normalized = normalizeRelPath(relPath);
	if (normalizeRelPath(path.posix.dirname(normalized)) !== normalizeRelPath(rootRel)) return false;
	const root = path.resolve(ctx.cwd, rootRel);
	const absolute = path.resolve(ctx.cwd, normalized);
	const relative = path.relative(root, absolute);
	return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function isSafeActivePlanPath(ctx: PlanFileContext, relPath: string | undefined): relPath is string {
	return Boolean(isSafeRelativeUnder(ctx, PLANS_DIR, relPath) && /^active_plan_.*\.md$/.test(path.posix.basename(normalizeRelPath(relPath!))));
}

export function isSafeArchivedPlanPath(ctx: PlanFileContext, relPath: string | undefined): relPath is string {
	return Boolean(isSafeRelativeUnder(ctx, ARCHIVED_PLANS_DIR, relPath) && /^plan_.*\.md$/.test(path.posix.basename(normalizeRelPath(relPath!))));
}

/** Validate an existing archived Plan without following symlinks in its workspace-relative path. */
export function isSafeExistingArchivedPlanPath(ctx: PlanFileContext, relPath: string | undefined): relPath is string {
	if (!isSafeArchivedPlanPath(ctx, relPath)) return false;
	let current = path.resolve(ctx.cwd);
	for (const segment of normalizeRelPath(relPath).split("/")) {
		current = path.join(current, segment);
		try {
			if (fs.lstatSync(current).isSymbolicLink()) return false;
		} catch {
			return false;
		}
	}
	try {
		return fs.lstatSync(current).isFile();
	} catch {
		return false;
	}
}

function resolvePlanPath(ctx: PlanFileContext, rootRel: string, relPath: string): string {
	const root = path.resolve(ctx.cwd, rootRel);
	const absolute = path.resolve(ctx.cwd, normalizeRelPath(relPath));
	const relative = path.relative(root, absolute);
	if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Plan path escapes ${rootRel}: ${relPath}`);
	return absolute;
}

function atomicWrite(ctx: PlanFileContext, rootRel: string, relPath: string, content: string): void {
	ensureDirectory(ctx, rootRel);
	const filePath = resolvePlanPath(ctx, rootRel, relPath);
	if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) throw new Error(`Refusing to write symlinked plan file: ${relPath}`);
	const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tempPath, content, "utf8");
	fs.renameSync(tempPath, filePath);
}

export function serializePlanFile(plan: PlanRecord): string {
	const meta = JSON.stringify(plan, null, 2);
	const body = plan.plan?.trim() || "_Investigation in progress._";
	return `${meta}\n\n# Plan Topic\n\n${plan.topic}\n\n## Plan\n\n${body}\n\n## State\n\n- Status: ${plan.status}\n- Updated: ${plan.updatedAt}\n`;
}

function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) return i;
	}
	return -1;
}

export function parsePlanFile(filePath: string): PlanRecord | null {
	try {
		if (fs.lstatSync(filePath).isSymbolicLink()) return null;
		const content = fs.readFileSync(filePath, "utf8");
		const end = findJsonObjectEnd(content);
		if (end < 0) return null;
		return normalizePlanRecord(JSON.parse(content.slice(0, end + 1)));
	} catch {
		return null;
	}
}

export function writeActivePlanFile(ctx: PlanFileContext, current: PlanRecord): PlanRecord {
	const activePath = isSafeActivePlanPath(ctx, current.activePath)
		? current.activePath
		: `${PLANS_DIR}/active_plan_${timestampForFile(current.createdAt)}_${safeIdPart(current.id)}.md`;
	const next = { ...current, activePath, archivedPath: undefined, updatedAt: nowIso() };
	atomicWrite(ctx, PLANS_DIR, activePath, serializePlanFile(next));
	return next;
}

export function archivedPlanPathFor(ctx: PlanFileContext, current: PlanRecord): string {
	return isSafeArchivedPlanPath(ctx, current.archivedPath)
		? current.archivedPath
		: `${ARCHIVED_PLANS_DIR}/plan_${timestampForFile()}_${safeIdPart(current.id)}.md`;
}

export function archivePlanFile(ctx: PlanFileContext, current: PlanRecord): PlanRecord {
	const archivedPath = archivedPlanPathFor(ctx, current);
	const next = { ...current, activePath: undefined, archivedPath, updatedAt: nowIso() };
	atomicWrite(ctx, ARCHIVED_PLANS_DIR, archivedPath, serializePlanFile(next));
	if (isSafeActivePlanPath(ctx, current.activePath)) {
		const active = resolvePlanPath(ctx, PLANS_DIR, current.activePath);
		if (fs.existsSync(active)) {
			if (fs.lstatSync(active).isSymbolicLink()) throw new Error(`Refusing to archive symlinked plan file: ${current.activePath}`);
			fs.unlinkSync(active);
		}
		if (fs.existsSync(active)) throw new Error(`Failed to remove active plan file: ${current.activePath}`);
	}
	return next;
}

export function readLatestActivePlan(ctx: PlanFileContext): PlanRecord | null {
	const root = path.resolve(ctx.cwd, PLANS_DIR);
	let names: string[];
	try {
		if (fs.lstatSync(root).isSymbolicLink()) return null;
		names = fs.readdirSync(root).filter((name) => /^active_plan_.*\.md$/.test(name)).sort().reverse();
	} catch {
		return null;
	}
	for (const name of names) {
		const relPath = `${PLANS_DIR}/${name}`;
		if (!isSafeActivePlanPath(ctx, relPath)) continue;
		const parsed = parsePlanFile(resolvePlanPath(ctx, PLANS_DIR, relPath));
		if (parsed) return { ...parsed, activePath: relPath };
	}
	return null;
}
