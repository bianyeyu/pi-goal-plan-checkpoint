import assert from "node:assert/strict";
import test from "node:test";

import { createPlan } from "../extensions/plan-record.ts";
import { planModePrompt, planStatusText } from "../extensions/prompts/plan-prompts.ts";

test("investigating plan prompt is instruction-guided read-only without a permission gate", () => {
	const plan = { ...createPlan("Inspect the repository"), activePath: ".pi/plans/active_plan_test.md" };
	const prompt = planModePrompt(plan);
	assert.match(prompt, /PI PLAN MODE ACTIVE/);
	assert.match(prompt, /prompt-level contract, not a permission sandbox/);
	assert.match(prompt, /Do not edit, write, move, delete, or implement/);
	assert.match(prompt, /save_plan/);
	assert.doesNotMatch(prompt, /disable tools|allowlist/i);
});

test("saved plan prompt waits for approval and routes execution through execute_plan", () => {
	const plan = { ...createPlan("Inspect the repository"), status: "awaiting_approval" as const, plan: "1. Change A", activePath: ".pi/plans/active_plan_test.md" };
	const prompt = planModePrompt(plan);
	assert.match(prompt, /AWAITING APPROVAL/);
	assert.match(prompt, /Do not implement it yet/);
	assert.match(prompt, /call execute_plan/);
	assert.match(planStatusText(plan), /Waiting for explicit user approval/);
});
