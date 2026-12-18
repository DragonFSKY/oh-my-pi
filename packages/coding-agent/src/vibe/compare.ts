/**
 * `/vibe-compare <strategy1,strategy2,...> --plan <prompt>`.
 *
 * Runs the real Vibe runtime once per requested strategy in a fresh, disposable
 * director session: isolated in-memory transcript, fresh Vibe scope, per-scope
 * read-only plan lock, and runtime strategy pinning. Nothing from the active parent
 * session or another strategy enters a strategy's context, and every strategy
 * result is collected before dispose.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { errorMessage, formatDuration, logger, Snowflake } from "@oh-my-pi/pi-utils";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveModelRoleValue,
	type ResolvedModelRoleValue,
} from "../config/model-resolver";
import { formatModelRoleAlias } from "../config/model-roles";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import * as sdk from "../sdk";
import type { AgentSession } from "../session/agent-session";
import { SessionManager } from "../session/session-manager";
import { cfgDevAutoqa } from "../tools/settings";
import { VIBE_TOOL_NAMES } from "../tools/vibe";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import { VibeSessionRegistry, type VibeOwnerScope, type VibeParentSession } from "./runtime";
import {
	combineVibeUsage,
	readDirectorUsage,
	recordVibeComparisonSummary,
	vibeParentSession,
	type VibeCommandContext,
	type VibeDirectorUsage,
} from "./stats";
import {
	isVibeStrategy,
	VIBE_STRATEGIES,
	type VibeStrategy,
	type VibeStrategyObservables,
	type VibeStrategyUsageObservables,
} from "./strategy";

export const VIBE_COMPARE_USAGE = `Usage: /vibe-compare <strategy1,strategy2,...> --plan <prompt>  (strategies: ${VIBE_STRATEGIES.join(", ")})`;

const COMPARE_DEFAULT_TIMEOUT_MS = 120_000;
const COMPARE_DEFAULT_MAX_WORKERS = 12;
const COMPARE_DEFAULT_MAX_DIRECTOR_MODEL_CALLS = 20;
const COMPARE_PROMPT_MAX_CHARS = 20_000;
const COMPARE_REPORT_MAX_CHARS = 12_000;
const COMPARE_REPORT_MAX_LINES = 80;
const COMPARE_PROGRESS_LINE_MAX = 160;

const BLOCKED_INTERNAL_URL =
	/\b(?:history|agent|session|local|archive|proc|mcp|omp|security|cfg|skill|rule|memory|vault|help|file|git|ssh|conflict):\/\//i;

export class VibeCompareUsageError extends Error {}

export interface VibeCompareArgs {
	strategies: VibeStrategy[];
	plan: boolean;
	prompt: string;
}

export interface VibeComparisonMetrics {
	durationMs: number;
	modelCalls: number | null;
	toolCalls: number;
	workerTurns: number;
	wakeups: number;
	inputTokens: number | null;
	outputTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	totalTokens: number | null;
	costUsd: number | null;
	unavailable: string[];
}

export interface VibeComparisonStrategyResult {
	strategy: VibeStrategy;
	requestedStrategy: VibeStrategy;
	effectiveStrategy: VibeStrategy;
	status: "completed" | "failed" | "timed_out" | "cancelled";
	report: string;
	metrics: VibeComparisonMetrics;
	observables: VibeStrategyObservables;
	error?: string;
}

export interface VibeComparisonReport {
	prompt: string;
	planLocked: true;
	project: string;
	model: string | null;
	thinkingLevel: string | null;
	startedAt: number;
	finishedAt: number;
	results: VibeComparisonStrategyResult[];
	cancelled: boolean;
}

export interface VibeCompareRunOptions {
	session: AgentSession;
	strategies: readonly VibeStrategy[];
	prompt: string;
	signal?: AbortSignal;
	timeoutMsPerStrategy?: number;
	maxWorkersPerStrategy?: number;
	maxDirectorModelCalls?: number;
	onProgress?: (message: string) => void | Promise<void>;
}

interface ActiveCompare {
	controller: AbortController;
	startedAt: number;
}

let activeCompare: ActiveCompare | undefined;

export function isVibeCompareRunning(): boolean {
	return activeCompare !== undefined;
}

/** Cancel the in-flight comparison (TUI mode exit/stop); its director and workers abort and clean up. */
export function cancelVibeCompare(reason = "cancelled"): void {
	activeCompare?.controller.abort(reason);
}

export function parseVibeCompareArgs(args: string): VibeCompareArgs {
	const input = args.trim();
	if (!input) throw new VibeCompareUsageError(VIBE_COMPARE_USAGE);
	let index = 0;
	let plan = false;
	let prompt = "";
	let strategiesStarted = false;
	let expectingContinuation = false;
	let strategiesDone = false;
	const seen = new Set<VibeStrategy>();
	const strategies: VibeStrategy[] = [];
	while (index < input.length) {
		while (index < input.length && /\s/.test(input[index])) index++;
		if (index >= input.length) break;
		const start = index;
		while (index < input.length && !/\s/.test(input[index])) index++;
		const token = input.slice(start, index);
		if (token === "--") {
			if (expectingContinuation) {
				throw new VibeCompareUsageError(`Empty strategy name before "--". ${VIBE_COMPARE_USAGE}`);
			}
			while (index < input.length && /\s/.test(input[index])) index++;
			prompt = input.slice(index).trim();
			break;
		}
		if (token === "--plan") {
			if (expectingContinuation) {
				throw new VibeCompareUsageError(`Empty strategy name before "--plan". ${VIBE_COMPARE_USAGE}`);
			}
			plan = true;
			continue;
		}
		if (token.startsWith("--")) {
			if (expectingContinuation) {
				throw new VibeCompareUsageError(`Empty strategy name before "${token}". ${VIBE_COMPARE_USAGE}`);
			}
			throw new VibeCompareUsageError(`Unknown option "${token}". ${VIBE_COMPARE_USAGE}`);
		}
		if (strategiesDone) {
			// First non-flag token after the strategy list starts the prompt; keep its exact remaining text.
			prompt = input.slice(start).trim();
			break;
		}
		const parts = token.split(",");
		const trailingComma = token.endsWith(",");
		for (const [partIndex, raw] of parts.entries()) {
			const name = raw.trim();
			if (!name) {
				if (partIndex === parts.length - 1 && trailingComma) continue;
				throw new VibeCompareUsageError(`Empty strategy name in "${token}". ${VIBE_COMPARE_USAGE}`);
			}
			if (!isVibeStrategy(name)) {
				throw new VibeCompareUsageError(`Unknown strategy "${name}". Valid: ${VIBE_STRATEGIES.join(", ")}.`);
			}
			if (seen.has(name)) throw new VibeCompareUsageError(`Duplicate strategy "${name}".`);
			seen.add(name);
			strategies.push(name);
		}
		strategiesStarted = true;
		expectingContinuation = trailingComma;
		if (!trailingComma) strategiesDone = true;
	}
	if (expectingContinuation) {
		throw new VibeCompareUsageError(`Empty strategy name after trailing comma. ${VIBE_COMPARE_USAGE}`);
	}
	if (!strategiesStarted || strategies.length === 0) {
		throw new VibeCompareUsageError(`Missing strategies. ${VIBE_COMPARE_USAGE}`);
	}
	if (!prompt) throw new VibeCompareUsageError(`Missing prompt after --plan. ${VIBE_COMPARE_USAGE}`);
	if (prompt.length > COMPARE_PROMPT_MAX_CHARS) {
		throw new VibeCompareUsageError(`Prompt exceeds ${COMPARE_PROMPT_MAX_CHARS} characters.`);
	}
	if (strategies.length < 2) {
		throw new VibeCompareUsageError(`Compare needs at least two strategies. ${VIBE_COMPARE_USAGE}`);
	}
	return { strategies, plan, prompt };
}

/** Director tool guard: read-only allowlist plus no internal/cross-session URL reads. */
export function compareToolBlockReason(toolName: string, input: unknown): string | undefined {
	const allowed = new Set<string>(["read", ...VIBE_TOOL_NAMES]);
	if (!allowed.has(toolName)) {
		return `Vibe compare is read-only; tool "${toolName}" is disabled in this comparison director.`;
	}
	if (toolName === "read" && typeof input === "object" && input !== null && "path" in input) {
		const rawPath = input.path;
		const text = typeof rawPath === "string" ? rawPath : JSON.stringify(input);
		if (BLOCKED_INTERNAL_URL.test(text)) {
			return "Vibe compare cannot read internal URLs (history://, agent://, session://, local://, ...); only project files are in scope.";
		}
	}
	return undefined;
}

export function createCompareIsolationExtension(): ExtensionFactory {
	return pi => {
		pi.on("tool_call", event => {
			const reason = compareToolBlockReason(event.toolName, event.input);
			return reason ? { block: true, reason } : undefined;
		});
	};
}

function resolveCompareDirectorModel(session: AgentSession): {
	model: Model<Api>;
	thinkingLevel?: ConfiguredThinkingLevel;
} {
	const configured = session.resolveRoleModelWithThinking("vibe");
	const resolved: ResolvedModelRoleValue =
		configured.model || configured.warning
			? configured
			: resolveModelRoleValue(formatModelRoleAlias("vibe"), session.modelRegistry.getAvailable(), {
					settings: session.settings,
					matchPreferences: getModelMatchPreferences(session.settings),
				});
	if (resolved.warning) throw new Error(`Vibe director model: ${resolved.warning}`);
	if (!resolved.model) {
		throw new Error("Vibe director model is unavailable. Set modelRoles.vibe to an available model.");
	}
	return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
}

function emptyUsageObservables(): VibeStrategyUsageObservables {
	return {
		modelCalls: null,
		inputTokens: null,
		outputTokens: null,
		cacheReadTokens: null,
		cacheWriteTokens: null,
		costUsd: null,
	};
}

function emptyObservables(): VibeStrategyObservables {
	return {
		workersSpawned: 0,
		workerTurns: 0,
		workerToolCalls: 0,
		directorToolCalls: 0,
		workerFailures: 0,
		limitHits: 0,
		wakeups: 0,
		directorWakeups: 0,
		workerWakeups: 0,
		publicMessages: 0,
		flow: { pending: 0, running: 0, done: 0, failed: 0, blocked: 0 },
		usage: emptyUsageObservables(),
	};
}

function buildMetrics(
	durationMs: number,
	directorUsage: VibeDirectorUsage | null,
	observables: VibeStrategyObservables,
): VibeComparisonMetrics {
	if (!directorUsage) {
		return {
			durationMs,
			modelCalls: null,
			toolCalls: observables.workerToolCalls,
			workerTurns: observables.workerTurns,
			wakeups: observables.wakeups,
			inputTokens: null,
			outputTokens: null,
			cacheReadTokens: null,
			cacheWriteTokens: null,
			totalTokens: null,
			costUsd: null,
			unavailable: [
				"modelCalls",
				"inputTokens",
				"outputTokens",
				"cacheReadTokens",
				"cacheWriteTokens",
				"totalTokens",
				"costUsd",
			],
		};
	}
	const combined = combineVibeUsage(
		directorUsage,
		observables.usage,
		observables.workersSpawned,
		observables.workerToolCalls,
	);
	return {
		durationMs,
		modelCalls: combined.modelCalls,
		toolCalls: combined.toolCalls,
		workerTurns: observables.workerTurns,
		wakeups: observables.wakeups,
		inputTokens: combined.inputTokens,
		outputTokens: combined.outputTokens,
		cacheReadTokens: combined.cacheReadTokens,
		cacheWriteTokens: combined.cacheWriteTokens,
		totalTokens: combined.totalTokens,
		costUsd: combined.costUsd,
		unavailable: combined.unavailable,
	};
}

function boundReport(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= COMPARE_REPORT_MAX_CHARS) return trimmed;
	return `${trimmed.slice(0, COMPARE_REPORT_MAX_CHARS)}\n…[report truncated]`;
}

interface ExtractedReport {
	text: string;
	stopReason?: string;
	errorMessage?: string;
}

function extractDirectorReport(messages: readonly AgentMessage[]): ExtractedReport {
	let lastAssistantError: { stopReason?: string; errorMessage?: string } | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		const text = message.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map(block => block.text)
			.join("\n")
			.trim();
		if (text) {
			return {
				text: boundReport(text),
				stopReason: message.stopReason,
				errorMessage: message.errorMessage,
			};
		}
		lastAssistantError ??= { stopReason: message.stopReason, errorMessage: message.errorMessage };
	}
	return { text: "", ...lastAssistantError };
}

function createAbortCancellation(
	signal: AbortSignal,
	session: AgentSession,
	parent: VibeParentSession,
	scope: VibeOwnerScope,
	registry: VibeSessionRegistry,
): { wait: () => Promise<void>; dispose: () => void } {
	const settled = Promise.withResolvers<void>();
	let started = false;
	const cancel = () => {
		if (started) return;
		started = true;
		void (async () => {
			try {
				await session.abort({ reason: "Vibe compare aborted" });
			} catch (error) {
				logger.warn("vibe compare: director abort failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			try {
				await registry.killAll(parent, scope);
			} catch (error) {
				logger.warn("vibe compare: worker cleanup failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			settled.resolve();
		})();
	};
	if (signal.aborted) cancel();
	else signal.addEventListener("abort", cancel, { once: true });
	return {
		wait: () => settled.promise,
		dispose: () => signal.removeEventListener("abort", cancel),
	};
}

interface StrategyRunContext {
	parentSession: AgentSession;
	strategy: VibeStrategy;
	prompt: string;
	model: Model<Api>;
	thinkingLevel?: ConfiguredThinkingLevel;
	runSignal: AbortSignal;
	timeoutMs: number;
	maxWorkers: number;
	maxDirectorModelCalls: number;
}

async function runStrategyOnce(context: StrategyRunContext): Promise<VibeComparisonStrategyResult> {
	const registry = VibeSessionRegistry.global();
	const startedAt = Date.now();
	const strategy = context.strategy;
	const fallbackEffective: VibeStrategy = strategy;
	let session: AgentSession | undefined;
	let parent: VibeParentSession | undefined;
	let scope: VibeOwnerScope | undefined;
	let cancellation: { wait: () => Promise<void>; dispose: () => void } | undefined;
	let timer: NodeJS.Timeout | undefined;
	let unsubscribe: (() => void) | undefined;
	let unlinkRunAbort: (() => void) | undefined;
	let status: VibeComparisonStrategyResult["status"] = "failed";
	let report = "";
	let errorText: string | undefined;
	let abortKind: "cancelled" | "timed_out" | "bound" | undefined;
	let abortError: string | undefined;
	let observables = emptyObservables();
	let directorUsage: VibeDirectorUsage | null = null;
	let effectiveStrategy = fallbackEffective;

	const fail = (message: string): void => {
		status = "failed";
		errorText = message;
		report = "";
	};
	const markAborted = (kind: "cancelled" | "timed_out" | "bound", message?: string): void => {
		if (abortKind) return;
		abortKind = kind;
		abortError = message;
	};
	const finishAborted = async (): Promise<void> => {
		const kind = abortKind ?? (context.runSignal.aborted ? "cancelled" : "timed_out");
		status = kind === "cancelled" ? "cancelled" : kind === "timed_out" ? "timed_out" : "failed";
		if (abortError) errorText = abortError;
		else if (kind === "timed_out") errorText = `Timed out after ${formatDuration(context.timeoutMs)}`;
		else if (kind === "cancelled") errorText = "Cancelled";
		report = "";
		if (cancellation) await cancellation.wait();
	};

	try {
		const strategyController = new AbortController();
		const linkRunAbort = () => {
			if (!strategyController.signal.aborted) {
				markAborted("cancelled", "Cancelled");
				strategyController.abort("cancelled");
			}
		};
		if (context.runSignal.aborted) linkRunAbort();
		else {
			context.runSignal.addEventListener("abort", linkRunAbort, { once: true });
			unlinkRunAbort = () => context.runSignal.removeEventListener("abort", linkRunAbort);
		}

		timer = setTimeout(
			() => {
				if (strategyController.signal.aborted) return;
				markAborted("timed_out", `Timed out after ${formatDuration(context.timeoutMs)}`);
				strategyController.abort("timeout");
			},
			Math.max(1, context.timeoutMs),
		);

		const cwd = context.parentSession.sessionManager.getCwd();
		const sessionManager = SessionManager.inMemory(cwd);
		const agentId = `vibe-compare-${strategy}-${Snowflake.next()}`;
		// Session-local overlay only: keep the parent's worker/model routing live while
		// preventing SDK auto-QA tool injection in the isolated read-only director.
		const compareSettings = context.parentSession.settings.overlay();
		cfgDevAutoqa.override(compareSettings, false);
		const created = await sdk.createAgentSession({
			cwd,
			agentId,
			agentDisplayName: `Vibe compare ${strategy}`,
			sessionManager,
			settings: compareSettings,
			modelRegistry: context.parentSession.modelRegistry,
			model: context.model,
			thinkingLevel: context.thinkingLevel,
			hasUI: false,
			enableMCP: false,
			enableLsp: false,
			disableExtensionDiscovery: true,
			bindProcessState: false,
			cacheWarming: "off",
			extensions: [createCompareIsolationExtension()],
		});
		session = created.session;
		parent = vibeParentSession(session);
		scope = registry.ownerScope(parent);
		registry.activateScope(scope);
		await registry.setStrategy(scope, strategy, { source: "command", reason: "vibe compare" });
		registry.setReadOnlyLock(scope, true, { reason: "vibe compare read-only plan lock" });
		if (!registry.isReadOnlyLocked(scope)) {
			throw new Error("Read-only plan lock could not be enforced for this comparison.");
		}
		if (registry.getStrategyState(scope).readonly !== true) {
			throw new Error("Read-only plan lock was not reflected on the strategy state.");
		}
		registry.setScopeWorkerBudget(scope, context.maxWorkers);
		if (registry.getScopeWorkerBudget(scope) !== context.maxWorkers) {
			throw new Error("Worker budget could not be enforced before scheduling.");
		}
		await session.activateVibeTools(["read"]);
		const activeTools = session.getActiveToolNames();
		const allowedTools = new Set<string>(["read", ...VIBE_TOOL_NAMES]);
		const disallowed = activeTools.find(name => !allowedTools.has(name));
		if (disallowed) {
			throw new Error(`Read-only comparison director exposed disallowed tool "${disallowed}".`);
		}
		session.setVibeModeState({
			enabled: true,
			strategy: registry.getStrategyState(scope).effective,
		});
		effectiveStrategy = registry.getStrategyState(scope).effective;

		cancellation = createAbortCancellation(strategyController.signal, session, parent, scope, registry);
		if (strategyController.signal.aborted) {
			await finishAborted();
		} else {
			let directorModelCalls = 0;
			let promptError: string | undefined;
			let promptResult: boolean | undefined;
			let dispatchError: string | undefined;
			unsubscribe = session.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					directorModelCalls += 1;
					if (event.message.stopReason === "error") {
						dispatchError = event.message.errorMessage ?? "Director model dispatch failed";
					} else if (event.message.stopReason !== "aborted") {
						dispatchError = undefined;
					}
					if (directorModelCalls > context.maxDirectorModelCalls && !strategyController.signal.aborted) {
						markAborted(
							"bound",
							`Comparison bound exceeded: director model calls (${directorModelCalls} > ${context.maxDirectorModelCalls})`,
						);
						strategyController.abort("bound");
					}
				}
			});

			const promptPromise = session
				.prompt(context.prompt, { runCommands: false, expandPromptTemplates: false })
				.then(
					result => {
						promptResult = result;
					},
					error => {
						promptError = errorMessage(error);
					},
				);
			const promptOutcome = await Promise.race([
				promptPromise.then(() => "settled" as const),
				cancellation.wait().then(() => "aborted" as const),
			]);
			if (promptOutcome === "aborted" || strategyController.signal.aborted) {
				await finishAborted();
			} else if (promptError) {
				fail(`Director prompt failed: ${promptError}`);
			} else if (promptResult === false) {
				fail("Director prompt was dropped before starting.");
			} else {
				// A prompt returns when its model loop yields; async worker results deliver into
				// follow-up turns of the same run. Wait for the run's authoritative end.
				const endOutcome = await Promise.race([
					session.waitForRunEnd().then(() => "ended" as const),
					cancellation.wait().then(() => "aborted" as const),
				]);
				if (endOutcome === "aborted" || strategyController.signal.aborted) {
					await finishAborted();
				} else if (session.state.error) {
					fail(`Director model dispatch failed: ${session.state.error}`);
				} else if (dispatchError) {
					fail(`Director model dispatch failed: ${dispatchError}`);
				} else {
					const extracted = extractDirectorReport(session.messages);
					if (extracted.stopReason === "error") {
						fail(`Director turn failed: ${extracted.errorMessage ?? "unknown error"}`);
					} else if (extracted.stopReason === "aborted") {
						fail("Director turn aborted.");
					} else if (!extracted.text) {
						fail("Director produced no report.");
					} else {
						report = extracted.text;
						const finalObservables = registry.getStrategyObservables(scope);
						if (finalObservables.workersSpawned > context.maxWorkers) {
							fail(`Worker budget exceeded (${finalObservables.workersSpawned} > ${context.maxWorkers}).`);
						} else if (finalObservables.workerFailures > 0) {
							status = "failed";
							errorText = `${finalObservables.workerFailures} worker turn${finalObservables.workerFailures === 1 ? "" : "s"} failed or escalated.`;
						} else if (finalObservables.limitHits > 0) {
							status = "failed";
							errorText = `Worker budget prevented ${finalObservables.limitHits} spawn${finalObservables.limitHits === 1 ? "" : "s"}.`;
						} else {
							status = "completed";
						}
					}
				}
			}
		}
	} catch (error) {
		if (abortKind) await finishAborted();
		else fail(errorMessage(error));
	} finally {
		clearTimeout(timer);
		unlinkRunAbort?.();
		unsubscribe?.();
		if (cancellation) {
			cancellation.dispose();
			if (abortKind) await cancellation.wait();
		}
		if (scope) {
			try {
				observables = registry.getStrategyObservables(scope);
			} catch (error) {
				logger.warn("vibe compare: failed to snapshot strategy observables", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
			try {
				effectiveStrategy = registry.getStrategyState(scope).effective;
			} catch {
				// Keep the requested concrete fallback when strategy state was not initialized.
			}
		}
		if (session) {
			try {
				directorUsage = readDirectorUsage(session);
			} catch (error) {
				logger.warn("vibe compare: failed to read director usage", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (parent && scope) {
			try {
				await registry.killAll(parent, scope);
			} catch (error) {
				logger.warn("vibe compare: failed to kill strategy workers", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (scope) {
			try {
				registry.disposeScope(scope);
			} catch (error) {
				logger.warn("vibe compare: failed to dispose strategy scope", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (session) {
			try {
				await session.dispose();
			} catch (error) {
				logger.warn("vibe compare: failed to dispose director session", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	return {
		strategy,
		requestedStrategy: strategy,
		effectiveStrategy,
		status,
		report,
		metrics: buildMetrics(Date.now() - startedAt, directorUsage, observables),
		observables,
		...(errorText ? { error: errorText } : {}),
	};
}

function cancelledBeforeStart(strategy: VibeStrategy): VibeComparisonStrategyResult {
	const effective: VibeStrategy = strategy;
	const observables = emptyObservables();
	return {
		strategy,
		requestedStrategy: strategy,
		effectiveStrategy: effective,
		status: "cancelled",
		report: "",
		metrics: buildMetrics(0, null, observables),
		observables,
		error: "Cancelled before start",
	};
}

export async function runVibeComparison(options: VibeCompareRunOptions): Promise<VibeComparisonReport> {
	if (activeCompare) {
		throw new Error("A Vibe comparison is already running.");
	}
	if (options.strategies.length < 2) {
		throw new VibeCompareUsageError(`Compare needs at least two strategies. ${VIBE_COMPARE_USAGE}`);
	}
	const seen = new Set<string>();
	for (const strategy of options.strategies) {
		if (!isVibeStrategy(strategy)) throw new VibeCompareUsageError(`Unknown strategy "${String(strategy)}".`);
		if (seen.has(strategy)) throw new VibeCompareUsageError(`Duplicate strategy "${strategy}".`);
		seen.add(strategy);
	}
	const prompt = options.prompt.trim();
	if (!prompt) throw new VibeCompareUsageError(`Missing prompt. ${VIBE_COMPARE_USAGE}`);
	if (prompt.length > COMPARE_PROMPT_MAX_CHARS) {
		throw new VibeCompareUsageError(`Prompt exceeds ${COMPARE_PROMPT_MAX_CHARS} characters.`);
	}
	const resolved = resolveCompareDirectorModel(options.session);
	const runController = new AbortController();
	const externalSignal = options.signal;
	const onExternalAbort = () => runController.abort(externalSignal?.reason ?? "cancelled");
	if (externalSignal?.aborted) onExternalAbort();
	else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
	const active: ActiveCompare = { controller: runController, startedAt: Date.now() };
	activeCompare = active;
	const timeoutMs = Math.max(1, options.timeoutMsPerStrategy ?? COMPARE_DEFAULT_TIMEOUT_MS);
	const maxWorkers = Math.max(1, options.maxWorkersPerStrategy ?? COMPARE_DEFAULT_MAX_WORKERS);
	const maxDirectorModelCalls = Math.max(1, options.maxDirectorModelCalls ?? COMPARE_DEFAULT_MAX_DIRECTOR_MODEL_CALLS);
	const project = options.session.sessionManager.getCwd();
	const startedAt = Date.now();
	const results: VibeComparisonStrategyResult[] = [];
	try {
		for (const strategy of options.strategies) {
			if (runController.signal.aborted) {
				results.push(cancelledBeforeStart(strategy));
				continue;
			}
			const result = await runStrategyOnce({
				parentSession: options.session,
				strategy,
				prompt,
				model: resolved.model,
				thinkingLevel: resolved.thinkingLevel,
				runSignal: runController.signal,
				timeoutMs,
				maxWorkers,
				maxDirectorModelCalls,
			});
			results.push(result);
			await options.onProgress?.(
				truncateToWidth(
					`Vibe compare: ${strategy} ${result.status} in ${formatDuration(result.metrics.durationMs)}`,
					COMPARE_PROGRESS_LINE_MAX,
				),
			);
		}
	} finally {
		if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
		if (activeCompare === active) activeCompare = undefined;
	}
	const finishedAt = Date.now();
	const report: VibeComparisonReport = {
		prompt,
		planLocked: true,
		project,
		model: formatModelStringWithRouting(resolved.model),
		thinkingLevel: resolved.thinkingLevel === undefined ? null : String(resolved.thinkingLevel),
		startedAt,
		finishedAt,
		results,
		cancelled: results.some(result => result.status === "cancelled") || runController.signal.aborted,
	};
	recordVibeComparisonSummary({
		prompt,
		startedAt,
		finishedAt,
		cancelled: report.cancelled,
		results: results.map(result => ({
			strategy: result.strategy,
			status: result.status,
			durationMs: result.metrics.durationMs,
			costUsd: result.metrics.costUsd,
			totalTokens: result.metrics.totalTokens,
			modelCalls: result.metrics.modelCalls,
			wakeups: result.metrics.wakeups,
		})),
	});
	return report;
}

function cleanLine(text: string, width = 160): string {
	const cleaned = replaceTabs(text.replace(/\r?\n/g, " ")).replace(
		/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
		"",
	);
	return truncateToWidth(cleaned.replace(/\s+/g, " ").trim(), width);
}

function formatInteger(value: number | null): string {
	return value === null ? "unavailable" : Math.trunc(value).toLocaleString("en-US");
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

function formatReportLines(report: string, maxLines = COMPARE_REPORT_MAX_LINES): string[] {
	const raw = report.replace(/\r\n/g, "\n").split("\n");
	const bounded = raw.slice(0, maxLines);
	const lines = bounded.map(
		line =>
			`    ${truncateToWidth(replaceTabs(line).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ""), 140)}`,
	);
	if (raw.length > maxLines) lines.push("    …[report truncated]");
	return lines;
}

export function formatVibeComparisonReport(report: VibeComparisonReport): string {
	const lines = [
		`Vibe compare — READ-ONLY plan lock${report.cancelled ? " (cancelled)" : ""}`,
		`Project: ${cleanLine(report.project, 120)}`,
		`Model: ${cleanLine(report.model ?? "unavailable", 100)} thinking=${cleanLine(report.thinkingLevel ?? "default", 24)}`,
		`Prompt: ${cleanLine(report.prompt, 160)}`,
		`Elapsed: ${formatDuration(report.finishedAt - report.startedAt)}`,
		"",
		"Strategy     Status      Time       Cost        Tokens         Model calls  Wakeups",
	];
	for (const result of report.results) {
		lines.push(
			`${result.strategy.padEnd(12)} ${result.status.padEnd(11)} ${formatDuration(result.metrics.durationMs).padEnd(10)} ${formatCost(result.metrics.costUsd).padEnd(11)} ${formatTokens(result.metrics.totalTokens).padEnd(14)} ${formatInteger(result.metrics.modelCalls).padEnd(12)} ${formatInteger(result.metrics.wakeups)}`,
		);
	}
	if (report.results.length === 0) lines.push("(no strategies ran)");
	for (const result of report.results) {
		const metrics = result.metrics;
		const observables = result.observables;
		lines.push("", `${result.strategy} — ${result.status} (effective ${result.effectiveStrategy})`);
		if (result.error) lines.push(`  error: ${cleanLine(result.error, 200)}`);
		lines.push(
			`  time=${formatDuration(metrics.durationMs)} cost=${formatCost(metrics.costUsd)} tokens=${formatTokens(metrics.totalTokens)} (in=${formatInteger(metrics.inputTokens)} out=${formatInteger(metrics.outputTokens)} cacheRead=${formatInteger(metrics.cacheReadTokens)} cacheWrite=${formatInteger(metrics.cacheWriteTokens)}) modelCalls=${formatInteger(metrics.modelCalls)} toolCalls=${formatInteger(metrics.toolCalls)} workerTurns=${formatInteger(metrics.workerTurns)} wakeups=${formatInteger(metrics.wakeups)}`,
		);
		lines.push(
			`  counters: workers=${observables.workersSpawned} workerFailures=${observables.workerFailures} limitHits=${observables.limitHits} messages=${observables.publicMessages} flow(done=${observables.flow.done},failed=${observables.flow.failed},blocked=${observables.flow.blocked},pending=${observables.flow.pending},running=${observables.flow.running}) directorWakeups=${observables.directorWakeups} workerWakeups=${observables.workerWakeups}`,
		);
		if (metrics.unavailable.length > 0) lines.push(`  unavailable: ${metrics.unavailable.join(", ")}`);
		if (result.report) {
			lines.push("  report:");
			lines.push(...formatReportLines(result.report));
		} else {
			lines.push("  report: (none)");
		}
	}
	return lines.join("\n");
}

export async function runVibeCompareCommand(ctx: VibeCommandContext): Promise<void> {
	let args: VibeCompareArgs;
	try {
		args = parseVibeCompareArgs(ctx.args ?? "");
	} catch (error) {
		const notify = ctx.warn ?? ctx.error ?? ctx.output;
		await notify(errorMessage(error));
		return;
	}
	if (activeCompare) {
		const notify = ctx.warn ?? ctx.error ?? ctx.output;
		await notify("A Vibe comparison is already running. Cancel it first.");
		return;
	}
	try {
		await ctx.output(`Vibe compare (read-only): ${args.strategies.join(", ")}`);
		const report = await runVibeComparison({
			session: ctx.session,
			strategies: args.strategies,
			prompt: args.prompt,
			signal: ctx.signal,
		});
		await ctx.output(formatVibeComparisonReport(report));
	} catch (error) {
		const notify = ctx.error ?? ctx.warn ?? ctx.output;
		await notify(`Vibe compare failed: ${cleanLine(errorMessage(error), 300)}`);
	}
}
