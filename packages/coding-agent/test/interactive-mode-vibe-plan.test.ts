import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { parseLifecycleEvent, VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
import { type VibeOwnerScope, VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import type { VibeStrategy } from "@oh-my-pi/pi-coding-agent/vibe/strategy";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";
import { createModeTerminal } from "./helpers/mode-terminal";

const SONNET = "anthropic/claude-sonnet-4-5";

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
	toolRegistry: new Map(["read", "todo", "write"].map(name => [name, stubTool(name)])),
	builtInToolNames: ["read", "todo", "write"],
	createVibeTools: () => VIBE_TOOL_NAMES.map(stubTool),
});

const vibeEntries = (harness: ModeHarness) =>
	harness.session.sessionManager.getEntries().filter(entry => entry.type === "mode_change" && entry.mode === "vibe");

const lastVibeEntry = (harness: ModeHarness) =>
	vibeEntries(harness).at(-1) as { type: "mode_change"; mode: string; data?: Record<string, unknown> } | undefined;

describe("InteractiveMode Vibe Plan", () => {
	const cleanups: Array<() => Promise<void>> = [];

	beforeEach(() => {
		VibeSessionRegistry.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		VibeSessionRegistry.resetGlobalForTests();
		vi.restoreAllMocks();
	});

	async function open(settings: Record<string, unknown> = {}) {
		const harness = await createModeHarness({
			setup: ({ authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
				authStorage.keys.setRuntime("openai", "test-key");
				authStorage.keys.setRuntime("openai-codex", "test-key");
			},
			session: () => ({
				...toolConfig(),
				settings: Settings.isolated({ "plan.enabled": true, "compaction.enabled": false, ...settings }),
			}),
		});
		cleanups.push(() => harness.dispose());
		vi.spyOn(harness.modelRegistry, "getApiKey").mockResolvedValue("test-key");
		await harness.mode.init({ suppressWelcomeIntro: true });
		return harness;
	}

	function planPath(harness: ModeHarness, url: string): string {
		return resolveLocalUrlToPath(url, {
			getArtifactsDir: () => harness.session.sessionManager.getArtifactsDir(),
			getSessionId: () => harness.session.sessionManager.getSessionId(),
		});
	}

	async function writeDesignatedPlan(harness: ModeHarness, content = "# Plan\n\nDo the work.\n"): Promise<string> {
		const url = harness.mode.planModePlanFilePath!;
		await Bun.write(planPath(harness, url), content);
		return url;
	}

	async function approveCombinedPlan(
		harness: ModeHarness,
		onPrompt?: (text: unknown, options: unknown) => void,
	): Promise<void> {
		const planFilePath = await writeDesignatedPlan(harness);
		vi.spyOn(harness.session, "prompt").mockImplementation(async (text, options) => {
			onPrompt?.(text, options);
			return undefined as never;
		});
		vi.spyOn(harness.mode, "showPlanReview").mockResolvedValue("keep");
		await harness.mode.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });
	}

	it("enters Vibe Plan on the vibe role model with plan-file-only write and no bash/edit", async () => {
		const harness = await open();
		const lock = vi.spyOn(VibeSessionRegistry.prototype, "setReadOnlyLock");

		expect(await harness.mode.handleVibeModeCommand(undefined, undefined, "swarm", true)).toBe(false);
		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(harness.mode.planModeEnabled).toBe(true);
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		expect(harness.session.configuredThinkingLevel()).toBe(ThinkingLevel.High);
		const state = harness.session.getPlanModeState();
		expect(state).toMatchObject({ enabled: true, planFileOnly: true });
		expect(lock).toHaveBeenCalledWith(expect.anything(), true, { reason: "plan" });
		const active = harness.session.getActiveToolNames();
		expect(active).toContain("write");
		expect(active).toContain("read");
		expect(active).not.toContain("bash");
		expect(active).not.toContain("edit");
		expect(active).toEqual(expect.arrayContaining([...VIBE_TOOL_NAMES]));
		expect(lastVibeEntry(harness)?.data).toMatchObject({
			vibePlanPhase: "plan",
			planApprovalRevoked: true,
			preVibeModelIdentity: SONNET,
		});
	});

	it("offers only 'Approve and keep context' in native Vibe Plan review and dispatches nothing on cancel", async () => {
		const harness = await open();
		await harness.mode.handleVibeModeCommand(undefined, undefined, undefined, true);
		const planFilePath = await writeDesignatedPlan(harness);
		const prompt = vi.spyOn(harness.session, "prompt").mockResolvedValue(undefined as never);
		let offered: readonly { id: string; label: string }[] = [];
		vi.spyOn(harness.mode, "showPlanReview").mockImplementation(async (_plan, _title, options) => {
			offered = options;
			return undefined;
		});

		await harness.mode.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });

		expect(offered.map(option => [option.id, option.label])).toEqual([["keep", "Approve and keep context"]]);
		expect(harness.mode.planModeEnabled).toBe(true);
		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("unapproved /plan exit stays in plain Vibe, clears pending prompts and never executes the draft", async () => {
		const harness = await open();
		await harness.mode.handleVibeModeCommand(undefined, undefined, undefined, true);
		await writeDesignatedPlan(harness);
		const prompt = vi.spyOn(harness.session, "prompt").mockResolvedValue(undefined as never);
		const clear = vi.spyOn(harness.session, "clearQueue");

		await harness.mode.handlePlanModeCommand();

		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(harness.mode.planModeEnabled).toBe(false);
		expect(harness.session.getPlanModeState()).toBeUndefined();
		expect(clear).toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(lastVibeEntry(harness)?.data).toMatchObject({ planApprovalRevoked: true });
		expect(lastVibeEntry(harness)?.data?.approvedPlanFilePath).toBeUndefined();
	});

	it.each(["board", "tree", "review", "auto"])("rejects removed strategy %s without entering Vibe", async removed => {
		const harness = await open();
		const warning = vi.spyOn(harness.mode, "showWarning");
		// Legacy slash input after the strategy reduction: ensure the TUI validates before entering.
		const strategy = removed as unknown as VibeStrategy;

		expect(await harness.mode.handleVibeModeCommand(undefined, undefined, strategy)).toBe(false);
		expect(harness.mode.vibeModeEnabled).toBe(false);
		expect(harness.mode.planModeEnabled).toBe(false);
		expect(warning).toHaveBeenCalledWith(expect.stringContaining(`Unknown Vibe strategy: ${removed}`));
	});

	it("approves into execute, keeps the director/strategy, restores worker writes and persists the approved plan", async () => {
		const harness = await open();
		await harness.mode.handleVibeModeCommand(undefined, undefined, "swarm", true);
		const lock = vi.spyOn(VibeSessionRegistry.prototype, "setReadOnlyLock");
		const calls: Array<{ text: unknown; options: unknown }> = [];
		await approveCombinedPlan(harness, (text, options) => calls.push({ text, options }));

		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(harness.mode.planModeEnabled).toBe(false);
		expect(harness.session.getPlanModeState()).toBeUndefined();
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		const active = harness.session.getActiveToolNames();
		expect(active).not.toContain("write");
		expect(active).not.toContain("propose");
		expect(lock).toHaveBeenCalledWith(expect.anything(), false, { reason: "approved" });
		expect(calls).toHaveLength(1);
		expect(String(calls[0]?.text)).toContain("Plan approved");
		expect(calls[0]?.options).toMatchObject({ synthetic: true });
		const entry = lastVibeEntry(harness)?.data;
		expect(entry).toMatchObject({
			vibePlanPhase: "execute",
			approvedPlanFilePath: harness.session.getPlanReferencePath(),
		});
		expect(entry?.planApprovalRevoked).toBeUndefined();
	});

	it("replans from approved execute: stops writes, quiesces workers, clears prompts and keeps the director model", async () => {
		const harness = await open();
		await harness.mode.handleVibeModeCommand(undefined, undefined, undefined, true);
		await approveCombinedPlan(harness);
		const quiesce = vi.spyOn(VibeSessionRegistry.prototype, "quiesceScope");
		const lock = vi.spyOn(VibeSessionRegistry.prototype, "setReadOnlyLock");
		const clear = vi.spyOn(harness.session, "clearQueue");

		await harness.mode.handleVibeModeCommand(undefined, undefined, undefined, true);

		expect(harness.mode.vibeModeEnabled).toBe(true);
		expect(harness.mode.planModeEnabled).toBe(true);
		expect(harness.session.getPlanModeState()).toMatchObject({ enabled: true, planFileOnly: true });
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		expect(quiesce).toHaveBeenCalled();
		expect(clear).toHaveBeenCalled();
		expect(lock).toHaveBeenCalledWith(expect.anything(), true, { reason: "plan" });
		expect(lastVibeEntry(harness)?.data).toMatchObject({
			vibePlanPhase: "plan",
			planApprovalRevoked: true,
		});
	});

	it("restores approved execute on resume with the director model and plan reference, without dispatching", async () => {
		const harness = await open();
		await harness.mode.handleVibeModeCommand(undefined, undefined, undefined, true);
		await approveCombinedPlan(harness);
		const planFilePath = harness.session.getPlanReferencePath();
		harness.mode.stop();
		const resumePrompt = vi.spyOn(harness.session, "prompt").mockClear();
		resumePrompt.mockResolvedValue(undefined as never);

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
		expect(resumed.planModeEnabled).toBe(false);
		expect(harness.session.getPlanModeState()).toBeUndefined();
		expect(harness.session.model).toMatchObject({ provider: "openai-codex", id: "gpt-6.3-astra" });
		expect(harness.session.getPlanReferencePath()).toBe(planFilePath);
		expect(resumePrompt).not.toHaveBeenCalled();
	});

	it("resumes a removed persisted strategy as director while preserving the Vibe Plan lock", async () => {
		const harness = await open();
		await harness.session.sessionManager.ensureOnDisk();
		await harness.mode.handleVibeModeCommand(undefined, undefined, "swarm", true);
		const strategyEntry = harness.session.sessionManager.getEntries().findLast(entry => {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) return false;
			const event = parseLifecycleEvent(entry.data);
			return event?.action === "strategy";
		});
		if (!strategyEntry || strategyEntry.type !== "custom") throw new Error("Expected persisted strategy event");
		const strategyEvent = parseLifecycleEvent(strategyEntry.data);
		if (!strategyEvent || strategyEvent.action !== "strategy") throw new Error("Expected strategy lifecycle event");
		const { ownerId, parentSessionId } = strategyEvent;
		harness.session.sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
			version: strategyEvent.version,
			id: strategyEvent.id,
			ownerId,
			parentSessionId,
			action: "strategy",
			strategy: "review",
			reason: "legacy removed strategy",
			at: Date.now(),
		});
		await harness.session.sessionManager.flush();
		const sessionFile = harness.session.sessionFile;
		if (!sessionFile) throw new Error("Expected persisted session file");
		harness.mode.stop();
		VibeSessionRegistry.resetGlobalForTests();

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

		const scope: VibeOwnerScope = {
			ownerId,
			parentSessionId,
			parentSessionFile: path.resolve(sessionFile),
		};
		const state = VibeSessionRegistry.global().getStrategyState(scope);
		expect(state.requested).toBe("director");
		expect(state.effective).toBe("director");
		expect(resumed.vibeModeEnabled).toBe(true);
		expect(resumed.planModeEnabled).toBe(true);
		expect(harness.session.getPlanModeState()).toMatchObject({ enabled: true, planFileOnly: true });
		expect(VibeSessionRegistry.global().isReadOnlyLocked(scope)).toBe(true);
	});
});
