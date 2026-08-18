/**
 * Provider-error circuit breaker for the Goal continuation loop.
 *
 * Without this, a Goal with autoContinue retries a failed provider request
 * ~50ms after every errored turn, indefinitely: a sustained provider outage
 * (capacity, quota window, network) turns an unattended overnight run into a
 * hot loop that hammers the API for hours.
 *
 * Policy:
 * - A turn whose final assistant message has `stopReason: "error"` counts as
 *   one consecutive provider-error turn. Any other completed turn resets the
 *   streak (tool failures inside a healthy turn do not count).
 * - While the streak is below the limit, continuation still happens but with
 *   an escalating delay taken from the backoff schedule (last entry repeats).
 * - At the limit the Goal should be paused durably; the caller pauses with a
 *   human-readable reason and the streak resets so a manual resume starts a
 *   fresh ladder.
 *
 * Env overrides (positive integers; invalid values fall back to defaults):
 *   PI_GOAL_ERROR_BREAKER_MAX      — consecutive error turns before pausing
 *   PI_GOAL_ERROR_BREAKER_CAP_MS   — ceiling applied to every backoff delay
 */

export interface ErrorBreakerConfig {
	/** Consecutive provider-error turns tolerated before pausing the Goal. */
	maxConsecutiveErrors: number;
	/** Escalating continuation delays; the final entry repeats until pause. */
	backoffScheduleMs: readonly number[];
}

export const DEFAULT_ERROR_BREAKER_CONFIG: ErrorBreakerConfig = {
	maxConsecutiveErrors: 10,
	backoffScheduleMs: [5_000, 15_000, 60_000, 180_000, 300_000, 600_000, 900_000],
};

export type ErrorBreakerAction = "continue" | "backoff" | "pause";

export interface ErrorBreakerDecision {
	action: ErrorBreakerAction;
	/** Streak size after observing this turn (0 for "continue"). */
	consecutiveErrors: number;
	/** Minimum continuation delay in ms (0 unless action is "backoff"). */
	delayMs: number;
}

export function resolveErrorBreakerConfig(env: NodeJS.ProcessEnv = process.env): ErrorBreakerConfig {
	const max = positiveInteger(env.PI_GOAL_ERROR_BREAKER_MAX) ?? DEFAULT_ERROR_BREAKER_CONFIG.maxConsecutiveErrors;
	const cap = positiveInteger(env.PI_GOAL_ERROR_BREAKER_CAP_MS);
	const schedule = cap === undefined
		? DEFAULT_ERROR_BREAKER_CONFIG.backoffScheduleMs
		: DEFAULT_ERROR_BREAKER_CONFIG.backoffScheduleMs.map((delay) => Math.min(delay, cap));
	return { maxConsecutiveErrors: max, backoffScheduleMs: schedule };
}

export function errorBackoffDelayMs(consecutiveErrors: number, config: ErrorBreakerConfig = DEFAULT_ERROR_BREAKER_CONFIG): number {
	const schedule = config.backoffScheduleMs;
	if (consecutiveErrors <= 0 || schedule.length === 0) return 0;
	return schedule[Math.min(consecutiveErrors, schedule.length) - 1];
}

/** True when the turn's final assistant message ended with a provider error. */
export function turnEndedWithProviderError(messages: readonly unknown[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const raw = messages[index] as { role?: unknown; stopReason?: unknown } | null | undefined;
		if (!raw || typeof raw !== "object" || raw.role !== "assistant") continue;
		return raw.stopReason === "error";
	}
	return false;
}

export class ProviderErrorBreaker {
	#consecutiveErrors = 0;
	readonly #config: ErrorBreakerConfig;

	constructor(config: ErrorBreakerConfig = resolveErrorBreakerConfig()) {
		this.#config = config;
	}

	get consecutiveErrors(): number {
		return this.#consecutiveErrors;
	}

	/** Clear the streak (fresh goal, manual resume, healthy turn). */
	reset(): void {
		this.#consecutiveErrors = 0;
	}

	/** Observe one completed agent turn and decide how to continue. */
	observeTurn(messages: readonly unknown[]): ErrorBreakerDecision {
		if (!turnEndedWithProviderError(messages)) {
			this.#consecutiveErrors = 0;
			return { action: "continue", consecutiveErrors: 0, delayMs: 0 };
		}
		this.#consecutiveErrors++;
		if (this.#consecutiveErrors >= this.#config.maxConsecutiveErrors) {
			const streak = this.#consecutiveErrors;
			// Reset so a manual resume starts a fresh ladder instead of
			// re-pausing on the first error after resume.
			this.#consecutiveErrors = 0;
			return { action: "pause", consecutiveErrors: streak, delayMs: 0 };
		}
		return {
			action: "backoff",
			consecutiveErrors: this.#consecutiveErrors,
			delayMs: errorBackoffDelayMs(this.#consecutiveErrors, this.#config),
		};
	}
}

function positiveInteger(value: string | undefined): number | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	const parsed = Number(value.trim());
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
