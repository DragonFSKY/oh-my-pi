import type { CustomTool } from "../extensibility/custom-tools/types";
import { BUILTIN_TOOL_NAMES, normalizeToolNames } from "../tools/builtin-names";

/** Native Plan read-only builtin set; also the Vibe Plan readonly worker profile. */
export const VIBE_PLAN_READONLY_TOOLS = ["read", "grep", "glob", "web_search"] as const;

/** Hidden browser tool granted only to a live Explorer outside Plan mode and read-only locks. */
export const VIBE_BROWSER_TOOL = "vibe_browser";

export type VibeWorkerCapability = "swarm-message" | "flow-task";

/**
 * Worker access profile passed by the Vibe runtime on spawn and follow-up.
 * `strategy` is a stable profile key; `builtinTools` is an exact allowlist or
 * `"agent"` for the worker agent's normal builtins. `task` is always stripped.
 */
export interface VibeWorkerAccess {
	strategy: string;
	builtinTools: readonly string[] | "agent";
	tools?: readonly CustomTool[];
	capabilities?: readonly VibeWorkerCapability[];
	/** Enable the hidden ChromeRelay `vibe_browser` tool (Explorer only, outside Plan/readonly locks). */
	browser?: boolean;
}

export interface ResolvedVibeWorkerAccess {
	strategy: string;
	builtins: string[];
	tools: CustomTool[];
	allowedTools: string[];
	planReadonly: boolean;
	browser: boolean;
	capabilities: VibeWorkerCapability[];
	accessKey: string;
}

const BUILTIN_TOOL_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);

/** Builtins a strategy worker may ever use; ordinary task nesting and parent todo stay out. */
function resolveBuiltinList(source: readonly string[]): string[] {
	return normalizeToolNames(source).filter(name => BUILTIN_TOOL_SET.has(name) && name !== "task" && name !== "todo");
}

export function resolveVibeWorkerBuiltinTools(
	access: Pick<VibeWorkerAccess, "builtinTools">,
	agent: { tools?: string[] },
): string[] {
	return resolveBuiltinList(
		access.builtinTools === "agent" ? (agent.tools ?? BUILTIN_TOOL_NAMES) : access.builtinTools,
	);
}

/** Validate runtime-injected tools: never shadow a builtin/hidden tool or an MCP name. */
export function validateVibeWorkerTools(tools: readonly CustomTool[]): void {
	const seen = new Set<string>();
	for (const tool of tools) {
		const name = tool.name;
		if (!name || typeof name !== "string") {
			throw new Error("Vibe worker tools require a non-empty name.");
		}
		if (seen.has(name)) throw new Error(`Duplicate Vibe worker tool "${name}".`);
		seen.add(name);
		if (
			BUILTIN_TOOL_SET.has(name) ||
			name === "yield" ||
			name === "goal" ||
			name === "think" ||
			name === "video_read" ||
			name === VIBE_BROWSER_TOOL
		) {
			throw new Error(`Vibe worker tool "${name}" cannot shadow a builtin tool.`);
		}
		if (name.startsWith("mcp__")) {
			throw new Error(`Vibe worker tool "${name}" cannot shadow an MCP tool.`);
		}
	}
}

export function isVibeWorkerPlanReadonly(access: Pick<VibeWorkerAccess, "builtinTools">): boolean {
	if (!Array.isArray(access.builtinTools)) return false;
	const tools = resolveBuiltinList(access.builtinTools);
	return (
		tools.length === VIBE_PLAN_READONLY_TOOLS.length && VIBE_PLAN_READONLY_TOOLS.every(tool => tools.includes(tool))
	);
}

export function resolveVibeWorkerAccess(
	access: VibeWorkerAccess,
	agent: { tools?: string[] },
	structured: boolean,
): ResolvedVibeWorkerAccess {
	const tools = [...(access.tools ?? [])];
	validateVibeWorkerTools(tools);
	const builtins = resolveVibeWorkerBuiltinTools(access, agent);
	const customNames = tools.map(tool => tool.name);
	const browser = access.browser === true;
	const allowedTools = [
		...new Set([
			...builtins,
			...customNames,
			...(browser ? [VIBE_BROWSER_TOOL] : []),
			...(structured ? ["yield"] : []),
		]),
	];
	const capabilities = [...(access.capabilities ?? [])].sort();
	const accessKey = JSON.stringify({
		strategy: access.strategy,
		builtins: [...builtins].sort(),
		tools: [...customNames].sort(),
		browser,
		capabilities,
	});
	return {
		strategy: access.strategy,
		builtins,
		tools,
		allowedTools,
		planReadonly: isVibeWorkerPlanReadonly(access),
		browser,
		capabilities,
		accessKey,
	};
}

/** Raised when a live Vibe worker cannot safely accept a wider/different tool profile in place. */
export class VibeWorkerReprovisionRequiredError extends Error {
	readonly sessionId: string;
	readonly fromStrategy: string;
	readonly toStrategy: string;

	constructor(sessionId: string, fromStrategy: string, toStrategy: string) {
		super(
			`Vibe worker "${sessionId}" cannot change from "${fromStrategy}" to "${toStrategy}" without a new session; replace it via handoff.`,
		);
		this.name = "VibeWorkerReprovisionRequiredError";
		this.sessionId = sessionId;
		this.fromStrategy = fromStrategy;
		this.toStrategy = toStrategy;
	}
}
