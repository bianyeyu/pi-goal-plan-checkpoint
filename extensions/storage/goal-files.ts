import * as fs from "node:fs";
import * as path from "node:path";

import {
	formatDuration,
	formatTokenValue,
	statusLabel,
} from "../goal-core.ts";
import {
	cloneGoal,
	goalContentHash,
	normalizeGoalRecord,
	normalizeRelPath,
	nowIso,
	safeIdPart,
	type GoalRecord,
	type TaskStatus,
} from "../goal-record.ts";

export const GOALS_DIR = ".pi/goals";
export const ARCHIVED_GOALS_DIR = ".pi/goals/archived";
export const SESSION_GOALS_DIR = ".pi/goals/sessions";

export interface GoalFileContext {
	cwd: string;
	sessionManager?: {
		getSessionId?: () => string;
	};
}

export function goalSessionId(ctx: GoalFileContext): string | undefined {
	const raw = ctx.sessionManager?.getSessionId?.().trim();
	return raw ? safeIdPart(raw) : undefined;
}

export function goalsDirectoryForContext(ctx: GoalFileContext): string {
	const sessionId = goalSessionId(ctx);
	return sessionId ? `${SESSION_GOALS_DIR}/${sessionId}` : GOALS_DIR;
}

export function archivedGoalsDirectoryForContext(ctx: GoalFileContext): string {
	return `${goalsDirectoryForContext(ctx)}/archived`;
}

export function withGoalMutationLock<T>(ctx: GoalFileContext, goalId: string, fn: () => T): T {
	const goalsDir = goalsDirectoryForContext(ctx);
	ensureDirectory(ctx, goalsDir);
	const lockPath = path.resolve(ctx.cwd, goalsDir, `.goal-${safeIdPart(goalId)}.lock`);
	try {
		fs.mkdirSync(lockPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			throw new Error(`Another pi-goal process or branch is updating goal ${safeIdPart(goalId)}. Retry after it finishes.`);
		}
		throw error;
	}
	try {
		return fn();
	} finally {
		fs.rmdirSync(lockPath);
	}
}

export function timestampForFile(iso = nowIso()): string {
	const date = new Date(iso);
	const safe = Number.isFinite(date.getTime()) ? date : new Date();
	const pad = (value: number, width = 2) => String(value).padStart(width, "0");
	return [
		safe.getFullYear(),
		pad(safe.getMonth() + 1),
		pad(safe.getDate()),
		pad(safe.getHours()),
		pad(safe.getMinutes()),
		pad(safe.getSeconds()),
		pad(Math.floor(safe.getMilliseconds() / 10)),
	].join("");
}

export function isSafeRelativeUnder(ctx: GoalFileContext, rootRel: string, relPath: string | undefined): relPath is string {
	if (!relPath || path.isAbsolute(relPath) || relPath.includes("\0")) return false;
	const normalized = normalizeRelPath(relPath);
	const parent = normalizeRelPath(path.posix.dirname(normalized));
	if (parent !== normalizeRelPath(rootRel)) return false;
	const root = path.resolve(ctx.cwd, rootRel);
	const absolutePath = path.resolve(ctx.cwd, normalized);
	const relative = path.relative(root, absolutePath);
	return !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function isSafeActivePath(ctx: GoalFileContext, relPath: string | undefined): relPath is string {
	const goalsDir = goalsDirectoryForContext(ctx);
	return Boolean(
		isSafeRelativeUnder(ctx, goalsDir, relPath)
			&& /^active_goal_.*\.md$/.test(path.posix.basename(normalizeRelPath(relPath))),
	);
}

export function isSafeArchivedPath(ctx: GoalFileContext, relPath: string | undefined): relPath is string {
	const archivedGoalsDir = archivedGoalsDirectoryForContext(ctx);
	return Boolean(
		isSafeRelativeUnder(ctx, archivedGoalsDir, relPath)
			&& /^goal_.*\.md$/.test(path.posix.basename(normalizeRelPath(relPath))),
	);
}

export function sanitizeGoalPaths(ctx: GoalFileContext, goal: GoalRecord): GoalRecord {
	const next = cloneGoal(goal);
	if (!isSafeActivePath(ctx, next.activePath)) delete next.activePath;
	if (!isSafeArchivedPath(ctx, next.archivedPath)) delete next.archivedPath;
	return next;
}

export function ensureDirectory(ctx: GoalFileContext, relPath: string): void {
	if (path.isAbsolute(relPath) || relPath.includes("\0")) throw new Error(`Unsafe goal directory: ${relPath}`);
	const normalized = normalizeRelPath(relPath);
	const segments = normalized.split("/").filter(Boolean);
	if (segments.some((segment) => segment === "." || segment === "..")) throw new Error(`Unsafe goal directory: ${relPath}`);
	let current = path.resolve(ctx.cwd);
	for (const segment of segments) {
		current = path.join(current, segment);
		if (fs.existsSync(current)) {
			if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Goal directory contains a symlink: ${relPath}`);
			continue;
		}
		fs.mkdirSync(current);
	}
}

export function resolveGoalPath(ctx: GoalFileContext, rootRel: string, relPath: string): string {
	const root = path.resolve(ctx.cwd, rootRel);
	const absolutePath = path.resolve(ctx.cwd, normalizeRelPath(relPath));
	const relative = path.relative(root, absolutePath);
	if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`Goal path escapes ${rootRel}: ${relPath}`);
	return absolutePath;
}

export function atomicWriteGoalFile(ctx: GoalFileContext, rootRel: string, relPath: string, content: string): void {
	ensureDirectory(ctx, rootRel);
	const filePath = resolveGoalPath(ctx, rootRel, relPath);
	if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
		throw new Error(`Refusing to write symlinked goal file: ${relPath}`);
	}
	const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(tempPath, content, "utf8");
	fs.renameSync(tempPath, filePath);
}

export function safeUnlinkGoalFile(ctx: GoalFileContext, rootRel: string, relPath: string): void {
	const filePath = resolveGoalPath(ctx, rootRel, relPath);
	if (fs.existsSync(filePath) && !fs.lstatSync(filePath).isSymbolicLink()) fs.unlinkSync(filePath);
}

export function makeActiveGoalPath(goal: GoalRecord, ctx: GoalFileContext = { cwd: process.cwd() }): string {
	return `${goalsDirectoryForContext(ctx)}/active_goal_${timestampForFile(goal.createdAt)}_${safeIdPart(goal.id)}.md`;
}

export function makeArchivedGoalPath(goal: GoalRecord, ctx: GoalFileContext = { cwd: process.cwd() }): string {
	return `${archivedGoalsDirectoryForContext(ctx)}/goal_${timestampForFile(goal.updatedAt)}_${safeIdPart(goal.id)}.md`;
}

export function activePathForGoal(ctx: GoalFileContext, goal: GoalRecord): string {
	return isSafeActivePath(ctx, goal.activePath) ? goal.activePath : makeActiveGoalPath(goal, ctx);
}

export function archivedPathForGoal(ctx: GoalFileContext, goal: GoalRecord): string {
	return isSafeArchivedPath(ctx, goal.archivedPath) ? goal.archivedPath : makeArchivedGoalPath(goal, ctx);
}

function taskCheckbox(status: TaskStatus): string {
	if (status === "complete") return "x";
	if (status === "skipped") return "~";
	return " ";
}

function taskLineSuffix(task: { status: TaskStatus; evidence?: string; skipReason?: string; verificationContract?: string }): string {
	const parts: string[] = [];
	if (task.status === "complete" && task.evidence) parts.push(`evidence: ${task.evidence}`);
	if (task.status === "skipped" && task.skipReason) parts.push(`skipped: ${task.skipReason}`);
	if ((task.status === "pending") && task.verificationContract) parts.push(`contract: ${task.verificationContract}`);
	return parts.length > 0 ? ` — ${parts.join("; ")}` : "";
}

export function serializeGoalFile(goal: GoalRecord): string {
	const meta = JSON.stringify({ version: 3, ...goal }, null, 2);
	const pauseLines: string[] = [];
	if (goal.pauseReason) pauseLines.push(`- Agent pause reason: ${goal.pauseReason}`);
	if (goal.pauseSuggestedAction) pauseLines.push(`- Agent suggests: ${goal.pauseSuggestedAction}`);
	const pauseBlock = pauseLines.length > 0 ? `\n${pauseLines.join("\n")}` : "";
	let taskSection = "";
	if (goal.taskList) {
		const taskLines = goal.taskList.tasks.map((t) => {
			return `- [${taskCheckbox(t.status)}] ${t.id}: ${t.title}${taskLineSuffix(t)}`;
		});
		taskSection = `\n## Tasks

<!-- blockCompletion: ${goal.taskList.blockCompletion} -->\n${taskLines.join("\n")}\n`;
	}
	const contractLine = goal.verificationContract?.trim() ? `
- Verification contract: ${goal.verificationContract.trim()}` : "";
	const checkpointSection = goal.checkpoint ? `
## Checkpoint

### Current

${goal.checkpoint.summary}

### Next action

${goal.checkpoint.nextAction}

- Updated: ${goal.checkpoint.updatedAt}
` : "";
	return `${meta}

# Goal Prompt

${goal.objective.trim()}

## Progress

- Status: ${statusLabel(goal)}
- Auto-continue: ${goal.autoContinue ? "on" : "off"}
- Sisyphus mode: ${goal.sisyphus ? "yes (prompt/criteria style)" : "no"}
- Time spent: ${formatDuration(goal.usage.activeSeconds)}
- Tokens used: ${formatTokenValue(goal.usage.tokensUsed)}${contractLine}${taskSection}${checkpointSection}${pauseBlock}
`;
}

export function findJsonObjectEnd(content: string): number {
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let i = 0; i < content.length; i++) {
		const char = content[i];
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (char === "\\") {
				escaped = true;
			} else if (char === "\"") {
				inString = false;
			}
			continue;
		}
		if (char === "\"") {
			inString = true;
			continue;
		}
		if (char === "{") {
			depth++;
			continue;
		}
		if (char === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

export function extractObjectiveFromBody(body: string): string | undefined {
	const lines = body.replace(/^\s+/, "").split(/\r?\n/);
	const start = lines.findIndex((line) => line.trim() === "# Goal Prompt");
	if (start < 0) return body.trim() || undefined;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		if (lines[i]?.trim() === "## Progress") {
			end = i;
			break;
		}
	}
	return lines.slice(start + 1, end).join("\n").trim() || undefined;
}

export function parseGoalFile(filePath: string): GoalRecord | null {
	let content: string;
	try {
		if (fs.lstatSync(filePath).isSymbolicLink()) return null;
		content = fs.readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
	const end = findJsonObjectEnd(content);
	if (end < 0) return null;
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(content.slice(0, end + 1)) as Record<string, unknown>;
	} catch {
		return null;
	}
	const objective = extractObjectiveFromBody(content.slice(end + 1)) ?? raw.objective;
	return normalizeGoalRecord({ ...raw, objective });
}

function writeActiveGoalFileUnlocked(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	const goalsDir = goalsDirectoryForContext(ctx);
	const activePath = activePathForGoal(ctx, current);
	const revision = current.contentHash ? (current.revision ?? 1) + 1 : (current.revision ?? 1);
	const draft = sanitizeGoalPaths(ctx, { ...current, activePath, revision, updatedAt: nowIso() });
	const next = { ...draft, contentHash: goalContentHash(draft) };
	atomicWriteGoalFile(ctx, goalsDir, activePath, serializeGoalFile(next));
	return next;
}

/** New records write directly; every existing active record automatically uses lock + CAS. */
export function writeActiveGoalFile(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	if (isSafeActivePath(ctx, current.activePath) && current.contentHash) {
		return mutateActiveGoalFileCas(ctx, current, () => current);
	}
	return writeActiveGoalFileUnlocked(ctx, current);
}

/** Mutate one active goal only if the caller's revision/hash still matches disk. */
export function mutateActiveGoalFileCas(
	ctx: GoalFileContext,
	expected: GoalRecord,
	mutate: (latest: GoalRecord) => GoalRecord,
): GoalRecord {
	return withGoalMutationLock(ctx, expected.id, () => {
		const goalsDir = goalsDirectoryForContext(ctx);
		if (!isSafeActivePath(ctx, expected.activePath)) throw new Error("Goal has no safe active path for mutation.");
		const disk = parseGoalFile(resolveGoalPath(ctx, goalsDir, expected.activePath));
		if (!disk || disk.id !== expected.id) throw new Error("The focused goal was replaced or removed in this session namespace.");
		if (disk.revision !== expected.revision || disk.contentHash !== expected.contentHash) {
			throw new Error("The focused goal changed in another process or branch. Reload and retry the mutation.");
		}
		return writeActiveGoalFileUnlocked(ctx, mutate(disk));
	});
}

/** Archive/delete participates in the same per-goal lock and CAS as active mutations. */
export function archiveActiveGoalFileCas(
	ctx: GoalFileContext,
	expected: GoalRecord,
	archiveRecord: GoalRecord = expected,
): GoalRecord {
	return withGoalMutationLock(ctx, expected.id, () => {
		const goalsDir = goalsDirectoryForContext(ctx);
		if (!isSafeActivePath(ctx, expected.activePath)) throw new Error("Goal has no safe active path for archival.");
		const disk = parseGoalFile(resolveGoalPath(ctx, goalsDir, expected.activePath));
		if (!disk || disk.id !== expected.id) throw new Error("The focused goal was replaced or removed in this session namespace.");
		if (disk.revision !== expected.revision || disk.contentHash !== expected.contentHash) {
			throw new Error("The focused goal changed in another process or branch. Reload and retry the archival.");
		}
		return archiveGoalFileUnlocked(ctx, { ...archiveRecord, activePath: disk.activePath });
	});
}

function archiveGoalFileUnlocked(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	const goalsDir = goalsDirectoryForContext(ctx);
	const archivedGoalsDir = archivedGoalsDirectoryForContext(ctx);
	const archivedPath = archivedPathForGoal(ctx, current);
	const next = sanitizeGoalPaths(ctx, { ...current, archivedPath, updatedAt: nowIso() });
	delete next.activePath;
	atomicWriteGoalFile(ctx, archivedGoalsDir, archivedPath, serializeGoalFile(next));
	if (isSafeActivePath(ctx, current.activePath)) {
		const activePath = resolveGoalPath(ctx, goalsDir, current.activePath);
		if (fs.existsSync(activePath)) {
			if (fs.lstatSync(activePath).isSymbolicLink()) {
				throw new Error(`Refusing to archive symlinked goal file: ${current.activePath}`);
			}
			fs.unlinkSync(activePath);
		}
		if (fs.existsSync(activePath)) throw new Error(`Failed to remove active goal file: ${current.activePath}`);
	}
	return next;
}

/** Existing active records archive under the same per-goal lock + CAS; detached records write directly. */
export function archiveGoalFile(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	if (isSafeActivePath(ctx, current.activePath) && current.contentHash) {
		return archiveActiveGoalFileCas(ctx, current, current);
	}
	return archiveGoalFileUnlocked(ctx, current);
}

export function mergeGoalPromptFromDisk(ctx: GoalFileContext, current: GoalRecord): GoalRecord {
	if (!isSafeActivePath(ctx, current.activePath)) return current;
	try {
		const parsed = parseGoalFile(resolveGoalPath(ctx, goalsDirectoryForContext(ctx), current.activePath));
		if (!parsed) return current;
		return { ...current, objective: parsed.objective };
	} catch {
		return current;
	}
}

function readGoalFilesInActiveDirectory(ctx: GoalFileContext): GoalRecord[] {
	const goalsDir = goalsDirectoryForContext(ctx);
	const root = path.resolve(ctx.cwd, goalsDir);
	let entries: string[];
	try {
		if (fs.lstatSync(root).isSymbolicLink()) return [];
		entries = fs.readdirSync(root);
	} catch {
		return [];
	}
	return entries
		.filter((name) => /^active_goal_.*\.md$/.test(name))
		.sort((a, b) => a.localeCompare(b))
		.map((name) => {
			const relPath = `${goalsDir}/${name}`;
			if (!isSafeActivePath(ctx, relPath)) return null;
			const parsed = parseGoalFile(resolveGoalPath(ctx, goalsDir, relPath));
			if (!parsed) return null;
			return sanitizeGoalPaths(ctx, { ...parsed, activePath: relPath });
		})
		.filter((goal): goal is GoalRecord => goal !== null);
}

export function readActiveGoalFiles(ctx: GoalFileContext): GoalRecord[] {
	return readGoalFilesInActiveDirectory(ctx).filter((goal) => goal.status !== "complete");
}

export function readCompletedActiveGoalFiles(ctx: GoalFileContext): GoalRecord[] {
	return readGoalFilesInActiveDirectory(ctx).filter((goal) => goal.status === "complete");
}

export function readActiveGoalPool(ctx: GoalFileContext): Map<string, GoalRecord> {
	const pool = new Map<string, GoalRecord>();
	for (const goal of readActiveGoalFiles(ctx)) {
		pool.set(goal.id, goal);
	}
	return pool;
}

function migrationSourceFromPath(ctx: GoalFileContext, relPath: string | undefined, goalId: string): GoalRecord | null {
	if (!relPath || path.isAbsolute(relPath) || relPath.includes("\0")) return null;
	const normalized = normalizeRelPath(relPath);
	if (!/^active_goal_.*\.md$/.test(path.posix.basename(normalized))) return null;
	const goalsRoot = path.resolve(ctx.cwd, GOALS_DIR);
	const absolutePath = path.resolve(ctx.cwd, normalized);
	const relative = path.relative(goalsRoot, absolutePath);
	if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
	try {
		if (fs.lstatSync(absolutePath).isSymbolicLink()) return null;
		const realRoot = fs.realpathSync(goalsRoot);
		const realFile = fs.realpathSync(absolutePath);
		const realRelative = path.relative(realRoot, realFile);
		if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) return null;
		const parsed = parseGoalFile(realFile);
		return parsed?.id === goalId && parsed.status !== "complete" ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Copy the exact active goal referenced by an older session transcript into
 * this session's private namespace. The source is intentionally retained:
 * another historical session may still need it for its own one-time migration.
 */
export function migrateActiveGoalIntoSession(
	ctx: GoalFileContext,
	goalId: string,
	transcriptGoal?: GoalRecord | null,
): GoalRecord | null {
	if (!goalSessionId(ctx)) return transcriptGoal ?? null;
	const existing = readActiveGoalPool(ctx).get(goalId);
	if (existing) return existing;

	let source = migrationSourceFromPath(ctx, transcriptGoal?.activePath, goalId);
	if (!source) {
		const legacy = readActiveGoalPool({ cwd: ctx.cwd }).get(goalId);
		if (legacy) source = legacy;
	}
	if (!source) return null;

	const detached = cloneGoal(source);
	delete detached.activePath;
	delete detached.archivedPath;
	return writeActiveGoalFile(ctx, detached);
}
