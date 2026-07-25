import {
	formatDuration,
	formatTokenValue,
	statusLabel,
	truncateText,
} from "./goal-core.ts";
import { type GoalRecord } from "./goal-record.ts";

export function buildGoalCompactSummary(goal: GoalRecord): string {
	const lines: string[] = [];
	lines.push(`Goal ${goal.id} — ${statusLabel(goal)}`);
	lines.push(`  Objective: ${truncateText(goal.objective, 200)}`);
	if (goal.usage.tokensUsed > 0) lines.push(`  Usage: ${formatTokenValue(goal.usage.tokensUsed)}`);
	if (goal.usage.activeSeconds > 0) lines.push(`  Time: ${formatDuration(goal.usage.activeSeconds)}`);
	if (goal.checkpoint) {
		lines.push(`  Checkpoint: ${truncateText(goal.checkpoint.summary, 180)}`);
		lines.push(`  Next action: ${truncateText(goal.checkpoint.nextAction, 180)}`);
		lines.push(`  Checkpoint updated: ${goal.checkpoint.updatedAt}`);
	}
	if (goal.lastAuditRejection) {
		lines.push(`  Auditor rejection: ${truncateText(goal.lastAuditRejection.report, 120)}`);
	}
	if (goal.pauseReason) lines.push(`  Pause reason: ${goal.pauseReason}`);
	if (goal.pauseSuggestedAction) lines.push(`  Suggested action: ${goal.pauseSuggestedAction}`);
	return lines.join("\n");
}

export function buildCompactionSummary(args: {
	goalsById: Map<string, GoalRecord>;
	focusedGoalId: string | null;
	capOpenGoals?: number;
	/** The active Goal prompt already contains this data on post-compaction turns. */
	includeFocusedGoal?: boolean;
}): string {
	const { goalsById, focusedGoalId, capOpenGoals = 20, includeFocusedGoal = true } = args;
	const lines: string[] = [];
	const openGoals = Array.from(goalsById.values()).filter((goal) => goal.status !== "complete");

	if (includeFocusedGoal && focusedGoalId && goalsById.has(focusedGoalId)) {
		lines.push("[FOCUSED GOAL]");
		lines.push(buildGoalCompactSummary(goalsById.get(focusedGoalId)!));
		lines.push("");
	}

	const otherOpen = openGoals.filter((goal) => goal.id !== focusedGoalId);
	if (otherOpen.length > 0) {
		lines.push(`[OTHER OPEN GOALS — ${otherOpen.length} total]`);
		for (const goal of otherOpen.slice(0, capOpenGoals)) {
			lines.push(`- ${goal.id} — ${statusLabel(goal)} — ${truncateText(goal.objective, 120)}`);
		}
		if (otherOpen.length > capOpenGoals) lines.push(`... and ${otherOpen.length - capOpenGoals} more`);
		lines.push("");
	}

	if (openGoals.length === 0) {
		lines.push("[NO GOALS]");
		lines.push("No open goals are recorded in this session.");
	}

	lines.push("[INSTRUCTION]");
	lines.push("Continue from the focused Goal above, or ask the user to select/start one. Verify current artifacts rather than relying on chat memory.");
	return lines.join("\n");
}
