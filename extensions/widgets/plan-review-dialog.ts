import { type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Key, Markdown, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, MarkdownTheme, TUI } from "@earendil-works/pi-tui";

import type { PlanRecord } from "../plan-record.ts";

export const PLAN_REVIEW_APPROVE_LABEL = "Approve and execute as a Goal";
export const PLAN_REVIEW_CONTINUE_LABEL = "Continue reviewing or revise";
export const PLAN_REVIEW_SAVE_ONLY_LABEL = "Save only";

export type PlanReviewMode = "handoff" | "approve" | "view";
export type PlanReviewDecision = "approve" | "continue" | "save-only" | "cancel" | "close";

export interface PlanReviewResult {
	decision: PlanReviewDecision;
	/** True only when a UI surface containing the exact Plan body was presented. */
	reviewed: boolean;
}

interface PlanReviewAction {
	label: string;
	value: PlanReviewDecision;
}

function actionsFor(mode: PlanReviewMode): PlanReviewAction[] {
	if (mode === "handoff") {
		return [
			{ label: PLAN_REVIEW_APPROVE_LABEL, value: "approve" },
			{ label: PLAN_REVIEW_CONTINUE_LABEL, value: "continue" },
			{ label: PLAN_REVIEW_SAVE_ONLY_LABEL, value: "save-only" },
		];
	}
	if (mode === "approve") {
		return [
			{ label: "Approve this exact Plan revision", value: "approve" },
			{ label: "Cancel — keep reviewing", value: "cancel" },
		];
	}
	return [{ label: "Close Plan review", value: "close" }];
}

function safeDecision(mode: PlanReviewMode): PlanReviewDecision {
	if (mode === "handoff") return "save-only";
	if (mode === "approve") return "cancel";
	return "close";
}

function markdownTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
	};
}

function defaultActionIndex(mode: PlanReviewMode, actions: PlanReviewAction[]): number {
	const safe = safeDecision(mode);
	const index = actions.findIndex((action) => action.value === safe);
	return index >= 0 ? index : 0;
}

export function planReviewText(plan: PlanRecord): string {
	return [
		`Plan ${plan.id} — revision ${plan.revision}`,
		`Topic: ${plan.topic}`,
		`Path: ${plan.activePath ?? plan.archivedPath ?? "(not persisted)"}`,
		`SHA-256: ${plan.contentHash}`,
		"",
		plan.plan?.trim() || "_No saved Plan body._",
	].join("\n");
}

async function showFallbackReview(
	ctx: ExtensionContext,
	plan: PlanRecord,
	mode: PlanReviewMode,
): Promise<PlanReviewResult> {
	if (!ctx.hasUI) return { decision: safeDecision(mode), reviewed: false };
	const review = planReviewText(plan);
	try {
		if (mode === "handoff") {
			const actions = actionsFor(mode);
			// Basic select UIs have no default-index API, so put the fail-closed
			// action first. The richer TUI keeps the product-facing action order
			// while explicitly selecting Save only.
			const safeFirst = [
				...actions.filter((action) => action.value === "save-only"),
				...actions.filter((action) => action.value === "continue"),
				...actions.filter((action) => action.value === "approve"),
			];
			const selected = await ctx.ui.select(review, safeFirst.map((action) => action.label));
			const action = actions.find((candidate) => candidate.label === selected);
			return { decision: action?.value ?? safeDecision(mode), reviewed: true };
		}
		if (mode === "approve") {
			const confirmed = await ctx.ui.confirm("Review and approve Plan", review);
			return { decision: confirmed ? "approve" : "cancel", reviewed: true };
		}
		ctx.ui.notify(review, "info");
		return { decision: "close", reviewed: true };
	} catch {
		return { decision: safeDecision(mode), reviewed: false };
	}
}

/**
 * Render the exact persisted Plan body before any TUI approval decision.
 * The Markdown is ephemeral UI state: it is never copied into session entries
 * or cross-extension control messages.
 */
export async function showPlanReviewDialog(
	ctx: ExtensionContext,
	plan: PlanRecord,
	mode: PlanReviewMode,
): Promise<PlanReviewResult> {
	const runtimeMode = (ctx as ExtensionContext & { mode?: string }).mode;
	if (!ctx.hasUI || (runtimeMode !== undefined && runtimeMode !== "tui")) return showFallbackReview(ctx, plan, mode);

	const actions = actionsFor(mode);
	try {
		const decision = await ctx.ui.custom<PlanReviewDecision>(
			(tui: TUI, theme: Theme, _keybindings: unknown, done: (result: PlanReviewDecision) => void): Component => {
				const wasHardwareCursorShown = tui.getShowHardwareCursor();
				tui.setShowHardwareCursor(false);
				const markdown = new Markdown(plan.plan?.trim() || "_No saved Plan body._", 0, 0, markdownTheme(theme));
				let selectedIndex = defaultActionIndex(mode, actions);
				let scrollOffset = 0;
				let renderedBodyLines: string[] = [];
				let renderedBodyWidth = 0;
				let visibleBodyHeight = 4;
				let closed = false;

				const accent = (text: string) => theme.fg("accent", text);
				const dim = (text: string) => theme.fg("dim", text);
				const muted = (text: string) => theme.fg("muted", text);

				function finish(value: PlanReviewDecision): void {
					if (closed) return;
					closed = true;
					tui.setShowHardwareCursor(wasHardwareCursorShown);
					done(value);
				}

				function bodyLines(width: number): string[] {
					if (renderedBodyWidth !== width) {
						renderedBodyWidth = width;
						renderedBodyLines = markdown.render(width);
					}
					return renderedBodyLines;
				}

				function requestRender(): void {
					tui.requestRender();
				}

				const component: Component & { dispose?(): void } = {
					dispose(): void {
						if (!closed) tui.setShowHardwareCursor(wasHardwareCursorShown);
					},

					invalidate(): void {
						markdown.invalidate();
						renderedBodyWidth = 0;
						renderedBodyLines = [];
					},

					render(width: number): string[] {
						const boxWidth = Math.max(4, Math.min(width, 110));
						const innerWidth = Math.max(2, boxWidth - 2);
						const bodyWidth = Math.max(1, innerWidth - 4);
						const allBodyLines = bodyLines(bodyWidth);
						const chromeLines = 10 + actions.length;
						visibleBodyHeight = Math.max(1, Math.floor(tui.terminal.rows * 0.9) - chromeLines);
						const maxOffset = Math.max(0, allBodyLines.length - visibleBodyHeight);
						if (scrollOffset > maxOffset) scrollOffset = maxOffset;
						const start = scrollOffset;
						const end = Math.min(start + visibleBodyHeight, allBodyLines.length);

						function bordered(content: string): string {
							const clipped = truncateToWidth(content, innerWidth, "…");
							const fill = Math.max(0, innerWidth - visibleWidth(clipped));
							return accent("│") + clipped + " ".repeat(fill) + accent("│");
						}

						const horizontal = "─".repeat(innerWidth);
						const title = mode === "handoff" ? "Review saved Plan" : mode === "approve" ? "Review before approval" : "Plan review";
						const path = plan.activePath ?? plan.archivedPath ?? "(not persisted)";
						const bodyRange = allBodyLines.length === 0 ? "empty" : `${start + 1}–${end} of ${allBodyLines.length} lines`;
						const lines: string[] = [
							accent(`┌${horizontal}┐`),
							bordered(`  ${theme.bold(title)}  ${dim(`revision ${plan.revision}`)}`),
							bordered(`  ${muted("Topic: ")}${plan.topic}`),
							bordered(`  ${muted("Path: ")}${path}  ${dim(`sha256 ${plan.contentHash.slice(0, 12)}…`)}`),
							accent(`├${horizontal}┤`),
							bordered(`  ${dim(`Plan body · ${bodyRange}`)}`),
						];

						for (let index = start; index < end; index++) {
							lines.push(bordered(`  ${allBodyLines[index] ?? ""}`));
						}
						if (allBodyLines.length === 0) lines.push(bordered(`  ${dim("No saved Plan body.")}`));

						lines.push(accent(`├${horizontal}┤`));
						for (let index = 0; index < actions.length; index++) {
							const action = actions[index];
							const selected = index === selectedIndex;
							lines.push(bordered(`  ${selected ? accent("▸") : " "} ${selected ? theme.bold(action.label) : action.label}`));
						}
						lines.push(accent(`├${horizontal}┤`));
						const escapeLabel = mode === "handoff" ? "save only" : mode === "approve" ? "cancel" : "close";
						lines.push(bordered(`  ${dim(`↑↓/jk scroll · PgUp/PgDn · ←→ choose · Enter select · Esc ${escapeLabel}`)}`));
						lines.push(accent(`└${horizontal}┘`));
						return lines;
					},

					handleInput(data: string): void {
						const maxOffset = Math.max(0, renderedBodyLines.length - visibleBodyHeight);
						if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
							scrollOffset = Math.max(0, scrollOffset - 1);
							requestRender();
							return;
						}
						if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
							scrollOffset = Math.min(maxOffset, scrollOffset + 1);
							requestRender();
							return;
						}
						if (matchesKey(data, Key.pageUp)) {
							scrollOffset = Math.max(0, scrollOffset - visibleBodyHeight);
							requestRender();
							return;
						}
						if (matchesKey(data, Key.pageDown)) {
							scrollOffset = Math.min(maxOffset, scrollOffset + visibleBodyHeight);
							requestRender();
							return;
						}
						if (matchesKey(data, Key.home)) {
							scrollOffset = 0;
							requestRender();
							return;
						}
						if (matchesKey(data, Key.end)) {
							scrollOffset = maxOffset;
							requestRender();
							return;
						}
						if (matchesKey(data, Key.left) || matchesKey(data, "h") || matchesKey(data, Key.shift("tab"))) {
							selectedIndex = (selectedIndex - 1 + actions.length) % actions.length;
							requestRender();
							return;
						}
						if (matchesKey(data, Key.right) || matchesKey(data, "l") || matchesKey(data, Key.tab)) {
							selectedIndex = (selectedIndex + 1) % actions.length;
							requestRender();
							return;
						}
						if (matchesKey(data, Key.enter)) {
							finish(actions[selectedIndex]?.value ?? safeDecision(mode));
							return;
						}
						if (matchesKey(data, Key.escape)) finish(safeDecision(mode));
					},
				};

				return component;
			},
			{
				overlay: true,
				overlayOptions: {
					anchor: "center",
					width: "88%",
					minWidth: 60,
					maxHeight: "90%",
					margin: 1,
				},
			},
		);
		if (actions.some((action) => action.value === decision)) return { decision, reviewed: true };
	} catch {
		// Fall through to ordinary UI methods. This keeps RPC and older Pi clients
		// safe while still including the exact body in the prompt payload.
	}
	return showFallbackReview(ctx, plan, mode);
}
