/** Vibe runtime strategies: baseline director, bounded swarm messaging, dependency-gated flow. */
export const VIBE_STRATEGIES = ["director", "swarm", "flow"] as const;

export type VibeStrategy = (typeof VIBE_STRATEGIES)[number];

export const DEFAULT_VIBE_STRATEGY: VibeStrategy = "director";

/** Successful directed public-message wakes allowed per Vibe scope. */
export const VIBE_SWARM_WAKE_BUDGET = 8;

export type VibeStrategySource = "default" | "command" | "restored";

export interface VibeStrategyState {
	/** Persisted selection for the scope. */
	requested: VibeStrategy;
	effective: VibeStrategy;
	source: VibeStrategySource;
	reason?: string;
	updatedAt: number;
	/** Per-scope read-only lock; enforced on workers and strategy mutations. */
	readonly: boolean;
}

export interface VibeStrategyUsageObservables {
	modelCalls: number | null;
	inputTokens: number | null;
	outputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	costUsd: number | null;
}

export interface VibeStrategyObservables {
	workersSpawned: number;
	workerTurns: number;
	workerToolCalls: number;
	directorToolCalls: number;
	workerFailures: number;
	limitHits: number;
	wakeups: number;
	directorWakeups: number;
	workerWakeups: number;
	wakeBudgetUsed?: number;
	wakeBudgetLimit?: number;
	publicMessages: number;
	flow: { pending: number; running: number; done: number; failed: number; blocked: number };
	usage: VibeStrategyUsageObservables;
}

export function isVibeStrategy(value: unknown): value is VibeStrategy {
	return typeof value === "string" && (VIBE_STRATEGIES as readonly string[]).includes(value);
}
