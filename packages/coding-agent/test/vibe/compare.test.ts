import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../src/config/settings";
import * as sdk from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import { cfgDevAutoqa } from "../../src/tools/settings";
import { VIBE_TOOL_NAMES } from "../../src/tools/vibe";
import {
	compareToolBlockReason,
	formatVibeComparisonReport,
	parseVibeCompareArgs,
	runVibeComparison,
	VibeCompareUsageError,
} from "../../src/vibe/compare";
import { VibeSessionRegistry, type VibeOwnerScope } from "../../src/vibe/runtime";
import { combineVibeUsage, type VibeDirectorUsage } from "../../src/vibe/stats";
import type { VibeStrategy, VibeStrategyState } from "../../src/vibe/strategy";

const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;

const DIRECTOR_USAGE: VibeDirectorUsage = {
	modelCalls: 2,
	toolCalls: 3,
	inputTokens: 100,
	outputTokens: 50,
	cacheReadTokens: 10,
	cacheWriteTokens: 5,
	totalTokens: 165,
	costUsd: 0.02,
};

function fakeSessionStats() {
	return {
		sessionFile: undefined,
		sessionId: "fake",
		userMessages: 1,
		assistantMessages: DIRECTOR_USAGE.modelCalls,
		toolCalls: DIRECTOR_USAGE.toolCalls,
		toolResults: 0,
		totalMessages: 2,
		tokens: {
			input: DIRECTOR_USAGE.inputTokens,
			output: DIRECTOR_USAGE.outputTokens,
			reasoning: 0,
			cacheRead: DIRECTOR_USAGE.cacheReadTokens,
			cacheWrite: DIRECTOR_USAGE.cacheWriteTokens,
			total: DIRECTOR_USAGE.totalTokens,
		},
		premiumRequests: 0,
		cost: DIRECTOR_USAGE.costUsd,
	};
}

interface PromptObservation {
	agentId: string;
	state: VibeStrategyState;
	previousScopeState?: VibeStrategyState;
}

function makeFakeSession(
	options: sdk.CreateAgentSessionOptions,
	strategy: string,
	promptObservations: PromptObservation[],
	scopes: VibeOwnerScope[],
): AgentSession {
	const sessionManager = options.sessionManager;
	if (!sessionManager) throw new Error("test expected a session manager");
	const messages: AgentMessage[] = [];
	const agentId = options.agentId ?? "Main";
	const self = {
		getAgentId: () => agentId,
		sessionManager,
		settings: options.settings,
		modelRegistry: options.modelRegistry,
		model: options.model,
		asyncJobManager: { getRunningJobs: () => [] },
		getSessionStats: fakeSessionStats,
		activateVibeTools: async () => {},
		getActiveToolNames: () => ["read", ...VIBE_TOOL_NAMES],
		setVibeModeState: () => {},
		subscribe: () => () => {},
		isStreaming: false,
		hasPendingWake: false,
		queuedMessageCount: 0,
		state: { error: undefined },
		waitForRunEnd: async () => {},
		messages,
		prompt: async (text: string) => {
			const scope: VibeOwnerScope = {
				ownerId: agentId,
				parentSessionId: sessionManager.getSessionId(),
				parentSessionFile: sessionManager.getSessionFile() ?? null,
			};
			const previous = scopes.at(-1);
			promptObservations.push({
				agentId,
				state: VibeSessionRegistry.global().getStrategyState(scope),
				previousScopeState: previous ? VibeSessionRegistry.global().getStrategyState(previous) : undefined,
			});
			scopes.push(scope);
			messages.push({
				role: "assistant",
				content: [{ type: "text", text: `report for ${strategy}: ${text}` }],
				api: "openai-responses",
				provider: astra.provider,
				model: astra.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			} as unknown as AgentMessage);
			return true;
		},
		abort: async () => {},
		dispose: async () => {},
	};
	return self as unknown as AgentSession;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("parseVibeCompareArgs", () => {
	it("parses strategies, --plan anywhere before the prompt, and preserves the prompt text", () => {
		expect(parseVibeCompareArgs("director, swarm,flow --plan fix the flaky test")).toEqual({
			strategies: ["director", "swarm", "flow"],
			plan: true,
			prompt: "fix the flaky test",
		});
		expect(parseVibeCompareArgs("--plan director,swarm -- first line\nsecond line")).toEqual({
			strategies: ["director", "swarm"],
			plan: true,
			prompt: "first line\nsecond line",
		});
	});

	it("rejects malformed, duplicate, single, and unknown strategies", () => {
		for (const bad of [
			"",
			"director,swarm",
			"director --plan task",
			"director,director --plan task",
			"director,bogus --plan task",
			"director,swarm --unknown task",
		]) {
			expect(() => parseVibeCompareArgs(bad)).toThrow(VibeCompareUsageError);
		}
	});

	it("rejects removed strategies before creating any director sessions", async () => {
		const createSpy = vi.spyOn(sdk, "createAgentSession");
		for (const removed of ["board", "tree", "review", "auto"]) {
			expect(() => parseVibeCompareArgs(`${removed},director --plan task`)).toThrow(VibeCompareUsageError);
			await expect(
				runVibeComparison({
					session: {} as unknown as AgentSession,
					strategies: [removed as VibeStrategy, "director"],
					prompt: "task",
				}),
			).rejects.toThrow(VibeCompareUsageError);
		}
		expect(createSpy).not.toHaveBeenCalled();
	});
});

describe("compare isolation guard", () => {
	it("allows project read and vibe tools, blocks write tools and internal URLs", () => {
		expect(compareToolBlockReason("read", { path: "src/index.ts" })).toBeUndefined();
		expect(compareToolBlockReason("vibe_spawn", { prompt: "inspect" })).toBeUndefined();
		expect(compareToolBlockReason("write", { path: "src/index.ts" })).toContain("read-only");
		for (const path of [
			"history://other",
			"agent://other",
			"session://abc",
			"local://PLAN.md",
			"a.txt; history://other",
		]) {
			expect(compareToolBlockReason("read", { path })).toContain("internal URLs");
		}
	});
});

describe("compare context isolation", () => {
	it("runs each strategy in a fresh disposable director scope with requested strategy and readonly lock", async () => {
		const cwd = "/tmp/vibe-compare-isolation";
		const settings = Settings.isolated();
		const parentAutoqa = cfgDevAutoqa.get(settings);
		const modelRegistry = { getAvailable: () => [astra] } as unknown as AgentSession["modelRegistry"];
		const parent = {
			sessionManager: {
				getCwd: () => cwd,
				getSessionId: () => "parent-session",
				getSessionFile: () => null,
			},
			getAgentId: () => "Main",
			settings,
			modelRegistry,
			model: astra,
			resolveRoleModelWithThinking: () => ({
				model: astra,
				thinkingLevel: ThinkingLevel.High,
				explicitThinkingLevel: true,
				warning: undefined,
			}),
		} as unknown as AgentSession;
		const observations: PromptObservation[] = [];
		const scopes: VibeOwnerScope[] = [];
		const createSpy = vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			if (!options) throw new Error("test expected session options");
			const strategy = String(options.agentId ?? "").split("-")[2] ?? "director";
			return { session: makeFakeSession(options, strategy, observations, scopes) } as sdk.CreateAgentSessionResult;
		});
		const report = await runVibeComparison({
			session: parent,
			strategies: ["director", "swarm"],
			prompt: "same task for every strategy",
		});
		expect(createSpy).toHaveBeenCalledTimes(2);
		const calls = createSpy.mock.calls.flatMap(([options]) => (options ? [options] : []));
		expect(calls.every(options => options.cwd === cwd)).toBe(true);
		expect(calls.every(options => options.settings && options.settings !== settings)).toBe(true);
		expect(calls.every(options => options.settings && cfgDevAutoqa.get(options.settings) === false)).toBe(true);
		expect(cfgDevAutoqa.get(settings)).toBe(parentAutoqa);
		expect(calls.every(options => options.modelRegistry === modelRegistry)).toBe(true);
		expect(calls.every(options => options.model === astra)).toBe(true);
		expect(calls.every(options => options.thinkingLevel === ThinkingLevel.High)).toBe(true);
		expect(calls.every(options => options.bindProcessState === false)).toBe(true);
		expect(calls.every(options => options.disableExtensionDiscovery === true)).toBe(true);
		expect(calls.every(options => options.extensions?.length === 1)).toBe(true);
		expect(new Set(calls.map(options => options.agentId)).size).toBe(2);
		expect(new Set(calls.map(options => options.sessionManager)).size).toBe(2);
		expect(calls.every(options => options.sessionManager !== parent.sessionManager)).toBe(true);
		expect(observations).toHaveLength(2);
		expect(observations.map(observation => observation.state.requested)).toEqual(["director", "swarm"]);
		expect(observations.map(observation => observation.state.effective)).toEqual(["director", "swarm"]);
		expect(observations.every(observation => observation.state.source === "command")).toBe(true);
		expect(observations.every(observation => observation.state.readonly === true)).toBe(true);
		expect(observations[1]?.previousScopeState?.source).toBe("default");
		expect(observations[1]?.previousScopeState?.readonly).toBe(false);
		expect(report.planLocked).toBe(true);
		expect(report.results.map(result => result.status)).toEqual(["completed", "completed"]);
		expect(report.results[0]?.report).toContain("report for director");
		expect(report.results[0]?.report).not.toContain("swarm");
		expect(report.results[1]?.report).toContain("report for swarm");
		expect(report.results[1]?.report).not.toContain("director");
		expect(report.results[0]?.metrics.costUsd).toBe(DIRECTOR_USAGE.costUsd);
		expect(report.results[0]?.metrics.totalTokens).toBe(DIRECTOR_USAGE.totalTokens);
		expect(formatVibeComparisonReport(report)).toContain("READ-ONLY plan lock");
	});

	it("marks unstarted strategies cancelled and never runs them after abort", async () => {
		const settings = Settings.isolated();
		const parent = {
			sessionManager: { getCwd: () => "/tmp/project", getSessionId: () => "parent", getSessionFile: () => null },
			getAgentId: () => "Main",
			settings,
			modelRegistry: { getAvailable: () => [astra] },
			model: astra,
			resolveRoleModelWithThinking: () => ({
				model: astra,
				thinkingLevel: ThinkingLevel.High,
				explicitThinkingLevel: true,
				warning: undefined,
			}),
		} as unknown as AgentSession;
		const createSpy = vi.spyOn(sdk, "createAgentSession");
		const controller = new AbortController();
		controller.abort();
		const report = await runVibeComparison({
			session: parent,
			strategies: ["director", "swarm"],
			prompt: "task",
			signal: controller.signal,
		});
		expect(createSpy).not.toHaveBeenCalled();
		expect(report.results.map(result => result.status)).toEqual(["cancelled", "cancelled"]);
		expect(report.results[0]?.metrics.costUsd).toBeNull();
		expect(report.results[0]?.metrics.unavailable).toContain("costUsd");
	});
});

describe("combineVibeUsage", () => {
	const workerUsage = {
		modelCalls: null,
		inputTokens: null,
		outputTokens: null,
		cacheReadTokens: null,
		cacheWriteTokens: null,
		costUsd: null,
	};

	it("uses measured director usage and never invents worker figures", () => {
		const noWorkers = combineVibeUsage(DIRECTOR_USAGE, workerUsage, 0, 0);
		expect(noWorkers.costUsd).toBe(DIRECTOR_USAGE.costUsd);
		expect(noWorkers.totalTokens).toBe(DIRECTOR_USAGE.totalTokens);
		expect(noWorkers.unavailable).toEqual([]);
		const missingWorker = combineVibeUsage(DIRECTOR_USAGE, workerUsage, 1, 4);
		expect(missingWorker.costUsd).toBeNull();
		expect(missingWorker.totalTokens).toBeNull();
		expect(missingWorker.modelCalls).toBeNull();
		expect(missingWorker.toolCalls).toBe(DIRECTOR_USAGE.toolCalls + 4);
		expect(missingWorker.unavailable).toEqual(
			expect.arrayContaining(["modelCalls", "inputTokens", "outputTokens", "totalTokens", "costUsd"]),
		);
		const reported = combineVibeUsage(
			DIRECTOR_USAGE,
			{
				modelCalls: 3,
				inputTokens: 20,
				outputTokens: 10,
				cacheReadTokens: 1,
				cacheWriteTokens: 2,
				costUsd: 0.03,
			},
			1,
			2,
		);
		expect(reported.modelCalls).toBe(5);
		expect(reported.inputTokens).toBe(120);
		expect(reported.totalTokens).toBe(165 + 33);
		expect(reported.costUsd).toBeCloseTo(0.05);
		expect(reported.toolCalls).toBe(5);
	});
});
