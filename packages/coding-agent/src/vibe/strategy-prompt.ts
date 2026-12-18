import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import vibeStrategyPrompt from "../prompts/system/vibe-strategy.md" with { type: "text" };
import { DEFAULT_VIBE_STRATEGY, type VibeStrategyState } from "./strategy";

interface StrategyScopeInput {
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
}

type StrategyLookup = (scope: StrategyScopeInput) => VibeStrategyState | undefined;

let lookup: StrategyLookup | undefined;

/** Runtime registers one lookup; agent-session reads it without importing the runtime module. */
export function registerVibeStrategyLookup(fn: StrategyLookup): void {
	lookup = fn;
}

export function renderVibeStrategyInstructions(state: VibeStrategyState): string {
	const requested = state.requested;
	return prompt
		.render(vibeStrategyPrompt, {
			effective: state.effective,
			readonly: state.readonly,
			isDirector: requested === "director",
			isSwarm: requested === "swarm",
			isFlow: requested === "flow",
		})
		.trim();
}

/** Director system-prompt block for the current session scope, or empty when vibe mode has no state. */
export function vibeDirectorStrategyInstructions(input: {
	ownerId: string;
	sessionId: string;
	sessionFile: string | null;
}): string {
	const state = lookup?.({
		ownerId: input.ownerId,
		parentSessionId: input.sessionId,
		parentSessionFile: input.sessionFile ? path.resolve(input.sessionFile) : null,
	});
	const effective = state ?? {
		requested: DEFAULT_VIBE_STRATEGY,
		effective: DEFAULT_VIBE_STRATEGY,
		source: "default" as const,
		updatedAt: 0,
		readonly: false,
	};
	return renderVibeStrategyInstructions(effective);
}
