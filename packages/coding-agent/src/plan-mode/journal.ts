/**
 * The pre-plan selection plan mode journals on its `mode_change` entries, so a reopened session can return to the
 * model and effort it used before planning. Every mode host writes and reads it through these helpers.
 */
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

export interface PrePlanSelection {
	/** The pre-plan model as `formatModelStringWithRouting` prints it. */
	identity: string;
	thinkingLevel?: ConfiguredThinkingLevel;
}

/** Persisted Vibe Plan lifecycle phase carried on a `vibe` mode_change. */
export type VibePlanPhase = "plan" | "execute";

/** The Vibe Plan phase a `mode_change` entry's data carries, if any. */
export function readVibePlanPhase(data: Record<string, unknown> | undefined): VibePlanPhase | undefined {
	const phase = data?.vibePlanPhase;
	return phase === "plan" || phase === "execute" ? phase : undefined;
}

function selectionJournalData(
	selection: PrePlanSelection | undefined,
	identityKey: string,
	thinkingKey: string,
): Record<string, unknown> {
	if (!selection) return {};
	return {
		[identityKey]: selection.identity,
		...(selection.thinkingLevel !== undefined ? { [thinkingKey]: selection.thinkingLevel } : {}),
	};
}

function readSelectionJournalData(
	data: Record<string, unknown> | undefined,
	identityKey: string,
	thinkingKey: string,
): PrePlanSelection | undefined {
	const identity = data?.[identityKey];
	if (typeof identity !== "string") return undefined;
	const level = data?.[thinkingKey];
	const thinkingLevel = typeof level === "string" ? parseConfiguredThinkingLevel(level) : undefined;
	return thinkingLevel === undefined ? { identity } : { identity, thinkingLevel };
}

/** The journal fields for `selection`; none without one. */
export function prePlanJournalData(selection: PrePlanSelection | undefined): Record<string, unknown> {
	return selectionJournalData(selection, "prePlanModelIdentity", "prePlanThinkingLevel");
}

/** The pre-plan selection a `mode_change` entry's data carries, if any. */
export function readPrePlanJournalData(data: Record<string, unknown> | undefined): PrePlanSelection | undefined {
	return readSelectionJournalData(data, "prePlanModelIdentity", "prePlanThinkingLevel");
}

/** The pre-vibe selection journaled on the `vibe` mode change, if any. */
export function preVibeJournalData(selection: PrePlanSelection | undefined): Record<string, unknown> {
	return selectionJournalData(selection, "preVibeModelIdentity", "preVibeThinkingLevel");
}

/** The pre-vibe selection a `mode_change` entry's data carries, if any. */
export function readPreVibeJournalData(data: Record<string, unknown> | undefined): PrePlanSelection | undefined {
	return readSelectionJournalData(data, "preVibeModelIdentity", "preVibeThinkingLevel");
}
