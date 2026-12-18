import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager, STRICT_DELIVERY_GROUP_PREFIX } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";

import { finishedVibeRun, vibeParent } from "./helpers/Ucodingagen20";

const OWNER = "group-owner";

interface DeferredRun {
	started: Promise<ExecutorOptions>;
	finish: (output: string, extra?: Partial<SingleResult>) => Promise<void>;
	reject: (error: Error) => Promise<void>;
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
		const run = pending.get(options.task);
		if (!run) throw new Error(`Unexpected worker prompt: ${options.task}`);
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
		defer(prompt: string): DeferredRun {
			const started = Promise.withResolvers<ExecutorOptions>();
			const result = Promise.withResolvers<SingleResult>();
			pending.set(prompt, { started, result });
			return {
				started: started.promise,
				async finish(output, extra = {}) {
					const options = await started.promise;
					result.resolve({ ...finishedVibeRun(options), output, ...extra });
				},
				async reject(error) {
					await started.promise;
					result.reject(error);
				},
			};
		},
	};
}

function setupParent(manager: AsyncJobManager) {
	const listeners = new Set<(event: { type: string }) => void>();
	let streaming = true;
	const handle = {
		get isStreaming() {
			return streaming;
		},
		subscribe(listener: (event: { type: string }) => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	} as unknown as AgentSessionHandle;
	const session = vibeParent(manager, {
		getAgentId: () => OWNER,
		getSessionId: () => "group-parent-session",
		getAgentSession: () => handle,
	});
	return {
		session,
		listenerCount: () => listeners.size,
		setStreaming(value: boolean) {
			streaming = value;
		},
		emitTurnEnd() {
			for (const listener of listeners) listener({ type: "turn_end" });
		},
	};
}

describe("vibe runtime delivery groups", () => {
	let manager: AsyncJobManager;
	let delivered: Array<{ jobId: string; text: string }>;

	beforeEach(() => {
		manager = new AsyncJobManager({});
		delivered = [];
		manager.registerDeliverySink(OWNER, (jobId, text) => {
			delivered.push({ jobId, text });
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await manager.dispose({ timeoutMs: 100 });
		VibeSessionRegistry.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	async function awaitJob(jobId: string): Promise<void> {
		const job = manager.getJob(jobId);
		if (!job) throw new Error(`Missing job ${jobId}`);
		await job.promise;
	}

	it("holds same-turn group results until turn seal even when the first worker settles before the next registers", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();

		const a = runs.defer("work a");
		const spawnedA = await registry.spawn(parent.session, { name: "A", prompt: "work a", group: "batch" });
		await a.finish("alpha result");
		await awaitJob(spawnedA.jobId);
		await manager.drainDeliveries({ timeoutMs: 100 });
		expect(delivered).toEqual([]);
		expect(parent.listenerCount()).toBe(1);

		const b = runs.defer("work b");
		const spawnedB = await registry.spawn(parent.session, { name: "B", prompt: "work b", group: "batch" });
		const first = manager.getJob(spawnedA.jobId)!;
		const second = manager.getJob(spawnedB.jobId)!;
		expect(second.deliveryGroup).toBe(first.deliveryGroup);
		await b.finish("beta result");
		await awaitJob(spawnedB.jobId);
		expect(delivered).toEqual([]);

		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedA.jobId, spawnedB.jobId]);
		expect(delivered[0]?.text).toContain("alpha result");
		expect(delivered[1]?.text).toContain("beta result");
		expect(parent.listenerCount()).toBe(0);
	});

	it("delivers an explicit first-line NEEDS_DECISION result immediately without pulling held siblings into its wave", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();

		const holding = runs.defer("holding");
		const spawnedHolding = await registry.spawn(parent.session, {
			name: "Holding",
			prompt: "holding",
			group: "other",
		});
		const blocked = runs.defer("blocked");
		const spawnedBlocked = await registry.spawn(parent.session, {
			name: "Blocked",
			prompt: "blocked",
			group: "check",
		});
		const sibling = runs.defer("sibling");
		const spawnedSibling = await registry.spawn(parent.session, {
			name: "Sibling",
			prompt: "sibling",
			group: "check",
		});

		await blocked.finish("NEEDS_DECISION\nchoose the migration path");
		await awaitJob(spawnedBlocked.jobId);
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedBlocked.jobId]);
		expect(delivered[0]?.text).toContain('escalated="true"');
		expect(manager.getJob(spawnedBlocked.jobId)?.deliveryGroup).toBeUndefined();

		await holding.finish("other group done");
		await awaitJob(spawnedHolding.jobId);
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedBlocked.jobId]);

		parent.emitTurnEnd();
		expect(parent.listenerCount()).toBe(0);
		expect(manager.getJob(spawnedSibling.jobId)?.status).toBe("running");
		expect(manager.isDeliverySuppressed(spawnedSibling.jobId)).toBe(false);
		expect(manager.getRunningJobs({ ownerId: OWNER }).some(job => job.id === spawnedSibling.jobId)).toBe(true);
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedBlocked.jobId, spawnedHolding.jobId]);

		await sibling.finish("sibling done");
		await awaitJob(spawnedSibling.jobId);
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([
			spawnedBlocked.jobId,
			spawnedHolding.jobId,
			spawnedSibling.jobId,
		]);
		expect(parent.listenerCount()).toBe(0);
	});

	it("does not treat prose starting with BLOCKED as an escalation, but delivers exact first-line BLOCKED immediately", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();

		const prose = runs.defer("prose");
		const spawnedProse = await registry.spawn(parent.session, { name: "Prose", prompt: "prose", group: "first" });
		const peer = runs.defer("peer");
		const spawnedPeer = await registry.spawn(parent.session, { name: "Peer", prompt: "peer", group: "first" });
		await prose.finish("BLOCKED because the prose line is not a marker");
		await awaitJob(spawnedProse.jobId);
		await manager.drainDeliveries({ timeoutMs: 100 });
		expect(delivered).toEqual([]);
		expect(manager.getJob(spawnedProse.jobId)?.resultText).not.toContain('escalated="true"');
		await peer.finish("peer done");
		await awaitJob(spawnedPeer.jobId);
		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedProse.jobId, spawnedPeer.jobId]);
		expect(parent.listenerCount()).toBe(0);

		const marker = runs.defer("marker");
		const spawnedMarker = await registry.spawn(parent.session, { name: "Marker", prompt: "marker", group: "second" });
		const slow = runs.defer("slow");
		const spawnedSlow = await registry.spawn(parent.session, { name: "Slow", prompt: "slow", group: "second" });
		await marker.finish("BLOCKED\nneed a decision");
		await awaitJob(spawnedMarker.jobId);
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedProse.jobId, spawnedPeer.jobId, spawnedMarker.jobId]);
		expect(delivered[2]?.text).toContain('escalated="true"');
		await slow.finish("slow done");
		await awaitJob(spawnedSlow.jobId);
		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([
			spawnedProse.jobId,
			spawnedPeer.jobId,
			spawnedMarker.jobId,
			spawnedSlow.jobId,
		]);
		expect(parent.listenerCount()).toBe(0);
	});

	it("releases a held group member when the last group worker is killed", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();

		const a = runs.defer("keep");
		const spawnedA = await registry.spawn(parent.session, { name: "Keep", prompt: "keep", group: "kill" });
		const b = runs.defer("kill");
		const spawnedB = await registry.spawn(parent.session, { name: "Kill", prompt: "kill", group: "kill" });
		await a.finish("kept result");
		await awaitJob(spawnedA.jobId);
		await b.started;
		const outcome = await registry.kill(parent.session, spawnedB.id);
		expect(outcome.cancelledTurn).toBe(true);
		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedA.jobId]);
		expect(delivered[0]?.text).toContain("kept result");
		expect(parent.listenerCount()).toBe(0);
	});

	it("reuses a group name for a new delivery group and leaves no watcher for a late spawn outside a streaming turn", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();

		const a = runs.defer("first");
		const spawnedA = await registry.spawn(parent.session, { name: "First", prompt: "first", group: "shared" });
		await a.finish("first done");
		await awaitJob(spawnedA.jobId);
		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedA.jobId]);
		expect(parent.listenerCount()).toBe(0);

		const b = runs.defer("second");
		const spawnedB = await registry.spawn(parent.session, { name: "Second", prompt: "second", group: "shared" });
		const firstGroup = manager.getJob(spawnedA.jobId)?.deliveryGroup;
		const secondGroup = manager.getJob(spawnedB.jobId)?.deliveryGroup;
		expect(secondGroup).toBeDefined();
		expect(secondGroup).not.toBe(firstGroup);
		await b.finish("second done");
		await awaitJob(spawnedB.jobId);
		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedA.jobId, spawnedB.jobId]);
		expect(parent.listenerCount()).toBe(0);

		parent.setStreaming(false);
		const c = runs.defer("late");
		const spawnedC = await registry.spawn(parent.session, { name: "Late", prompt: "late", group: "shared" });
		expect(parent.listenerCount()).toBe(0);
		await c.finish("late done");
		await awaitJob(spawnedC.jobId);
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawnedA.jobId, spawnedB.jobId, spawnedC.jobId]);
		expect(parent.listenerCount()).toBe(0);
	});

	it("drops an empty group on first registration failure but keeps a held group when a later spawn fails", async () => {
		const runs = setupRuns();
		const parent = setupParent(manager);
		const registry = VibeSessionRegistry.global();
		manager.freezeProjectJobs(OWNER);

		await expect(registry.spawn(parent.session, { prompt: "frozen", group: "failed" })).rejects.toThrow("frozen");
		expect(parent.listenerCount()).toBe(0);
		manager.thawProjectJobs(OWNER);

		const first = runs.defer("first");
		const spawned = await registry.spawn(parent.session, { name: "First", prompt: "first", group: "kept" });
		await first.finish("first done");
		await awaitJob(spawned.jobId);
		await manager.drainDeliveries({ timeoutMs: 100 });
		expect(delivered).toEqual([]);

		manager.freezeProjectJobs(OWNER);
		await expect(registry.spawn(parent.session, { prompt: "second", group: "kept" })).rejects.toThrow("frozen");
		expect(parent.listenerCount()).toBe(1);
		manager.thawProjectJobs(OWNER);

		parent.emitTurnEnd();
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([spawned.jobId]);
		expect(parent.listenerCount()).toBe(0);
	});
});

describe("async job manager strict delivery groups", () => {
	let manager: AsyncJobManager;
	let delivered: Array<{ jobId: string; text: string }>;

	beforeEach(() => {
		manager = new AsyncJobManager({});
		delivered = [];
		manager.registerDeliverySink("Main", (jobId, text) => {
			delivered.push({ jobId, text });
		});
	});

	afterEach(async () => {
		await manager.dispose({ timeoutMs: 100 });
	});

	it("waits for every strict member with no hold timer and isolates an expedited failure", async () => {
		const group = `${STRICT_DELIVERY_GROUP_PREFIX}unit-mid`;
		const a = Promise.withResolvers<string>();
		const b = Promise.withResolvers<string>();
		const c = Promise.withResolvers<string>();
		const jobA = manager.register("task", "a", () => a.promise, { id: "a", ownerId: "Main", deliveryGroup: group });
		const jobB = manager.register("task", "b", () => b.promise, { id: "b", ownerId: "Main", deliveryGroup: group });
		const jobC = manager.register("task", "c", () => c.promise, { id: "c", ownerId: "Main", deliveryGroup: group });
		manager.sealDeliveryGroup("Main", group);

		a.resolve("a done");
		await manager.getJob(jobA)?.promise;
		await manager.drainDeliveries({ timeoutMs: 100 });
		expect(delivered).toEqual([]);
		expect(manager.getJob(jobA)?.waveHeldUntil).toBeUndefined();

		b.reject(new Error("b broke"));
		await manager.getJob(jobB)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered).toEqual([{ jobId: jobB, text: "b broke" }]);
		expect(manager.getJob(jobB)?.deliveryGroup).toBeUndefined();

		c.resolve("c done");
		await manager.getJob(jobC)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered.map(entry => entry.jobId)).toEqual([jobB, jobA, jobC]);
	});

	it("releases held strict members when the last running member fails", async () => {
		const group = `${STRICT_DELIVERY_GROUP_PREFIX}unit-last`;
		const a = Promise.withResolvers<string>();
		const b = Promise.withResolvers<string>();
		const jobA = manager.register("task", "a", () => a.promise, { id: "a", ownerId: "Main", deliveryGroup: group });
		const jobB = manager.register("task", "b", () => b.promise, { id: "b", ownerId: "Main", deliveryGroup: group });
		manager.sealDeliveryGroup("Main", group);

		a.resolve("a done");
		await manager.getJob(jobA)?.promise;
		await manager.drainDeliveries({ timeoutMs: 100 });
		expect(delivered).toEqual([]);

		b.reject(new Error("last broke"));
		await manager.getJob(jobB)?.promise;
		await manager.drainDeliveries({ timeoutMs: 1_000 });
		expect(delivered).toEqual([
			{ jobId: jobA, text: "a done" },
			{ jobId: jobB, text: "last broke" },
		]);
		expect(manager.getJob(jobA)?.deliveryGroup).toBe(group);
		expect(manager.getJob(jobB)?.deliveryGroup).toBeUndefined();
	});
});
