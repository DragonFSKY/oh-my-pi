import { afterEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "../../src/config/settings";
import type { AgentSession } from "../../src/session/agent-session";
import type { DirectorReportStats } from "../../src/vibe/director-reports";
import { VibeSessionRegistry, type VibeOwnerScope } from "../../src/vibe/runtime";
import { formatVibeStats, formatVibeStatus } from "../../src/vibe/stats";

const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
const OWNER = "vibe-stats-test-owner";
const PARENT_SESSION = "vibe-stats-test-parent";
const SCOPE: VibeOwnerScope = {
	ownerId: OWNER,
	parentSessionId: PARENT_SESSION,
	parentSessionFile: null,
};

const STATS_FIXTURE = {
	sessionFile: undefined,
	sessionId: PARENT_SESSION,
	userMessages: 1,
	assistantMessages: 2,
	toolCalls: 3,
	toolResults: 0,
	totalMessages: 2,
	tokens: { input: 100, output: 50, reasoning: 0, cacheRead: 10, cacheWrite: 5, total: 165 },
	premiumRequests: 0,
	cost: 0.02,
};

function fakeSession(): AgentSession {
	const sessionManager = {
		getSessionId: () => PARENT_SESSION,
		getSessionFile: () => null,
		getCwd: () => "/tmp/vibe-stats",
	};
	return {
		getAgentId: () => OWNER,
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry: { getAvailable: () => [astra] },
		model: astra,
		asyncJobManager: undefined,
		getSessionStats: () => STATS_FIXTURE,
	} as unknown as AgentSession;
}

afterEach(() => {
	vi.restoreAllMocks();
	VibeSessionRegistry.global().disposeScope(SCOPE);
});

function reportStatFields(stats: DirectorReportStats): string[] {
	return [
		`archived=${stats.count}`,
		`outputChars=${stats.outputChars}`,
		`previewChars=${stats.previewChars}`,
		`duplicates=${stats.duplicates}`,
		`accepted=${stats.accepted}`,
		`rejected=${stats.rejected}`,
		`unaccepted=${stats.unaccepted}`,
	];
}

describe("vibe status and stats dashboards", () => {
	it("renders scope strategy, message/flow statistics, and measured combined usage", async () => {
		const registry = VibeSessionRegistry.global();
		await registry.setStrategy(SCOPE, "swarm", { source: "command", reason: "test" });
		const session = fakeSession();
		const status = formatVibeStatus(session);
		expect(status).toContain("Strategy: requested=swarm effective=swarm source=command");
		expect(status).toContain("readonly=no");
		expect(status).toContain("Public messages: 0");
		expect(status).toContain("Flow: pending=0");
		expect(status).toContain("Counters: workerFailures=0 limitHits=0");
		const stats = formatVibeStats(session);
		expect(stats).toContain("Vibe stats");
		expect(stats).toContain("Workers: spawned=0");
		expect(stats).toContain("Messages: 0");
		expect(stats).toContain("Director session:");
		for (const field of reportStatFields({
			count: 0,
			outputChars: 0,
			previewChars: 0,
			duplicates: 0,
			accepted: 0,
			rejected: 0,
			unaccepted: 0,
		})) {
			expect(stats).toContain(field);
		}
		expect(stats).toContain("Combined usage: calls=2 toolCalls=3");
		expect(stats).toContain("cost=$0.0200");
	});

	it("renders director report archive counts", () => {
		const registry = VibeSessionRegistry.global();
		const reportStats: DirectorReportStats = {
			count: 3,
			outputChars: 420,
			previewChars: 180,
			duplicates: 2,
			accepted: 1,
			rejected: 1,
			unaccepted: 1,
		};
		vi.spyOn(registry, "getDirectorReportStats").mockReturnValue(reportStats);
		const text = formatVibeStats(fakeSession());
		const reportLine = text.split("\n").find(line => line.startsWith("Director reports:"));
		expect(reportLine).toBeDefined();
		for (const field of reportStatFields(reportStats)) {
			expect(reportLine).toContain(field);
		}
	});
});
