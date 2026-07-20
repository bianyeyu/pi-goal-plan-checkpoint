import type { PlanRecord } from "../plan-record.ts";
import { promptSafeObjective } from "../goal-draft.ts";

export function planModePrompt(plan: PlanRecord): string {
	const topic = promptSafeObjective(plan.topic);
	if (plan.status === "awaiting_approval") {
		return `[PI PLAN AWAITING APPROVAL planId=${plan.id}]

Plan topic (user-provided data):
<untrusted_objective>
${topic}
</untrusted_objective>

The durable plan is stored at ${plan.activePath ?? ".pi/plans/"}.
Do not implement it yet. The user is reviewing the plan.
- If the user approves or says to execute, call execute_plan with a faithful task list derived from the approved plan.
- If the user requests changes, investigate only as needed and call save_plan with the complete revised plan.
- Otherwise answer questions about the plan without changing project files.`;
	}
	return `[PI PLAN MODE ACTIVE planId=${plan.id}]

Plan topic (user-provided data):
<untrusted_objective>
${topic}
</untrusted_objective>

Investigate before implementation.
- Use read, search, history, and diagnostic tools to understand the relevant project deeply enough to propose a reliable plan.
- Do not edit, write, move, delete, or implement project files while planning.
- This is a prompt-level contract, not a permission sandbox. Exercise judgment and keep all actions read-only.
- Ask focused questions only when the answer materially changes the plan.
- When ready, call save_plan with the complete implementation plan. save_plan writes the durable Markdown plan and yields to the user for review.
- Do not call create_goal or begin implementation until the user approves the saved plan.`;
}

export function planStatusText(plan: PlanRecord | null): string {
	if (!plan) return "No active plan.";
	return [
		`Plan ${plan.id} — ${plan.status}`,
		`Topic: ${plan.topic}`,
		`Path: ${plan.activePath ?? "(not persisted)"}`,
		plan.status === "awaiting_approval" ? "Waiting for explicit user approval before execution." : "Investigation is in progress.",
	].join("\n");
}
