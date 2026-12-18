import { expect, test } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeReportTool, VibeSpawnTool } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { isRecord } from "@oh-my-pi/pi-utils";

const session = {} as ToolSession;

function hasSchemaKey(value: unknown, key: string): boolean {
	if (Array.isArray(value)) return value.some(entry => hasSchemaKey(entry, key));
	if (!isRecord(value)) return false;
	return Object.keys(value).some(name => name === key || hasSchemaKey(value[name], key));
}

function hasNullBranch(value: unknown): boolean {
	if (!isRecord(value) || !Array.isArray(value.anyOf)) return false;
	return value.anyOf.some(branch => isRecord(branch) && branch.type === "null");
}

function codexModel(): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-5.5",
		name: "gpt-5.5",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	});
}

test("vibe_spawn accepts name, group, role and reports, with prompt required and legacy calls valid", () => {
	const tool = new VibeSpawnTool(session);
	const json = tool.parameters.toJsonSchema();
	const properties = isRecord(json.properties) ? json.properties : {};
	expect(Object.keys(properties).sort()).toEqual(["group", "name", "prompt", "reports", "role"]);
	expect(json.required).toEqual(["prompt"]);
	expect(tool.parameters({ prompt: "work" }) instanceof type.errors).toBe(false);
	expect(tool.parameters({ prompt: "work", name: "Anna", group: "batch-1.a_b" }) instanceof type.errors).toBe(false);
	expect(tool.parameters({ prompt: "work", group: "a".repeat(48) }) instanceof type.errors).toBe(false);
	for (const role of ["explorer", "builder", "reviewer"] as const) {
		expect(tool.parameters({ prompt: "work", role }) instanceof type.errors).toBe(false);
	}
	expect(
		tool.parameters({ prompt: "work", role: "builder", reports: ["report-1", "report-2"] }) instanceof type.errors,
	).toBe(false);
	expect(tool.parameters({ prompt: "work", role: "admin" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "work", role: "fast" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "work", reports: "report-1" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "work", reports: [42] }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "work", group: "" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "work", group: "bad`group" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "work", group: "a".repeat(49) }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ prompt: "" }) instanceof type.errors).toBe(true);
});

test("vibe_report accepts strict read/accept/reject arguments", () => {
	const tool = new VibeReportTool(session);
	const json = tool.parameters.toJsonSchema();
	const properties = isRecord(json.properties) ? json.properties : {};
	expect(Object.keys(properties).sort()).toEqual(["action", "evidence", "id", "section"]);
	expect(json.required).toEqual(["action", "id"]);
	expect(tool.parameters({ action: "read", id: "report-1" }) instanceof type.errors).toBe(false);
	expect(tool.parameters({ action: "read", id: "report-1", section: "UNKNOWN" }) instanceof type.errors).toBe(false);
	expect(tool.parameters({ action: "accept", id: "report-1", evidence: "ok" }) instanceof type.errors).toBe(false);
	expect(tool.parameters({ action: "reject", id: "report-1", evidence: "no" }) instanceof type.errors).toBe(false);
	expect(tool.parameters({ action: "delete", id: "report-1" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ action: "read" }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ action: "read", id: "report-1", section: 42 }) instanceof type.errors).toBe(true);
	expect(tool.parameters({ action: "accept", id: "report-1", evidence: 42 }) instanceof type.errors).toBe(true);
});

test("vibe_spawn converts to a strict Codex schema with nullable optional fields and no allOf", () => {
	const tool = new VibeSpawnTool(session);
	const [converted] = convertOpenAICodexResponsesTools([tool], codexModel());
	if (converted?.type !== "function") throw new Error("expected a function tool payload");
	expect(converted.name).toBe("vibe_spawn");
	expect(converted.strict).toBe(true);
	const properties = isRecord(converted.parameters.properties) ? converted.parameters.properties : {};
	for (const key of ["group", "name", "reports", "role"]) {
		expect(hasNullBranch(properties[key]), `${key} should be nullable in strict mode`).toBe(true);
	}
	const role = isRecord(properties.role) ? properties.role : {};
	const roleBranches = Array.isArray(role.anyOf) ? role.anyOf : [];
	expect(
		roleBranches.some(
			branch =>
				isRecord(branch) &&
				branch.type === "string" &&
				Array.isArray(branch.enum) &&
				branch.enum.join(",") === "explorer,builder,reviewer",
		),
	).toBe(true);
	const reports = isRecord(properties.reports) ? properties.reports : {};
	const reportsBranches = Array.isArray(reports.anyOf) ? reports.anyOf : [];
	expect(
		reportsBranches.some(
			branch =>
				isRecord(branch) && branch.type === "array" && isRecord(branch.items) && branch.items.type === "string",
		),
	).toBe(true);
	expect(hasSchemaKey(converted.parameters, "allOf")).toBe(false);
});

test("vibe_report converts to a strict Codex schema with nullable optional fields and no allOf", () => {
	const tool = new VibeReportTool(session);
	const [converted] = convertOpenAICodexResponsesTools([tool], codexModel());
	if (converted?.type !== "function") throw new Error("expected a function tool payload");
	expect(converted.name).toBe("vibe_report");
	expect(converted.strict).toBe(true);
	const properties = isRecord(converted.parameters.properties) ? converted.parameters.properties : {};
	expect(Object.keys(properties).sort()).toEqual(["action", "evidence", "id", "section"]);
	for (const key of ["section", "evidence"]) {
		expect(hasNullBranch(properties[key]), `${key} should be nullable in strict mode`).toBe(true);
	}
	const action = isRecord(properties.action) ? properties.action : {};
	expect(action).toMatchObject({ type: "string", enum: ["read", "accept", "reject"] });
	expect(hasSchemaKey(converted.parameters, "allOf")).toBe(false);
});
