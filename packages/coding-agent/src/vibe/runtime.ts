import {
	type VibeSessionState,
	type VibeScreenSnapshot,
	type VibeSpawnOutcome,
	type VibeSendOutcome,
	type VibeKillOutcome,
	type VibeWaitOutcome,
} from "../tools/details/vibe";
/**
 * Vibe mode worker-session runtime.
 *
 * Owns the persistent, addressable worker sessions ("CLIs") the vibe director
 * drives. Each worker is a real task-executor subagent with full tool access:
 * spawned once through {@link runSubprocess} (keep-alive), continued
 * turn-by-turn through {@link runSubagentFollowUpTurn}. Between turns the
 * worker lives in the AgentRegistry / AgentLifecycleManager as an adopted idle
 * agent (TTL park + JSONL revive), so its conversation context survives across
 * turns and even across parking.
 *
 * Every turn runs as an AsyncJobManager job, so a completed turn self-delivers
 * into the director's conversation exactly like an async `task` result, and
 * `vibe_wait` can block on the first settling turn with `hub`-wait semantics.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord, logger, prompt, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import {
	type AsyncJob,
	type AsyncJobManagerApi,
	type AsyncJobRunResult,
	STRICT_DELIVERY_GROUP_PREFIX,
} from "../async/job-manager";
import { validateAgentAccountPools } from "../config/account-pools";
import { resolveAgentModelSelection } from "../config/model-resolver";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { registerArtifactsDir } from "../internal-urls/registry-helpers";
import { MCPManager } from "../mcp/manager";
import type { PlanModeState } from "../plan-mode/state";
import vibeDirectorBriefTemplate from "../prompts/tools/vibe-director-brief.md" with { type: "text" };
import vibeFlowTaskTemplate from "../prompts/tools/vibe-flow-task.md" with { type: "text" };
import vibeSwarmMessageTemplate from "../prompts/tools/vibe-swarm-message.md" with { type: "text" };
import vibeTurnResultTemplate from "../prompts/tools/vibe-turn-result.md" with { type: "text" };
import vibeWorkerPrompt from "../prompts/system/vibe-worker.md" with { type: "text" };
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, agentTranscriptStorage, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { SessionManager, SessionPersistenceIndeterminateError } from "../session/session-manager";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { getBundledAgent } from "../task/agents";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "../task/executor";
import { AgentOutputManager } from "../task/output-manager";
import { spawnRootSessionId } from "../task/root-session";
import { type AgentDefinition } from "../task/types";
import { type AgentProgress, oneLineLabel, type SingleResult } from "../task/task-details";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { calculateTokensPerSecond } from "../utils/token-rate";

import {
	DIRECTOR_REPORT_MAX_COUNT,
	DIRECTOR_REPORT_MAX_OUTPUT_CHARS,
	DirectorReports,
	parseReportSections,
	type DirectorReport,
	type DirectorReportStats,
	type DirectorRole,
} from "./director-reports";
import {
	parseLifecycleEvent,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeLifecycleBase,
	type VibeLifecycleEvent,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
} from "./lifecycle";
import { type VibeCli } from "../tools/details/vibe";

import { cfgTaskAgentAccountPools, cfgTaskAgentModelOverrides } from "../task/settings";
import { type VibeFlowTask, type VibeFlowTaskInput, type VibePublicMessage } from "./state";
import {
	DEFAULT_VIBE_STRATEGY,
	isVibeStrategy,
	VIBE_STRATEGIES,
	VIBE_SWARM_WAKE_BUDGET,
	type VibeStrategy,
	type VibeStrategyObservables,
	type VibeStrategySource,
	type VibeStrategyState,
	type VibeStrategyUsageObservables,
} from "./strategy";
import {
	VIBE_PLAN_READONLY_TOOLS,
	VibeWorkerReprovisionRequiredError,
	type VibeWorkerAccess,
	type VibeWorkerCapability,
} from "./worker-policy";
import { createVibeWorkerTools } from "./worker-tools";
import { registerVibeStrategyLookup, renderVibeStrategyInstructions } from "./strategy-prompt";
/**
 * CLI flavor → bundled agent type. This IS the model-tier mapping: `sonic`
 * carries `model: "@smol"` (the configured fast/low-latency role) and `task`
 * carries `model: "@task"` (inherits the session's strong model).
 * Resolution goes through {@link resolveAgentModelSelection} exactly like a
 * `task` spawn, so `task.agentModelOverrides` and model-role settings apply.
 */
export const VIBE_CLI_AGENT: Record<VibeCli, string> = {
	fast: "sonic",
	good: "task",
};

/** One completed tool call in the per-turn activity trace. */
interface VibeTraceEntry {
	tool: string;
	args: string;
	endMs: number;
}

/** Cap on trace entries retained per turn (the run monitor keeps 5; we widen the window). */
const TURN_TRACE_CAP = 40;
/** Cap on a single rendered trace line. */
const TRACE_LINE_MAX = 120;
/** Default `vibe_wait` window when no timeout was given (ms). */
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
/** Response text cap inside a delivered turn result; full output stays at agent://<id>. */
const RESPONSE_PREVIEW_MAX = 6000;
/** Grace period for Vibe cancellation/release cleanup before teardown detaches (ms). */
const VIBE_TEARDOWN_GRACE_MS = 5_000;
/** Bounded turn count before an idle Explorer rotates into a fresh session. */
export const VIBE_EXPLORER_MAX_TURNS = 6;
/** Context-window usage percentage that rotates an idle Explorer into a fresh session. */
export const VIBE_EXPLORER_CONTEXT_PRESSURE_PERCENT = 80;
/** Maximum number of same-scope report snapshots selectable for one worker brief. */
export const VIBE_DIRECTOR_BRIEF_MAX_REPORTS = 8;
/** Maximum total characters of selected report snapshots injected into one worker brief (two full reports). */
export const VIBE_DIRECTOR_BRIEF_MAX_REPORT_CHARS = DIRECTOR_REPORT_MAX_OUTPUT_CHARS * 2;
/** Maximum characters of recent investigation facts carried into an Explorer rotation handoff. */
export const VIBE_EXPLORER_HANDOFF_FACTS_MAX = 1_000;

const EXPLORER_HANDOFF_SECTIONS = ["SUMMARY", "FACTS", "UNKNOWN", "COUNTEREXAMPLES", "DECISION"] as const;

/** Extract bounded report bodies (never previews or vibe_report hints) for an Explorer handoff. */
function explorerHandoffFacts(output: string): string {
	const raw = output.trim();
	if (!raw) return "";
	const parsed = parseReportSections(raw);
	const parts = EXPLORER_HANDOFF_SECTIONS.flatMap(section => {
		const body = parsed.sections.get(section);
		return body ? [{ section, body }] : [];
	});
	let text = raw;
	if (parts.length > 0) {
		const budget = Math.max(80, Math.floor((VIBE_EXPLORER_HANDOFF_FACTS_MAX - parts.length * 14) / parts.length));
		text = parts
			.map(({ section, body }) => `${section}: ${body.length > budget ? `${body.slice(0, budget - 1)}…` : body}`)
			.join("\n");
	}
	return text.length > VIBE_EXPLORER_HANDOFF_FACTS_MAX
		? `${text.slice(0, VIBE_EXPLORER_HANDOFF_FACTS_MAX - 1)}…`
		: text;
}
/** Maximum external evidence characters accepted for a director verdict. */
const DIRECTOR_VERDICT_EVIDENCE_MAX = 4_000;
const DIRECTOR_ROLES: readonly DirectorRole[] = ["explorer", "builder", "reviewer"];
const VIBE_SPAWN_ARG_KEYS: Readonly<Record<string, true>> = {
	name: true,
	prompt: true,
	group: true,
	role: true,
	reports: true,
};

function isDirectorRole(value: unknown): value is DirectorRole {
	return typeof value === "string" && (DIRECTOR_ROLES as readonly string[]).includes(value);
}

/** Validated public vibe_spawn arguments (director-only role/reports; legacy fields unchanged). */
export interface VibeSpawnArgs {
	name?: string;
	prompt: string;
	group?: string;
	role?: DirectorRole;
	reports?: string[];
}

interface VibeBriefReport {
	id: string;
	workerId: string;
	turn: number;
	role: DirectorRole;
	content: string;
}

interface VibeBriefHandoff {
	fromWorkerId: string;
	reason: string;
	facts: string;
}

interface VibeReportMeta {
	id: string;
	workerId: string;
	turn: number;
	role: DirectorRole;
	verdict?: "accept" | "reject";
}

export interface VibeOwnerScope {
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
}

export interface VibeParentSession {
	getAgentId?: () => string | null;
	getSessionId?: () => string | null;
	getSessionFile: () => string | null;
	sessionManager?: ToolSession["sessionManager"] &
		Partial<
			Pick<
				SessionManager,
				"appendModeChange" | "appendEntriesAtomically" | "recoverPersistenceFromCurrentState" | "getStorage"
			>
		>;
	asyncJobManager?: AsyncJobManagerApi;
	settings: ToolSession["settings"];
	getActiveModelString?: () => string | undefined;
	getModelString?: () => string | undefined;
	getPlanModeState?: () => PlanModeState | undefined;
}

interface VibeRestoreCandidate {
	spawn: VibeSpawnLifecycleEvent;
	turnCount: number;
	lastActivityAt: number;
	inFlight: boolean;
	tombstoneReason?: VibeTombstoneReason;
}

interface ResolvedVibeWorker {
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
}

interface VibeTurn {
	jobId: string;
	message: string;
	startedAt: number;
	/** Trace of tool calls completed during this turn, oldest first. */
	trace: VibeTraceEntry[];
	/** Total completed tool calls (trace may be narrower than this). */
	toolCount: number;
	/** The run returned but the worker still streams a continuation; `vibe_send` queues instead of steering. */
	settling?: boolean;
}

interface VibeGroup {
	key: string;
	scopeBase: string;
	ownerId: string;
	manager: AsyncJobManagerApi;
	deliveryGroup: string;
}

interface VibeRecord {
	id: string;
	cli: VibeCli;
	/** Director-only worker role; undefined for legacy workers and non-director strategies. */
	role?: DirectorRole;
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
	childSessionFile?: string;
	sessionStorage?: SessionStorage;
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
	state: VibeSessionState;
	createdAt: number;
	lastActivityAt: number;
	/** One-line gist of the latest activity (intent, tool, or result preview). */
	lastActivity?: string;
	/** Resolved model display string once known. */
	resolvedModel?: string;
	turn?: VibeTurn;
	/** Live view of the in-flight turn (current tool, intent, streamed text tail). */
	live?: {
		currentTool?: string;
		currentToolArgs?: string;
		lastIntent?: string;
		/** Latest streamed assistant text lines, oldest first. */
		outputTail: string[];
	};
	/** Job id of the most recently settled turn (wait snapshots after settle). */
	lastJobId?: string;
	/** Messages queued while a turn was in flight; drained into the next turn. */
	queue: string[];
	turnCount: number;
	killed: boolean;
	/** True while a parent switch is detaching this process-local record without terminating it. */
	suspended: boolean;
	/** True only after a terminal lifecycle event has durably flushed. */
	terminalPersisted: boolean;
	/** Set during quiesceScope so cancelled turns settle idle without tombstones. */
	quiescing?: boolean;
	/** Flow task this worker owns, if spawned by the flow strategy. */
	flowTaskId?: string;
	/** Parent tool session retained for internal runtime-initiated sends/delegates. */
	session?: ToolSession;
	/** Async job manager this record's turns use. */
	manager?: AsyncJobManagerApi;
	/** Every turn job id created for this record (quiesce/review/observability). */
	turnJobIds: string[];
	/** Resolved worker access profile passed to the executor on spawn/follow-up. */
	vibeWorker?: VibeWorkerAccess;
}

interface VibeScopeState {
	strategy: VibeStrategyState;
	readonly: boolean;
	readonlyReason?: string;
	messages: VibePublicMessage[];
	flow: VibeFlowTask[];
	/** Per-scope bounded director report archive; independent for every owner/parent scope. */
	reports: DirectorReports;
	/** Bounded metadata index for the scope archive (report roles and verdict state). */
	reportIndex: Map<string, VibeReportMeta>;
	workerSpawned: number;
	workerTurns: number;
	workerToolCalls: number;
	directorToolCalls: number;
	workerFailures: number;
	limitHits: number;
	workerBudget?: number;
	directorWakeups: number;
	workerWakeups: number;
	wakeBudgetUsed: number;
	usage: VibeStrategyUsageObservables;
}

interface VibeSpawnExtra {
	flowTaskId?: string;
	/** Internal role for rotation/handoff spawns (public spawn validates role separately). */
	role?: DirectorRole;
	/** Validated same-scope report snapshots for the initial brief. */
	selectedReports?: VibeBriefReport[];
	/** Internal Explorer rotation handoff notes. */
	handoff?: VibeBriefHandoff;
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

function isVibeOwnerScopeInput(value: unknown): value is VibeOwnerScope {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.ownerId === "string" &&
		typeof record.parentSessionId === "string" &&
		(record.parentSessionFile === null || typeof record.parentSessionFile === "string")
	);
}

type VibeTeardownStatus = "pending" | "settled" | "failed";

interface TrackedVibeTeardown {
	promise: Promise<void>;
	status: () => VibeTeardownStatus;
}

/** Observe cleanup without propagating a detached late rejection. */
function trackVibeTeardown(promise: Promise<unknown>, onError: (error: unknown) => void): TrackedVibeTeardown {
	let status: VibeTeardownStatus = "pending";
	return {
		promise: promise.then(
			() => {
				status = "settled";
			},
			error => {
				status = "failed";
				onError(error);
			},
		),
		status: () => status,
	};
}

/** Wait for cleanup only until the caller's shared absolute deadline. */
async function waitForVibeTeardown(tasks: readonly TrackedVibeTeardown[], deadline: number): Promise<boolean> {
	if (tasks.every(task => task.status() !== "pending")) return true;
	const remainingMs = deadline - Date.now();
	if (remainingMs <= 0) return false;
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(timeout.resolve, remainingMs);
	timer.unref?.();
	try {
		return await Promise.race([
			Promise.allSettled(tasks.map(task => task.promise)).then(() => true),
			timeout.promise.then(() => false),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Normalize a text fragment to one bounded roster/trace line. */
function firstLine(text: string, max = 100): string {
	return oneLineLabel(text, max);
}

function scopeKey(scope: VibeOwnerScope, id: string): string {
	return `${scope.parentSessionId}\0${scope.parentSessionFile ?? ""}\0${scope.ownerId}\0${id}`;
}

function matchesScope(record: VibeRecord, scope: VibeOwnerScope): boolean {
	return (
		record.ownerId === scope.ownerId &&
		record.parentSessionId === scope.parentSessionId &&
		record.parentSessionFile === scope.parentSessionFile
	);
}

/** True only when the first non-empty line is exactly BLOCKED or NEEDS_DECISION (never a prose prefix). */
function hasExplicitVibeEscalation(output: string): boolean {
	for (const line of output.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		return trimmed === "BLOCKED" || trimmed === "NEEDS_DECISION";
	}
	return false;
}

interface VibeContextUsage {
	tokens: number;
	contextWindow: number;
	percent?: number;
}

interface VibeContextUsageSession {
	getContextUsage(): VibeContextUsage | undefined;
}

function hasVibeContextUsage(session: AgentSessionHandle): session is AgentSessionHandle & VibeContextUsageSession {
	return typeof Reflect.get(session, "getContextUsage") === "function";
}
/** Merge the monitor's rolling `recentTools` window (newest first) into the per-turn trace (oldest first). */
function mergeTrace(turn: VibeTurn, progress: AgentProgress): void {
	turn.toolCount = progress.toolCount;
	for (let i = progress.recentTools.length - 1; i >= 0; i--) {
		const entry = progress.recentTools[i];
		if (turn.trace.some(seen => seen.endMs === entry.endMs && seen.tool === entry.tool && seen.args === entry.args)) {
			continue;
		}
		turn.trace.push({ tool: entry.tool, args: entry.args, endMs: entry.endMs });
		if (turn.trace.length > TURN_TRACE_CAP) turn.trace.shift();
	}
}

/** Thrown from a turn job body so the job manager marks the job failed while carrying the formatted result. */
export class VibeTurnError extends Error {}

/**
 * Process-global registry of vibe worker sessions, scoped by both owner agent
 * id and stable parent session id. Persisted lifecycle events rebuild idle
 * records after a process restart; live turn jobs remain process-local.
 */
export class VibeSessionRegistry {
	static #global: VibeSessionRegistry | undefined;

	static global(): VibeSessionRegistry {
		if (!VibeSessionRegistry.#global) {
			VibeSessionRegistry.#global = new VibeSessionRegistry();
		}
		return VibeSessionRegistry.#global;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		const global = VibeSessionRegistry.#global;
		if (global) {
			for (const unsubscribe of global.#groupWatchers.values()) {
				try {
					unsubscribe();
				} catch (error) {
					logger.warn("vibe: failed to release group turn watcher", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			global.#groupWatchers.clear();
			global.#scopeStates.clear();
		}
		VibeSessionRegistry.#global = undefined;
	}

	/**
	 * Insert a bare worker record without the spawn machinery. Test-only —
	 * lets focused runtime tests attach an optional synthetic in-flight job.
	 * Keyed like a real spawn in the `test-parent-session` scope (null file), so
	 * id lookups (`vibe_wait` with named sessions, `vibe_kill`) resolve.
	 */
	registerRecordForTests(record: {
		id: string;
		cli?: VibeCli;
		role?: DirectorRole;
		ownerId: string;
		state?: VibeSessionState;
		killed?: boolean;
		jobId?: string;
	}): void {
		const now = Date.now();
		const scope: VibeOwnerScope = {
			ownerId: record.ownerId,
			parentSessionId: "test-parent-session",
			parentSessionFile: null,
		};
		this.#records.set(scopeKey(scope, record.id), {
			id: record.id,
			cli: record.cli ?? "fast",
			...(record.role ? { role: record.role } : {}),
			ownerId: record.ownerId,
			parentSessionId: scope.parentSessionId,
			parentSessionFile: scope.parentSessionFile,
			agent: getBundledAgent("sonic")!,
			state: record.state ?? "running",
			createdAt: now,
			lastActivityAt: now,
			turn: record.jobId
				? { jobId: record.jobId, message: "test turn", startedAt: now, trace: [], toolCount: 0 }
				: undefined,
			queue: [],
			turnCount: 0,
			killed: record.killed ?? false,
			suspended: false,
			terminalPersisted: false,
			session: undefined,
			manager: undefined,
			turnJobIds: [],
			vibeWorker: undefined,
		});
	}

	readonly #records = new Map<string, VibeRecord>();
	readonly #scopeStates = new Map<string, VibeScopeState>();
	readonly #groups = new Map<string, VibeGroup>();
	readonly #groupWatchers = new Map<string, () => void>();
	readonly #blockingWaits = new WeakMap<AgentSessionHandle, Map<string, () => boolean>>();
	readonly #terminationTails = new Map<string, Promise<void>>();
	readonly #terminatedScopes = new Set<string>();
	#teardownGraceMs = VIBE_TEARDOWN_GRACE_MS;

	/** Override the teardown grace period for deterministic lifecycle tests. */
	setTeardownGraceForTesting(timeoutMs: number): void {
		this.#teardownGraceMs = Math.max(1, timeoutMs);
	}

	ownerScope(session: VibeParentSession): VibeOwnerScope {
		const parentSessionId = session.getSessionId?.();
		if (!parentSessionId) {
			throw new ToolError("Vibe sessions require a stable parent session id.");
		}
		const parentSessionFile = session.getSessionFile();
		return {
			ownerId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			parentSessionId,
			parentSessionFile: parentSessionFile ? path.resolve(parentSessionFile) : null,
		};
	}

	/** Re-open spawn admission after an explicit Vibe-mode entry. */
	activateScope(scope: VibeOwnerScope): void {
		this.#terminatedScopes.delete(scopeKey(scope, ""));
	}

	async #withTerminationLock<T>(scope: VibeOwnerScope, operation: () => Promise<T>): Promise<T> {
		const key = scopeKey(scope, "");
		const predecessor = this.#terminationTails.get(key) ?? Promise.resolve();
		const released = Promise.withResolvers<void>();
		const tail = predecessor.then(() => released.promise);
		this.#terminationTails.set(key, tail);
		await predecessor;
		try {
			return await operation();
		} finally {
			released.resolve();
			if (this.#terminationTails.get(key) === tail) this.#terminationTails.delete(key);
		}
	}

	#resolveWorker(session: VibeParentSession, cli: VibeCli): ResolvedVibeWorker {
		const agentName = VIBE_CLI_AGENT[cli];
		const agent = getBundledAgent(agentName);
		if (!agent) {
			throw new ToolError(`Bundled agent "${agentName}" for vibe workers is unavailable.`);
		}
		const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
		// Same contract as the task spawn path: the expansion discards the role
		// alias (`@task`, `@smol`), so patterns and role identity come from one
		// call — the child's inherited retry-fallback chain is keyed off the role.
		const { patterns, role } = resolveAgentModelSelection({
			settingsOverride: agentModelOverrides[agentName],
			agentModel: agent.model,
			settings: session.settings,
			activeModelPattern: session.getActiveModelString?.(),
			fallbackModelPattern: session.getModelString?.(),
		});
		return { agent, modelOverride: patterns, modelRole: role };
	}

	#resetTransientScopeState(scope: VibeOwnerScope): void {
		const state = this.#scopeStates.get(this.#scopeBase(scope));
		if (!state) return;
		state.messages = [];
		state.flow = [];
		state.workerSpawned = 0;
		state.workerTurns = 0;
		state.workerToolCalls = 0;
		state.directorToolCalls = 0;
		state.workerFailures = 0;
		state.limitHits = 0;
		state.workerBudget = undefined;
		state.directorWakeups = 0;
		state.workerWakeups = 0;
		state.wakeBudgetUsed = 0;
		state.usage = emptyUsageObservables();
		state.readonly = false;
		state.readonlyReason = undefined;
		state.strategy = { ...state.strategy, readonly: false, updatedAt: Date.now() };
	}

	#scopeBase(scope: VibeOwnerScope): string {
		return scopeKey(scope, "");
	}

	#resolveScope(input: VibeOwnerScope | VibeParentSession): VibeOwnerScope {
		if (isVibeOwnerScopeInput(input)) return input;
		return this.ownerScope(input);
	}

	#newScopeState(): VibeScopeState {
		const now = Date.now();
		return {
			strategy: {
				requested: DEFAULT_VIBE_STRATEGY,
				effective: DEFAULT_VIBE_STRATEGY,
				source: "default",
				updatedAt: now,
				readonly: false,
			},
			readonly: false,
			messages: [],
			flow: [],
			reports: new DirectorReports(),
			reportIndex: new Map(),
			workerSpawned: 0,
			workerTurns: 0,
			workerToolCalls: 0,
			directorToolCalls: 0,
			workerFailures: 0,
			limitHits: 0,
			workerBudget: undefined,
			directorWakeups: 0,
			workerWakeups: 0,
			wakeBudgetUsed: 0,
			usage: emptyUsageObservables(),
		};
	}

	#scopeState(input: VibeOwnerScope | VibeParentSession): VibeScopeState {
		const scope = this.#resolveScope(input);
		const key = this.#scopeBase(scope);
		let state = this.#scopeStates.get(key);
		if (!state) {
			state = this.#newScopeState();
			this.#scopeStates.set(key, state);
		}
		return state;
	}

	#strategySnapshot(state: VibeScopeState): VibeStrategyState {
		return { ...state.strategy, readonly: state.readonly };
	}

	/** Current strategy state for a Vibe scope (defaults to director; never global). */
	getStrategyState(input: VibeOwnerScope | VibeParentSession): VibeStrategyState {
		return this.#strategySnapshot(this.#scopeState(input));
	}

	/** Rendered director strategy instructions for this scope (all surfaces). */
	directorStrategyContext(input: VibeOwnerScope | VibeParentSession): string {
		return renderVibeStrategyInstructions(this.getStrategyState(input));
	}

	lookupStrategyState(input: VibeOwnerScope): VibeStrategyState | undefined {
		const state = this.#scopeStates.get(this.#scopeBase(input));
		return state ? this.#strategySnapshot(state) : undefined;
	}

	/** Per-scope read-only lock enforced on worker profiles and strategy mutations. */
	setReadOnlyLock(input: VibeOwnerScope | VibeParentSession, locked: boolean, options?: { reason?: string }): void {
		const state = this.#scopeState(input);
		state.readonly = locked;
		state.readonlyReason = locked ? options?.reason : undefined;
		state.strategy = {
			...state.strategy,
			readonly: locked,
			updatedAt: Date.now(),
		};
	}

	isReadOnlyLocked(input: VibeOwnerScope | VibeParentSession): boolean {
		return this.#scopeState(input).readonly;
	}

	/** Per-scope cap on workers spawned/delegated for a scope (compare safety). */
	setScopeWorkerBudget(input: VibeOwnerScope | VibeParentSession, maxWorkers: number | undefined): void {
		const state = this.#scopeState(input);
		if (maxWorkers === undefined) {
			state.workerBudget = undefined;
			return;
		}
		if (!Number.isInteger(maxWorkers) || maxWorkers < 0) {
			throw new ToolError("Worker budget must be a non-negative integer or undefined.");
		}
		state.workerBudget = maxWorkers;
	}

	getScopeWorkerBudget(input: VibeOwnerScope | VibeParentSession): number | undefined {
		return this.#scopeState(input).workerBudget;
	}

	/** Alias kept for hosts that model the lock as a scope readonly flag. */
	getScopeReadonly(input: VibeOwnerScope | VibeParentSession): boolean {
		return this.isReadOnlyLocked(input);
	}

	setScopeReadonly(input: VibeOwnerScope | VibeParentSession, readonly: boolean, reason?: string): void {
		this.setReadOnlyLock(input, readonly, reason ? { reason } : undefined);
	}

	/** Scope-local observable counters for status/compare/stats. */
	getStrategyObservables(input: VibeOwnerScope | VibeParentSession): VibeStrategyObservables {
		const state = this.#scopeState(input);
		const flow = { pending: 0, running: 0, done: 0, failed: 0, blocked: 0 };
		for (const task of state.flow) flow[task.state]++;
		const usage: VibeStrategyUsageObservables = { ...state.usage };
		return {
			workersSpawned: state.workerSpawned,
			workerTurns: state.workerTurns,
			workerToolCalls: state.workerToolCalls,
			directorToolCalls: state.directorToolCalls,
			workerFailures: state.workerFailures,
			limitHits: state.limitHits,
			wakeups: state.directorWakeups + state.workerWakeups,
			directorWakeups: state.directorWakeups,
			workerWakeups: state.workerWakeups,
			wakeBudgetUsed: state.wakeBudgetUsed,
			wakeBudgetLimit: VIBE_SWARM_WAKE_BUDGET,
			publicMessages: state.messages.length,
			flow,
			usage,
		};
	}

	/** Record a director-side Vibe tool call for observability. */
	noteDirectorToolCall(input: VibeOwnerScope | VibeParentSession): void {
		this.#scopeState(input).directorToolCalls += 1;
	}

	/** Bounded director report archive statistics for one parent scope. */
	getDirectorReportStats(session: VibeParentSession): DirectorReportStats {
		const scope = this.ownerScope(session);
		return this.#scopeState(scope).reports.stats();
	}

	/**
	 * Read or adjudicate an archived director report. Director strategy only;
	 * `read` stays available in plan/read-only scopes, while accept/reject reject
	 * plan/read-only locks, require a Builder report and external evidence, and
	 * persist one validated owner/parent verdict entry.
	 */
	async directorReport(
		session: ToolSession,
		args: { action: "read" | "accept" | "reject"; id: string; section?: string; evidence?: string },
	): Promise<string> {
		if (!isRecord(args)) throw new ToolError("Director report arguments must be an object.");
		const action = args.action;
		if (action !== "read" && action !== "accept" && action !== "reject") {
			throw new ToolError(`Unknown director report action "${String(action)}". Valid: read, accept, reject.`);
		}
		const id = this.#requireText(args.id, "Report id", 64);
		const scope = this.ownerScope(session);
		const state = this.#scopeState(scope);
		if (state.strategy.requested !== "director") {
			throw new ToolError("Director reports are available only in the director strategy.");
		}
		if (action === "read") {
			if (args.section !== undefined && typeof args.section !== "string") {
				throw new ToolError("Director report section must be a string.");
			}
			const section = args.section?.trim() || undefined;
			try {
				return state.reports.read(id, section);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new ToolError(
					`Cannot read director report "${id}" (unknown, expired, cross-scope, or invalid section): ${reason}`,
				);
			}
		}
		// Serialize check → journal → verdict under the scope lock so concurrent
		// accept/reject calls cannot persist opposing journal entries while awaiting.
		return this.#withTerminationLock(scope, async () => {
			if (session.getPlanModeState?.()?.enabled === true) {
				throw new ToolError(
					"Director report acceptance and rejection are unavailable in plan mode; use native plan approval.",
				);
			}
			if (state.readonly) {
				throw new ToolError(
					"Director report acceptance and rejection are unavailable while this scope is read-only locked.",
				);
			}
			const meta = state.reportIndex.get(id);
			if (!meta) {
				throw new ToolError(`Unknown, expired, or cross-scope director report "${id}".`);
			}
			if (meta.role !== "builder") {
				throw new ToolError(`Only Builder reports can be accepted or rejected; report "${id}" is ${meta.role}.`);
			}
			if (meta.verdict !== undefined) {
				throw new ToolError(`Director report "${id}" already has a one-time ${meta.verdict} verdict.`);
			}
			const evidence = this.#requireText(args.evidence, "Verdict evidence", DIRECTOR_VERDICT_EVIDENCE_MAX);
			try {
				state.reports.read(id);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new ToolError(`Unknown, expired, or cross-scope director report "${id}": ${reason}`);
			}
			const persisted = await this.#appendLifecycleEvent(
				session,
				{
					version: VIBE_LIFECYCLE_VERSION,
					id: meta.workerId,
					ownerId: scope.ownerId,
					parentSessionId: scope.parentSessionId,
					action: "report-verdict",
					reportId: id,
					decision: action,
					evidence,
					at: Date.now(),
				},
				scope.parentSessionFile,
			);
			if (scope.parentSessionFile && !persisted) {
				throw new ToolError("Vibe parent session changed before the report verdict could be persisted.");
			}
			try {
				state.reports.verdict(id, action, evidence);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new ToolError(`Cannot ${action} director report "${id}": ${reason}`);
			}
			meta.verdict = action;
			const verb = action === "accept" ? "Accepted" : "Rejected";
			return `${verb} Builder report \`${id}\` (worker \`${meta.workerId}\`, turn ${meta.turn}) with external evidence.`;
		});
	}

	/** Switch a scope strategy; slash commands only (director/swarm/flow). */
	async setStrategy(
		input: VibeOwnerScope | VibeParentSession,
		strategy: VibeStrategy,
		options?: { source?: VibeStrategySource; reason?: string },
	): Promise<VibeStrategyState> {
		if (!isVibeStrategy(strategy)) {
			throw new ToolError(`Unknown Vibe strategy "${String(strategy)}". Valid: ${VIBE_STRATEGIES.join(", ")}.`);
		}
		const scope = this.#resolveScope(input);
		const state = this.#scopeState(scope);
		if (state.readonly) {
			throw new ToolError("Vibe strategy cannot change while this scope is read-only locked.");
		}
		const source = options?.source ?? "command";
		const now = Date.now();
		const next: VibeStrategyState = {
			requested: strategy,
			effective: strategy,
			source,
			reason: options?.reason,
			updatedAt: now,
			readonly: state.readonly,
		};
		if (!isVibeOwnerScopeInput(input) && scope.parentSessionFile && input.sessionManager) {
			const persisted = await this.#appendLifecycleEvent(
				input,
				{
					version: VIBE_LIFECYCLE_VERSION,
					id: "strategy",
					ownerId: scope.ownerId,
					parentSessionId: scope.parentSessionId,
					action: "strategy",
					strategy: next.requested,
					...(options?.reason ? { reason: options.reason } : {}),
					at: now,
				},
				scope.parentSessionFile,
			);
			if (!persisted) throw new ToolError("Vibe parent session changed before strategy could be persisted.");
		}
		state.strategy = next;
		return this.#strategySnapshot(state);
	}

	#requireStrategy(
		input: VibeOwnerScope | VibeParentSession,
		strategy: "swarm" | "flow",
		feature: string,
	): VibeScopeState {
		const state = this.#scopeState(input);
		if (state.strategy.requested !== strategy) {
			throw new ToolError(
				`Vibe strategy "${state.strategy.requested}" does not enable ${feature}. Use /vibe-${strategy}.`,
			);
		}
		return state;
	}

	/** Clear every scope-local store for one scope (compare/tests cleanup). */
	disposeScope(input: VibeOwnerScope | VibeParentSession): void {
		const scope = this.#resolveScope(input);
		this.#scopeStates.delete(this.#scopeBase(scope));
		for (const group of this.#groups.values()) {
			if (group.scopeBase === this.#scopeBase(scope)) this.#dropUnusedGroup(group);
		}
		for (const [key, record] of this.#records) {
			if (matchesScope(record, scope)) this.#records.delete(key);
		}
	}

	#assertWorker(scope: VibeOwnerScope, workerId: string): VibeRecord {
		const record = this.#records.get(scopeKey(scope, workerId.trim()));
		if (!record || !matchesScope(record, scope)) {
			throw new ToolError(`Unknown Vibe worker "${workerId}" in this scope.`);
		}
		if (record.state === "dead" || record.killed) {
			throw new ToolError(`Vibe worker "${record.id}" is no longer live.`);
		}
		return record;
	}

	#requireText(value: unknown, field: string, max: number): string {
		if (typeof value !== "string" || !value.trim()) throw new ToolError(`${field} must not be empty.`);
		const trimmed = value.trim();
		if (trimmed.length > max) throw new ToolError(`${field} exceeds ${max} characters.`);
		return trimmed;
	}

	#optionalText(value: unknown, field: string, max: number): string | undefined {
		if (value === undefined) return undefined;
		if (typeof value !== "string") throw new ToolError(`${field} must be a string.`);
		const trimmed = value.trim();
		if (!trimmed) return undefined;
		if (trimmed.length > max) throw new ToolError(`${field} exceeds ${max} characters.`);
		return trimmed;
	}

	#deliverPublicMessage(
		scope: VibeOwnerScope,
		target: VibeRecord,
		message: VibePublicMessage,
	): "turn" | "steered" | "queued" {
		const session = target.session ?? this.#records.get(scopeKey(scope, target.id))?.session;
		const manager = target.manager ?? session?.asyncJobManager;
		const text = prompt.render(vibeSwarmMessageTemplate, {
			id: message.id,
			from: message.from,
			text: message.text,
		});
		const registered = this.#registeredAgent(target);
		if (target.turn) {
			const live = registered?.session;
			if (live?.isStreaming && !target.turn.settling) {
				void live.steer(text, undefined, { attribution: "agent" });
				return "steered";
			}
			target.queue.push(text);
			return "queued";
		}
		if (!session || !manager) {
			throw new ToolError(`Vibe worker "${target.id}" cannot be woken without a live event session.`);
		}
		if (!registered || (registered.status !== "idle" && registered.status !== "parked")) {
			throw new ToolError(`Vibe worker "${target.id}" no longer resolves to this parent session.`);
		}
		this.#registerTurnJob(session, manager, target, text, { first: false });
		return "turn";
	}

	/** Worker directed public message in a swarm scope; wakes the addressed worker within budget. */
	sendPublicMessage(scope: VibeOwnerScope, fromId: string, input: { to: string; text: string }): VibePublicMessage {
		const sender = this.#assertWorker(scope, fromId);
		const state = this.#requireStrategy(scope, "swarm", "public messaging");
		if (input.to.trim() === "*") {
			throw new ToolError("Workers cannot broadcast; address one worker session id.");
		}
		const to = this.#requireText(input.to, "Message target", 120);
		const target = this.#records.get(scopeKey(scope, to));
		if (!target || !matchesScope(target, scope) || target.killed || target.state === "dead") {
			throw new ToolError(`Unknown live Vibe worker "${to}" in this scope.`);
		}
		if (target.id === sender.id) throw new ToolError("A worker cannot send a public message to itself.");
		if (state.wakeBudgetUsed >= VIBE_SWARM_WAKE_BUDGET) {
			throw new ToolError(`Swarm wake budget exhausted (${VIBE_SWARM_WAKE_BUDGET} public-message wakes per scope).`);
		}
		const text = this.#requireText(input.text, "Message text", 2000);
		const message: VibePublicMessage = {
			id: `msg-${Snowflake.next()}`,
			from: fromId,
			to,
			text,
			createdAt: Date.now(),
		};
		this.#deliverPublicMessage(scope, target, message);
		state.messages.push(message);
		state.wakeBudgetUsed += 1;
		state.workerWakeups += 1;
		return { ...message };
	}

	listPublicMessages(
		input: VibeOwnerScope | VibeParentSession,
		actorId?: string,
		filter?: { limit?: number; after?: number },
	): VibePublicMessage[] {
		const scope = this.#resolveScope(input);
		if (actorId !== undefined) this.#assertWorker(scope, actorId);
		this.#requireStrategy(scope, "swarm", "public messaging");
		const state = this.#scopeState(scope);
		const after = filter?.after ?? 0;
		const limit = Math.max(1, Math.min(100, Math.trunc(filter?.limit ?? 100)));
		return state.messages
			.filter(message => message.createdAt > after)
			.slice(-limit)
			.map(message => ({ ...message }));
	}

	#validateFlowTasks(
		existing: readonly VibeFlowTask[],
		tasks: readonly VibeFlowTaskInput[],
	): Array<{
		input: VibeFlowTaskInput;
		id: string;
		name?: string;
		prompt: string;
		dependsOn: string[];
		group?: string;
	}> {
		if (tasks.length === 0) throw new ToolError("At least one flow task is required.");
		const known = new Map<string, string[]>();
		for (const task of existing) known.set(task.id, [...task.dependsOn]);
		const batch: Array<{
			input: VibeFlowTaskInput;
			id: string;
			name?: string;
			prompt: string;
			dependsOn: string[];
			group?: string;
		}> = [];
		for (const [index, task] of tasks.entries()) {
			if (!task || typeof task !== "object") throw new ToolError(`Flow task[${index}] must be an object.`);
			const id = this.#requireText(task.id, `Flow task[${index}] id`, 48);
			if (!/^[A-Za-z0-9._-]+$/.test(id)) {
				throw new ToolError(`Flow task id "${id}" must match [A-Za-z0-9._-].`);
			}
			if (known.has(id)) throw new ToolError(`Duplicate flow task id "${id}".`);
			const prompt = this.#requireText(task.prompt, `Flow task "${id}" prompt`, 20000);
			const dependsOn = [
				...new Set(
					(task.dependsOn ?? []).map((dep, depIndex) =>
						this.#requireText(dep, `Flow task "${id}" dependency[${depIndex}]`, 48),
					),
				),
			];
			if (dependsOn.includes(id)) throw new ToolError(`Flow task "${id}" cannot depend on itself.`);
			const group = this.#optionalText(task.group, `Flow task "${id}" group`, 48);
			if (group !== undefined && !/^[A-Za-z0-9._-]+$/.test(group)) {
				throw new ToolError(`Flow task "${id}" group must match [A-Za-z0-9._-].`);
			}
			const name = this.#optionalText(task.name, `Flow task "${id}" name`, 48);
			known.set(id, dependsOn);
			batch.push({ input: task, id, ...(name ? { name } : {}), prompt, dependsOn, ...(group ? { group } : {}) });
		}
		for (const item of batch) {
			for (const dep of item.dependsOn) {
				if (!known.has(dep)) throw new ToolError(`Flow task "${item.id}" depends on unknown task "${dep}".`);
			}
		}
		// Kahn cycle detection over the combined graph.
		const indegree = new Map<string, number>();
		const dependents = new Map<string, string[]>();
		for (const id of known.keys()) {
			indegree.set(id, known.get(id)?.length ?? 0);
			dependents.set(id, []);
		}
		for (const [id, deps] of known) {
			for (const dep of deps) dependents.get(dep)?.push(id);
		}
		const queue = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id);
		let visited = 0;
		while (queue.length > 0) {
			const id = queue.shift()!;
			visited++;
			for (const child of dependents.get(id) ?? []) {
				const next = (indegree.get(child) ?? 0) - 1;
				indegree.set(child, next);
				if (next === 0) queue.push(child);
			}
		}
		if (visited !== known.size) throw new ToolError("Flow task dependency graph contains a cycle.");
		return batch;
	}

	#buildFlowPrompt(state: VibeScopeState, task: VibeFlowTask): string {
		const doneDeps = task.dependsOn
			.map(id => state.flow.find(item => item.id === id))
			.filter((item): item is VibeFlowTask => item !== undefined);
		if (doneDeps.length === 0) return task.prompt;
		const lines = doneDeps.map(dep => {
			const result = (dep.result ?? "").trim();
			const sliced = result.length > 1200 ? `${result.slice(0, 1200)}…` : result || "(no output)";
			return `- ${dep.id} (session ${dep.sessionId ?? "?"}): ${sliced}`;
		});
		return prompt.render(vibeFlowTaskTemplate, {
			prompt: task.prompt,
			dependencies: lines.join("\n"),
		});
	}

	async #startFlowTask(session: ToolSession, scope: VibeOwnerScope, task: VibeFlowTask): Promise<void> {
		const state = this.#scopeState(scope);
		const renderedPrompt = this.#buildFlowPrompt(state, task);
		task.state = "running";
		task.updatedAt = Date.now();
		try {
			const outcome = await this.#withTerminationLock(scope, () =>
				this.#spawnLocked(
					session,
					scope,
					{
						prompt: renderedPrompt,
						...(task.name ? { name: task.name } : {}),
						...(task.group ? { group: task.group } : {}),
					},
					{ flowTaskId: task.id },
				),
			);
			task.sessionId = outcome.id;
			task.updatedAt = Date.now();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			task.state = "failed";
			task.failure = reason;
			task.updatedAt = Date.now();
			this.#propagateFlowFailure(state, task.id, reason);
		}
	}

	#propagateFlowFailure(state: VibeScopeState, failedId: string, reason: string): void {
		const blocked = new Set<string>([failedId]);
		let changed = true;
		while (changed) {
			changed = false;
			for (const task of state.flow) {
				if (task.state !== "pending") continue;
				if (!task.dependsOn.some(dep => blocked.has(dep))) continue;
				task.state = "blocked";
				task.failure = `dependency ${failedId} failed: ${reason}`;
				task.updatedAt = Date.now();
				blocked.add(task.id);
				changed = true;
			}
		}
	}

	async #startReadyFlowTasks(session: ToolSession, scope: VibeOwnerScope): Promise<void> {
		const state = this.#scopeState(scope);
		const byId = new Map(state.flow.map(task => [task.id, task]));
		for (const task of state.flow) {
			if (task.state !== "pending") continue;
			if (!task.dependsOn.every(dep => byId.get(dep)?.state === "done")) continue;
			await this.#startFlowTask(session, scope, task);
		}
	}

	/** Add a validated flow task DAG; ready tasks spawn immediately and dependents inherit results. */
	async addFlowTasks(session: ToolSession, tasks: readonly VibeFlowTaskInput[]): Promise<VibeFlowTask[]> {
		const scope = this.#resolveScope(session);
		const state = this.#requireStrategy(scope, "flow", "flow tasks");
		const batch = this.#validateFlowTasks(state.flow, tasks);
		const now = Date.now();
		const added: VibeFlowTask[] = batch.map(item => ({
			id: item.id,
			prompt: item.prompt,
			...(item.name ? { name: item.name } : {}),
			dependsOn: [...item.dependsOn],
			...(item.group ? { group: item.group } : {}),
			state: "pending",
			createdAt: now,
			updatedAt: now,
		}));
		state.flow.push(...added);
		await this.#startReadyFlowTasks(session, scope);
		return added.map(task => ({ ...task, dependsOn: [...task.dependsOn] }));
	}

	listFlowTasks(input: VibeOwnerScope | VibeParentSession, actorId?: string): VibeFlowTask[] {
		const scope = this.#resolveScope(input);
		if (actorId !== undefined) this.#assertWorker(scope, actorId);
		this.#requireStrategy(scope, "flow", "flow tasks");
		return this.#scopeState(scope).flow.map(task => ({ ...task, dependsOn: [...task.dependsOn] }));
	}

	async quiesceScope(input: VibeOwnerScope | VibeParentSession): Promise<void> {
		const scope = this.#resolveScope(input);
		const records = [...this.#records.values()].filter(record => matchesScope(record, scope));
		if (records.length === 0) return;
		const managers = new Set<AsyncJobManagerApi>();
		const settledJobs: Promise<unknown>[] = [];
		const canceledJobIds: string[] = [];
		for (const record of records) {
			record.queue.length = 0;
			record.quiescing = true;
			const manager = record.manager ?? record.session?.asyncJobManager;
			if (manager) managers.add(manager);
			if (record.turn) {
				const jobId = record.turn.jobId;
				canceledJobIds.push(jobId);
				if (manager) {
					manager.cancel(jobId, { ownerId: record.ownerId });
					const job = manager.getJob(jobId);
					if (job) settledJobs.push(job.promise);
				}
			}
			for (const jobId of record.turnJobIds) canceledJobIds.push(jobId);
		}
		const deadline = Date.now() + this.#teardownGraceMs;
		const remaining = Math.max(1, deadline - Date.now());
		if (settledJobs.length > 0) {
			const timeout = Promise.withResolvers<void>();
			const timer = setTimeout(timeout.resolve, remaining);
			timer.unref?.();
			try {
				await Promise.race([Promise.allSettled(settledJobs), timeout.promise]);
			} finally {
				clearTimeout(timer);
			}
		}
		for (const manager of managers) {
			manager.consumeJobResults(canceledJobIds);
			// A cancelled job that settled before cancel could still hold a strict group wave member.
			manager.acknowledgeDeliveries(canceledJobIds);
		}
		for (const record of records) {
			record.quiescing = false;
			if (!record.turn || !canceledJobIds.includes(record.turn.jobId)) continue;
			record.turn = undefined;
			record.live = undefined;
			record.lastActivityAt = Date.now();
			if (!record.killed && record.state !== "dead") record.state = "idle";
		}
	}

	async #appendLifecycleEvent(
		session: VibeParentSession,
		event: VibeLifecycleEvent,
		expectedParentSessionFile: string | null,
	): Promise<boolean> {
		if (!expectedParentSessionFile || !session.sessionManager) return false;
		const matchesCurrentScope = (): boolean => {
			const currentSessionFile = session.getSessionFile();
			return (
				session.getSessionId?.() === event.parentSessionId &&
				(session.getAgentId?.() ?? MAIN_AGENT_ID) === event.ownerId &&
				currentSessionFile !== null &&
				path.resolve(currentSessionFile) === expectedParentSessionFile
			);
		};
		if (!matchesCurrentScope()) return false;
		await session.sessionManager.ensureOnDisk();
		if (!matchesCurrentScope()) return false;
		session.sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, event);
		await session.sessionManager.flush();
		return true;
	}

	#eventBase(record: VibeRecord): VibeLifecycleBase {
		return {
			version: VIBE_LIFECYCLE_VERSION,
			id: record.id,
			ownerId: record.ownerId,
			parentSessionId: record.parentSessionId,
		};
	}

	async #appendTombstone(
		session: VibeParentSession,
		record: VibeRecord,
		reason: VibeTombstoneReason,
	): Promise<boolean> {
		return this.#appendLifecycleEvent(
			session,
			{
				...this.#eventBase(record),
				action: "tombstone",
				reason,
			},
			record.parentSessionFile,
		);
	}

	#hasInMemoryTombstone(session: VibeParentSession, record: VibeRecord): boolean {
		let terminalReason: VibeTombstoneReason | undefined;
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (
				!event ||
				event.id !== record.id ||
				event.ownerId !== record.ownerId ||
				event.parentSessionId !== record.parentSessionId
			) {
				continue;
			}
			if (event.action === "tombstone") terminalReason = event.reason;
			else if (event.action === "tombstone-revoked" && terminalReason === "mode-exit") terminalReason = undefined;
		}
		return terminalReason !== undefined;
	}

	async #persistModeExit(
		session: VibeParentSession,
		scope: VibeOwnerScope,
		records: readonly VibeRecord[],
	): Promise<void> {
		const pending = records.filter(record => !record.terminalPersisted);
		const sessionManager = session.sessionManager;
		if (!sessionManager) {
			if (pending.some(record => record.childSessionFile)) {
				throw new ToolError("Vibe mode exit cannot persist worker tombstones without the parent session manager.");
			}
			for (const record of pending) record.terminalPersisted = true;
			return;
		}
		const currentScope = this.ownerScope(session);
		if (
			currentScope.ownerId !== scope.ownerId ||
			currentScope.parentSessionId !== scope.parentSessionId ||
			currentScope.parentSessionFile !== scope.parentSessionFile
		) {
			throw new ToolError("Vibe parent session changed before mode exit could be persisted.");
		}
		const parentSessionFile = currentScope.parentSessionFile;
		const persistedPending = pending.filter(record => record.childSessionFile !== undefined);
		for (const record of persistedPending) {
			if (
				!parentSessionFile ||
				path.resolve(parentSessionFile.slice(0, -6), `${record.id}.jsonl`) !== record.childSessionFile
			) {
				throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
			}
		}
		const appendEntriesAtomically = sessionManager.appendEntriesAtomically;
		if (!appendEntriesAtomically) {
			throw new ToolError("Vibe mode exit requires atomic parent-session persistence.");
		}
		await appendEntriesAtomically.call(sessionManager, () => {
			for (const record of persistedPending) {
				sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					...this.#eventBase(record),
					action: "tombstone",
					reason: "mode-exit",
				});
			}
			sessionManager.appendModeChange?.("none");
		});
		for (const record of pending) record.terminalPersisted = true;
	}

	#manager(session: ToolSession): AsyncJobManagerApi {
		const manager = session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Vibe sessions require async execution (no background job manager is available).");
		}
		return manager;
	}

	#ensureGroupWatcher(session: ToolSession, scopeBase: string): boolean {
		if (this.#groupWatchers.has(scopeBase)) return true;
		const handle = session.getAgentSession?.();
		if (!handle || typeof handle.subscribe !== "function" || handle.isStreaming === false) return false;
		let unsubscribe: (() => void) | undefined;
		try {
			unsubscribe = handle.subscribe(event => {
				if (event.type !== "turn_end" && event.type !== "agent_end" && event.type !== "agent_pause") return;
				this.#sealGroups(scopeBase);
			});
		} catch (error) {
			logger.warn("vibe: failed to watch parent turn boundary for delivery group", {
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
		if (typeof unsubscribe !== "function") return false;
		this.#groupWatchers.set(scopeBase, unsubscribe);
		return true;
	}

	#pruneGroupWatcher(scopeBase: string): void {
		for (const group of this.#groups.values()) {
			if (group.scopeBase === scopeBase) return;
		}
		const unsubscribe = this.#groupWatchers.get(scopeBase);
		if (!unsubscribe) return;
		this.#groupWatchers.delete(scopeBase);
		try {
			unsubscribe();
		} catch (error) {
			logger.warn("vibe: failed to release group turn watcher", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#resolveGroup(
		session: ToolSession,
		scope: VibeOwnerScope,
		name: string,
		manager: AsyncJobManagerApi,
	): { group: VibeGroup; created: boolean } | undefined {
		const key = scopeKey(scope, `group:${name}`);
		const current = this.#groups.get(key);
		if (current) return { group: current, created: false };
		const scopeBase = scopeKey(scope, "");
		if (!this.#ensureGroupWatcher(session, scopeBase)) return undefined;
		const group: VibeGroup = {
			key,
			scopeBase,
			ownerId: scope.ownerId,
			manager,
			deliveryGroup: `${STRICT_DELIVERY_GROUP_PREFIX}vibe:${crypto.randomUUID()}`,
		};
		this.#groups.set(key, group);
		return { group, created: true };
	}

	#dropUnusedGroup(group: VibeGroup): void {
		if (this.#groups.get(group.key) === group) this.#groups.delete(group.key);
		this.#pruneGroupWatcher(group.scopeBase);
	}

	#sealGroup(group: VibeGroup): void {
		group.manager.sealDeliveryGroup(group.ownerId, group.deliveryGroup);
		if (this.#groups.get(group.key) === group) this.#groups.delete(group.key);
		this.#pruneGroupWatcher(group.scopeBase);
	}

	#sealGroups(scopeBase: string): void {
		for (const group of this.#groups.values()) {
			if (group.scopeBase !== scopeBase) continue;
			this.#sealGroup(group);
		}
		this.#pruneGroupWatcher(scopeBase);
	}

	#record(scope: VibeOwnerScope, id: string): VibeRecord {
		const record = this.#records.get(scopeKey(scope, id.trim()));
		if (!record || !matchesScope(record, scope)) {
			const roster = this.#listIds(scope);
			throw new ToolError(
				`Unknown vibe session "${id}".${roster.length > 0 ? ` Active sessions: ${roster.join(", ")}` : " No sessions — spawn one with vibe_spawn."}`,
			);
		}
		return record;
	}

	#registeredAgent(record: VibeRecord): AgentRef | undefined {
		const ref = AgentRegistry.global().get(record.id);
		if (ref?.kind !== "sub" || ref.parentId !== record.ownerId) return undefined;
		if (record.childSessionFile && ref.sessionFile !== record.childSessionFile) return undefined;
		return ref;
	}

	#listIds(scope: VibeOwnerScope): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope) && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	/** Ids of every live worker owned by `ownerId`, across all parent scopes (status-line tok/s aggregation). */
	listIdsByOwner(ownerId: string): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (record.ownerId === ownerId && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	/**
	 * Live screen snapshots for rich rendering (the "TV wall"): one entry per
	 * session in creation order, carrying the in-flight turn's trace, current
	 * tool, and streamed text tail. All strings are one-line sanitized here so
	 * renderers can print them verbatim.
	 */
	screens(input: VibeOwnerScope | VibeParentSession, ids?: string[]): VibeScreenSnapshot[] {
		const scope = this.#resolveScope(input);
		const wanted = ids?.length ? new Set(ids.map(id => id.trim())) : undefined;
		const records: VibeRecord[] = [];
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope)) continue;
			if (wanted && !wanted.has(record.id)) continue;
			records.push(record);
		}
		// Stable TV-wall ordering: spawn order, not activity order.
		records.sort((a, b) => a.createdAt - b.createdAt);
		return records.map(record => ({
			id: record.id,
			cli: record.cli,
			...(record.role ? { role: record.role } : {}),
			state: record.state,
			killed: record.killed,
			model: record.resolvedModel,
			turns: record.turnCount,
			queued: record.queue.length,
			turnStartedAt: record.turn?.startedAt,
			turnMessage: record.turn ? firstLine(record.turn.message, 80) : undefined,
			currentTool: record.live?.currentTool,
			currentToolArgs: record.live?.currentToolArgs ? firstLine(record.live.currentToolArgs, 60) : undefined,
			lastIntent: record.live?.lastIntent ? firstLine(record.live.lastIntent, 80) : undefined,
			trace: record.turn
				? record.turn.trace
						.slice(-6)
						.map(entry => firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX))
				: [],
			outputTail: (record.live?.outputTail ?? []).map(line => firstLine(line, 100)),
			lastActivity: record.lastActivity,
			lastActivityAt: record.lastActivityAt,
		}));
	}

	/** Scope-addressed alias of {@link screens} for stats/compare callers without a ToolSession. */
	screensForScope(input: VibeOwnerScope | VibeParentSession, ids?: string[]): VibeScreenSnapshot[] {
		return this.screens(input, ids);
	}

	#persistedIds(session: VibeParentSession, scope: VibeOwnerScope): Set<string> {
		const ids = new Set<string>();
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (
				event &&
				event.action !== "strategy" &&
				event.ownerId === scope.ownerId &&
				event.parentSessionId === scope.parentSessionId
			) {
				ids.add(event.id);
			}
		}
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope)) ids.add(record.id);
		}
		return ids;
	}

	async #resolvePersistedChild(
		parentSessionFile: string,
		spawn: VibeSpawnLifecycleEvent,
		sessionStorage: SessionStorage | undefined,
		options?: { requireAgentMatch?: boolean },
	): Promise<string | undefined> {
		if (options?.requireAgentMatch !== false && spawn.agent !== VIBE_CLI_AGENT[spawn.cli]) return undefined;
		if (!/^[A-Za-z0-9_-]+$/.test(spawn.id) || spawn.childSessionFile !== `${spawn.id}.jsonl`) return undefined;
		const artifactsDir = path.resolve(parentSessionFile.slice(0, -6));
		const childSessionFile = path.resolve(artifactsDir, spawn.childSessionFile);
		const relative = path.relative(artifactsDir, childSessionFile);
		if (!relative || path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`) || relative === "..") {
			return undefined;
		}
		try {
			const persisted = await SessionManager.peekSessionInit(childSessionFile, sessionStorage);
			return persisted?.init ? childSessionFile : undefined;
		} catch {
			return undefined;
		}
	}

	#trackAgentRelease(id: string, ref: AgentRef, action: "detach" | "release"): TrackedVibeTeardown {
		return trackVibeTeardown(AgentLifecycleManager.global().release(id, ref), error => {
			logger.warn(`vibe: failed to ${action} worker session`, {
				id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	#finishAgentRelease(id: string, ref: AgentRef, task: TrackedVibeTeardown, action: "detach" | "release"): void {
		if (task.status() === "settled") return;
		if (task.status() === "pending") {
			logger.warn(`vibe: timed out waiting to ${action} worker session; detaching registry ref`, { id });
		}
		AgentRegistry.global().unregister(id, ref);
	}

	async #releaseRefWithinDeadline(
		id: string,
		ref: AgentRef,
		deadline: number,
		action: "detach" | "release",
	): Promise<void> {
		const task = this.#trackAgentRelease(id, ref, action);
		await waitForVibeTeardown([task], deadline);
		this.#finishAgentRelease(id, ref, task, action);
	}

	#trackJobSettlement(record: VibeRecord, job: AsyncJob): TrackedVibeTeardown {
		return trackVibeTeardown(job.promise, error => {
			logger.warn("vibe: cancelled worker turn cleanup failed", {
				id: record.id,
				jobId: job.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	async #markTerminalRef(
		id: string,
		ownerId: string,
		childSessionFile: string,
		sessionStorage: SessionStorage | undefined,
		expected?: AgentRef | null,
		teardownDeadline?: number,
	): Promise<void> {
		const registry = AgentRegistry.global();
		const existing = registry.get(id);
		if (expected !== undefined && existing !== undefined && existing !== expected) return;
		if (
			existing &&
			(existing.kind !== "sub" ||
				existing.parentId !== ownerId ||
				existing.sessionFile !== childSessionFile ||
				agentTranscriptStorage(existing) !== sessionStorage)
		) {
			return;
		}
		if (existing?.status === "aborted" && !existing.session) return;
		if (existing && !registry.setStatus(id, "aborted", existing)) return;
		if (existing && teardownDeadline !== undefined) {
			await this.#releaseRefWithinDeadline(id, existing, teardownDeadline, "release");
		} else if (existing && AgentLifecycleManager.global().has(id, existing)) {
			await AgentLifecycleManager.global().release(id, existing);
		} else if (existing?.session) {
			await existing.session.dispose();
		}
		const current = registry.get(id);
		if (current && current !== existing) return;
		if (current) registry.unregister(id, current);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: ownerId,
			session: null,
			sessionFile: childSessionFile,
			sessionStorage,
			status: "aborted",
		});
	}

	/** Reconcile resumable and terminal workers from the persisted parent journal. */
	async rehydrate(session: VibeParentSession): Promise<number> {
		const sessionFile = session.getSessionFile();
		const sessionManager = session.sessionManager;
		if (!sessionFile || !sessionManager) return 0;
		const sessionStorage = customSessionStorage(sessionManager.getStorage?.());
		const scope = this.ownerScope(session);
		const allSpawns = new Map<string, VibeSpawnLifecycleEvent>();
		const terminalIntents = new Map<string, VibeTombstoneReason>();
		let persistedStrategy: VibeStrategy | undefined;
		let invalidStrategy = false;
		for (const entry of sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (!event) {
				const raw =
					typeof entry.data === "object" && entry.data !== null
						? (entry.data as Record<string, unknown>)
						: undefined;
				if (
					raw?.action === "strategy" &&
					raw.ownerId === scope.ownerId &&
					raw.parentSessionId === scope.parentSessionId
				) {
					persistedStrategy = undefined;
					invalidStrategy = true;
				}
				continue;
			}
			if (event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			if (event.action === "spawn") allSpawns.set(event.id, event);
			else if (event.action === "tombstone") terminalIntents.set(event.id, event.reason);
			else if (event.action === "strategy") {
				persistedStrategy = event.strategy;
				invalidStrategy = false;
			} else if (event.action === "tombstone-revoked" && terminalIntents.get(event.id) === "mode-exit") {
				terminalIntents.delete(event.id);
			}
		}
		if (persistedStrategy || invalidStrategy) {
			const state = this.#scopeState(scope);
			const strategy = persistedStrategy ?? DEFAULT_VIBE_STRATEGY;
			state.strategy = {
				requested: strategy,
				effective: strategy,
				source: "restored",
				reason: persistedStrategy ? "restored" : "removed strategy fallback",
				updatedAt: Date.now(),
				readonly: state.readonly,
			};
		}

		const candidates = new Map<string, VibeRestoreCandidate>();
		for (const entry of sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (!event || event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			const eventTime = Date.parse(entry.timestamp);
			if (event.action === "spawn") {
				candidates.set(event.id, {
					spawn: event,
					turnCount: 0,
					lastActivityAt: Number.isFinite(eventTime) ? eventTime : event.createdAt,
					inFlight: false,
				});
				continue;
			}
			const candidate = candidates.get(event.id);
			if (!candidate) continue;
			candidate.lastActivityAt = Number.isFinite(eventTime) ? eventTime : candidate.lastActivityAt;
			if (event.action === "turn-started" && event.turn >= candidate.turnCount) {
				candidate.turnCount = event.turn;
				candidate.inFlight = true;
			} else if (event.action === "turn-settled" && event.turn >= candidate.turnCount) {
				candidate.turnCount = event.turn;
				candidate.inFlight = false;
			} else if (event.action === "tombstone") {
				candidate.tombstoneReason = event.reason;
			} else if (event.action === "tombstone-revoked" && candidate.tombstoneReason === "mode-exit") {
				candidate.tombstoneReason = undefined;
			}
		}

		for (const id of terminalIntents.keys()) {
			const spawn = allSpawns.get(id);
			if (!spawn) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, sessionStorage, {
				requireAgentMatch: false,
			});
			if (!childSessionFile) continue;
			await this.#markTerminalRef(id, scope.ownerId, childSessionFile, sessionStorage);
			this.#records.delete(scopeKey(scope, id));
		}

		let restored = 0;
		for (const candidate of candidates.values()) {
			const { spawn } = candidate;
			if (candidate.tombstoneReason || terminalIntents.has(spawn.id) || candidate.turnCount < 1) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, sessionStorage);
			if (!childSessionFile) continue;
			const key = scopeKey(scope, spawn.id);
			if (this.#records.has(key)) continue;
			const existing = AgentRegistry.global().get(spawn.id);
			const existingIsResumable =
				existing?.kind === "sub" &&
				existing.parentId === scope.ownerId &&
				existing.sessionFile === childSessionFile &&
				agentTranscriptStorage(existing) === sessionStorage &&
				(existing.status === "idle" || existing.status === "parked");
			const blockedByCollision = Boolean(existing && !existingIsResumable);
			const { agent, modelOverride, modelRole } = this.#resolveWorker(session, spawn.cli);
			if (!existing) {
				AgentRegistry.global().register({
					id: spawn.id,
					displayName: spawn.id,
					kind: "sub",
					parentId: scope.ownerId,
					session: null,
					sessionFile: childSessionFile,
					sessionStorage,
					status: "parked",
				});
			}
			this.#records.set(key, {
				id: spawn.id,
				cli: spawn.cli,
				role: spawn.role,
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				parentSessionFile: scope.parentSessionFile,
				childSessionFile,
				sessionStorage,
				agent,
				modelOverride,
				modelRole,
				state: "idle",
				createdAt: spawn.createdAt,
				lastActivityAt: candidate.lastActivityAt,
				lastActivity: blockedByCollision
					? "blocked by an agent id collision"
					: candidate.inFlight
						? `turn ${candidate.turnCount} interrupted by process restart`
						: undefined,
				queue: [],
				turnCount: candidate.turnCount,
				killed: false,
				suspended: false,
				terminalPersisted: false,
				turnJobIds: [],
			});
			restored++;
		}
		this.#replayDirectorReports(sessionManager.getBranch(), scope);
		return restored;
	}

	/** Validate public spawn arguments (strict fields; director-only role/reports; builder start gate). */
	#validateSpawnArgs(
		session: ToolSession,
		scope: VibeOwnerScope,
		raw: unknown,
	): { args: VibeSpawnArgs; extra?: VibeSpawnExtra } {
		if (!isRecord(raw)) throw new ToolError("Vibe spawn arguments must be an object.");
		for (const key of Object.keys(raw)) {
			if (!Object.hasOwn(VIBE_SPAWN_ARG_KEYS, key)) {
				throw new ToolError(`Unknown vibe_spawn field "${key}"; role/reports aliases are not accepted.`);
			}
		}
		if (typeof raw.prompt !== "string" || raw.prompt.trim().length === 0) {
			throw new ToolError("Vibe spawn prompt must not be empty.");
		}
		if (raw.name !== undefined && typeof raw.name !== "string") {
			throw new ToolError("Vibe spawn name must be a string.");
		}
		if (raw.group !== undefined && typeof raw.group !== "string") {
			throw new ToolError("Vibe spawn group must be a string.");
		}
		const state = this.#scopeState(scope);
		const director = state.strategy.requested === "director";
		const role = raw.role;
		const reports = raw.reports;
		const hasRole = role !== undefined;
		const hasReports = reports !== undefined;
		if (!director && (hasRole || hasReports)) {
			throw new ToolError("vibe_spawn role/reports are available only in the director strategy.");
		}
		if (hasRole && !isDirectorRole(role)) {
			throw new ToolError(`Unknown Vibe worker role "${String(role)}". Valid: ${DIRECTOR_ROLES.join(", ")}.`);
		}
		let reportIds: string[] | undefined;
		if (hasReports) {
			if (!Array.isArray(reports)) throw new ToolError("vibe_spawn reports must be an array of report ids.");
			const unique: string[] = [];
			const seen = new Set<string>();
			for (const [index, value] of reports.entries()) {
				if (typeof value !== "string") {
					throw new ToolError(`vibe_spawn reports[${index}] must be a string report id.`);
				}
				const id = value.trim();
				if (!id || id.length > 64) {
					throw new ToolError(`vibe_spawn reports[${index}] must be a non-empty report id.`);
				}
				if (seen.has(id)) continue;
				seen.add(id);
				unique.push(id);
			}
			if (unique.length > VIBE_DIRECTOR_BRIEF_MAX_REPORTS) {
				throw new ToolError(
					`At most ${VIBE_DIRECTOR_BRIEF_MAX_REPORTS} reports may be selected for a worker brief.`,
				);
			}
			reportIds = unique;
		}
		if (role === "builder" && (state.readonly || session.getPlanModeState?.()?.enabled === true)) {
			throw new ToolError(
				"Builder workers can only be started explicitly while this scope is not read-only locked and not in plan mode.",
			);
		}
		const selectedReports = reportIds ? this.#resolveBriefReports(state, reportIds) : undefined;
		const args: VibeSpawnArgs = {
			prompt: raw.prompt,
			...(typeof raw.name === "string" ? { name: raw.name } : {}),
			...(typeof raw.group === "string" ? { group: raw.group } : {}),
			...(isDirectorRole(role) ? { role } : {}),
			...(reportIds ? { reports: reportIds } : {}),
		};
		return { args, ...(selectedReports ? { extra: { selectedReports } } : {}) };
	}

	/** Resolve director-selected same-scope report snapshots; bounds count and total size. */
	#resolveBriefReports(state: VibeScopeState, ids: readonly string[]): VibeBriefReport[] {
		let total = 0;
		const selected: VibeBriefReport[] = [];
		for (const id of ids) {
			const meta = state.reportIndex.get(id);
			if (!meta) {
				throw new ToolError(`Unknown, expired, or cross-scope director report "${id}".`);
			}
			let content: string;
			try {
				content = state.reports.read(id);
			} catch {
				throw new ToolError(`Unknown, expired, or cross-scope director report "${id}".`);
			}
			total += content.length;
			if (total > VIBE_DIRECTOR_BRIEF_MAX_REPORT_CHARS) {
				throw new ToolError(
					`Selected director reports exceed the ${VIBE_DIRECTOR_BRIEF_MAX_REPORT_CHARS}-character brief limit.`,
				);
			}
			selected.push({ id, workerId: meta.workerId, turn: meta.turn, role: meta.role, content });
		}
		return selected;
	}

	/** Render the role/reports/handoff brief prepended to a worker's first prompt. */
	#renderDirectorBrief(
		role: DirectorRole | undefined,
		promptText: string,
		selectedReports: readonly VibeBriefReport[],
		handoff?: VibeBriefHandoff,
	): string {
		return prompt.render(vibeDirectorBriefTemplate, {
			prompt: promptText,
			hasRole: role !== undefined,
			isExplorer: role === "explorer",
			isReviewer: role === "reviewer",
			isBuilder: role === "builder",
			reports: selectedReports,
			hasReports: selectedReports.length > 0,
			handoff: handoff ?? { fromWorkerId: "", reason: "", facts: "" },
			hasHandoff: handoff !== undefined,
		});
	}

	/** Spawn a persistent worker session and start its first turn in the background. */
	async spawn(session: ToolSession, args: VibeSpawnArgs): Promise<VibeSpawnOutcome> {
		const scope = this.ownerScope(session);
		return this.#withTerminationLock(scope, () => {
			const validated = this.#validateSpawnArgs(session, scope, args);
			return this.#spawnLocked(session, scope, validated.args, validated.extra);
		});
	}

	async #spawnLocked(
		session: ToolSession,
		scope: VibeOwnerScope,
		args: VibeSpawnArgs,
		extra?: VibeSpawnExtra,
	): Promise<VibeSpawnOutcome> {
		if (this.#terminatedScopes.has(scopeKey(scope, ""))) {
			throw new ToolError("Vibe mode has exited; enter Vibe mode again before spawning a worker.");
		}
		const scopeState = this.#scopeState(scope);
		if (scopeState.workerBudget !== undefined && scopeState.workerSpawned >= scopeState.workerBudget) {
			scopeState.limitHits += 1;
			throw new ToolError(`Vibe compare worker budget exceeded (${scopeState.workerBudget}).`);
		}
		scopeState.workerSpawned += 1;
		let spawnCounted = true;
		let record: VibeRecord;
		let childSessionName: string;
		let childSessionFile: string | undefined;
		let key: string;
		let groupName: string | undefined;
		let manager: AsyncJobManagerApi;
		let createdAt: number;
		let workerTask: string;
		const role = args.role ?? extra?.role;
		const selectedReports = extra?.selectedReports ?? [];
		const handoff = extra?.handoff;
		try {
			if (args.group !== undefined) {
				groupName = args.group.trim();
				if (!groupName) throw new ToolError("Vibe group name must not be empty.");
			}
			workerTask =
				role !== undefined || selectedReports.length > 0 || handoff !== undefined
					? this.#renderDirectorBrief(role, args.prompt, selectedReports, handoff)
					: args.prompt;
			const cli: VibeCli = "good";
			manager = this.#manager(session);
			const { agent, modelOverride, modelRole } = this.#resolveWorker(session, cli);
			if (!session.agentOutputManager) {
				session.agentOutputManager = new AgentOutputManager(session.getArtifactsDir ?? (() => null), {
					sessionStorage: session.sessionManager?.getStorage?.(),
					settings: session.settings,
				});
			}
			const reservedIds = this.#persistedIds(session, scope);
			for (const ref of AgentRegistry.global().list()) reservedIds.add(ref.id);
			await session.agentOutputManager.reserve(reservedIds);
			const id = await session.agentOutputManager.allocate(args.name);
			const parentSessionFile = scope.parentSessionFile;
			childSessionName = `${id}.jsonl`;
			childSessionFile = parentSessionFile
				? path.resolve(parentSessionFile.slice(0, -6), childSessionName)
				: undefined;
			createdAt = Date.now();
			record = {
				id,
				cli,
				...(role ? { role } : {}),
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				parentSessionFile,
				childSessionFile,
				sessionStorage: childSessionFile ? customSessionStorage(session.sessionManager?.getStorage?.()) : undefined,
				agent,
				modelOverride,
				modelRole,
				state: "starting",
				createdAt,
				lastActivityAt: createdAt,
				queue: [],
				turnCount: 0,
				killed: false,
				suspended: false,
				terminalPersisted: false,
				...(extra?.flowTaskId ? { flowTaskId: extra.flowTaskId } : {}),
				session,
				manager,
				turnJobIds: [],
			};
			record.vibeWorker = this.#workerAccess(session, scope, record);
			key = scopeKey(scope, record.id);
			this.#records.set(key, record);
		} catch (error) {
			scopeState.workerSpawned = Math.max(0, scopeState.workerSpawned - 1);
			spawnCounted = false;
			throw error;
		}
		let spawnPersisted = false;
		try {
			if (childSessionFile) {
				spawnPersisted = await this.#appendLifecycleEvent(
					session,
					{
						...this.#eventBase(record),
						action: "spawn",
						cli: record.cli,
						agent: record.agent.name,
						childSessionFile: childSessionName,
						createdAt,
						...(role ? { role } : {}),
					},
					record.parentSessionFile,
				);
				if (!spawnPersisted) throw new ToolError("Vibe parent session changed before the worker could start.");
			}
			const resolved = groupName ? this.#resolveGroup(session, scope, groupName, manager) : undefined;
			let jobId: string;
			try {
				jobId = this.#registerTurnJob(session, manager, record, workerTask, {
					first: true,
					group: resolved?.group,
				});
			} catch (error) {
				if (resolved?.created) this.#dropUnusedGroup(resolved.group);
				throw error;
			}
			spawnCounted = false;
			return { id: record.id, jobId };
		} catch (error) {
			if (spawnCounted) {
				scopeState.workerSpawned = Math.max(0, scopeState.workerSpawned - 1);
				spawnCounted = false;
			}
			record.killed = true;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "spawn failed";
			if (childSessionFile) {
				// A rejected terminal write leaves this dead record in the map so mode exit can retry it.
				record.terminalPersisted = await this.#appendTombstone(session, record, "spawn-failed");
				if (!record.terminalPersisted) {
					throw new ToolError("Vibe parent session changed before spawn failure could be persisted.");
				}
			}
			this.#records.delete(key);
			throw error;
		}
	}

	/**
	 * Send a message to a worker. Mid-turn and streaming → steering; mid-turn
	 * otherwise → queued for the next turn; idle/parked → starts a new
	 * background turn immediately.
	 */
	async send(session: ToolSession, args: { session: string; message: string }): Promise<VibeSendOutcome> {
		const scope = this.ownerScope(session);
		const record = this.#record(scope, args.session);
		if (record.state === "dead") {
			throw new ToolError(`Vibe session "${record.id}" is dead. Spawn a new one with vibe_spawn.`);
		}
		const message = args.message.trim();
		if (!message) throw new ToolError("Message must not be empty.");
		const registered = this.#registeredAgent(record);
		if (AgentRegistry.global().get(record.id) && !registered) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}

		if (record.turn) {
			const live = registered?.session;
			// Steer only into the run this turn drives; a settling turn is waiting out a continuation.
			if (live?.isStreaming && !record.turn.settling) {
				await live.steer(message, undefined, { attribution: "agent" });
				record.lastActivityAt = Date.now();
				return { id: record.id, mode: "steered" };
			}
			record.queue.push(message);
			record.lastActivityAt = Date.now();
			return { id: record.id, mode: "queued" };
		}

		if (!registered || (registered.status !== "idle" && registered.status !== "parked")) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}
		if (record.role === "explorer") {
			const reason = this.#explorerRotationReason(record);
			if (reason) {
				const outcome = await this.#withTerminationLock(scope, () =>
					this.#rotateExplorer(session, scope, record, message, reason),
				);
				return { id: outcome.id, mode: "turn", jobId: outcome.jobId };
			}
		}

		const manager = this.#manager(session);
		const jobId = this.#registerTurnJob(session, manager, record, message, { first: false });
		return { id: record.id, mode: "turn", jobId };
	}

	/** Whether the session's only executing tools are waits blocked on pause-gated workers. */
	isBlockedOnPausedWorkers(session: AgentSessionHandle): boolean {
		const waits = this.#blockingWaits.get(session);
		if (!waits?.size) return false;
		const pending = session.agent.state.pendingToolCalls;
		if (pending.size === 0) return false;
		for (const id of pending) {
			if (!waits.get(id)?.()) return false;
		}
		return true;
	}

	/**
	 * Block until one watched session's in-flight turn settles, the timeout
	 * elapses, or `signal` aborts — `hub` wait semantics. Settled turns are
	 * acknowledged against the job manager so their results are not delivered
	 * a second time as async follow-ups.
	 */
	async wait(
		session: ToolSession,
		args: {
			sessions?: string[];
			timeoutMs?: number;
			signal?: AbortSignal;
			toolCallId?: string;
		},
	): Promise<VibeWaitOutcome> {
		const scope = this.ownerScope(session);
		const manager = this.#manager(session);
		// Named sessions are watched regardless of state (a just-settled turn is
		// reported from its retained job); the no-args form watches every
		// session with a turn actually in flight.
		const watched = args.sessions?.length
			? args.sessions.map(id => this.#record(scope, id))
			: [...this.#records.values()].filter(record => matchesScope(record, scope) && record.turn !== undefined);

		// Snapshot each watched turn's job at entry: #finishTurn installs a
		// queued follow-up turn inside the settling job's callback (before that
		// job's promise resolves), so re-reading record.turn after the race
		// would inspect the *next* running job and silently drop the settled
		// result — whose async delivery watchJobs is suppressing on our behalf.
		const snapshots: Array<{ record: VibeRecord; jobId: string }> = [];
		for (const record of watched) {
			const jobId = record.turn?.jobId ?? record.lastJobId;
			if (jobId) snapshots.push({ record, jobId });
		}

		const collectSettled = (): VibeWaitOutcome["settled"] => {
			const settled: VibeWaitOutcome["settled"] = [];
			for (const { record, jobId } of snapshots) {
				const job = manager.getJob(jobId);
				if (!job || job.status === "running") continue;
				settled.push({
					id: record.id,
					jobId,
					status: job.status,
					resultText: job.resultText ?? job.errorText ?? "(no output)",
				});
			}
			return settled;
		};

		const runningTurns: Array<{ record: VibeRecord; job: AsyncJob }> = [];
		for (const { record, jobId } of snapshots) {
			const job = manager.getJob(jobId);
			if (job?.status === "running") runningTurns.push({ record, job });
		}

		let waitEndedByTimeout = false;
		if (runningTurns.length > 0 && collectSettled().length === 0) {
			const timeoutMs = Math.max(1, Math.trunc(args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
			const watchedJobIds = runningTurns.map(({ job }) => job.id);
			manager.watchJobs(watchedJobIds);
			const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<"timeout">();
			const timeoutHandle = setTimeout(() => timeoutResolve("timeout"), timeoutMs);
			const racePromises: Array<Promise<"settled" | "timeout" | "aborted">> = [
				...runningTurns.map(({ job }) => job.promise.then(() => "settled" as const)),
				timeoutPromise,
			];
			let abortCleanup: (() => void) | undefined;
			if (args.signal) {
				const { promise: abortPromise, resolve: abortResolve } = Promise.withResolvers<"aborted">();
				const onAbort = () => abortResolve("aborted");
				if (args.signal.aborted) {
					onAbort();
				} else {
					args.signal.addEventListener("abort", onAbort, { once: true });
					abortCleanup = () => args.signal?.removeEventListener("abort", onAbort);
				}
				racePromises.push(abortPromise);
			}
			const { toolCallId } = args;
			let waits: Map<string, () => boolean> | undefined;
			try {
				const owner = toolCallId === undefined ? undefined : session.getAgentSession?.();
				if (owner && toolCallId !== undefined) {
					waits = this.#blockingWaits.get(owner);
					if (!waits) this.#blockingWaits.set(owner, (waits = new Map()));
					waits.set(
						toolCallId,
						() =>
							!args.signal?.aborted &&
							runningTurns.every(
								({ record, job }) =>
									record.turn?.jobId === job.id &&
									manager.getJob(job.id)?.status === "running" &&
									this.#registeredAgent(record)?.session?.agent.isPaused === true,
							),
					);
				}
				waitEndedByTimeout = (await Promise.race(racePromises)) === "timeout";
			} finally {
				if (toolCallId !== undefined) waits?.delete(toolCallId);
				manager.unwatchJobs(watchedJobIds);
				clearTimeout(timeoutHandle);
				abortCleanup?.();
			}
		}

		const settled = collectSettled();
		manager.consumeJobResults(settled.map(entry => entry.jobId));
		// Current in-flight state, independent of the snapshot: a session whose
		// watched turn settled may already be mid queued follow-up.
		const stillRunning = watched.filter(record => record.turn !== undefined).map(record => record.id);
		return { settled, stillRunning, timedOut: waitEndedByTimeout && settled.length === 0 };
	}

	/** Detach one parent's process-local workers without tombstoning their persisted conversations. */
	async suspendScope(scope: VibeOwnerScope, manager?: AsyncJobManagerApi): Promise<number> {
		const records = [...this.#records.values()].filter(record => matchesScope(record, scope));
		const teardown = records.map(record => ({
			record,
			ref: this.#registeredAgent(record),
			job: record.turn && manager ? manager.getJob(record.turn.jobId) : undefined,
		}));
		for (const { record } of teardown) {
			record.suspended = true;
			record.queue.length = 0;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "suspended for parent-session switch";
			this.#records.delete(scopeKey(scope, record.id));
			if (record.turn && manager) {
				manager.cancel(record.turn.jobId, { ownerId: record.ownerId });
			}
		}
		const deadline = Date.now() + this.#teardownGraceMs;
		const cleanup = teardown.map(entry => ({
			...entry,
			releaseTask: entry.ref ? this.#trackAgentRelease(entry.record.id, entry.ref, "detach") : undefined,
			jobTask: entry.job ? this.#trackJobSettlement(entry.record, entry.job) : undefined,
		}));
		await waitForVibeTeardown(
			cleanup.flatMap(entry => [entry.releaseTask, entry.jobTask].filter(task => task !== undefined)),
			deadline,
		);
		for (const { record, ref, releaseTask, job, jobTask } of cleanup) {
			if (ref && releaseTask) this.#finishAgentRelease(record.id, ref, releaseTask, "detach");
			if (job && jobTask?.status() === "pending") {
				logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
					id: record.id,
					jobId: job.id,
				});
				this.#continueSuspendedCleanup(scope, record, jobTask);
			}
			if (this.#records.has(scopeKey(scope, record.id))) continue;
			const lateRef = this.#registeredAgent(record);
			if (lateRef && lateRef !== ref) {
				await this.#releaseRefWithinDeadline(record.id, lateRef, deadline, "detach");
			}
		}
		return records.length;
	}

	#continueSuspendedCleanup(scope: VibeOwnerScope, record: VibeRecord, jobTask: TrackedVibeTeardown): void {
		void jobTask.promise
			.then(async () => {
				if (this.#records.has(scopeKey(scope, record.id))) return;
				const lateRef = this.#registeredAgent(record);
				if (!lateRef) return;
				await this.#releaseRefWithinDeadline(record.id, lateRef, Date.now() + this.#teardownGraceMs, "detach");
			})
			.catch(error => {
				logger.warn("vibe: failed to finish suspended worker cleanup", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	/** Terminate one worker; a tombstone failure still tears it down before reconciliation and error delivery. */
	async kill(session: ToolSession, id: string): Promise<VibeKillOutcome> {
		const scope = this.ownerScope(session);
		return this.#withTerminationLock(scope, () => {
			const record = this.#record(scope, id);
			return this.#killRecord(record, session.asyncJobManager, session, "explicit-kill");
		});
	}

	/** Kill every live session in one parent scope after durably recording the complete mode-exit intent. */
	async killAll(session: VibeParentSession, ownerScope?: VibeOwnerScope): Promise<number> {
		const scope = ownerScope ?? this.ownerScope(session);
		return this.#withTerminationLock(scope, async () => {
			try {
				const killed = await this.#killAllLocked(session, scope);
				this.#terminatedScopes.add(scopeKey(scope, ""));
				return killed;
			} catch (error) {
				if (error instanceof SessionPersistenceIndeterminateError) {
					this.#terminatedScopes.add(scopeKey(scope, ""));
				}
				throw error;
			}
		});
	}

	async #killAllLocked(session: VibeParentSession, scope: VibeOwnerScope): Promise<number> {
		const records = [...this.#records.values()].filter(
			record => matchesScope(record, scope) && !(record.state === "dead" && record.terminalPersisted),
		);
		if (records.length === 0) {
			const entries = session.sessionManager?.getBranch() ?? [];
			for (let index = entries.length - 1; index >= 0; index--) {
				const entry = entries[index];
				if (entry.type !== "mode_change") continue;
				if (entry.mode === "none") {
					this.#resetTransientScopeState(scope);
					return 0;
				}
				break;
			}
		}
		try {
			await this.#persistModeExit(session, scope, records);
		} catch (error) {
			if (error instanceof SessionPersistenceIndeterminateError) {
				const teardownDeadline = Date.now() + this.#teardownGraceMs;
				await Promise.all(
					records.map(record =>
						this.#killRecord(record, session.asyncJobManager, session, "mode-exit", false, teardownDeadline),
					),
				);
			}
			throw error;
		}
		const teardownDeadline = Date.now() + this.#teardownGraceMs;
		await Promise.all(
			records.map(record =>
				this.#killRecord(record, session.asyncJobManager, session, "mode-exit", true, teardownDeadline),
			),
		);
		this.#resetTransientScopeState(scope);
		return records.length;
	}

	async #killRecord(
		record: VibeRecord,
		manager: AsyncJobManagerApi | undefined,
		session: VibeParentSession,
		reason: VibeTombstoneReason,
		persistTerminal = true,
		teardownDeadline?: number,
	): Promise<VibeKillOutcome> {
		const registered = this.#registeredAgent(record);
		const settlingJobs = new Set<AsyncJob>();
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
		}
		let persistenceError: unknown;
		if (persistTerminal && !record.terminalPersisted) {
			try {
				if (record.killed) {
					const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
					if (!recover) throw new ToolError("Vibe tombstone recovery requires parent-session persistence.");
					await recover.call(session.sessionManager);
				}
				if (!this.#hasInMemoryTombstone(session, record) && record.childSessionFile) {
					if (!(await this.#appendTombstone(session, record, reason))) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
					}
				}
				record.terminalPersisted = true;
			} catch (error) {
				persistenceError = error;
			}
		}
		record.killed = true;
		record.queue.length = 0;
		let cancelledTurn = false;
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
			cancelledTurn = manager.cancel(record.turn.jobId, { ownerId: record.ownerId });
		}
		record.state = "dead";
		record.lastActivityAt = Date.now();
		record.lastActivity = "killed";
		const deadline = teardownDeadline ?? Date.now() + this.#teardownGraceMs;
		const releaseTask = registered ? this.#trackAgentRelease(record.id, registered, "release") : undefined;
		const jobCleanup = [...settlingJobs].map(job => ({ job, task: this.#trackJobSettlement(record, job) }));
		await waitForVibeTeardown(
			[releaseTask, ...jobCleanup.map(entry => entry.task)].filter(task => task !== undefined),
			deadline,
		);
		if (registered && releaseTask) this.#finishAgentRelease(record.id, registered, releaseTask, "release");
		const pendingJobs = jobCleanup.filter(entry => entry.task.status() === "pending");
		for (const { job } of pendingJobs) {
			logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
				id: record.id,
				jobId: job.id,
			});
		}
		const terminalRef = registered ?? this.#registeredAgent(record) ?? null;
		await this.#markTerminalRecord(record, terminalRef, deadline);
		if (pendingJobs.length > 0) {
			this.#continueKilledCleanup(
				record,
				pendingJobs.map(entry => entry.task),
				registered,
			);
		}
		if (persistenceError) {
			let finalPersistenceError = persistenceError;
			const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
			if (recover) {
				try {
					await recover.call(session.sessionManager);
					if (!this.#hasInMemoryTombstone(session, record) && record.childSessionFile) {
						if (!(await this.#appendTombstone(session, record, reason))) {
							throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
						}
					}
					record.terminalPersisted = true;
				} catch (recoveryError) {
					if (recoveryError instanceof SessionPersistenceIndeterminateError) {
						finalPersistenceError = recoveryError;
					}
					logger.warn("vibe: failed to reconcile explicit tombstone persistence", {
						id: record.id,
						error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
					});
				}
			}
			throw finalPersistenceError;
		}
		return { id: record.id, cancelledTurn };
	}

	async #markTerminalRecord(
		record: VibeRecord,
		expected: AgentRef | null | undefined,
		teardownDeadline: number,
	): Promise<void> {
		if (!record.childSessionFile) return;
		try {
			const persisted = await SessionManager.peekSessionInit(record.childSessionFile, record.sessionStorage);
			if (persisted?.init) {
				await this.#markTerminalRef(
					record.id,
					record.ownerId,
					record.childSessionFile,
					record.sessionStorage,
					expected,
					teardownDeadline,
				);
			}
		} catch (error) {
			logger.warn("vibe: failed to retain terminal worker transcript", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#continueKilledCleanup(
		record: VibeRecord,
		jobTasks: readonly TrackedVibeTeardown[],
		expected: AgentRef | undefined,
	): void {
		void Promise.allSettled(jobTasks.map(task => task.promise))
			.then(() => this.#markTerminalRecord(record, expected, Date.now() + this.#teardownGraceMs))
			.catch(error => {
				logger.warn("vibe: failed to finish killed worker cleanup", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	#recordScope(record: VibeRecord): VibeOwnerScope {
		return {
			ownerId: record.ownerId,
			parentSessionId: record.parentSessionId,
			parentSessionFile: record.parentSessionFile,
		};
	}

	#workerTags(scope: VibeOwnerScope): VibeWorkerCapability[] {
		const strategy = this.#scopeState(scope).strategy.requested;
		if (strategy === "swarm") return ["swarm-message"];
		if (strategy === "flow") return ["flow-task"];
		return [];
	}

	#workerAccess(session: ToolSession, scope: VibeOwnerScope, record: VibeRecord): VibeWorkerAccess {
		const state = this.#scopeState(scope);
		// Explorer/Reviewer roles are always read-only, across restarts and strategy switches.
		const roleReadonly = record.role === "explorer" || record.role === "reviewer";
		const planModeEnabled = session.getPlanModeState?.()?.enabled === true;
		const readonly = roleReadonly || state.readonly || planModeEnabled;
		const capabilities = this.#workerTags(scope);
		const tools: CustomTool[] = createVibeWorkerTools({
			registry: this,
			scope,
			workerId: record.id,
			capabilities,
		});
		return {
			strategy: state.strategy.effective,
			builtinTools: readonly ? VIBE_PLAN_READONLY_TOOLS : "agent",
			tools,
			capabilities,
			browser: record.role === "explorer" && !state.readonly && !planModeEnabled,
		};
	}

	#rememberReportMeta(
		state: VibeScopeState,
		report: Pick<DirectorReport, "id" | "workerId" | "turn" | "role">,
	): boolean {
		const existing = state.reportIndex.get(report.id);
		const isNew = existing === undefined;
		state.reportIndex.set(report.id, {
			id: report.id,
			workerId: report.workerId,
			turn: report.turn,
			role: report.role,
			...(existing?.verdict ? { verdict: existing.verdict } : {}),
		});
		if (state.reportIndex.size > DIRECTOR_REPORT_MAX_COUNT) {
			const oldest = state.reportIndex.keys().next().value;
			if (oldest !== undefined) state.reportIndex.delete(oldest);
		}
		return isNew;
	}

	/** Replay validated owner/parent report and verdict custom entries in journal order. */
	#replayDirectorReports(entries: readonly unknown[], scope: VibeOwnerScope): void {
		const state = this.#scopeState(scope);
		for (const raw of entries) {
			if (!isRecord(raw) || raw.type !== "custom" || raw.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(raw.data);
			if (!event || event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			if (event.action === "report") {
				const report = event.report;
				try {
					state.reports.restore(report);
					if (!state.reportIndex.has(report.id)) {
						// Confirm the archive actually accepted this single report before indexing it.
						state.reports.read(report.id);
						this.#rememberReportMeta(state, report);
					}
				} catch (error) {
					// Malformed or expired report entries must never prevent a session from opening.
					logger.debug("vibe: ignored invalid director report during replay", {
						reportId: report.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			} else if (event.action === "report-verdict") {
				if (event.evidence.trim().length === 0) continue;
				try {
					state.reports.verdict(event.reportId, event.decision, event.evidence);
					const meta = state.reportIndex.get(event.reportId);
					if (meta) meta.verdict = event.decision;
				} catch (error) {
					// Expired reports, duplicates, or tampered verdicts must never prevent a session from opening.
					logger.debug("vibe: ignored stale or duplicate director verdict during replay", {
						reportId: event.reportId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
	}

	#workerContextPercent(record: VibeRecord): number | undefined {
		const session = this.#registeredAgent(record)?.session;
		if (!session || !hasVibeContextUsage(session)) return undefined;
		try {
			const usage = session.getContextUsage();
			if (!usage) return undefined;
			if (typeof usage.percent === "number" && Number.isFinite(usage.percent)) return usage.percent;
			if (
				typeof usage.tokens === "number" &&
				typeof usage.contextWindow === "number" &&
				usage.contextWindow > 0 &&
				Number.isFinite(usage.tokens)
			) {
				return (usage.tokens / usage.contextWindow) * 100;
			}
		} catch {
			return undefined;
		}
		return undefined;
	}

	#explorerRotationReason(record: VibeRecord): string | undefined {
		if (record.role !== "explorer") return undefined;
		if (record.turnCount >= VIBE_EXPLORER_MAX_TURNS) {
			return `bounded turn limit (${VIBE_EXPLORER_MAX_TURNS} turns) reached`;
		}
		const percent = this.#workerContextPercent(record);
		if (percent !== undefined && percent >= VIBE_EXPLORER_CONTEXT_PRESSURE_PERCENT) {
			return `high context pressure (${Math.round(percent)}% of context window)`;
		}
		return undefined;
	}

	/** Rotate an idle Explorer into a fresh same-scope session at a natural boundary. */
	async #rotateExplorer(
		session: ToolSession,
		scope: VibeOwnerScope,
		record: VibeRecord,
		message: string,
		reason: string,
	): Promise<VibeSpawnOutcome> {
		const scopeState = this.#scopeState(scope);
		const latest = scopeState.reports.latest(record.id);
		const facts = latest ? explorerHandoffFacts(latest.output) : "";
		const outcome = await this.#spawnLocked(
			session,
			scope,
			{ prompt: message },
			{
				role: "explorer",
				...(record.flowTaskId ? { flowTaskId: record.flowTaskId } : {}),
				handoff: { fromWorkerId: record.id, reason, facts },
			},
		);
		try {
			await this.#killRecord(record, undefined, session, "unrecoverable");
		} catch (error) {
			logger.warn("vibe: failed to persist rotated explorer tombstone", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		record.lastActivity = firstLine(`rotated to ${outcome.id}: ${reason}`);
		record.lastActivityAt = Date.now();
		return outcome;
	}

	/** Build the ExecutorOptions for a first spawn, mirroring the `task`/eval-bridge plumbing. */
	async #buildSpawnOptions(
		session: ToolSession,
		record: VibeRecord,
		message: string,
		signal: AbortSignal,
		onProgress: (progress: AgentProgress) => void,
	): Promise<ExecutorOptions> {
		const sessionFile = session.getSessionFile();
		const sessionArtifactsDir = sessionFile ? sessionFile.slice(0, -6) : null;
		const artifactsDir = sessionArtifactsDir ?? path.join(os.tmpdir(), `omp-vibe-${Snowflake.next()}`);
		await fs.mkdir(artifactsDir, { recursive: true });
		if (!sessionArtifactsDir) registerArtifactsDir(artifactsDir);
		const localProtocolOptions = sessionLocalProtocolOptions(session);
		// Same exact-name pool task dispatch and persisted revival apply, so a
		// worker is restricted from its first turn, not only after a revive.
		const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
		const scope = this.#recordScope(record);
		const access = this.#workerAccess(session, scope, record);
		record.vibeWorker = access;
		return {
			cwd: session.cwd,
			costGate: session.costGate,
			agent: record.agent,
			task: message,
			assignment: message,
			description: `vibe ${record.cli} session`,
			context: prompt.render(vibeWorkerPrompt),
			vibeWorker: access,
			index: 0,
			id: record.id,
			taskDepth: session.taskDepth ?? 0,
			detached: true,
			modelOverride: record.modelOverride,
			modelRole: record.modelRole,
			parentActiveModelPattern: session.getActiveModelString?.(),
			thinkingLevel: record.agent.thinkingLevel,
			sessionFile,
			sessionStorage: record.sessionStorage,
			persistArtifacts: Boolean(sessionFile),
			artifactsDir,
			enableLsp: session.enableLsp ?? true,
			signal,
			eventBus: session.eventBus,
			subagentEventBus: session.subagentEventBus,
			onProgress,
			authStorage: session.authStorage,
			modelRegistry: session.modelRegistry,
			settings: session.settings,
			asyncJobManager: session.asyncJobManager,
			backgroundLifecycle: session.backgroundLifecycle,
			timedPromotion: session.timedPromotion,
			inheritedSessionAgents: session.getSessionAgents?.(),
			mcpManager: session.mcpManager ?? MCPManager.instance(),
			mcpToolScope: session.mcpToolScope,
			mcpServers: session.mcpServers,
			contextFiles: session.contextFiles,
			noContextFiles: session.noContextFiles,
			skills: [...(session.skills ?? [])],
			workspaceTree: session.workspaceTree,
			promptTemplates: session.promptTemplates,
			rules: session.rules,
			preloadedExtensionPaths: session.extensionPaths,
			preloadedPreparedExtensions: session.preparedExtensions,
			preloadedCustomToolPaths: session.customToolPaths,
			localProtocolOptions,
			parentArtifactManager: session.getArtifactManager?.() ?? undefined,
			parentHindsightSessionState: session.getHindsightSessionState?.(),
			parentMnemopiSessionState: session.getMnemopiSessionState?.(),
			parentTelemetry: session.getTelemetry?.(),
			parentAgentId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			rootSessionId: spawnRootSessionId(session),
			parentPromptCacheKey: session.getPromptCacheKey?.(),
			parentServiceTier: session.getServiceTierByFamily ? (session.getServiceTierByFamily() ?? null) : undefined,
			oauthAccountPools: Object.hasOwn(agentAccountPools, record.agent.name)
				? agentAccountPools[record.agent.name]
				: undefined,
			keepAlive: true,
		};
	}

	/** Register one background job that runs a single worker turn and self-delivers its result. */
	#registerTurnJob(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		message: string,
		options: { first: boolean; group?: VibeGroup },
	): string {
		record.session = session;
		record.manager = manager;
		const turnIndex = record.turnCount + 1;
		const turn: VibeTurn = {
			jobId: "",
			message,
			startedAt: Date.now(),
			trace: [],
			toolCount: 0,
		};
		const onProgress = (progress: AgentProgress): void => {
			mergeTrace(turn, progress);
			record.resolvedModel = progress.resolvedModel ?? record.resolvedModel;
			// recentOutput is newest-first; keep the latest lines oldest-first for display.
			record.live = {
				currentTool: progress.currentTool,
				currentToolArgs: progress.currentToolArgs,
				lastIntent: progress.lastIntent,
				outputTail: progress.recentOutput.slice(0, 3).reverse(),
			};
			const gist =
				progress.lastIntent ??
				(progress.currentTool ? `${progress.currentTool} ${progress.currentToolArgs ?? ""}` : undefined);
			if (gist) record.lastActivity = firstLine(gist);
			record.lastActivityAt = Date.now();
		};

		const jobId = manager.register(
			"task",
			`vibe ${record.id}: ${firstLine(message, 60)}`,
			async ({ jobId: ownJobId, signal }) => {
				record.state = "running";
				record.turnCount = turnIndex;
				record.lastActivityAt = Date.now();
				try {
					const turnStartedPersisted = await this.#appendLifecycleEvent(
						session,
						{
							...this.#eventBase(record),
							action: "turn-started",
							turn: turnIndex,
						},
						record.parentSessionFile,
					);
					if (record.childSessionFile && !turnStartedPersisted) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before its turn started.`);
					}
					const result = options.first
						? await runSubprocess(await this.#buildSpawnOptions(session, record, message, signal, onProgress))
						: await runSubagentFollowUpTurn({
								id: record.id,
								agent: record.agent,
								message,
								description: `vibe ${record.cli} session`,
								signal,
								onProgress,
								eventBus: session.eventBus,
								subagentEventBus: session.subagentEventBus,
								artifactsDir: session.getSessionFile()?.slice(0, -6),
								vibeWorker: this.#workerAccess(session, this.#recordScope(record), record),
							});
					return await this.#settleTurn(session, manager, record, turn, ownJobId, turnIndex, result, signal);
				} catch (error) {
					if (error instanceof VibeTurnError) throw error;
					await this.#finishTurn(session, manager, record, ownJobId, signal);
					if (error instanceof VibeWorkerReprovisionRequiredError && !record.killed && !record.quiescing) {
						return await this.#handoffWorker(session, record, message, error);
					}
					const reason = error instanceof Error ? error.message : String(error);
					record.lastActivity = firstLine(`turn failed: ${reason}`);
					if (!record.quiescing) await this.#handleTurnFailure(session, record, reason);
					throw new VibeTurnError(`[vibe:${record.id} turn=${turnIndex}] turn failed: ${reason}`);
				}
			},
			{
				id: `${record.id}-t${turnIndex}`,
				agentId: record.id,
				ownerId: record.ownerId,
				...(options.group ? { deliveryGroup: options.group.deliveryGroup } : {}),
			},
		);
		turn.jobId = jobId;
		record.turnJobIds.push(jobId);
		record.turn = turn;
		return jobId;
	}

	/** Replace a worker whose tool profile widened/changed with a fresh handoff session. */
	async #handoffWorker(
		session: ToolSession,
		record: VibeRecord,
		message: string,
		error: VibeWorkerReprovisionRequiredError,
	): Promise<AsyncJobRunResult> {
		const scope = this.#recordScope(record);
		const handoffPrompt = `${message}\n\n[Handoff from previous worker session ${record.id} (${error.fromStrategy} -> ${error.toStrategy}); its transcript remains at history://${record.id}. Continue the same workstream with the updated tools.]`;
		const outcome = await this.#withTerminationLock(scope, () =>
			this.#spawnLocked(
				session,
				scope,
				{ prompt: handoffPrompt },
				{
					...(record.flowTaskId ? { flowTaskId: record.flowTaskId } : {}),
					...(record.role ? { role: record.role } : {}),
				},
			),
		);
		if (record.flowTaskId) {
			const task = this.#scopeState(scope).flow.find(item => item.id === record.flowTaskId);
			if (task) task.sessionId = outcome.id;
		}
		record.killed = true;
		record.state = "dead";
		record.lastActivity = firstLine(`handed off to ${outcome.id}`);
		record.lastActivityAt = Date.now();
		if (record.childSessionFile) {
			record.terminalPersisted = await this.#appendTombstone(session, record, "unrecoverable");
		}
		const text = `[vibe:${record.id}] Worker profile changed (${error.fromStrategy} -> ${error.toStrategy}); handed off to new worker \`${outcome.id}\` (turn job \`${outcome.jobId}\`). Its result will deliver automatically.`;
		return { text, agentOutputPublished: false };
	}

	/** Post-turn bookkeeping shared by success and failure paths: clear the in-flight turn, flush the queue. */
	async #finishTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		settledJobId: string,
		signal: AbortSignal,
	): Promise<void> {
		// A message injected as the run ended (a peer message, an advisor note) can leave the worker
		// streaming a continuation; judged mid-stream, its `running` ref reads as unrecoverable (#16490).
		const continuing = record.killed || record.suspended ? undefined : this.#registeredAgent(record);
		const live = continuing?.status === "running" ? continuing.session : undefined;
		if (live) {
			const idle = Promise.withResolvers<void>();
			const unsubscribe = live.subscribeRunState(state => {
				if (state === "idle") idle.resolve();
			});
			// A disposed session can drop its listeners without reporting idle; its ref detaching ends the wait too.
			const unwatch = AgentRegistry.global().onChange(() => {
				if (this.#registeredAgent(record)?.session !== live) idle.resolve();
			});
			try {
				if (live.isStreaming) {
					if (record.turn) record.turn.settling = true;
					// Cancelled (kill, shutdown): judge the worker as it stands.
					await untilAborted(signal, () => idle.promise).catch(() => undefined);
				}
			} finally {
				unsubscribe();
				unwatch();
			}
		}
		record.lastJobId = settledJobId;
		record.turn = undefined;
		record.live = undefined;
		record.lastActivityAt = Date.now();
		if (record.killed || record.suspended) {
			record.state = "dead";
			return;
		}
		if (record.quiescing) {
			record.state = "idle";
			return;
		}
		// Only an idle/parked ref with this parent's exact child file is resumable.
		const registered = this.#registeredAgent(record);
		record.state = registered && (registered.status === "idle" || registered.status === "parked") ? "idle" : "dead";
		if (record.state === "dead") {
			record.terminalPersisted = await this.#appendTombstone(session, record, "unrecoverable");
			return;
		}
		const settledPersisted = await this.#appendLifecycleEvent(
			session,
			{
				...this.#eventBase(record),
				action: "turn-settled",
				turn: record.turnCount,
			},
			record.parentSessionFile,
		);
		if (record.childSessionFile && !settledPersisted) {
			record.state = "dead";
			return;
		}
		if (record.queue.length === 0) return;
		const nextMessage = record.queue.splice(0, record.queue.length).join("\n\n");
		if (record.role === "explorer") {
			const reason = this.#explorerRotationReason(record);
			if (reason) {
				try {
					const scope = this.#recordScope(record);
					await this.#withTerminationLock(scope, () =>
						this.#rotateExplorer(session, scope, record, nextMessage, reason),
					);
					return;
				} catch (error) {
					logger.warn("vibe: failed to rotate explorer at turn boundary; continuing same session", {
						id: record.id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		try {
			this.#registerTurnJob(session, manager, record, nextMessage, { first: false });
		} catch (error) {
			// Leave the messages recoverable: a later vibe_send flushes again.
			record.queue.unshift(nextMessage);
			logger.warn("vibe: failed to start queued follow-up turn", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#recordTurnMetrics(record: VibeRecord, turn: VibeTurn, result?: SingleResult): void {
		const state = this.#scopeState(this.#recordScope(record));
		state.workerTurns += 1;
		state.workerToolCalls += turn.toolCount;
		if (!result) return;
		if (Number.isFinite(result.requests)) {
			state.usage.modelCalls = (state.usage.modelCalls ?? 0) + result.requests;
		}
		const usage = result.usage;
		if (usage && !usage.tokensMissing) {
			state.usage.inputTokens = (state.usage.inputTokens ?? 0) + usage.input;
			state.usage.outputTokens = (state.usage.outputTokens ?? 0) + usage.output;
			state.usage.cacheReadTokens = (state.usage.cacheReadTokens ?? 0) + usage.cacheRead;
			state.usage.cacheWriteTokens = (state.usage.cacheWriteTokens ?? 0) + usage.cacheWrite;
			state.usage.costUsd = (state.usage.costUsd ?? 0) + (usage.cost?.total ?? 0);
		}
	}

	async #settleFlowTask(
		session: ToolSession,
		record: VibeRecord,
		failed: boolean,
		output: string,
		reason: string,
	): Promise<void> {
		if (!record.flowTaskId) return;
		const scope = this.#recordScope(record);
		const state = this.#scopeState(scope);
		const task = state.flow.find(item => item.id === record.flowTaskId);
		if (!task) return;
		task.updatedAt = Date.now();
		task.sessionId ??= record.id;
		if (failed) {
			const failure = reason || "task worker failed";
			task.state = "failed";
			task.failure = failure;
			this.#propagateFlowFailure(state, task.id, failure);
			return;
		}
		task.state = "done";
		task.result = output.length > 4000 ? `${output.slice(0, 4000)}…` : output;
		await this.#startReadyFlowTasks(session, scope);
	}

	async #handleTurnFailure(session: ToolSession, record: VibeRecord, reason: string): Promise<void> {
		const scope = this.#recordScope(record);
		const state = this.#scopeState(scope);
		state.workerTurns += 1;
		state.workerFailures += 1;
		if (record.turn) state.workerToolCalls += record.turn.toolCount;
		await this.#settleFlowTask(session, record, true, "", reason);
	}

	/** Format a settled turn into the self-delivering result text (activity trace + response). */
	async #settleTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		turn: VibeTurn,
		settledJobId: string,
		turnIndex: number,
		result: SingleResult,
		signal: AbortSignal,
	): Promise<AsyncJobRunResult> {
		const scope = this.#recordScope(record);
		const scopeState = this.#scopeState(scope);
		const failed = result.exitCode !== 0 || result.aborted === true;
		const status = result.aborted ? "aborted" : failed ? "failed" : "completed";
		const explicitBlocked = !failed && hasExplicitVibeEscalation(result.output);
		const escalated = failed || explicitBlocked;
		let archivedReport: DirectorReport | undefined;
		if (record.role !== undefined && !escalated) {
			try {
				const report = scopeState.reports.record(record.id, turnIndex, record.role, result.output);
				const isNew = this.#rememberReportMeta(scopeState, report);
				archivedReport = report;
				if (isNew) {
					try {
						const persisted = await this.#appendLifecycleEvent(
							session,
							{
								...this.#eventBase(record),
								action: "report",
								report: {
									id: report.id,
									workerId: report.workerId,
									turn: report.turn,
									role: report.role,
									output: report.output,
									preview: report.preview,
								},
							},
							record.parentSessionFile,
						);
						if (!persisted && record.parentSessionFile) {
							logger.warn("vibe: failed to persist director report", {
								id: record.id,
								reportId: report.id,
							});
						}
					} catch (error) {
						logger.warn("vibe: failed to persist director report", {
							id: record.id,
							reportId: report.id,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
			} catch (error) {
				logger.warn("vibe: failed to archive director report", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		await this.#finishTurn(session, manager, record, settledJobId, signal);
		this.#recordTurnMetrics(record, turn, result);
		if (!record.killed) scopeState.directorWakeups += 1;
		if (escalated) scopeState.workerFailures += 1;
		record.lastActivity = firstLine(
			failed
				? `turn ${turnIndex} ${status}: ${result.abortReason ?? result.error ?? ""}`
				: (result.lastIntent ?? result.output),
		);

		let traceLines: string[] | undefined;
		let traceOverflow: number | undefined;
		if (escalated) {
			traceLines = turn.trace.map(entry =>
				firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX),
			);
			const overflow = Math.max(0, turn.toolCount - turn.trace.length);
			traceOverflow = overflow > 0 ? overflow : undefined;
		}
		let response = result.output.trim() || "(no output)";
		let responseTruncated = false;
		if (archivedReport) {
			// The archived preview already carries the fixed Report id, role, worker,
			// turn, and vibe_report read hint; never repeat the full report text here.
			response = archivedReport.preview;
		} else if (response.length > RESPONSE_PREVIEW_MAX) {
			const slice = response.slice(0, RESPONSE_PREVIEW_MAX);
			const lastNewline = slice.lastIndexOf("\n");
			response = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
			responseTruncated = true;
		}
		const published = result.outputPath !== undefined;
		const errorText = failed ? (result.abortReason ?? result.error ?? result.stderr ?? "") : "";
		await this.#settleFlowTask(
			session,
			record,
			failed || explicitBlocked,
			result.output,
			errorText || (explicitBlocked ? "worker escalated BLOCKED/NEEDS_DECISION" : ""),
		);
		let text: string;
		try {
			text = prompt
				.render(vibeTurnResultTemplate, {
					id: record.id,
					turn: turnIndex,
					status,
					response,
					responseTruncated,
					escalated,
					published,
					error: errorText,
					alive: record.state !== "dead",
					...(escalated ? { trace: traceLines, traceOverflow } : {}),
				})
				.trim();
		} catch (error) {
			// A formatting bug must never turn a finished worker turn into a false
			// failure — the work is done; degrade to a plain-text assembly.
			logger.warn("vibe: turn-result template render failed; using plain fallback", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
			const lines = [`[vibe:${record.id} turn=${turnIndex} status=${status}]`];
			if (traceLines) {
				lines.push(
					`Activity (${turn.toolCount} tool calls, ${result.requests} requests):`,
					...traceLines.map(line => `- ${line}`),
				);
				if (traceOverflow) lines.push(`- … ${traceOverflow} earlier tool call(s) not shown`);
			}
			lines.push("", "Response:", response);
			if (failed && errorText) lines.push("", "Error:", errorText);
			text = lines.join("\n");
		}
		if (failed) throw new VibeTurnError(text);
		// A vibe turn job's id is never the agent id, so the delivery names the
		// agent's handles. A follow-up turn that ends in prose writes no
		// `<id>.md`, leaving an earlier turn's output under `agent://<id>`.
		return {
			text,
			agentOutputPublished: published,
			...(explicitBlocked ? { expediteDelivery: true } : {}),
		};
	}
}

registerVibeStrategyLookup(scope => VibeSessionRegistry.global().lookupStrategyState(scope));

/**
 * Aggregate tok/s across every live vibe worker session owned by `ownerId`.
 * Returns null when no workers are streaming (so callers can fall back to
 * their own rate unchanged). The director is often idle while workers stream,
 * so without this aggregation the status-line tok/s badge would show a stale
 * value while parallel work is actively generating tokens.
 *
 * Reads each worker's last assistant message via {@link calculateTokensPerSecond}
 * — the same leaf calculator the main status line uses — so worker rates are
 * computed identically to the main session's rate.
 */
export function aggregateVibeWorkerTokensPerSecond(ownerId: string): number | null {
	const ids = VibeSessionRegistry.global().listIdsByOwner(ownerId);
	if (ids.length === 0) return null;
	let total = 0;
	let any = false;
	const registry = AgentRegistry.global();
	for (const id of ids) {
		const workerSession = registry.get(id)?.session;
		if (!workerSession?.isStreaming) continue;
		const rate = calculateTokensPerSecond(workerSession.messages, true);
		if (rate !== null) {
			total += rate;
			any = true;
		}
	}
	return any ? total : null;
}
