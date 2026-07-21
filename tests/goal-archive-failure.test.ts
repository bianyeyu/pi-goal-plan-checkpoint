import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import goalExtension from "../extensions/goal.ts";
import { readGoalLedger } from "../extensions/goal-ledger.ts";
import { createGoal } from "../extensions/goal-record.ts";
import { archiveGoalFile, archivedGoalsDirectoryForContext, writeActiveGoalFile } from "../extensions/storage/goal-files.ts";

const require = createRequire(import.meta.url);
const mutableFs = require("node:fs") as typeof import("node:fs");

test("goal archival surfaces deletion failure and startup retries the completed active record", async () => {
	const cwd = mkdtempSync(path.join(tmpdir(), "pi-goal-archive-failure-"));
	const ctx = { cwd, sessionManager: { getSessionId: () => "archive-recovery" } };
	const active = writeActiveGoalFile(ctx, createGoal({ objective: "Archive safely", autoContinue: true, sisyphus: false }));
	const goal = writeActiveGoalFile(ctx, { ...active, status: "complete", stopReason: "agent" });
	const activeAbsolute = path.join(cwd, goal.activePath!);
	const originalUnlink = mutableFs.unlinkSync;
	try {
		mutableFs.unlinkSync = ((target: Parameters<typeof mutableFs.unlinkSync>[0]) => {
			if (path.resolve(String(target)) === path.resolve(activeAbsolute)) {
				const error = new Error("simulated unlink failure") as NodeJS.ErrnoException;
				error.code = "EACCES";
				throw error;
			}
			return originalUnlink(target);
		}) as typeof mutableFs.unlinkSync;
		syncBuiltinESMExports();

		assert.throws(() => archiveGoalFile(ctx, goal), /simulated unlink failure/);
		assert.equal(existsSync(activeAbsolute), true, "failed archival must leave the active record available for recovery");
		assert.equal(readdirSync(path.join(cwd, archivedGoalsDirectoryForContext(ctx))).filter((name) => name.startsWith("goal_")).length, 1);
	} finally {
		mutableFs.unlinkSync = originalUnlink;
		syncBuiltinESMExports();
	}

	try {
		const handlers = new Map<string, Function[]>();
		const entries: unknown[] = [];
		let activeTools: string[] = [];
		const pi = {
			registerTool() {}, registerCommand() {}, registerMessageRenderer() {},
			on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
			appendEntry(customType: string, data: unknown) { entries.push({ type: "custom", customType, data }); },
			getActiveTools() { return activeTools; }, setActiveTools(value: string[]) { activeTools = value; },
			sendMessage() {}, sendUserMessage() {},
		};
		const extensionCtx = {
			cwd, hasUI: false, mode: "rpc",
			ui: { notify() {}, setStatus() {}, setWidget() {}, onTerminalInput() { return () => {}; }, theme: { fg: (_name: string, text: string) => text } },
			sessionManager: { getBranch: () => entries, getEntries: () => entries, getCwd: () => cwd, getSessionId: () => "archive-recovery" },
			getSystemPrompt: () => "BASE", isIdle: () => true, hasPendingMessages: () => false, abort() {},
		};
		goalExtension(pi as any);
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, extensionCtx as any);

		assert.equal(existsSync(activeAbsolute), false, "startup recovery must finish deleting the completed active record");
		assert.equal(readdirSync(path.join(cwd, archivedGoalsDirectoryForContext(ctx))).filter((name) => name.startsWith("goal_")).length, 1,
			"retry should overwrite the deterministic archive path instead of creating duplicates");
		assert.ok(readGoalLedger(ctx).events.some((event) => event.type === "goal_completed" && event.goalId === goal.id),
			"recovery should append the completion ledger event");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
