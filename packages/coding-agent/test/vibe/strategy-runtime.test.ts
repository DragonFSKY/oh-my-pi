import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { type VibeStrategy, VIBE_SWARM_WAKE_BUDGET } from "@oh-my-pi/pi-coding-agent/vibe/strategy";
import { VIBE_PLAN_READONLY_TOOLS } from "@oh-my-pi/pi-coding-agent/vibe/worker-policy";

import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const OWNER = "strategy-owner";
const PARENT_SESSION = "test-parent-session";
const SESSION_FILE = "/tmp/vibe-strategy-runtime-test/session.jsonl";

interface DeferredRun {
	started: Promise<ExecutorOptions>;
	finish: (output: string, extra?: Partial<SingleResult>) => Promise<void>;
}

function setupRuns() {
	const pending = new Map<
		string,
		{
			started: PromiseWithResolvers<ExecutorOptions>;
			result: PromiseWithResolvers<SingleResult>;
		}
	>();
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(options => {
		const match = [...pending.entries()].find(([key]) => options.task.startsWith(key));
		if (!match) throw new Error(`Unexpected worker prompt: ${options.task}`);
		const run = match[1];
		run.started.resolve(options);
		const signal = options.signal;
		if (!signal) return run.result.promise;
		const aborted = Promise.withResolvers<never>();
		const onAbort = () => aborted.reject(new Error("aborted"));
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		return Promise.race([run.result.promise, aborted.promise]).finally(() =>
			signal.removeEventListener("abort", onAbort),
		);
	});
	return {
		defer(key: string): DeferredRun {
			const started = Promise.withResolvers<ExecutorOptions>();
			const result = Promise.withResolvers<SingleResult>();
			pending.set(key, { started, result });
			return {
				started: started.promise,
				async finish(output, extra = {}) {
					const options = await started.promise;
					result.resolve({ ...finishedVibeRun(options), output, ...extra });
				},
			};
		},
	};
}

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
		},
		flush: async () => {},
		getEntries: () => entries,
		getBranch: () => entries,
		getStorage: () => undefined,
		appendModeChange: () => {},
	};
	return { entries, sessionManager };
}

describe("vibe runtime strategies", () => {
	let manager: AsyncJobManager;

	beforeEach(() => {
		manager = new AsyncJobManager({});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("persists director/swarm/flow, rejects removed strategies, and falls back to director on legacy entries", async () => {
		const { entries, sessionManager } = fakePersistentSession();
		const parent = setupParent(manager, {}, { sessionFile: SESSION_FILE, sessionManager });
		const registry = VibeSessionRegistry.global();
		const scope = registry.ownerScope(parent);

		const initial = registry.getStrategyState(parent);
		expect(initial).toMatchObject({
			requested: "director",
			effective: "director",
			source: "default",
			readonly: false,
		});
		for (const removed of ["board", "tree", "review", "auto"]) {
			await expect(registry.setStrategy(parent, removed as VibeStrategy)).rejects.toThrow(
				/Unknown Vibe strategy .*Valid: director, swarm, flow/,
			);
		}

		await registry.setStrategy(parent, "flow", { source: "command", reason: "dag" });
		expect(entries).toHaveLength(1);
		VibeSessionRegistry.resetGlobalForTests();
		const restoredRegistry = VibeSessionRegistry.global();
		await restoredRegistry.rehydrate(parent);
		const restored = restoredRegistry.getStrategyState(parent);
		expect(restored.requested).toBe("flow");
		expect(restored.effective).toBe("flow");
		expect(restored.source).toBe("restored");
		expect(restoredRegistry.isReadOnlyLocked(scope)).toBe(false);

		// A legacy removed strategy after a valid selection falls back to director without rewriting history.
		entries.push({
			type: "custom",
			customType: "vibe-session-lifecycle",
			data: {
				version: 1,
				id: "strategy",
				ownerId: OWNER,
				parentSessionId: PARENT_SESSION,
				action: "strategy",
				strategy: "review",
				reason: "legacy",
				at: Date.now(),
			},
			timestamp: new Date().toISOString(),
		});
		const beforeLength = entries.length;
		VibeSessionRegistry.resetGlobalForTests();
		const fallbackRegistry = VibeSessionRegistry.global();
		fallbackRegistry.setReadOnlyLock(scope, true, { reason: "plan" });
		await fallbackRegistry.rehydrate(parent);
		const fallback = fallbackRegistry.getStrategyState(parent);
		expect(fallback.requested).toBe("director");
		expect(fallback.effective).toBe("director");
		expect(fallback.source).toBe("restored");
		expect(fallbackRegistry.isReadOnlyLocked(scope)).toBe(true);
		expect(entries).toHaveLength(beforeLength);
		await expect(fallbackRegistry.setStrategy(parent, "swarm", { source: "command" })).rejects.toThrow(
			/read-only locked/,
		);
	});

	it("enforces bounded named swarm messaging and injects text message tools", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();
		const scope = registry.ownerScope(parent);
		await registry.setStrategy(parent, "swarm", { source: "command" });
		registry.registerRecordForTests({ id: "w1", ownerId: OWNER, state: "running", jobId: "j1" });
		registry.registerRecordForTests({ id: "w2", ownerId: OWNER, state: "running", jobId: "j2" });

		const first = registry.sendPublicMessage(scope, "w1", { to: "w2", text: "hello" });
		expect(first).toMatchObject({ from: "w1", to: "w2", text: "hello" });
		expect(registry.listPublicMessages(parent)).toHaveLength(1);
		expect(() => registry.sendPublicMessage(scope, "w1", { to: "*", text: "broadcast" })).toThrow();
		expect(() => registry.sendPublicMessage(scope, "w1", { to: "w1", text: "self" })).toThrow();
		expect(() => registry.sendPublicMessage(scope, "w1", { to: "missing", text: "x" })).toThrow();

		for (let i = 1; i < VIBE_SWARM_WAKE_BUDGET; i++) {
			registry.sendPublicMessage(scope, "w1", { to: "w2", text: `msg ${i}` });
		}
		expect(() => registry.sendPublicMessage(scope, "w1", { to: "w2", text: "over budget" })).toThrow();
		const observables = registry.getStrategyObservables(parent);
		expect(observables.wakeBudgetUsed).toBe(VIBE_SWARM_WAKE_BUDGET);
		expect(observables.publicMessages).toBe(VIBE_SWARM_WAKE_BUDGET);
		expect(observables.workerWakeups).toBe(VIBE_SWARM_WAKE_BUDGET);

		const run = runs.defer("swarm-worker");
		const spawned = await registry.spawn(parent, { prompt: "swarm-worker" });
		const options = await run.started;
		expect(options.vibeWorker?.builtinTools).toBe("agent");
		expect(options.vibeWorker?.capabilities).toEqual(["swarm-message"]);
		expect(options.vibeWorker?.tools?.map(tool => tool.name)).toEqual(["vibe_message"]);
		expect(registry.screensForScope(scope).map(screen => screen.id)).toContain(spawned.id);
		const otherParent = setupParent(manager, { getSessionId: () => "other-parent-session" });
		expect(registry.getStrategyState(otherParent).requested).toBe("director");
		await expect(() => registry.listPublicMessages(otherParent)).toThrow();

		registry.setReadOnlyLock(scope, true, { reason: "plan" });
		const lockedRun = runs.defer("locked-worker");
		await registry.spawn(parent, { prompt: "locked-worker" });
		const lockedOptions = await lockedRun.started;
		expect(lockedOptions.vibeWorker?.builtinTools).toEqual([...VIBE_PLAN_READONLY_TOOLS]);
		await run.finish("done");
	});

	it("validates flow DAGs atomically, gates tasks, inherits dependency results, and propagates failure", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();
		await registry.setStrategy(parent, "flow", { source: "command" });
		const a = runs.defer("task-a");
		const b = runs.defer("task-b");
		const added = await registry.addFlowTasks(parent, [
			{ id: "a", prompt: "task-a" },
			{ id: "b", prompt: "task-b", dependsOn: ["a"] },
		]);
		expect(added.map(task => task.state)).toEqual(["running", "pending"]);
		await a.started;
		expect(registry.listFlowTasks(parent).find(task => task.id === "b")?.state).toBe("pending");

		await expect(
			registry.addFlowTasks(parent, [
				{ id: "c", prompt: "c", dependsOn: ["d"] },
				{ id: "d", prompt: "d", dependsOn: ["c"] },
			]),
		).rejects.toThrow(/cycle/);
		await expect(registry.addFlowTasks(parent, [{ id: "e", prompt: "e", dependsOn: ["missing"] }])).rejects.toThrow();
		await expect(registry.addFlowTasks(parent, [{ id: "a", prompt: "dup" }])).rejects.toThrow(/Duplicate/);
		expect(registry.listFlowTasks(parent)).toHaveLength(2);

		await a.finish("alpha result");
		const aJob = manager.getAllJobs().find(job => job.label.includes("task-a"));
		if (aJob) await aJob.promise;
		const bOptions = await b.started;
		expect(bOptions.task).toContain("alpha result");
		expect(registry.listFlowTasks(parent).find(task => task.id === "a")?.state).toBe("done");
		expect(registry.listFlowTasks(parent).find(task => task.id === "b")?.state).toBe("running");
		await b.finish("beta result");

		const f = runs.defer("task-f");
		await registry.addFlowTasks(parent, [
			{ id: "f", prompt: "task-f" },
			{ id: "g", prompt: "task-g", dependsOn: ["f"] },
			{ id: "h", prompt: "task-h", dependsOn: ["g"] },
		]);
		await f.started;
		await f.finish("boom", { exitCode: 1 });
		const fJob = manager.getAllJobs().find(job => job.label.includes("task-f"));
		if (fJob) await fJob.promise;
		const states = Object.fromEntries(registry.listFlowTasks(parent).map(task => [task.id, task.state]));
		expect(states.f).toBe("failed");
		expect(states.g).toBe("blocked");
		expect(states.h).toBe("blocked");
	});

	it("enforces per-scope worker budget before scheduling and counts worker failures", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();
		const scope = registry.ownerScope(parent);
		registry.setScopeWorkerBudget(parent, 1);
		expect(registry.getScopeWorkerBudget(scope)).toBe(1);
		const firstRun = runs.defer("budget-first");
		const first = await registry.spawn(parent, { prompt: "budget-first" });
		await firstRun.started;
		runs.defer("budget-second");
		await expect(registry.spawn(parent, { prompt: "budget-second" })).rejects.toThrow(/worker budget exceeded/);
		expect(registry.getStrategyObservables(parent).workersSpawned).toBe(1);
		expect(registry.getStrategyObservables(parent).limitHits).toBe(1);

		await firstRun.finish("failed output", { exitCode: 1 });
		const firstJob = manager.getJob(first.jobId);
		if (firstJob) await firstJob.promise;
		expect(registry.getStrategyObservables(parent).workerFailures).toBe(1);

		registry.disposeScope(scope);
		expect(registry.getScopeWorkerBudget(scope)).toBeUndefined();
		expect(registry.getStrategyObservables(parent).workerFailures).toBe(0);
		expect(registry.getStrategyObservables(parent).limitHits).toBe(0);
	});

	it("quiesces without stale delivery wakes", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();
		await registry.setStrategy(parent, "swarm", { source: "command" });
		const delivered: Array<{ jobId: string; text: string }> = [];
		manager.registerDeliverySink(OWNER, (jobId, text) => {
			delivered.push({ jobId, text });
		});
		const activeRun = runs.defer("quiesce-me");
		const active = await registry.spawn(parent, { prompt: "quiesce-me" });
		await activeRun.started;
		await registry.quiesceScope(parent);
		const activeJob = manager.getJob(active.jobId);
		if (activeJob) await activeJob.promise;
		await manager.drainDeliveries({ timeoutMs: 100 });
		expect(delivered).toEqual([]);
		expect(registry.screens(parent).find(screen => screen.id === active.id)?.killed).toBeFalsy();
	});
});
