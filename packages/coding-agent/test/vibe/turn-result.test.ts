import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress, SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";

import { finishedVibeRun, vibeParent } from "../helpers/Ucodingagen20";

const TRACE_TOOL = "trace_tool_marker";
const TRACE_ARGS = "trace-args-marker";

let manager: AsyncJobManager;
let parent: ToolSession;

beforeEach(() => {
	manager = new AsyncJobManager({ onJobComplete: () => {} });
	parent = vibeParent(manager);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await manager.dispose({ timeoutMs: 100 });
	VibeSessionRegistry.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function runTurn(
	output: string,
	overrides: Partial<SingleResult> = {},
): Promise<{ status: string; text: string }> {
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async (options: ExecutorOptions) => {
		const progress: AgentProgress = {
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			status: "running",
			task: options.task,
			recentTools: [{ tool: TRACE_TOOL, args: TRACE_ARGS, endMs: 1 }],
			recentOutput: [],
			toolCount: 1,
			requests: 1,
			tokens: 0,
			cost: 0,
			durationMs: 1,
		};
		options.onProgress?.(progress);
		return { ...finishedVibeRun(options), output, ...overrides };
	});
	const spawned = await VibeSessionRegistry.global().spawn(parent, { prompt: "work" });
	const job = manager.getJob(spawned.jobId);
	if (!job) throw new Error(`Missing vibe job ${spawned.jobId}`);
	await job.promise.catch(() => {});
	return { status: job.status, text: job.resultText ?? job.errorText ?? "" };
}

describe("vibe turn result", () => {
	it("delivers a successful response with status but without the activity trace", async () => {
		const { status, text } = await runTurn("Reviewed the change.\nNo issues found.");

		expect(status).toBe("completed");
		expect(text).toContain("Reviewed the change.");
		expect(text).toContain("No issues found.");
		expect(text).toContain("completed");
		expect(text).not.toContain(TRACE_TOOL);
		expect(text).not.toContain(TRACE_ARGS);
	});

	it("marks a long successful response truncated while keeping its leading preview", async () => {
		const lines = [
			"preview-start",
			...Array.from({ length: 500 }, (_, index) => `line-${index} ${"x".repeat(20)}`),
			"preview-tail",
		];
		const { status, text } = await runTurn(lines.join("\n"));

		expect(status).toBe("completed");
		expect(text).toContain("preview-start");
		expect(text).toMatch(/truncated/i);
		expect(text).not.toContain("preview-tail");
		expect(text).not.toContain(TRACE_TOOL);
	});

	it.each(["BLOCKED", "NEEDS_DECISION"] as const)(
		"keeps the trace when %s is alone on the first line",
		async marker => {
			const { status, text } = await runTurn(`${marker}\nWaiting on a product decision.`);

			expect(status).toBe("completed");
			expect(text).toContain(marker);
			expect(text).toContain("Waiting on a product decision.");
			expect(text).toContain(TRACE_TOOL);
		},
	);

	it.each([
		["a BLOCKED prefix", "BLOCKED: waiting on input"],
		["a later-line marker", "Summary\nNEEDS_DECISION"],
	])("does not keep the trace for %s", async (_name, output) => {
		const { status, text } = await runTurn(output);

		expect(status).toBe("completed");
		expect(text).not.toContain(TRACE_TOOL);
	});

	it("keeps the trace and error status when a turn fails", async () => {
		const { status, text } = await runTurn("partial output", {
			exitCode: 1,
			error: "worker crashed",
		});

		expect(status).toBe("failed");
		expect(text).toContain("failed");
		expect(text).toContain("worker crashed");
		expect(text).toContain(TRACE_TOOL);
	});
});
