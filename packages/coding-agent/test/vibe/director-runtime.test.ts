import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { ExecutorOptions, FollowUpTurnOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	VIBE_DIRECTOR_BRIEF_MAX_REPORTS,
	VIBE_EXPLORER_CONTEXT_PRESSURE_PERCENT,
	VIBE_EXPLORER_MAX_TURNS,
	VibeSessionRegistry,
} from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import {
	resolveVibeWorkerAccess,
	VIBE_BROWSER_TOOL,
	VIBE_PLAN_READONLY_TOOLS,
} from "@oh-my-pi/pi-coding-agent/vibe/worker-policy";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";

import { vibeParent } from "../helpers/Ucodingagen20";

const OWNER = "director-runtime-owner";
const PARENT_SESSION = "director-runtime-parent";
const SESSION_FILE = "/tmp/omp-director-runtime-test/session.jsonl";

function setupParent(
	manager: AsyncJobManager,
	overrides: Partial<ToolSession> = {},
	options: { sessionFile?: string | null; sessionManager?: unknown } = {},
): ToolSession {
	const handle = {
		isStreaming: false,
		subscribe() {
			return () => {};
		},
	} as unknown as AgentSessionHandle;
	return vibeParent(manager, {
		getAgentId: () => OWNER,
		getSessionId: () => PARENT_SESSION,
		getSessionFile: () => options.sessionFile ?? null,
		getAgentSession: () => handle,
		...(options.sessionManager ? { sessionManager: options.sessionManager as ToolSession["sessionManager"] } : {}),
		...overrides,
	});
}

function fakePersistentSession() {
	const entries: Array<{ type: string; customType: string; data: unknown; timestamp: string }> = [];
	const sessionManager = {
		ensureOnDisk: async () => {},
		appendCustomEntry: (customType: string, data: unknown) => {
			entries.push({ type: "custom", customType, data, timestamp: new Date().toISOString() });
			return `entry-${entries.length}`;
		},
		flush: async () => {},
		getEntries: () => entries,
		getBranch: () => entries,
		getStorage: () => undefined,
		appendModeChange: () => {},
	};
	return { entries, sessionManager };
}

function resultFor(
	options: { index?: number; id: string; agent: { name: string; source: string } },
	output: string,
	extra: Partial<SingleResult> = {},
): SingleResult {
	return {
		index: options.index ?? 0,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source as SingleResult["agentSource"],
		task: "",
		exitCode: 0,
		output,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
		...extra,
	};
}

function structured(summary: string, overrides: Partial<Record<string, string>> = {}): string {
	const sections: Array<[string, string]> = [
		["SUMMARY", summary],
		["FACTS", overrides.FACTS ?? "Parser drops trailing fields."],
		["EVIDENCE", overrides.EVIDENCE ?? "src/parser.ts:42 shows the drop."],
		["ASSUMPTIONS", overrides.ASSUMPTIONS ?? "Existing tests cover the happy path."],
		["COUNTEREXAMPLES", overrides.COUNTEREXAMPLES ?? "An empty input still fails."],
		["UNKNOWN", overrides.UNKNOWN ?? "Performance impact is unmeasured."],
		["DECISION", overrides.DECISION ?? "Proceed with the scoped fix."],
	];
	return sections.map(([label, body]) => `${label}\n${body}`).join("\n\n");
}

async function awaitJob(manager: AsyncJobManager, jobId: string): Promise<{ status: string; text: string }> {
	const job = manager.getJob(jobId);
	if (!job) throw new Error(`Missing vibe job ${jobId}`);
	await job.promise.catch(() => {});
	return { status: job.status, text: job.resultText ?? job.errorText ?? "" };
}

function reportIdFromText(text: string): string {
	const match = /^Report ([^\s|]+)/m.exec(text);
	if (!match) throw new Error(`No archived report id in delivery: ${text}`);
	return match[1]!;
}

function lifecycleData(entries: Array<{ data: unknown }>): Array<Record<string, unknown>> {
	return entries.flatMap(entry => (isRecord(entry.data) ? [entry.data] : []));
}

function reportEntries(entries: Array<{ data: unknown }>) {
	return lifecycleData(entries).filter(data => data.action === "report");
}

function lifecycleEntry(data: Record<string, unknown>) {
	return { type: "custom", customType: "vibe-session-lifecycle", data, timestamp: new Date().toISOString() };
}

function reportEntry(
	report: { id: string; workerId: string; turn: number; role: string; output: string; preview?: string },
	base: { id?: string; ownerId?: string } = {},
) {
	return lifecycleEntry({
		version: 1,
		id: base.id ?? report.workerId,
		ownerId: base.ownerId ?? OWNER,
		parentSessionId: PARENT_SESSION,
		action: "report",
		report: {
			id: report.id,
			workerId: report.workerId,
			turn: report.turn,
			role: report.role,
			output: report.output,
			preview: report.preview ?? `Report ${report.id} | Summary: ${report.output.replace(/^SUMMARY\n/, "")}`,
		},
	});
}

function verdictEntry(input: { reportId: string; decision: "accept" | "reject"; evidence: string; id?: string }) {
	return lifecycleEntry({
		version: 1,
		id: input.id ?? input.reportId,
		ownerId: OWNER,
		parentSessionId: PARENT_SESSION,
		action: "report-verdict",
		reportId: input.reportId,
		decision: input.decision,
		evidence: input.evidence,
		at: Date.now(),
	});
}

function liveSession(percent: number, isStreaming = false, steer?: (...args: unknown[]) => Promise<void>) {
	return {
		isStreaming,
		dispose: async () => {},
		...(steer ? { steer } : {}),
		getContextUsage: () => ({ tokens: percent, contextWindow: 100, percent }),
	} as unknown as AgentSessionHandle;
}

function setupSpawnMock() {
	const pending: Array<{
		match: (options: ExecutorOptions) => boolean;
		started: PromiseWithResolvers<ExecutorOptions>;
		result: PromiseWithResolvers<SingleResult>;
	}> = [];
	const calls: ExecutorOptions[] = [];
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(options => {
		calls.push(options);
		const index = pending.findIndex(entry => entry.match(options));
		if (index < 0) throw new Error(`Unexpected worker prompt: ${options.task}`);
		const entry = pending.splice(index, 1)[0]!;
		entry.started.resolve(options);
		const signal = options.signal;
		if (!signal) return entry.result.promise;
		const aborted = Promise.withResolvers<never>();
		const onAbort = () => aborted.reject(new Error("aborted"));
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		return Promise.race([entry.result.promise, aborted.promise]).finally(() =>
			signal.removeEventListener("abort", onAbort),
		);
	});
	return {
		calls,
		defer(marker: string) {
			const started = Promise.withResolvers<ExecutorOptions>();
			const result = Promise.withResolvers<SingleResult>();
			pending.push({ match: options => options.task.includes(marker), started, result });
			return {
				started: started.promise,
				async finish(output: string, extra: Partial<SingleResult> = {}) {
					const options = await started.promise;
					result.resolve(resultFor(options, output, extra));
				},
			};
		},
	};
}

function setupImmediateSpawns(
	outputFor: (options: ExecutorOptions) => string,
	onStart?: (options: ExecutorOptions) => void,
) {
	const captured = new Map<string, ExecutorOptions>();
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		captured.set(options.id, options);
		onStart?.(options);
		return resultFor(options, outputFor(options));
	});
	return captured;
}

describe("vibe director roles and reports", () => {
	let manager: AsyncJobManager;
	let parent: ToolSession;

	beforeEach(() => {
		manager = new AsyncJobManager({ onJobComplete: () => {} });
		parent = setupParent(manager);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("validates director-only roles/reports, aliases, and Builder start gates", async () => {
		const registry = VibeSessionRegistry.global();
		const options = setupImmediateSpawns(() => structured("ok"));
		const scope = registry.ownerScope(parent);

		await registry.setStrategy(parent, "swarm", { source: "command" });
		await expect(registry.spawn(parent, { prompt: "x", role: "explorer" })).rejects.toThrow(/director/);
		await expect(registry.spawn(parent, { prompt: "x", reports: ["missing"] })).rejects.toThrow(/director/);
		await registry.setStrategy(parent, "director", { source: "command" });

		await expect(registry.spawn(parent, { prompt: "x", role: "writer" as never })).rejects.toThrow(
			/Unknown Vibe worker role/,
		);
		await expect(
			registry.spawn(parent, { prompt: "x", role: "explorer", agentRole: "explorer" } as never),
		).rejects.toThrow(/Unknown vibe_spawn field|alias/);
		await expect(registry.spawn(parent, { prompt: "x", reports: "not-an-array" as never })).rejects.toThrow(
			/reports must be an array/,
		);

		const planParent = setupParent(manager, {
			getPlanModeState: () => ({ enabled: true }) as unknown as PlanModeState,
		});
		await expect(registry.spawn(planParent, { prompt: "plan-builder", role: "builder" })).rejects.toThrow(
			/Builder|plan/i,
		);
		const planExplorer = await registry.spawn(planParent, { prompt: "plan-explore", role: "explorer" });
		await awaitJob(manager, planExplorer.jobId);
		const planExplorerOptions = options.get(planExplorer.id)!;
		expect(planExplorerOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		expect(planExplorerOptions.vibeWorker?.browser).not.toBe(true);
		expect(resolveVibeWorkerAccess(planExplorerOptions.vibeWorker!, {}, false).allowedTools).not.toContain(
			VIBE_BROWSER_TOOL,
		);

		registry.setReadOnlyLock(scope, true, { reason: "compare" });
		await expect(registry.spawn(parent, { prompt: "locked-builder", role: "builder" })).rejects.toThrow(
			/Builder|locked/i,
		);
		const lockedExplorer = await registry.spawn(parent, { prompt: "locked-explore", role: "explorer" });
		await awaitJob(manager, lockedExplorer.jobId);
		const lockedExplorerOptions = options.get(lockedExplorer.id)!;
		expect(lockedExplorerOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		expect(lockedExplorerOptions.vibeWorker?.browser).not.toBe(true);
		expect(resolveVibeWorkerAccess(lockedExplorerOptions.vibeWorker!, {}, false).allowedTools).not.toContain(
			VIBE_BROWSER_TOOL,
		);
		registry.setReadOnlyLock(scope, false);

		const builder = await registry.spawn(parent, { prompt: "build-it", role: "builder" });
		await awaitJob(manager, builder.jobId);
		const builderOptions = options.get(builder.id)!;
		expect(builderOptions.vibeWorker?.builtinTools).toBe("agent");
		expect(builderOptions.vibeWorker?.browser).not.toBe(true);
		expect(builderOptions.task).toContain("build-it");

		const explorer = await registry.spawn(parent, { prompt: "explore-it", role: "explorer" });
		await awaitJob(manager, explorer.jobId);
		const explorerOptions = options.get(explorer.id)!;
		expect(explorerOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		expect(explorerOptions.vibeWorker?.browser).toBe(true);
		expect(resolveVibeWorkerAccess(explorerOptions.vibeWorker!, {}, false).allowedTools).toContain(VIBE_BROWSER_TOOL);
		expect(explorerOptions.task).toContain("explore-it");
		expect(explorerOptions.task).toContain(VIBE_BROWSER_TOOL);

		const reviewer = await registry.spawn(parent, { prompt: "review-it", role: "reviewer" });
		await awaitJob(manager, reviewer.jobId);
		const reviewerOptions = options.get(reviewer.id)!;
		expect(reviewerOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		expect(reviewerOptions.vibeWorker?.browser).not.toBe(true);
		expect(resolveVibeWorkerAccess(reviewerOptions.vibeWorker!, {}, false).allowedTools).not.toContain(
			VIBE_BROWSER_TOOL,
		);
		expect(reviewerOptions.task).not.toContain(VIBE_BROWSER_TOOL);

		const legacy = await registry.spawn(parent, { prompt: "legacy prompt" });
		await awaitJob(manager, legacy.jobId);
		expect(options.get(legacy.id)?.vibeWorker?.builtinTools).toBe("agent");
		expect(options.get(legacy.id)?.vibeWorker?.browser).not.toBe(true);
		expect(options.get(legacy.id)?.task).toBe("legacy prompt");
	});

	it("continues the same Explorer session until the turn cap, then rotates with structured handoff after a duplicate turn", async () => {
		const registry = VibeSessionRegistry.global();
		const spawns = setupSpawnMock();
		const initial = spawns.defer("explore-initial");
		const spawned = await registry.spawn(parent, { prompt: "explore-initial", role: "explorer" });
		await initial.started;
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: OWNER,
			session: liveSession(5),
			status: "idle",
		});
		await initial.finish(structured("FACT-ALPHA initial finding"));
		const first = await awaitJob(manager, spawned.jobId);
		expect(first.status).toBe("completed");
		const firstReportId = reportIdFromText(first.text);
		const followUps: FollowUpTurnOptions[] = [];
		const duplicateMessage = `step-${VIBE_EXPLORER_MAX_TURNS}`;
		const previousMessage = `step-${VIBE_EXPLORER_MAX_TURNS - 1}`;
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUps.push(options);
			const content = options.message === duplicateMessage ? previousMessage : options.message;
			return resultFor(options, structured(`FACT-ALPHA ${content}`));
		});

		let lastFollowUp: { status: string; text: string } | undefined;
		for (let turn = 2; turn <= VIBE_EXPLORER_MAX_TURNS; turn++) {
			const outcome = await registry.send(parent, { session: spawned.id, message: `step-${turn}` });
			expect(outcome.id).toBe(spawned.id);
			expect(outcome.mode).toBe("turn");
			lastFollowUp = await awaitJob(manager, outcome.jobId!);
		}
		expect(followUps).toHaveLength(VIBE_EXPLORER_MAX_TURNS - 1);
		expect(followUps[0]?.message).toBe("step-2");
		expect(lastFollowUp?.text).toContain("duplicate: no change");

		const rotated = spawns.defer("rotate-now");
		const outcome = await registry.send(parent, { session: spawned.id, message: "rotate-now" });
		expect(outcome.id).not.toBe(spawned.id);
		expect(outcome.mode).toBe("turn");
		const rotatedOptions = await rotated.started;
		expect(rotatedOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		expect(rotatedOptions.vibeWorker?.browser).toBe(true);
		expect(rotatedOptions.task).toContain("rotate-now");
		expect(rotatedOptions.task).toContain("FACT-ALPHA");
		expect(rotatedOptions.task).toContain("Parser drops trailing fields.");
		expect(rotatedOptions.task).not.toContain("duplicate: no change");
		expect(rotatedOptions.task).not.toContain("vibe_report");
		expect(rotatedOptions.task).not.toContain(`history://${spawned.id}`);
		expect(rotatedOptions.task).not.toContain("explore-initial");
		expect(followUps).toHaveLength(VIBE_EXPLORER_MAX_TURNS - 1);
		expect(AgentRegistry.global().get(spawned.id)).toBeUndefined();
		await rotated.finish(structured("FACT-ALPHA rotated"));
		const rotatedJob = await awaitJob(manager, outcome.jobId!);
		expect(firstReportId).not.toBe(reportIdFromText(rotatedJob.text));
		await expect(registry.send(parent, { session: spawned.id, message: "late" })).rejects.toThrow(/dead/);
		expect(registry.screens(parent).find(screen => screen.id === outcome.id)?.role).toBe("explorer");
	});

	it("rotates under high context pressure without interrupting active work and preserves queued messages", async () => {
		const registry = VibeSessionRegistry.global();
		const spawns = setupSpawnMock();
		const initial = spawns.defer("pressure-initial");
		const spawned = await registry.spawn(parent, { prompt: "pressure-initial", role: "explorer" });
		await initial.started;
		const steer = vi.fn(async () => {});
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: OWNER,
			session: liveSession(VIBE_EXPLORER_CONTEXT_PRESSURE_PERCENT + 15, true, steer),
			status: "running",
		});
		const followUp = vi.fn(async () => {
			throw new Error("follow-up should not run when the Explorer rotates");
		});
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(followUp);

		const steered = await registry.send(parent, { session: spawned.id, message: "steer-this" });
		expect(steered).toEqual({ id: spawned.id, mode: "steered" });
		expect(steer).toHaveBeenCalled();
		expect(spawns.calls).toHaveLength(1);

		AgentRegistry.global().setStatus(spawned.id, "idle");
		await initial.finish(structured("FACT-PRESSURE initial finding"));
		await awaitJob(manager, spawned.jobId);

		const rotated = spawns.defer("pressure-next");
		const outcome = await registry.send(parent, { session: spawned.id, message: "pressure-next" });
		expect(outcome.id).not.toBe(spawned.id);
		const rotatedOptions = await rotated.started;
		expect(rotatedOptions.task).toContain("pressure-next");
		expect(rotatedOptions.task).toContain("FACT-PRESSURE");
		expect(rotatedOptions.task).toMatch(/context pressure/i);
		expect(followUp).not.toHaveBeenCalled();
		await rotated.finish(structured("FACT-PRESSURE rotated"));
		await awaitJob(manager, outcome.jobId!);

		// Queued message survives an active turn and rotates at the settled boundary.
		const queuedInitial = spawns.defer("queue-initial");
		const queuedExplorer = await registry.spawn(parent, { prompt: "queue-initial", role: "explorer" });
		await queuedInitial.started;
		AgentRegistry.global().register({
			id: queuedExplorer.id,
			displayName: queuedExplorer.id,
			kind: "sub",
			parentId: OWNER,
			session: liveSession(VIBE_EXPLORER_CONTEXT_PRESSURE_PERCENT + 10),
			status: "running",
		});
		const queued = await registry.send(parent, { session: queuedExplorer.id, message: "queued-message" });
		expect(queued).toEqual({ id: queuedExplorer.id, mode: "queued" });
		const queuedRotation = spawns.defer("queued-message");
		AgentRegistry.global().setStatus(queuedExplorer.id, "idle");
		await queuedInitial.finish(structured("FACT-QUEUED initial finding"));
		await awaitJob(manager, queuedExplorer.jobId);
		const queuedOptions = await queuedRotation.started;
		expect(queuedOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		expect(queuedOptions.vibeWorker?.browser).toBe(true);
		expect(queuedOptions.task).toContain("queued-message");
		expect(queuedOptions.task).toContain("FACT-QUEUED");
		await queuedRotation.finish(structured("FACT-QUEUED rotated"));
		await manager.waitForAll();
		await expect(registry.send(parent, { session: queuedExplorer.id, message: "late" })).rejects.toThrow(/dead/);
	});

	it("keeps Builder in its own session and never rotates writers on pressure", async () => {
		const registry = VibeSessionRegistry.global();
		const spawns = setupSpawnMock();
		const initial = spawns.defer("builder-own");
		const spawned = await registry.spawn(parent, { prompt: "builder-own", role: "builder" });
		const initialOptions = await initial.started;
		expect(initialOptions.vibeWorker?.builtinTools).toBe("agent");
		expect(initialOptions.vibeWorker?.browser).not.toBe(true);
		AgentRegistry.global().register({
			id: spawned.id,
			displayName: spawned.id,
			kind: "sub",
			parentId: OWNER,
			session: liveSession(VIBE_EXPLORER_CONTEXT_PRESSURE_PERCENT + 19),
			status: "idle",
		});
		await initial.finish(structured("BUILT"));
		await awaitJob(manager, spawned.jobId);

		const followUps: FollowUpTurnOptions[] = [];
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUps.push(options);
			return resultFor(options, structured("FIXED"));
		});
		const sent = await registry.send(parent, { session: spawned.id, message: "builder-fix" });
		expect(sent.id).toBe(spawned.id);
		expect(sent.mode).toBe("turn");
		await awaitJob(manager, sent.jobId!);
		expect(followUps).toHaveLength(1);
		expect(followUps[0]?.vibeWorker?.builtinTools).toBe("agent");
		expect(spawns.calls).toHaveLength(1);
	});

	it("delivers successful role turns as archived previews and keeps BLOCKED/NEEDS_DECISION/failures immediate", async () => {
		const { entries, sessionManager } = fakePersistentSession();
		parent = setupParent(manager, {}, { sessionFile: SESSION_FILE, sessionManager });
		const registry = VibeSessionRegistry.global();

		const markerTail = "TAIL-PREVIEW-ONLY";
		const runs = new Map<string, { output: string; extra?: Partial<SingleResult>; progress?: boolean }>();
		runs.set("success-role", {
			output: `SUMMARY\nLong success marker LONG-SUCCESS\nFACTS\n${"fact ".repeat(400)} ${markerTail}\nUNKNOWN\nRisk recorded`,
		});
		runs.set("blocked-role", { output: "BLOCKED\nWaiting on decision DETAIL-BLOCKED", progress: true });
		runs.set("decision-role", { output: "NEEDS_DECISION\nPick option DETAIL-DECISION", progress: true });
		runs.set("failed-role", { output: "partial output", extra: { exitCode: 1, error: "worker crashed" } });
		runs.set("legacy-long", {
			output: [
				"legacy-start",
				...Array.from({ length: 400 }, (_, index) => `legacy-${index} ${"x".repeat(20)}`),
				"legacy-tail",
			].join("\n"),
		});
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const marker = [...runs.keys()].find(key => options.task.includes(key));
			if (!marker) throw new Error(`Unexpected worker prompt: ${options.task}`);
			const run = runs.get(marker)!;
			if (run.progress) {
				const progress: AgentProgress = {
					index: options.index,
					id: options.id,
					agent: options.agent.name,
					agentSource: options.agent.source,
					status: "running",
					task: options.task,
					recentTools: [{ tool: "trace_tool_marker", args: "trace-args-marker", endMs: 1 }],
					recentOutput: [],
					toolCount: 1,
					requests: 1,
					tokens: 0,
					cost: 0,
					durationMs: 1,
				};
				options.onProgress?.(progress);
			}
			return resultFor(options, run.output, run.extra ?? {});
		});

		const success = await registry.spawn(parent, { prompt: "success-role", role: "explorer" });
		const successJob = await awaitJob(manager, success.jobId);
		expect(successJob.status).toBe("completed");
		const reportId = reportIdFromText(successJob.text);
		expect(successJob.text).toContain(`Report ${reportId} | explorer`);
		expect(successJob.text).toContain("LONG-SUCCESS");
		expect(successJob.text.match(/vibe_report/g)).toHaveLength(1);
		expect(successJob.text).not.toContain(markerTail);
		expect(successJob.text).not.toMatch(/agent:\/\//);
		const persistedReports = reportEntries(entries);
		expect(persistedReports).toHaveLength(1);
		expect(persistedReports[0]).toMatchObject({
			ownerId: OWNER,
			parentSessionId: PARENT_SESSION,
			action: "report",
		});
		expect(persistedReports[0]).toMatchObject({
			report: {
				id: reportId,
				workerId: success.id,
				turn: 1,
				role: "explorer",
			},
		});
		expect(JSON.stringify(persistedReports[0])).toContain(markerTail);

		const blocked = await registry.spawn(parent, { prompt: "blocked-role", role: "explorer" });
		const blockedJob = await awaitJob(manager, blocked.jobId);
		expect(blockedJob.status).toBe("completed");
		expect(blockedJob.text).toContain("BLOCKED");
		expect(blockedJob.text).toContain("DETAIL-BLOCKED");
		expect(blockedJob.text).toContain("trace_tool_marker");
		expect(reportEntries(entries)).toHaveLength(1);
		expect(registry.getDirectorReportStats(parent)).toMatchObject({ count: 1, unaccepted: 0 });

		const decision = await registry.spawn(parent, { prompt: "decision-role", role: "builder" });
		const decisionJob = await awaitJob(manager, decision.jobId);
		expect(decisionJob.status).toBe("completed");
		expect(decisionJob.text).toContain("NEEDS_DECISION");
		expect(decisionJob.text).toContain("DETAIL-DECISION");
		expect(reportEntries(entries)).toHaveLength(1);

		const failed = await registry.spawn(parent, { prompt: "failed-role", role: "explorer" });
		const failedJob = await awaitJob(manager, failed.jobId);
		expect(failedJob.status).toBe("failed");
		expect(failedJob.text).toContain("worker crashed");
		expect(reportEntries(entries)).toHaveLength(1);

		const legacy = await registry.spawn(parent, { prompt: "legacy-long" });
		const legacyJob = await awaitJob(manager, legacy.jobId);
		expect(legacyJob.status).toBe("completed");
		expect(legacyJob.text).toContain("legacy-start");
		expect(legacyJob.text).toMatch(/truncated/i);
		expect(reportEntries(entries)).toHaveLength(1);
	});

	it("injects only validated same-scope report snapshots into a new worker brief", async () => {
		const sessionA = fakePersistentSession();
		parent = setupParent(manager, {}, { sessionFile: SESSION_FILE, sessionManager: sessionA.sessionManager });
		const registry = VibeSessionRegistry.global();
		const captured = setupImmediateSpawns(options => {
			if (options.task.includes("explore-snap")) return structured("SNAP-FACT-ALPHA finding");
			if (options.task.includes("explore-large")) return `SUMMARY\n${"h".repeat(15_500)}`;
			if (options.task.includes("explore-over")) return `SUMMARY\n${"o".repeat(12_000)}`;
			if (options.task.includes("build-")) return structured("BUILT");
			throw new Error(`Unexpected prompt: ${options.task}`);
		});

		const explorer = await registry.spawn(parent, { prompt: "explore-snap", role: "explorer" });
		const explorerJob = await awaitJob(manager, explorer.jobId);
		const reportId = reportIdFromText(explorerJob.text);

		const builder = await registry.spawn(parent, {
			prompt: "build-from-snapshot",
			role: "builder",
			reports: [reportId],
		});
		await awaitJob(manager, builder.jobId);
		const builderOptions = captured.get(builder.id)!;
		expect(builderOptions.task).toContain("build-from-snapshot");
		expect(builderOptions.task).toContain("SNAP-FACT-ALPHA");
		expect(builderOptions.task).toContain(reportId);
		expect(builderOptions.task).not.toContain(`history://${explorer.id}`);

		await expect(
			registry.spawn(parent, { prompt: "missing-report", role: "builder", reports: ["missing-id"] }),
		).rejects.toThrow(/Unknown, expired, or cross-scope/);
		await expect(
			registry.spawn(parent, {
				prompt: "too-many",
				role: "builder",
				reports: Array.from({ length: VIBE_DIRECTOR_BRIEF_MAX_REPORTS + 1 }, (_, index) => `missing-${index}`),
			}),
		).rejects.toThrow(/At most/);

		const largeExplorer = await registry.spawn(parent, { prompt: "explore-large", role: "explorer" });
		const largeReportId = reportIdFromText((await awaitJob(manager, largeExplorer.jobId)).text);
		const largeBuilder = await registry.spawn(parent, {
			prompt: "build-large-snapshot",
			role: "builder",
			reports: [largeReportId],
		});
		await awaitJob(manager, largeBuilder.jobId);
		const largeTask = captured.get(largeBuilder.id)?.task ?? "";
		expect(largeTask).toContain(largeReportId);
		expect(largeTask).toContain("h".repeat(15_500));

		const overIds: string[] = [];
		for (let index = 0; index < 2; index++) {
			const over = await registry.spawn(parent, { prompt: `explore-over-${index}`, role: "explorer" });
			overIds.push(reportIdFromText((await awaitJob(manager, over.jobId)).text));
		}
		await expect(
			registry.spawn(parent, { prompt: "over-cap", role: "builder", reports: [largeReportId, ...overIds] }),
		).rejects.toThrow(/exceed/);

		const sessionB = fakePersistentSession();
		const parentB = setupParent(
			manager,
			{ getAgentId: () => "other-owner", getSessionId: () => "other-parent-session" },
			{ sessionFile: "/tmp/omp-director-runtime-test/other.jsonl", sessionManager: sessionB.sessionManager },
		);
		await expect(
			registry.spawn(parentB, { prompt: "cross-scope", role: "builder", reports: [reportId] }),
		).rejects.toThrow(/Unknown, expired, or cross-scope/);
	});

	it("enforces directorReport permissions, Builder-only external-evidence verdicts, and scope/unknown failures", async () => {
		const { entries, sessionManager } = fakePersistentSession();
		parent = setupParent(manager, {}, { sessionFile: SESSION_FILE, sessionManager });
		const registry = VibeSessionRegistry.global();
		setupImmediateSpawns(options => {
			if (options.task.includes("build-one")) return structured("BUILT-ONE");
			if (options.task.includes("build-two")) return structured("BUILT-TWO");
			if (options.task.includes("explore-one")) return structured("EXPLORED-ONE");
			if (options.task.includes("build-expired")) return structured("BUILT-EXPIRED");
			throw new Error(`Unexpected prompt: ${options.task}`);
		});

		const builderOne = await registry.spawn(parent, { prompt: "build-one", role: "builder" });
		const oneJob = await awaitJob(manager, builderOne.jobId);
		const reportOne = reportIdFromText(oneJob.text);
		const builderTwo = await registry.spawn(parent, { prompt: "build-two", role: "builder" });
		const twoJob = await awaitJob(manager, builderTwo.jobId);
		const reportTwo = reportIdFromText(twoJob.text);
		const explorer = await registry.spawn(parent, { prompt: "explore-one", role: "explorer" });
		const explorerJob = await awaitJob(manager, explorer.jobId);
		const reportExplorer = reportIdFromText(explorerJob.text);

		expect(registry.getDirectorReportStats(parent)).toMatchObject({
			count: 3,
			accepted: 0,
			rejected: 0,
			unaccepted: 2,
		});

		expect(await registry.directorReport(parent, { action: "read", id: reportOne })).toContain("BUILT-ONE");
		expect(await registry.directorReport(parent, { action: "read", id: reportOne, section: "SUMMARY" })).toBe(
			"BUILT-ONE",
		);
		await expect(
			registry.directorReport(parent, { action: "read", id: reportOne, section: "NOT_A_SECTION" }),
		).rejects.toThrow(/section/i);

		const planParent = setupParent(
			manager,
			{
				getPlanModeState: () => ({ enabled: true }) as unknown as PlanModeState,
			},
			{ sessionFile: SESSION_FILE, sessionManager },
		);
		expect(await registry.directorReport(planParent, { action: "read", id: reportOne })).toContain("BUILT-ONE");
		await expect(
			registry.directorReport(planParent, { action: "accept", id: reportOne, evidence: "checked" }),
		).rejects.toThrow(/plan/i);

		const scope = registry.ownerScope(parent);
		registry.setReadOnlyLock(scope, true, { reason: "compare" });
		expect(await registry.directorReport(parent, { action: "read", id: reportOne })).toContain("BUILT-ONE");
		await expect(
			registry.directorReport(parent, { action: "accept", id: reportOne, evidence: "checked" }),
		).rejects.toThrow(/read-only locked/i);
		registry.setReadOnlyLock(scope, false);

		await expect(
			registry.directorReport(parent, { action: "accept", id: reportExplorer, evidence: "checked" }),
		).rejects.toThrow(/Builder/i);

		await expect(registry.directorReport(parent, { action: "accept", id: reportOne })).rejects.toThrow(/evidence/i);
		await expect(
			registry.directorReport(parent, { action: "accept", id: reportOne, evidence: "   " }),
		).rejects.toThrow(/evidence/i);
		expect(
			await registry.directorReport(parent, {
				action: "accept",
				id: reportOne,
				evidence: "checked src/parser.ts:42 and ran focused test",
			}),
		).toMatch(/Accepted/);
		await expect(
			registry.directorReport(parent, { action: "accept", id: reportOne, evidence: "second check" }),
		).rejects.toThrow(/already has a one-time/);
		await expect(registry.directorReport(parent, { action: "reject", id: reportTwo })).rejects.toThrow(/evidence/i);
		const [rejectedVerdict, conflictingAccept] = await Promise.allSettled([
			registry.directorReport(parent, {
				action: "reject",
				id: reportTwo,
				evidence: "focused test still fails at src/parser.ts:9",
			}),
			registry.directorReport(parent, { action: "accept", id: reportTwo, evidence: "conflicting check" }),
		]);
		expect(rejectedVerdict.status).toBe("fulfilled");
		expect(conflictingAccept.status).toBe("rejected");
		expect(registry.getDirectorReportStats(parent)).toMatchObject({
			count: 3,
			accepted: 1,
			rejected: 1,
			unaccepted: 0,
		});
		const verdictEntries = lifecycleData(entries).filter(data => data.action === "report-verdict");
		expect(verdictEntries).toHaveLength(2);
		expect(verdictEntries[0]).toMatchObject({
			ownerId: OWNER,
			parentSessionId: PARENT_SESSION,
			reportId: reportOne,
			decision: "accept",
		});
		const reportTwoVerdicts = verdictEntries.filter(data => data.reportId === reportTwo);
		expect(reportTwoVerdicts).toHaveLength(1);
		expect(reportTwoVerdicts[0]?.decision).toBe("reject");

		await expect(
			registry.directorReport(parent, { action: "accept", id: "missing-id", evidence: "checked" }),
		).rejects.toThrow(/Unknown, expired, or cross-scope/i);

		const sessionB = fakePersistentSession();
		const parentB = setupParent(
			manager,
			{ getAgentId: () => "other-owner", getSessionId: () => "other-parent-session" },
			{ sessionFile: "/tmp/omp-director-runtime-test/other.jsonl", sessionManager: sessionB.sessionManager },
		);
		await expect(
			registry.directorReport(parentB, { action: "accept", id: reportOne, evidence: "checked" }),
		).rejects.toThrow(/Unknown, expired, or cross-scope/i);
		expect(registry.getDirectorReportStats(parentB).count).toBe(0);

		await registry.setStrategy(parent, "swarm", { source: "command" });
		await expect(registry.directorReport(parent, { action: "read", id: reportOne })).rejects.toThrow(/director/i);
	});

	it("replays persisted reports and verdicts incrementally without breaking old sessions on malformed, duplicate, or expired entries", async () => {
		const { entries, sessionManager } = fakePersistentSession();
		parent = setupParent(manager, {}, { sessionFile: SESSION_FILE, sessionManager });
		let registry = VibeSessionRegistry.global();
		const output = structured("REPLAY-BUILT", { FACTS: "replay fact" });
		setupImmediateSpawns(
			options => {
				if (options.task.includes("build-replay")) return output;
				throw new Error(`Unexpected prompt: ${options.task}`);
			},
			options => {
				const childFile = path.resolve(SESSION_FILE.slice(0, -6), `${options.id}.jsonl`);
				AgentRegistry.global().register({
					id: options.id,
					displayName: options.id,
					kind: "sub",
					parentId: OWNER,
					session: liveSession(10),
					sessionFile: childFile,
					status: "idle",
				});
			},
		);
		const builder = await registry.spawn(parent, { prompt: "build-replay", role: "builder" });
		const firstJob = await awaitJob(manager, builder.jobId);
		const reportOne = reportIdFromText(firstJob.text);
		expect(
			await registry.directorReport(parent, {
				action: "accept",
				id: reportOne,
				evidence: "external first check",
			}),
		).toMatch(/Accepted/);
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options =>
			resultFor(options, output),
		);
		const followUp = await registry.send(parent, { session: builder.id, message: "same output again" });
		const secondJob = await awaitJob(manager, followUp.jobId!);
		const reportTwo = reportIdFromText(secondJob.text);
		expect(reportTwo).not.toBe(reportOne);
		expect(secondJob.text).toContain(`Report ${reportTwo} | builder`);
		expect(secondJob.text).toContain("duplicate: no change");
		expect(secondJob.text).not.toContain("REPLAY-BUILT");
		expect(secondJob.text).not.toContain("vibe_report");
		expect(registry.getDirectorReportStats(parent)).toMatchObject({
			count: 2,
			accepted: 1,
			unaccepted: 1,
		});
		expect(
			await registry.directorReport(parent, {
				action: "accept",
				id: reportTwo,
				evidence: "external second check",
			}),
		).toMatch(/Accepted/);
		expect(registry.getDirectorReportStats(parent)).toMatchObject({
			count: 2,
			accepted: 2,
			unaccepted: 0,
		});

		const firstReportEntry = entries.find(entry => isRecord(entry.data) && entry.data.action === "report")!;
		const firstVerdictEntry = entries.find(
			entry => isRecord(entry.data) && entry.data.action === "report-verdict" && entry.data.reportId === reportOne,
		)!;
		entries.push(lifecycleEntry(firstVerdictEntry.data as Record<string, unknown>));
		entries.push(verdictEntry({ reportId: "ghost-report", decision: "accept", evidence: "ghost", id: builder.id }));
		entries.push(
			reportEntry({
				id: "rpt-malformed",
				workerId: builder.id,
				turn: 3,
				role: "admin",
				output: "SUMMARY\nbad role",
				preview: "bad role",
			}),
		);
		entries.push(
			reportEntry(
				{
					id: "rpt-foreign",
					workerId: "other",
					turn: 1,
					role: "explorer",
					output: "SUMMARY\nforeign",
					preview: "Report rpt-foreign | Summary: foreign",
				},
				{ id: builder.id, ownerId: "other-owner" },
			),
		);
		entries.push(
			lifecycleEntry({
				version: 1,
				id: builder.id,
				ownerId: OWNER,
				parentSessionId: PARENT_SESSION,
				action: "mystery",
			}),
		);
		entries.push(lifecycleEntry(firstReportEntry.data as Record<string, unknown>));

		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		registry = VibeSessionRegistry.global();
		await registry.rehydrate(parent);
		expect(registry.getDirectorReportStats(parent)).toMatchObject({
			count: 2,
			accepted: 2,
			rejected: 0,
			unaccepted: 0,
			duplicates: 1,
		});
		expect(await registry.directorReport(parent, { action: "read", id: reportOne })).toContain("REPLAY-BUILT");
		expect(await registry.directorReport(parent, { action: "read", id: reportTwo })).toContain("REPLAY-BUILT");
		await expect(registry.directorReport(parent, { action: "read", id: "ghost-report" })).rejects.toThrow(
			/unknown|expired/i,
		);
		await expect(registry.directorReport(parent, { action: "read", id: "rpt-malformed" })).rejects.toThrow(
			/unknown|expired/i,
		);
		await expect(registry.directorReport(parent, { action: "read", id: "rpt-foreign" })).rejects.toThrow(
			/unknown|expired/i,
		);

		const expiryEntries = Array.from({ length: 70 }, (_, index) =>
			reportEntry({
				id: `rpt-exp-${index}`,
				workerId: "w-exp",
				turn: index + 1,
				role: index === 0 ? "builder" : "explorer",
				output: `SUMMARY\nOLD-REPORT-${index}`,
			}),
		);
		expiryEntries.push(
			verdictEntry({
				reportId: "rpt-exp-0",
				decision: "accept",
				evidence: "verdict for expired report",
				id: "w-exp",
			}),
		);
		entries.push(...expiryEntries);

		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		registry = VibeSessionRegistry.global();
		await registry.rehydrate(parent);
		expect(await registry.directorReport(parent, { action: "read", id: "rpt-exp-69" })).toContain("OLD-REPORT-69");
		await expect(registry.directorReport(parent, { action: "read", id: "rpt-exp-0" })).rejects.toThrow(
			/unknown|expired/i,
		);
		await expect(
			registry.directorReport(parent, { action: "accept", id: "rpt-exp-0", evidence: "external check" }),
		).rejects.toThrow(/unknown|expired/i);
		expect(registry.getDirectorReportStats(parent).count).toBe(64);
	});

	it("persists roles, restores legacy spawns, and never widens Explorer or Builder on restart or strategy switch", async () => {
		using dir = TempDir.createSync("omp-director-runtime-");
		const storage = new MemorySessionStorage();
		const sessionManager = SessionManager.create(dir.path(), dir.path(), storage);
		const jobs = new AsyncJobManager({ onJobComplete: () => {} });
		try {
			const persistentParent = setupParent(
				jobs,
				{ cwd: dir.path() },
				{ sessionFile: sessionManager.getSessionFile() ?? null, sessionManager },
			);
			const runOutputs = new Map<string, string>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const marker = [...runOutputs.keys()].find(key => options.task.includes(key));
				const childFile = path.resolve(options.artifactsDir!, `${options.id}.jsonl`);
				await options.sessionStorage?.writeText(
					childFile,
					`${JSON.stringify({ type: "session", id: options.id, cwd: dir.path() })}\n` +
						`${JSON.stringify({ type: "session_init", id: "init", systemPrompt: ["worker"] })}\n`,
				);
				AgentRegistry.global().register({
					id: options.id,
					displayName: options.id,
					kind: "sub",
					parentId: options.parentAgentId,
					session: null,
					sessionFile: childFile,
					sessionStorage: options.sessionStorage,
					status: "parked",
				});
				return resultFor(options, marker ? runOutputs.get(marker)! : structured("done"));
			});
			runOutputs.set("explore-role", structured("explored"));
			runOutputs.set("build-role", structured("built"));
			runOutputs.set("legacy-role", structured("legacy"));

			let registry = VibeSessionRegistry.global();
			const explorer = await registry.spawn(persistentParent, { prompt: "explore-role", role: "explorer" });
			await awaitJob(jobs, explorer.jobId);
			const builder = await registry.spawn(persistentParent, { prompt: "build-role", role: "builder" });
			await awaitJob(jobs, builder.jobId);
			const legacy = await registry.spawn(persistentParent, { prompt: "legacy-role" });
			await awaitJob(jobs, legacy.jobId);

			const spawnEvents: Array<Record<string, unknown>> = [];
			for (const entry of sessionManager.getBranch()) {
				if (entry.type !== "custom" || !isRecord(entry.data)) continue;
				if (entry.data.id !== explorer.id && entry.data.id !== builder.id && entry.data.id !== legacy.id) continue;
				if (entry.data.action === "spawn") spawnEvents.push(entry.data);
			}
			expect(spawnEvents.find(data => data.id === explorer.id)?.role).toBe("explorer");
			expect(spawnEvents.find(data => data.id === builder.id)?.role).toBe("builder");
			expect(spawnEvents.find(data => data.id === legacy.id)?.role).toBeUndefined();

			const followUps: FollowUpTurnOptions[] = [];
			vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
				followUps.push(options);
				return resultFor(options, structured("followed up"));
			});

			VibeSessionRegistry.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			registry = VibeSessionRegistry.global();
			expect(await registry.rehydrate(persistentParent)).toBe(3);

			for (const id of [explorer.id, builder.id, legacy.id]) {
				const sent = await registry.send(persistentParent, { session: id, message: `follow-${id}` });
				await awaitJob(jobs, sent.jobId!);
			}
			const byId = new Map(followUps.map(options => [options.id, options]));
			expect(byId.get(explorer.id)?.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
			expect(byId.get(explorer.id)?.vibeWorker?.browser).toBe(true);
			expect(byId.get(builder.id)?.vibeWorker?.builtinTools).toBe("agent");
			expect(byId.get(builder.id)?.vibeWorker?.browser).not.toBe(true);
			expect(byId.get(legacy.id)?.vibeWorker?.builtinTools).toBe("agent");
			expect(byId.get(legacy.id)?.vibeWorker?.browser).not.toBe(true);

			await registry.setStrategy(persistentParent, "swarm", { source: "command" });
			followUps.length = 0;
			const swarmExplorer = await registry.send(persistentParent, {
				session: explorer.id,
				message: "swarm-explore-followup",
			});
			await awaitJob(jobs, swarmExplorer.jobId!);
			const swarmBuilder = await registry.send(persistentParent, {
				session: builder.id,
				message: "swarm-builder-followup",
			});
			await awaitJob(jobs, swarmBuilder.jobId!);
			const swarmById = new Map(followUps.map(options => [options.id, options]));
			expect(swarmById.get(explorer.id)?.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
			expect(swarmById.get(explorer.id)?.vibeWorker?.browser).toBe(true);
			expect(swarmById.get(builder.id)?.vibeWorker?.builtinTools).toBe("agent");
			expect(swarmById.get(builder.id)?.vibeWorker?.browser).not.toBe(true);

			// Restart while locked: restored Builder must remain read-only, never widen.
			VibeSessionRegistry.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			registry = VibeSessionRegistry.global();
			registry.setReadOnlyLock(registry.ownerScope(persistentParent), true, { reason: "plan" });
			expect(await registry.rehydrate(persistentParent)).toBe(3);
			followUps.length = 0;
			const lockedBuilder = await registry.send(persistentParent, {
				session: builder.id,
				message: "locked-followup",
			});
			await awaitJob(jobs, lockedBuilder.jobId!);
			expect(followUps[0]?.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
			expect(followUps[0]?.vibeWorker?.browser).not.toBe(true);

			const lockedExplorer = await registry.send(persistentParent, {
				session: explorer.id,
				message: "locked-explorer-followup",
			});
			await awaitJob(jobs, lockedExplorer.jobId!);
			expect(followUps[1]?.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
			expect(followUps[1]?.vibeWorker?.browser).not.toBe(true);
		} finally {
			await jobs.dispose({ timeoutMs: 100 });
			await sessionManager.close();
		}
	});
});
