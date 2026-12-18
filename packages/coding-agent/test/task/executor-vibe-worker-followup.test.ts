/**
 * Vibe worker follow-up access reconciliation: a turn may safely shrink to a
 * registered, guard-allowed tool subset in place (and an unchanged profile may
 * drop optional builtins the settings-gated registry did not construct), while
 * a policy change, privilege widening, or missing guard must still force a
 * handoff instead of silently continuing on the live session.
 */
import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import {
	type VibeWorkerAccess,
	VIBE_PLAN_READONLY_TOOLS,
	VibeWorkerReprovisionRequiredError,
} from "@oh-my-pi/pi-coding-agent/vibe/worker-policy";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "VibeFollowUp";
const MOCK_API_SOURCE = "test/executor-vibe-worker-followup";
const workspace = useMockWorkspace("omp-vibe-worker-followup-", MOCK_API_SOURCE);

const AGENT: AgentDefinition = {
	name: "task",
	description: "test",
	systemPrompt: "test",
	tools: ["read", "github"],
	source: "bundled",
};

const READONLY_AGENT: AgentDefinition = {
	...AGENT,
	tools: ["read", "write"],
};

const noteTool: CustomTool = {
	name: "vibe_note",
	label: "Vibe Note",
	description: "Record a note",
	parameters: type({}),
	async execute() {
		return { content: [{ type: "text" as const, text: "noted" }] };
	},
};

interface RecordedRequest {
	tools: string[];
	transcript: string;
}

interface Harness {
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	requests: RecordedRequest[];
	settings: Settings;
	cwd: string;
	artifactsDir: string;
}

function createHarness(): Harness {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const requests: RecordedRequest[] = [];
	const mock = createMockModel({
		handler: context => {
			const transcript = JSON.stringify(context.messages);
			requests.push({
				tools: (context.tools ?? []).map(tool => tool.name).sort(),
				transcript,
			});
			return { content: [transcript.includes("second turn") ? "second answer" : "first answer"] };
		},
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
	const settings = quietWorkerSettings({
		"todo.enabled": false,
		"github.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	return {
		authStorage,
		modelRegistry,
		requests,
		settings,
		cwd: workspace.join("home", "work"),
		artifactsDir: workspace.join("artifacts"),
	};
}

function spawnWorker(harness: Harness, agent: AgentDefinition, vibeWorker?: VibeWorkerAccess) {
	return runSubprocess({
		cwd: harness.cwd,
		artifactsDir: harness.artifactsDir,
		agent,
		task: "first turn",
		index: 0,
		id: AGENT_ID,
		...(vibeWorker ? { vibeWorker } : {}),
		modelOverride: "mock/mock-model",
		authStorage: harness.authStorage,
		modelRegistry: harness.modelRegistry,
		settings: harness.settings,
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
}

function followUp(agent: AgentDefinition, vibeWorker: VibeWorkerAccess) {
	return runSubagentFollowUpTurn({
		id: AGENT_ID,
		agent,
		message: "second turn",
		vibeWorker,
	});
}

function currentSession() {
	return localSession(AgentRegistry.global().get(AGENT_ID)?.session);
}

it("continues the same session and history when an unchanged profile has an unavailable optional builtin", async () => {
	const harness = createHarness();
	try {
		const access: VibeWorkerAccess = { strategy: "director", builtinTools: "agent", tools: [noteTool] };
		const first = await spawnWorker(harness, AGENT, access);
		expect(first.exitCode).toBe(0);

		const beforeSession = currentSession();
		expect(beforeSession.getToolByName("github")).toBeUndefined();

		const second = await followUp(AGENT, access);
		expect(second.exitCode).toBe(0);
		expect(second.output).toBe("second answer");

		const afterSession = currentSession();
		expect(afterSession).toBe(beforeSession);
		expect(harness.requests).toHaveLength(2);
		expect(harness.requests[1]?.transcript).toContain("first turn");
		expect(harness.requests[1]?.transcript).toContain("first answer");
		expect(harness.requests[1]?.tools).toContain("read");
		expect(harness.requests[1]?.tools).toContain("vibe_note");
		expect(harness.requests[1]?.tools).not.toContain("github");
	} finally {
		harness.authStorage.close();
	}
}, 30_000);

it("requires handoff when a readonly worker follow-up escalates to write access", async () => {
	const harness = createHarness();
	try {
		const readonly: VibeWorkerAccess = { strategy: "director", builtinTools: VIBE_PLAN_READONLY_TOOLS };
		const first = await spawnWorker(harness, READONLY_AGENT, readonly);
		expect(first.exitCode).toBe(0);
		const beforeSession = currentSession();

		const escalation = followUp(READONLY_AGENT, { strategy: "director", builtinTools: "agent" });
		await expect(escalation).rejects.toBeInstanceOf(VibeWorkerReprovisionRequiredError);

		const afterSession = currentSession();
		expect(afterSession).toBe(beforeSession);
		expect(afterSession.getEnabledToolNames()).not.toContain("write");
		expect(harness.requests).toHaveLength(1);
	} finally {
		harness.authStorage.close();
	}
}, 30_000);

it("requires handoff when a follow-up widens the builtin allowlist in place", async () => {
	const harness = createHarness();
	try {
		const first = await spawnWorker(harness, AGENT, { strategy: "director", builtinTools: ["read"] });
		expect(first.exitCode).toBe(0);
		const beforeSession = currentSession();

		const widening = followUp(AGENT, { strategy: "director", builtinTools: ["read", "write"] });
		await expect(widening).rejects.toBeInstanceOf(VibeWorkerReprovisionRequiredError);

		const afterSession = currentSession();
		expect(afterSession).toBe(beforeSession);
		expect(afterSession.getEnabledToolNames()).toEqual(["read"]);
		expect(harness.requests).toHaveLength(1);
	} finally {
		harness.authStorage.close();
	}
}, 30_000);

it("requires handoff when a follow-up changes strategy without widening tools", async () => {
	const harness = createHarness();
	try {
		const first = await spawnWorker(harness, AGENT, { strategy: "director", builtinTools: ["read"] });
		expect(first.exitCode).toBe(0);
		const beforeSession = currentSession();

		const strategyChange = followUp(AGENT, { strategy: "swarm", builtinTools: ["read"] });
		await expect(strategyChange).rejects.toBeInstanceOf(VibeWorkerReprovisionRequiredError);

		expect(currentSession()).toBe(beforeSession);
		expect(harness.requests).toHaveLength(1);
	} finally {
		harness.authStorage.close();
	}
}, 30_000);

it("requires handoff when the live session has no Vibe worker guard", async () => {
	const harness = createHarness();
	try {
		const first = await spawnWorker(harness, AGENT);
		expect(first.exitCode).toBe(0);
		const beforeSession = currentSession();

		const unguarded = followUp(AGENT, { strategy: "director", builtinTools: ["read"] });
		await expect(unguarded).rejects.toBeInstanceOf(VibeWorkerReprovisionRequiredError);

		expect(currentSession()).toBe(beforeSession);
		expect(harness.requests).toHaveLength(1);
	} finally {
		harness.authStorage.close();
	}
}, 30_000);

it("injects vibe_browser for an Explorer profile and requires handoff when it widens back in place", async () => {
	const harness = createHarness();
	try {
		const access: VibeWorkerAccess = {
			strategy: "director",
			builtinTools: VIBE_PLAN_READONLY_TOOLS,
			browser: true,
		};
		const first = await spawnWorker(harness, READONLY_AGENT, access);
		expect(first.exitCode).toBe(0);
		expect(harness.requests).toHaveLength(1);
		expect(harness.requests[0]?.tools).toContain("vibe_browser");
		expect(harness.requests[0]?.tools).not.toContain("write");
		const beforeSession = currentSession();
		expect(beforeSession.getToolByName("vibe_browser")).toBeDefined();

		const second = await followUp(READONLY_AGENT, access);
		expect(second.exitCode).toBe(0);
		expect(second.output).toBe("second answer");
		expect(currentSession()).toBe(beforeSession);
		expect(harness.requests).toHaveLength(2);
		expect(harness.requests[1]?.tools).toContain("vibe_browser");

		const narrowed = await followUp(READONLY_AGENT, {
			strategy: "director",
			builtinTools: VIBE_PLAN_READONLY_TOOLS,
		});
		expect(narrowed.exitCode).toBe(0);
		expect(currentSession()).toBe(beforeSession);
		expect(harness.requests).toHaveLength(3);
		expect(harness.requests[2]?.tools).not.toContain("vibe_browser");
		expect(beforeSession.getEnabledToolNames()).not.toContain("vibe_browser");

		const widened = followUp(READONLY_AGENT, access);
		await expect(widened).rejects.toBeInstanceOf(VibeWorkerReprovisionRequiredError);
		expect(currentSession()).toBe(beforeSession);
		expect(beforeSession.getEnabledToolNames()).not.toContain("vibe_browser");
		expect(harness.requests).toHaveLength(3);
	} finally {
		harness.authStorage.close();
	}
}, 30_000);

it("shrinks to a registered guard-allowed subset in place and refuses to widen again", async () => {
	const harness = createHarness();
	try {
		const writeAccess: VibeWorkerAccess = { strategy: "director", builtinTools: ["read", "write"] };
		const first = await spawnWorker(harness, AGENT, writeAccess);
		expect(first.exitCode).toBe(0);
		const beforeSession = currentSession();
		expect(beforeSession.getEnabledToolNames()).toContain("write");

		const second = await followUp(AGENT, { strategy: "director", builtinTools: ["read"] });
		expect(second.exitCode).toBe(0);
		expect(second.output).toBe("second answer");

		const afterShrink = currentSession();
		expect(afterShrink).toBe(beforeSession);
		expect(afterShrink.getEnabledToolNames()).toEqual(["read"]);
		expect(harness.requests).toHaveLength(2);
		expect(harness.requests[1]?.transcript).toContain("first turn");
		expect(harness.requests[1]?.transcript).toContain("first answer");
		expect(harness.requests[1]?.tools).toEqual(["read"]);

		const widening = followUp(AGENT, writeAccess);
		await expect(widening).rejects.toBeInstanceOf(VibeWorkerReprovisionRequiredError);

		expect(currentSession()).toBe(beforeSession);
		expect(afterShrink.getEnabledToolNames()).toEqual(["read"]);
		expect(harness.requests).toHaveLength(2);
	} finally {
		harness.authStorage.close();
	}
}, 30_000);
