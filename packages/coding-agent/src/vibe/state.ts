/** Vibe mode session-level state, mirroring {@link ../plan-mode/state.ts}. */
export interface VibeModeState {
	enabled: boolean;
	/** Resolved strategy label when a host renders status/context without the registry. */
	strategy?: string;
}

/** Directed public message in a swarm scope; visible to every actor in that scope. */
export interface VibePublicMessage {
	id: string;
	from: string;
	to: string;
	text: string;
	createdAt: number;
}

export interface VibeFlowTaskInput {
	id: string;
	prompt: string;
	name?: string;
	dependsOn?: string[];
	group?: string;
}

export type VibeFlowTaskState = "pending" | "running" | "done" | "failed" | "blocked";

export interface VibeFlowTask {
	id: string;
	prompt: string;
	name?: string;
	dependsOn: string[];
	group?: string;
	state: VibeFlowTaskState;
	sessionId?: string;
	failure?: string;
	result?: string;
	createdAt: number;
	updatedAt: number;
}
