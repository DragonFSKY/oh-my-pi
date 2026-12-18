export interface PlanModeState {
	enabled: boolean;
	planFilePath: string;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
	/** Vibe Plan: the director may write only `planFilePath`, not the wider `local://` sandbox. */
	planFileOnly?: boolean;
}
