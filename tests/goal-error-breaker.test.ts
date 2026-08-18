import assert from "node:assert/strict";
import test from "node:test";

import {
	DEFAULT_ERROR_BREAKER_CONFIG,
	errorBackoffDelayMs,
	ProviderErrorBreaker,
	resolveErrorBreakerConfig,
	turnEndedWithProviderError,
} from "../extensions/goal-error-breaker.ts";

const errorTurn = [
	{ role: "user", content: "continue" },
	{ role: "assistant", stopReason: "error", errorMessage: "503 capacity" },
];
const healthyTurn = [
	{ role: "assistant", stopReason: "toolUse" },
	{ role: "toolResult", isError: true },
	{ role: "assistant", stopReason: "stop" },
];

test("turnEndedWithProviderError keys off the final assistant message only", () => {
	assert.equal(turnEndedWithProviderError(errorTurn), true);
	// Tool failures inside a turn that ends normally do not count.
	assert.equal(turnEndedWithProviderError(healthyTurn), false);
	// An earlier error followed by a healthy assistant message is a recovery.
	assert.equal(
		turnEndedWithProviderError([
			{ role: "assistant", stopReason: "error" },
			{ role: "assistant", stopReason: "stop" },
		]),
		false,
	);
	assert.equal(turnEndedWithProviderError([]), false);
	assert.equal(turnEndedWithProviderError([{ role: "user", content: "hi" }]), false);
	assert.equal(turnEndedWithProviderError([null, undefined, 42]), false);
});

test("errorBackoffDelayMs escalates along the schedule and repeats the tail", () => {
	const schedule = DEFAULT_ERROR_BREAKER_CONFIG.backoffScheduleMs;
	assert.equal(errorBackoffDelayMs(0), 0);
	assert.equal(errorBackoffDelayMs(1), schedule[0]);
	assert.equal(errorBackoffDelayMs(schedule.length), schedule[schedule.length - 1]);
	assert.equal(errorBackoffDelayMs(schedule.length + 5), schedule[schedule.length - 1]);
});

test("breaker counts consecutive error turns and pauses at the limit", () => {
	const breaker = new ProviderErrorBreaker({ maxConsecutiveErrors: 3, backoffScheduleMs: [10, 20] });
	assert.deepEqual(breaker.observeTurn(errorTurn), { action: "backoff", consecutiveErrors: 1, delayMs: 10 });
	assert.deepEqual(breaker.observeTurn(errorTurn), { action: "backoff", consecutiveErrors: 2, delayMs: 20 });
	const paused = breaker.observeTurn(errorTurn);
	assert.equal(paused.action, "pause");
	assert.equal(paused.consecutiveErrors, 3);
	// Pause resets the streak so a manual resume starts a fresh ladder.
	assert.equal(breaker.consecutiveErrors, 0);
	assert.deepEqual(breaker.observeTurn(errorTurn), { action: "backoff", consecutiveErrors: 1, delayMs: 10 });
});

test("a healthy turn resets the streak", () => {
	const breaker = new ProviderErrorBreaker({ maxConsecutiveErrors: 3, backoffScheduleMs: [10, 20] });
	breaker.observeTurn(errorTurn);
	breaker.observeTurn(errorTurn);
	assert.deepEqual(breaker.observeTurn(healthyTurn), { action: "continue", consecutiveErrors: 0, delayMs: 0 });
	assert.deepEqual(breaker.observeTurn(errorTurn), { action: "backoff", consecutiveErrors: 1, delayMs: 10 });
});

test("reset clears the streak explicitly (fresh goal / manual resume)", () => {
	const breaker = new ProviderErrorBreaker({ maxConsecutiveErrors: 2, backoffScheduleMs: [10] });
	breaker.observeTurn(errorTurn);
	breaker.reset();
	assert.equal(breaker.consecutiveErrors, 0);
	assert.deepEqual(breaker.observeTurn(errorTurn), { action: "backoff", consecutiveErrors: 1, delayMs: 10 });
});

test("resolveErrorBreakerConfig honors env overrides and rejects junk", () => {
	const defaults = resolveErrorBreakerConfig({});
	assert.deepEqual(defaults, DEFAULT_ERROR_BREAKER_CONFIG);
	const overridden = resolveErrorBreakerConfig({ PI_GOAL_ERROR_BREAKER_MAX: "4", PI_GOAL_ERROR_BREAKER_CAP_MS: "30000" });
	assert.equal(overridden.maxConsecutiveErrors, 4);
	assert.deepEqual(overridden.backoffScheduleMs, [5_000, 15_000, 30_000, 30_000, 30_000, 30_000, 30_000]);
	const junk = resolveErrorBreakerConfig({ PI_GOAL_ERROR_BREAKER_MAX: "-3", PI_GOAL_ERROR_BREAKER_CAP_MS: "soon" });
	assert.deepEqual(junk, DEFAULT_ERROR_BREAKER_CONFIG);
});
