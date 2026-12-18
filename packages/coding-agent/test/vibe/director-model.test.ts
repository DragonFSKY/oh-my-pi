import { describe, expect, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getKnownRoleIds, getRoleInfo } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { resolveModelRoleValue, rolePriorityDefaults } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;

describe("vibe director role configuration", () => {
	test("defaults to Astra high and is independent of slow", () => {
		expect(rolePriorityDefaults("vibe")).toEqual(["openai-codex/gpt-6.3-astra:high"]);
		const settings = Settings.isolated({
			modelRoles: { slow: "openai-codex/gpt-5.6-sol:xhigh" },
		});
		const resolved = resolveModelRoleValue("@vibe", [astra, sonnet], { settings });
		expect(resolved.model).toBe(astra);
		expect(resolved.thinkingLevel).toBe(ThinkingLevel.High);
		expect(resolved.explicitThinkingLevel).toBe(true);
	});

	test("honors a configured modelRoles.vibe override", () => {
		const settings = Settings.isolated({
			modelRoles: { vibe: "anthropic/claude-sonnet-4-5:low" },
		});
		const resolved = resolveModelRoleValue("@vibe", [astra, sonnet], { settings });
		expect(resolved.model).toBe(sonnet);
		expect(resolved.thinkingLevel).toBe(ThinkingLevel.Low);
	});

	test("does not fall back to another role when the vibe target is unavailable", () => {
		const settings = Settings.isolated({
			modelRoles: {
				default: "anthropic/claude-sonnet-4-5",
				slow: "anthropic/claude-sonnet-4-5",
			},
		});
		const resolved = resolveModelRoleValue("@vibe", [sonnet], { settings });
		expect(resolved.model).toBeUndefined();
	});

	test("is a native chat role", () => {
		const settings = Settings.isolated();
		const info = getRoleInfo("vibe", settings);
		expect(info).toMatchObject({ tag: "VIBE", section: "chat" });
		expect(info.accepts(astra)).toBe(true);
		expect(getKnownRoleIds(settings)).toContain("vibe");
	});
});
