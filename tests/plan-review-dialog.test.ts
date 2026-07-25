import assert from "node:assert/strict";
import test from "node:test";

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";

import { createPlan, revisePlan, type PlanRecord } from "../extensions/plan-record.ts";
import {
	PLAN_REVIEW_SAVE_ONLY_LABEL,
	showPlanReviewDialog,
	type PlanReviewDecision,
	type PlanReviewMode,
} from "../extensions/widgets/plan-review-dialog.ts";

function savedPlan(body: string): PlanRecord {
	const started = { ...createPlan("Review the exact durable Plan"), activePath: ".pi/plans/active_plan_review.md" };
	return revisePlan(started, { status: "awaiting_approval", plan: body });
}

function mockTheme(): Theme {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
	} as Theme;
}

async function runReview(args: {
	plan: PlanRecord;
	mode: PlanReviewMode;
	inputs: string[];
	rows?: number;
	width?: number;
}): Promise<{ decision: PlanReviewDecision; renders: string[][] }> {
	const renders: string[][] = [];
	const theme = mockTheme();
	const tui = {
		terminal: { rows: args.rows ?? 24, columns: 100 },
		getShowHardwareCursor: () => false,
		setShowHardwareCursor: () => {},
		requestRender: () => {},
	} as unknown as TUI;
	const ctx = {
		hasUI: true,
		mode: "tui",
		ui: {
			theme,
			async custom<T>(factory: (tui: TUI, theme: Theme, keybindings: unknown, done: (value: T) => void) => Component): Promise<T> {
				let result: T | undefined;
				const component = factory(tui, theme, {}, (value) => { result = value; });
				const width = args.width ?? 100;
				renders.push(component.render(width));
				for (const input of args.inputs) component.handleInput?.(input);
				renders.push(component.render(width));
				assert.notEqual(result, undefined, "dialog input sequence must close the review");
				return result!;
			},
		},
	} as unknown as ExtensionContext;
	const result = await showPlanReviewDialog(ctx, args.plan, args.mode);
	return { decision: result.decision, renders };
}

test("saved Plan handoff renders the exact Markdown body before approval", async () => {
	const marker = "EXACT_SAVED_PLAN_BODY_VISIBLE_IN_TUI";
	const result = await runReview({
		plan: savedPlan(`# Implementation Plan\n\n${marker}\n\n1. Make the change\n2. Verify it`),
		mode: "handoff",
		// Safe default is Save only (index 2); move left twice to approve.
		inputs: ["h", "h", "\r"],
	});
	assert.equal(result.decision, "approve");
	assert.match(result.renders[0]!.join("\n"), new RegExp(marker));
	assert.match(result.renders[0]!.join("\n"), /Review saved Plan/);
	assert.match(result.renders[0]!.join("\n"), /revision 2/);
});

test("fallback selector puts Save only first so default Enter cannot approve", async () => {
	const marker = "FALLBACK_SELECTOR_BODY_VISIBLE";
	let title = "";
	let choices: string[] = [];
	const ctx = {
		hasUI: true,
		mode: "rpc",
		ui: {
			async select(nextTitle: string, nextChoices: string[]) {
				title = nextTitle;
				choices = nextChoices;
				return nextChoices[0];
			},
		},
	} as unknown as ExtensionContext;
	const result = await showPlanReviewDialog(ctx, savedPlan(marker), "handoff");
	assert.equal(choices[0], PLAN_REVIEW_SAVE_ONLY_LABEL);
	assert.equal(result.decision, "save-only");
	assert.equal(result.reviewed, true);
	assert.match(title, new RegExp(marker));
});

test("long Plan bodies scroll while Escape remains fail-closed to Save only", async () => {
	const marker = "LAST_PLAN_LINE_VISIBLE_AFTER_SCROLL";
	const body = ["# Long Plan", ...Array.from({ length: 60 }, (_, index) => `- Step ${index + 1}`), `- ${marker}`].join("\n");
	const result = await runReview({
		plan: savedPlan(body),
		mode: "handoff",
		inputs: [...Array.from({ length: 100 }, () => "j"), "\x1b"],
		rows: 20,
	});
	assert.equal(result.decision, "save-only");
	assert.doesNotMatch(result.renders[0]!.join("\n"), new RegExp(marker));
	assert.match(result.renders[1]!.join("\n"), new RegExp(marker));
});

test("Plan review never renders wider than the supplied viewport", async () => {
	for (const width of [20, 40, 80, 120]) {
		const result = await runReview({
			plan: savedPlan("# 审阅计划\n\n这是很长的中英文 mixed-content-without-spaces-to-force-wrapping-1234567890"),
			mode: "handoff",
			inputs: ["\x1b"],
			width,
		});
		for (const line of result.renders.flat()) {
			assert.ok(visibleWidth(line) <= width, `width ${width} overflow: ${visibleWidth(line)} > ${width}`);
		}
	}
});

test("approval-only review shows the exact body and Escape cancels", async () => {
	const marker = "FALLBACK_APPROVAL_MUST_SHOW_THIS_BODY";
	const result = await runReview({
		plan: savedPlan(marker),
		mode: "approve",
		inputs: ["\x1b"],
	});
	assert.equal(result.decision, "cancel");
	assert.match(result.renders[0]!.join("\n"), new RegExp(marker));
	assert.match(result.renders[0]!.join("\n"), /Review before approval/);
});
