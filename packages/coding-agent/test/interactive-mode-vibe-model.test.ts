import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";
import { createModeTerminal } from "./helpers/mode-terminal";

const SONNET = "anthropic/claude-sonnet-4-5";
const HAIKU = "anthropic/claude-haiku-4-5";
const ASTRA = "openai-codex/gpt-6.3-astra";

function stubTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

const toolConfig = (): Partial<AgentSessionConfig> => ({
	toolRegistry: new Map(["read", "todo"].map(name => [name, stubTool(name)])),
	builtInToolNames: ["read", "todo"],
	createVibeTools: () => VIBE_TOOL_NAMES.map(stubTool),
});

const vibeEntry = (harness: ModeHarness) => {
	const entry = harness.session.sessionManager
		.getEntries()
		.findLast(entry => entry.type === "mode_change" && entry.mode === "vibe");
	return entry?.type === "mode_change" ? entry : undefined;
};

describe("InteractiveMode vibe director model", () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
	});

	async function open(settings: Record<string, unknown> = {}, options?: { codexAuth?: boolean }) {
		const harness = await createModeHarness({
			setup: ({ authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
				authStorage.keys.setRuntime("openai", "test-key");
				if (options?.codexAuth !== false) authStorage.keys.setRuntime("openai-codex", "test-key");
			},
			session: () => ({ ...toolConfig(), settings: Settings.isolated(settings) }),
		});
		cleanups.push(() => harness.dispose());
		vi.spyOn(harness.modelRegistry, "getApiKey").mockResolvedValue("test-key");
		await harness.mode.init({ suppressWelcomeIntro: true });
		return harness;
	}

	it("switches to the default Astra high before dispatching the initial /vibe directive", async () => {
		const harness = await open();
		const priorThinking = harness.session.configuredThinkingLevel();
		let seenModel: string | undefined;
		let seenThinking: string | undefined;
		const prompt = vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			seenModel = harness.session.model
				? `${harness.session.model.provider}/${harness.session.model.id}`
				: undefined;
			seenThinking = harness.session.configuredThinkingLevel();
			return true;
		});

		expect(await harness.mode.handleVibeModeCommand("start work")).toBe(true);
		expect(seenModel).toBe(ASTRA);
		expect(seenThinking).toBe(ThinkingLevel.High);
		expect(prompt).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls[0]?.[0]).toBe("start work");
		expect(vibeEntry(harness)?.data).toMatchObject({
			preVibeModelIdentity: SONNET,
			...(priorThinking !== undefined ? { preVibeThinkingLevel: priorThinking } : {}),
		});
	});

	it("honors a custom modelRoles.vibe model and restores the prior model and effort on exit", async () => {
		const harness = await open({ modelRoles: { vibe: `${HAIKU}:low` } });
		harness.session.setThinkingLevel(ThinkingLevel.Medium);
		const priorThinking = harness.session.configuredThinkingLevel();

		await harness.mode.handleVibeModeCommand();
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-haiku-4-5" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.Low);

		await harness.mode.handleVibeModeCommand();
		expect(harness.mode.vibeModeEnabled).toBe(false);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(harness.session.configuredThinkingLevel()).toBe(priorThinking);
		expect(harness.session.sessionManager.buildSessionContext().mode).toBe("none");
	});

	it("applies the configured effort without resetting provider state when already on the vibe model", async () => {
		const harness = await open({ modelRoles: { vibe: `${SONNET}:low` } });
		harness.session.setThinkingLevel(ThinkingLevel.High);
		const setModelTemporary = vi.spyOn(harness.session, "setModelTemporary");

		await harness.mode.handleVibeModeCommand();
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.Low);
		expect(setModelTemporary).not.toHaveBeenCalled();

		await harness.mode.handleVibeModeCommand();
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
		expect(setModelTemporary).not.toHaveBeenCalled();
	});

	it("refuses to enter without a usable vibe model instead of silently keeping the old one", async () => {
		const harness = await open({}, { codexAuth: false });
		const warning = vi.spyOn(harness.mode, "showWarning");
		const prompt = vi.spyOn(harness.session, "prompt");
		const tools = harness.session.getEnabledToolNames();

		expect(await harness.mode.handleVibeModeCommand("start work")).toBe(false);
		expect(harness.mode.vibeModeEnabled).toBe(false);
		expect(harness.session.getVibeModeState()).toBeUndefined();
		expect(harness.session.getEnabledToolNames()).toEqual(tools);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(prompt).not.toHaveBeenCalled();
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("Vibe model"));
		expect(vibeEntry(harness)).toBeUndefined();
	});

	it("rolls back mode entry when the model switch fails", async () => {
		const harness = await open();
		const warning = vi.spyOn(harness.mode, "showWarning");
		const prompt = vi.spyOn(harness.session, "prompt");
		const tools = harness.session.getEnabledToolNames();
		vi.spyOn(harness.session, "setModelTemporary").mockRejectedValueOnce(new Error("switch failed"));

		expect(await harness.mode.handleVibeModeCommand("start work")).toBe(false);
		expect(harness.mode.vibeModeEnabled).toBe(false);
		expect(harness.session.getVibeModeState()).toBeUndefined();
		expect(harness.session.getEnabledToolNames()).toEqual(tools);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(prompt).not.toHaveBeenCalled();
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("switch failed"));
		expect(vibeEntry(harness)).toBeUndefined();
	});

	it("rolls back a failed exit model restore and keeps vibe active", async () => {
		const harness = await open();
		await harness.mode.handleVibeModeCommand();
		const tools = harness.session.getEnabledToolNames();
		const restore = harness.session.setModelTemporary.bind(harness.session);
		vi.spyOn(harness.session, "setModelTemporary").mockImplementationOnce(async (...args) => {
			await restore(...args);
			throw new Error("restore failed");
		});

		await expect(harness.mode.handleVibeModeCommand()).rejects.toThrow("restore failed");
		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(harness.session.getVibeModeState()).toEqual({ enabled: true });
		expect(harness.session.getEnabledToolNames()).toEqual(tools);
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
	});

	it("defers the vibe model switch while streaming and applies it after the turn ends", async () => {
		const harness = await open();
		let streaming = true;
		Object.defineProperty(harness.session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(harness.session, "sendVibeModeContext").mockResolvedValue(undefined);
		await harness.mode.handleVibeModeCommand();
		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });

		streaming = false;
		await harness.mode.flushPendingModelSwitch();
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
	});

	it("keeps a manual effort choice made while the vibe switch is pending", async () => {
		const harness = await open();
		let streaming = true;
		Object.defineProperty(harness.session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(harness.session, "sendVibeModeContext").mockResolvedValue(undefined);
		await harness.mode.handleVibeModeCommand();
		harness.session.setThinkingLevel(ThinkingLevel.Low);

		streaming = false;
		await harness.mode.flushPendingModelSwitch();
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.Low);
	});

	it("applies a deferred vibe switch when a streaming session resumes before it settled", async () => {
		const harness = await open();
		let streaming = true;
		Object.defineProperty(harness.session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(harness.session, "sendVibeModeContext").mockResolvedValue(undefined);
		await harness.mode.handleVibeModeCommand();
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		harness.mode.stop();

		streaming = false;
		const resumed = new InteractiveMode(
			harness.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		cleanups.push(async () => resumed.stop());
		await resumed.init({ suppressWelcomeIntro: true });
		expect(resumed.vibeModeEnabled).toBe(true);
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.High);

		await resumed.handleVibeModeCommand();
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
	});

	it("restores the journaled pre-vibe model and effort on resume", async () => {
		const harness = await open({ modelRoles: { vibe: `${HAIKU}:low` } });
		harness.session.setThinkingLevel(ThinkingLevel.Medium);
		const priorThinking = harness.session.configuredThinkingLevel();
		await harness.mode.handleVibeModeCommand();
		harness.mode.stop();

		const resumed = new InteractiveMode(
			harness.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		cleanups.push(async () => resumed.stop());
		await resumed.init({ suppressWelcomeIntro: true });
		expect(resumed.vibeModeEnabled).toBe(true);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-haiku-4-5" });

		await resumed.handleVibeModeCommand();
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(harness.session.configuredThinkingLevel()).toBe(priorThinking);
	});

	it("preserves a manual model selection across resume", async () => {
		const harness = await open({ modelRoles: { vibe: `${HAIKU}:low` } });
		await harness.mode.handleVibeModeCommand();
		const sonnet = harness.modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
		await harness.session.setModelTemporary(sonnet, ThinkingLevel.Medium);
		harness.mode.stop();

		const resumed = new InteractiveMode(
			harness.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		cleanups.push(async () => resumed.stop());
		await resumed.init({ suppressWelcomeIntro: true });
		expect(resumed.vibeModeEnabled).toBe(true);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.Medium);
	});

	it("resumes a legacy vibe session without a pre-vibe snapshot and keeps its active model", async () => {
		const harness = await open({ modelRoles: { vibe: `${HAIKU}:low` } });
		harness.mode.stop();
		harness.session.sessionManager.appendModelChange(SONNET);
		harness.session.sessionManager.appendModeChange("vibe", { previousTools: [] });
		const legacy = new InteractiveMode(
			harness.session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		cleanups.push(async () => legacy.stop());
		await legacy.init({ suppressWelcomeIntro: true });
		expect(legacy.vibeModeEnabled).toBe(true);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });

		await legacy.handleVibeModeCommand();
		expect(legacy.vibeModeEnabled).toBe(false);
		expect(harness.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
	});
});
