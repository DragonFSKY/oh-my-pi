/**
 * `/vibe-stats` and `/vibe-status`: read-only dashboards over the live Vibe scope.
 *
 * Both collect from the Vibe runtime's per-scope strategy state/observables and the
 * caller's session usage. Missing numbers are `null` and render as `unavailable`;
 * we never substitute a zero for a metric the runtime did not report.
 */
import { formatDuration, errorMessage } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { AgentSession } from "../session/agent-session";
import type { VibeScreenSnapshot } from "../tools/details/vibe";
import { replaceTabs, singleLine, truncateToWidth } from "../utils/text-width";
import type { DirectorReportStats } from "./director-reports";
import { VibeSessionRegistry, type VibeParentSession } from "./runtime";
import type { VibeFlowTask, VibePublicMessage } from "./state";
import type { VibeStrategyObservables, VibeStrategyState, VibeStrategyUsageObservables } from "./strategy";

/** Callback surface shared by the TUI slash-command wrappers. */
export interface VibeCommandContext {
	session: AgentSession;
	args?: string;
	output: (text: string) => void | Promise<void>;
	warn?: (text: string) => void | Promise<void>;
	error?: (text: string) => void | Promise<void>;
	signal?: AbortSignal;
}

export interface VibeDirectorUsage {
	modelCalls: number;
	toolCalls: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
}

export interface VibeUsageSnapshot {
	modelCalls: number | null;
	toolCalls: number;
	inputTokens: number | null;
	outputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	totalTokens: number | null;
	costUsd: number | null;
	unavailable: string[];
}

export interface VibeComparisonSummaryResult {
	strategy: string;
	status: string;
	durationMs: number;
	costUsd: number | null;
	totalTokens: number | null;
	modelCalls: number | null;
	wakeups: number | null;
}

export interface VibeComparisonSummary {
	prompt: string;
	startedAt: number;
	finishedAt: number;
	cancelled: boolean;
	results: VibeComparisonSummaryResult[];
}

export interface VibeStatusSnapshot {
	strategy: VibeStrategyState;
	observables: VibeStrategyObservables;
	workers: VibeScreenSnapshot[];
	/** `null` when the swarm message list could not be read. */
	messages: VibePublicMessage[] | null;
	/** `null` when the flow task list could not be read. */
	flow: VibeFlowTask[] | null;
	latestComparison: VibeComparisonSummary | null;
}

export interface VibeStatsSnapshot extends VibeStatusSnapshot {
	directorUsage: VibeDirectorUsage;
	/** Current bounded report archive and consecutive-duplicate count for this scope. */
	directorReports: DirectorReportStats;
	workerUsage: VibeStrategyUsageObservables;
	usage: VibeUsageSnapshot;
}

const STATUS_LIST_LIMIT = 20;
const LINE_WIDTH = 160;

let lastComparison: VibeComparisonSummary | null = null;

/** Record the latest comparison summary for `/vibe-stats` (process-local, never persisted). */
export function recordVibeComparisonSummary(summary: VibeComparisonSummary): void {
	lastComparison = summary;
}

/** Clear the in-memory comparison summary. Test-only. */
export function resetVibeComparisonSummaryForTests(): void {
	lastComparison = null;
}

export function getLastVibeComparisonSummary(): VibeComparisonSummary | null {
	return lastComparison;
}

/** Adapter from the live AgentSession to the parent shape the Vibe runtime consumes. */
export function vibeParentSession(session: AgentSession): VibeParentSession {
	return {
		getAgentId: () => session.getAgentId() ?? null,
		getSessionId: () => session.sessionManager.getSessionId(),
		getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
		sessionManager: session.sessionManager,
		asyncJobManager: session.asyncJobManager,
		settings: session.settings,
		getActiveModelString: () => (session.model ? formatModelStringWithRouting(session.model) : undefined),
	};
}

function cleanLine(text: string, width = LINE_WIDTH): string {
	const cleaned = replaceTabs(singleLine(text)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
	return truncateToWidth(cleaned.replace(/\s+/g, " ").trim(), width);
}

function formatInteger(value: number | null | undefined): string {
	if (value === null || value === undefined) return "unavailable";
	return Math.trunc(value).toLocaleString("en-US");
}

function formatCost(value: number | null): string {
	if (value === null) return "unavailable";
	if (value === 0) return "$0.0000";
	if (Math.abs(value) < 0.0001) return `$${value.toFixed(6)}`;
	return `$${value.toFixed(4)}`;
}

function formatTokens(value: number | null): string {
	return value === null ? "unavailable" : `${formatInteger(value)} tok`;
}

function formatModelCallMaybe(value: number | null): string {
	return value === null ? "unavailable" : formatInteger(value);
}

function yesNo(value: boolean): string {
	return value ? "yes" : "no";
}

function workerUsageField(
	value: number | null,
	workersSpawned: number,
	format: (numberValue: number) => string,
): string {
	if (workersSpawned === 0) return "none";
	return value === null ? "unavailable" : format(value);
}

function safeList<T>(fn: () => T[], fallback: T[] = []): T[] {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

function safeNullable<T>(fn: () => T): T | null {
	try {
		return fn();
	} catch {
		return null;
	}
}

/** Real usage totals of the caller's director session (its own transcript, including task results it recorded). */
export function readDirectorUsage(session: AgentSession): VibeDirectorUsage {
	const stats = session.getSessionStats();
	return {
		modelCalls: stats.assistantMessages,
		toolCalls: stats.toolCalls,
		inputTokens: stats.tokens.input,
		outputTokens: stats.tokens.output,
		cacheReadTokens: stats.tokens.cacheRead,
		cacheWriteTokens: stats.tokens.cacheWrite,
		totalTokens: stats.tokens.total,
		costUsd: stats.cost,
	};
}

/**
 * Combine the director's own measured usage with runtime worker-turn observables.
 * Worker fields are only counted when a worker was spawned; a spawned worker that
 * never reported usage makes the combined field unavailable rather than partial.
 */
export function combineVibeUsage(
	director: VibeDirectorUsage,
	worker: VibeStrategyUsageObservables,
	workersSpawned: number,
	workerToolCalls: number,
): VibeUsageSnapshot {
	const hasWorkers = workersSpawned > 0;
	const addWorker = (own: number, observed: number | null): number | null => {
		if (!hasWorkers) return own;
		return observed === null ? null : own + observed;
	};
	const modelCalls = addWorker(director.modelCalls, worker.modelCalls);
	const inputTokens = addWorker(director.inputTokens, worker.inputTokens);
	const outputTokens = addWorker(director.outputTokens, worker.outputTokens);
	const cacheReadTokens = addWorker(director.cacheReadTokens, worker.cacheReadTokens);
	const cacheWriteTokens = addWorker(director.cacheWriteTokens, worker.cacheWriteTokens);
	const costUsd = addWorker(director.costUsd, worker.costUsd);
	const workerTotal =
		worker.inputTokens === null ||
		worker.outputTokens === null ||
		worker.cacheReadTokens === null ||
		worker.cacheWriteTokens === null
			? null
			: worker.inputTokens + worker.outputTokens + worker.cacheReadTokens + worker.cacheWriteTokens;
	const totalTokens = !hasWorkers
		? director.totalTokens
		: workerTotal === null
			? null
			: director.totalTokens + workerTotal;
	const toolCalls = director.toolCalls + workerToolCalls;
	const fields: Array<[string, number | null]> = [
		["modelCalls", modelCalls],
		["inputTokens", inputTokens],
		["outputTokens", outputTokens],
		["cacheReadTokens", cacheReadTokens],
		["cacheWriteTokens", cacheWriteTokens],
		["totalTokens", totalTokens],
		["costUsd", costUsd],
	];
	return {
		modelCalls,
		toolCalls,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		costUsd,
		unavailable: fields.filter(([, value]) => value === null).map(([name]) => name),
	};
}

/** Collect everything `/vibe-status` shows without mutating strategy state. */
export function collectVibeStatus(session: AgentSession): VibeStatusSnapshot {
	const parent = vibeParentSession(session);
	const registry = VibeSessionRegistry.global();
	const strategy = registry.getStrategyState(parent);
	const observables = registry.getStrategyObservables(parent);
	const workers = safeList(() => registry.screens(parent));
	const messages =
		strategy.effective === "swarm"
			? safeNullable(() => registry.listPublicMessages(parent, undefined, { limit: STATUS_LIST_LIMIT }))
			: [];
	const flow = strategy.effective === "flow" ? safeNullable(() => registry.listFlowTasks(parent)) : [];
	return {
		strategy,
		observables,
		workers,
		messages,
		flow,
		latestComparison: lastComparison,
	};
}

/** Collect everything `/vibe-stats` shows. */
export function collectVibeStats(session: AgentSession): VibeStatsSnapshot {
	const status = collectVibeStatus(session);
	const directorUsage = readDirectorUsage(session);
	const directorReports = VibeSessionRegistry.global().getDirectorReportStats(vibeParentSession(session));
	return {
		...status,
		directorUsage,
		directorReports,
		workerUsage: status.observables.usage,
		usage: combineVibeUsage(
			directorUsage,
			status.observables.usage,
			status.observables.workersSpawned,
			status.observables.workerToolCalls,
		),
	};
}

function renderStrategyLine(state: VibeStrategyState): string {
	return `Strategy: requested=${state.requested} effective=${state.effective} source=${state.source} readonly=${yesNo(state.readonly)}${state.reason ? ` reason=${cleanLine(state.reason, 120)}` : ""}`;
}

function renderLatestComparison(summary: VibeComparisonSummary | null): string[] {
	if (!summary) return ["Last compare: none"];
	const lines = [
		`Last compare: ${summary.results.length} strateg${summary.results.length === 1 ? "y" : "ies"} at ${new Date(summary.startedAt).toLocaleTimeString()}${summary.cancelled ? " (cancelled)" : ""}`,
	];
	for (const result of summary.results) {
		lines.push(
			`  ${result.strategy}: ${result.status} ${formatDuration(result.durationMs)} cost=${formatCost(result.costUsd)} tokens=${formatTokens(result.totalTokens)} calls=${formatModelCallMaybe(result.modelCalls)} wakeups=${formatModelCallMaybe(result.wakeups)}`,
		);
	}
	return lines;
}

function renderWorkerWall(workers: VibeScreenSnapshot[]): string[] {
	if (workers.length === 0) return ["Workers: none"];
	const running = workers.filter(worker => worker.state === "running" || worker.state === "starting").length;
	const idle = workers.filter(worker => worker.state === "idle").length;
	const dead = workers.filter(worker => worker.state === "dead").length;
	const lines = [`Workers: ${workers.length} total (running ${running}, idle ${idle}, dead ${dead})`];
	for (const worker of workers) {
		const tool = worker.currentTool ? ` tool=${cleanLine(worker.currentTool, 30)}` : "";
		const activity = worker.lastActivity ?? worker.lastIntent ?? worker.turnMessage;
		const detail = activity ? ` activity="${cleanLine(activity, 90)}"` : "";
		lines.push(
			`  - ${cleanLine(worker.id, 48)} [${worker.state}${worker.killed ? ", killed" : ""}] model=${cleanLine(worker.model ?? "unavailable", 48)} turns=${worker.turns} queued=${worker.queued}${tool}${detail}`,
		);
	}
	return lines;
}

function renderMessages(messages: VibePublicMessage[] | null, count: number): string[] {
	if (messages === null) return [`Public messages: ${count} (list unavailable)`];
	if (messages.length === 0) return [`Public messages: ${count}`];
	const lines = [`Public messages: ${count}`];
	for (const message of messages) {
		lines.push(
			`  - ${cleanLine(message.id, 24)} ${cleanLine(message.from, 30)} -> ${cleanLine(message.to, 30)}: "${cleanLine(message.text, 110)}"`,
		);
	}
	return lines;
}

function renderFlow(tasks: VibeFlowTask[] | null, flow: VibeStrategyObservables["flow"]): string[] {
	const summary = `Flow: pending=${flow.pending} running=${flow.running} done=${flow.done} failed=${flow.failed} blocked=${flow.blocked}`;
	if (tasks === null) return [`${summary} (list unavailable)`];
	if (tasks.length === 0) return [summary];
	const lines = [summary];
	for (const task of tasks) {
		const depends = task.dependsOn.length > 0 ? ` dependsOn=${cleanLine(task.dependsOn.join(","), 60)}` : "";
		const session = task.sessionId ? ` session=${cleanLine(task.sessionId, 40)}` : "";
		const failure = task.failure ? ` failure="${cleanLine(task.failure, 80)}"` : "";
		lines.push(`  - ${cleanLine(task.id, 32)} [${task.state}]${depends}${session}${failure}`);
	}
	return lines;
}

function renderUsageLine(label: string, usage: VibeUsageSnapshot): string {
	return `${label}: calls=${formatModelCallMaybe(usage.modelCalls)} toolCalls=${formatInteger(usage.toolCalls)} tokens in=${formatInteger(usage.inputTokens)} out=${formatInteger(usage.outputTokens)} cacheRead=${formatInteger(usage.cacheReadTokens)} cacheWrite=${formatInteger(usage.cacheWriteTokens)} total=${formatTokens(usage.totalTokens)} cost=${formatCost(usage.costUsd)}${usage.unavailable.length > 0 ? ` unavailable=${usage.unavailable.join(",")}` : ""}`;
}

export function formatVibeStatus(session: AgentSession): string {
	const snapshot = collectVibeStatus(session);
	const { strategy, observables } = snapshot;
	const lines = [
		"Vibe status",
		`Session: ${cleanLine(session.sessionManager.getSessionId(), 80)}`,
		renderStrategyLine(strategy),
		...renderWorkerWall(snapshot.workers),
		...renderMessages(snapshot.messages, observables.publicMessages),
		...renderFlow(snapshot.flow, observables.flow),
		`Counters: workerFailures=${observables.workerFailures} limitHits=${observables.limitHits}`,
		...renderLatestComparison(snapshot.latestComparison),
	];
	return lines.join("\n");
}

export function formatVibeStats(session: AgentSession): string {
	const snapshot = collectVibeStats(session);
	const { strategy, observables, directorUsage, directorReports, workerUsage } = snapshot;
	const wakeBudget =
		observables.wakeBudgetLimit === undefined
			? "unavailable"
			: `${observables.wakeBudgetUsed ?? 0}/${observables.wakeBudgetLimit}`;
	const lines = [
		"Vibe stats",
		`Session: ${cleanLine(session.sessionManager.getSessionId(), 80)}`,
		renderStrategyLine(strategy),
		`Workers: spawned=${observables.workersSpawned} active=${snapshot.workers.filter(worker => worker.state === "running" || worker.state === "starting").length} turns=${observables.workerTurns} workerToolCalls=${observables.workerToolCalls} directorToolCalls=${observables.directorToolCalls} workerFailures=${observables.workerFailures} limitHits=${observables.limitHits}`,
		`Wakeups: ${observables.wakeups} (director=${observables.directorWakeups}, worker=${observables.workerWakeups}) budget=${wakeBudget}`,
		`Messages: ${observables.publicMessages}`,
		`Flow: pending=${observables.flow.pending} running=${observables.flow.running} done=${observables.flow.done} failed=${observables.flow.failed} blocked=${observables.flow.blocked}`,
		`Director session: modelCalls=${formatInteger(directorUsage.modelCalls)} toolCalls=${formatInteger(directorUsage.toolCalls)} tokens in=${formatInteger(directorUsage.inputTokens)} out=${formatInteger(directorUsage.outputTokens)} cacheRead=${formatInteger(directorUsage.cacheReadTokens)} cacheWrite=${formatInteger(directorUsage.cacheWriteTokens)} total=${formatTokens(directorUsage.totalTokens)} cost=${formatCost(directorUsage.costUsd)}`,
		`Director reports: archived=${formatInteger(directorReports.count)} outputChars=${formatInteger(directorReports.outputChars)} previewChars=${formatInteger(directorReports.previewChars)} duplicates=${formatInteger(directorReports.duplicates)} accepted=${formatInteger(directorReports.accepted)} rejected=${formatInteger(directorReports.rejected)} unaccepted=${formatInteger(directorReports.unaccepted)} (verdict counts cover builder reports only; archive counts are current stored values, not quotas)`,
		`Worker usage: modelCalls=${workerUsageField(workerUsage.modelCalls, observables.workersSpawned, formatInteger)} tokens in=${workerUsageField(workerUsage.inputTokens, observables.workersSpawned, formatInteger)} out=${workerUsageField(workerUsage.outputTokens, observables.workersSpawned, formatInteger)} cacheRead=${workerUsageField(workerUsage.cacheReadTokens, observables.workersSpawned, formatInteger)} cacheWrite=${workerUsageField(workerUsage.cacheWriteTokens, observables.workersSpawned, formatInteger)} cost=${workerUsageField(workerUsage.costUsd, observables.workersSpawned, formatCost)}`,
		renderUsageLine("Combined usage", snapshot.usage),
		...renderLatestComparison(snapshot.latestComparison),
	];
	return lines.join("\n");
}

async function notifyFailure(ctx: VibeCommandContext, error: unknown): Promise<void> {
	const message = `Vibe command failed: ${errorMessage(error)}`;
	const notify = ctx.error ?? ctx.warn ?? ctx.output;
	await notify(cleanLine(message, 300));
}

export async function runVibeStatsCommand(ctx: VibeCommandContext): Promise<void> {
	try {
		await ctx.output(formatVibeStats(ctx.session));
	} catch (error) {
		await notifyFailure(ctx, error);
	}
}

export async function runVibeStatusCommand(ctx: VibeCommandContext): Promise<void> {
	try {
		await ctx.output(formatVibeStatus(ctx.session));
	} catch (error) {
		await notifyFailure(ctx, error);
	}
}
