import { isRecord } from "@oh-my-pi/pi-utils";
import type { CustomTool } from "../extensibility/custom-tools/types";
import messageDescription from "../prompts/tools/vibe-worker-message.md" with { type: "text" };
import taskDescription from "../prompts/tools/vibe-worker-task.md" with { type: "text" };
import { ToolError } from "../tools/tool-errors";
import type { VibeOwnerScope } from "./runtime";
import type { VibeWorkerCapability } from "./worker-policy";

export type VibeWorkerToolName = "vibe_message" | "vibe_task";

export interface VibePublicMessageInput {
	to: string;
	text: string;
}

/** Structural view of the runtime methods these tools close over; runtime owns the implementation. */
export interface VibeWorkerRuntime {
	sendPublicMessage(scope: VibeOwnerScope, fromId: string, input: VibePublicMessageInput): unknown;
	listFlowTasks(scope: VibeOwnerScope, actorId?: string): unknown;
}

export interface VibeWorkerToolsContext {
	registry: VibeWorkerRuntime;
	scope: VibeOwnerScope;
	/** Fixed actor id; never supplied by the model. */
	workerId: string;
	capabilities: readonly VibeWorkerCapability[];
	/** Optional narrowing of injected tool names. */
	include?: readonly VibeWorkerToolName[];
}

const messageSchema: Record<string, unknown> = {
	type: "object",
	properties: {
		to: { type: "string" },
		text: { type: "string" },
	},
	required: ["to", "text"],
	additionalProperties: false,
};

const taskSchema: Record<string, unknown> = {
	type: "object",
	properties: {
		action: { type: "string", enum: ["list"] },
	},
	required: ["action"],
	additionalProperties: false,
};

function asRecord(value: unknown): Record<string, unknown> {
	if (!isRecord(value)) throw new ToolError("Tool arguments must be an object.");
	return value;
}

function requiredString(args: Record<string, unknown>, key: string): string {
	const value = args[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ToolError(`\`${key}\` must be a non-empty string.`);
	}
	return value.trim();
}

function textResult(value: unknown): { content: Array<{ type: "text"; text: string }>; details: unknown } {
	return {
		content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value ?? null) }],
		details: value,
	};
}

/** Build the per-worker scoped Vibe tools; caller supplies scope and fixed actor id. */
export function createVibeWorkerTools(ctx: VibeWorkerToolsContext): CustomTool[] {
	const capabilities = new Set(ctx.capabilities);
	const include = ctx.include ? new Set(ctx.include) : undefined;
	const tools: CustomTool[] = [];

	if (capabilities.has("swarm-message") && (!include || include.has("vibe_message"))) {
		tools.push({
			name: "vibe_message",
			label: "Vibe Message",
			description: messageDescription.trim(),
			parameters: messageSchema,
			async execute(_toolCallId, params) {
				const args = asRecord(params);
				const to = requiredString(args, "to");
				if (to === "*") {
					throw new ToolError("Vibe workers cannot broadcast; address one session id.");
				}
				const input: VibePublicMessageInput = { to, text: requiredString(args, "text") };
				return textResult(await ctx.registry.sendPublicMessage(ctx.scope, ctx.workerId, input));
			},
		});
	}

	if (capabilities.has("flow-task") && (!include || include.has("vibe_task"))) {
		tools.push({
			name: "vibe_task",
			label: "Vibe Flow Task",
			description: taskDescription.trim(),
			parameters: taskSchema,
			async execute(_toolCallId, params) {
				const args = asRecord(params);
				if (requiredString(args, "action") !== "list") {
					throw new ToolError("Vibe workers may only list flow tasks; the director owns the DAG.");
				}
				return textResult(await ctx.registry.listFlowTasks(ctx.scope, ctx.workerId));
			},
		});
	}

	return tools;
}
