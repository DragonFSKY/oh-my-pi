/**
 * Vibe mode tools: the director's non-read surface over {@link VibeSessionRegistry}. Spawns and sends return
 * immediately; turn results self-deliver through the async job manager.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import vibeKillDescription from "../prompts/tools/vibe-kill.md" with { type: "text" };
import vibeListDescription from "../prompts/tools/vibe-list.md" with { type: "text" };
import vibeSendDescription from "../prompts/tools/vibe-send.md" with { type: "text" };
import vibeFlowDescription from "../prompts/tools/vibe-flow.md" with { type: "text" };
import vibeReportDescription from "../prompts/tools/vibe-report.md" with { type: "text" };
import vibeSpawnDescription from "../prompts/tools/vibe-spawn.md" with { type: "text" };
import vibeWaitDescription from "../prompts/tools/vibe-wait.md" with { type: "text" };
import { VibeSessionRegistry } from "../vibe/runtime";
import type { VibeScreenSnapshot, VibeToolDetails, VibeWaitOutcome } from "./details/vibe";
import type { Tool, ToolSession } from "./index";
import { ToolError } from "./tool-errors";

/** Director-visible Vibe tools; `vibe_wait` stays exported for lower-level compatibility and old sessions. */
export const VIBE_TOOL_NAMES = [
	"vibe_spawn",
	"vibe_send",
	"vibe_kill",
	"vibe_list",
	"vibe_flow",
	"vibe_report",
] as const;

/**
 * The worker registry every vibe call goes through. Sessions that only advertise vibe tools
 * (`ToolSession.advertiseVibeTools`, a `/tan` clone of a vibe-mode parent) fail here, so
 * they keep the director's schemas without spawning or driving worker sessions.
 */
function vibeRegistry(session: ToolSession): VibeSessionRegistry {
	if (session.advertiseVibeTools) {
		throw new ToolError("Vibe tools are unavailable in a /tan clone; only the vibe-mode session can direct workers.");
	}
	return VibeSessionRegistry.global();
}

const VIBE_GROUP_KEY = /^[A-Za-z0-9._-]{1,48}$/;

const vibeSpawnSchema = type({
	"name?": type("string <= 48").describe("optional session name; generated when omitted"),
	"group?": type("string")
		.narrow(group => VIBE_GROUP_KEY.test(group))
		.describe(
			"optional batch key (1-48 letters, digits, '.', '_' or '-'): same-turn spawns sharing a group deliver their first-turn results together once on normal completion; failures and BLOCKED/NEEDS_DECISION results deliver immediately; vibe_send turns never merge",
		),
	"role?": type("'explorer' | 'builder' | 'reviewer'").describe(
		"optional workflow role in the director strategy: explorer = read-only investigation; builder = authorized implementation; reviewer = read-only counterexample review. Roles are responsibilities, not model tiers; omit for a legacy worker",
	),
	"reports?": type("string[]").describe(
		"optional fixed same-scope report IDs whose snapshots are inlined into this worker's first brief. Only those snapshots are shared and no cross-session history or transcript access is granted",
	),
	prompt: type("string > 0").describe(
		"first instruction; the Worker starts blank, with only this brief, any selected report snapshots, and role instructions",
	),
});

const vibeSendSchema = type({
	session: type("string > 0").describe("session id from vibe_spawn / vibe_list"),
	message: type("string > 0").describe("message for the session; steers mid-turn, else runs as its next turn"),
});

const vibeWaitSchema = type({
	"sessions?": type("string[]").describe("session ids to watch; omit to watch every session with a turn in flight"),
	"timeout?": type("number > 0").describe("max seconds to wait (default 30)"),
});

const vibeKillSchema = type({
	session: type("string > 0").describe("session id to terminate"),
});

const vibeListSchema = type({});

const vibeFlowTaskSchema = type({
	id: type("string > 0"),
	prompt: type("string > 0"),
	"name?": type("string"),
	"dependsOn?": type("string[]"),
	"group?": type("string"),
});

const vibeFlowSchema = type({
	action: type("'add' | 'list'").describe("add a validated task DAG or list flow tasks"),
	"tasks?": vibeFlowTaskSchema.array(),
});

const vibeReportSchema = type({
	action: type("'read' | 'accept' | 'reject'").describe(
		"read an archived report (full or one section) or record a one-time director verdict on a Builder report",
	),
	id: type("string > 0").describe("fixed report id from a delivered worker turn"),
	"section?": type("string").describe(
		"for action=read: optional standalone English heading SUMMARY, FACTS, EVIDENCE, ASSUMPTIONS, COUNTEREXAMPLES, UNKNOWN, or DECISION to expand only that section",
	),
	"evidence?": type("string").describe(
		"required for accept/reject: non-empty external evidence of what the director verified; records a verdict only and never grants permission or plan approval",
	),
});

/** Most recent killed ids named in `vibe_list`'s trailing line; older ones fold into `+N more`. */
const KILLED_IDS_LISTED = 8;
const WAIT_PROGRESS_INTERVAL_MS = 500;

/**
 * TV-wall snapshot. Named `ids` show exactly those sessions. Otherwise sessions the director killed are left off
 * the wall and reported by id, so killing finished workers doesn't re-render each one on every status check.
 * Workers that died on their own stay visible. `keep` retains ids already on the wall (a wait never drops a card).
 */
function wallOf(
	session: ToolSession,
	ids?: string[],
	keep?: ReadonlySet<string>,
): Pick<VibeToolDetails, "screens" | "hiddenKilled"> {
	const all = vibeRegistry(session).screens(session, ids);
	if (ids?.length) return { screens: all };
	const screens: VibeScreenSnapshot[] = [];
	const hiddenKilled: string[] = [];
	for (const screen of all) {
		if (screen.killed && !keep?.has(screen.id)) hiddenKilled.push(screen.id);
		else screens.push(screen);
	}
	return hiddenKilled.length > 0 ? { screens, hiddenKilled } : { screens };
}

function textResult(text: string, details: VibeToolDetails): AgentToolResult<VibeToolDetails> {
	return { content: [{ type: "text", text }], details };
}

export class VibeSpawnTool implements AgentTool<typeof vibeSpawnSchema, VibeToolDetails> {
	readonly name = "vibe_spawn";
	readonly approval = "exec" as const;
	readonly label = "Vibe Spawn";
	readonly summary = "Start a persistent Worker session";
	readonly description = prompt.render(vibeSpawnDescription);
	readonly parameters = vibeSpawnSchema;
	readonly strict = true;
	constructor(readonly session: ToolSession) {}

	async execute(_toolCallId: string, params: typeof vibeSpawnSchema.infer): Promise<AgentToolResult<VibeToolDetails>> {
		const { id, jobId } = await vibeRegistry(this.session).spawn(this.session, params);
		const groupKey = typeof params.group === "string" && VIBE_GROUP_KEY.test(params.group) ? params.group : undefined;
		const group = groupKey ? ` in group \`${groupKey}\`` : "";
		const roleName = params.role;
		const role = roleName ? ` · role ${roleName}` : "";
		const reportIds = params.reports;
		const sources =
			reportIds && reportIds.length > 0
				? ` · ${reportIds.length} selected report snapshot${reportIds.length === 1 ? "" : "s"}`
				: "";
		const delivery = groupKey
			? "Group results arrive together; blockers and failures arrive immediately."
			: "The turn result will be delivered when it finishes — keep directing other sessions meanwhile.";
		return textResult(
			`Spawned Worker session \`${id}\`${role}${group}${sources} (turn job \`${jobId}\`). ${delivery} Continue this one with vibe_send \`${id}\`.`,
			{
				op: "spawn",
				...wallOf(this.session),
				spawned: {
					id,
					jobId,
					...(roleName ? { role: roleName } : {}),
					...(reportIds && reportIds.length > 0 ? { reports: reportIds } : {}),
				},
			},
		);
	}
}

export class VibeSendTool implements AgentTool<typeof vibeSendSchema, VibeToolDetails> {
	readonly name = "vibe_send";
	readonly approval = "exec" as const;
	readonly label = "Vibe Send";
	readonly summary = "Message a worker session (steer or next turn)";
	readonly description = prompt.render(vibeSendDescription);
	readonly parameters = vibeSendSchema;
	readonly strict = true;
	constructor(readonly session: ToolSession) {}

	async execute(_toolCallId: string, params: typeof vibeSendSchema.infer): Promise<AgentToolResult<VibeToolDetails>> {
		const outcome = await vibeRegistry(this.session).send(this.session, params);
		const ack =
			outcome.mode === "turn"
				? `Started a new turn on \`${outcome.id}\` (job \`${outcome.jobId}\`). Its result will be delivered when the turn finishes.`
				: outcome.mode === "steered"
					? `Steered \`${outcome.id}\` mid-turn — the running turn sees your message at its next step.`
					: `\`${outcome.id}\` is mid-turn; your message is queued and runs automatically as the next turn.`;
		return textResult(ack, { op: "send", ...wallOf(this.session), send: outcome });
	}
}

export class VibeWaitTool implements AgentTool<typeof vibeWaitSchema, VibeToolDetails> {
	readonly name = "vibe_wait";
	readonly approval = "read" as const;
	readonly label = "Vibe Wait";
	readonly summary = "Block until a worker session finishes its turn";
	readonly description = prompt.render(vibeWaitDescription);
	readonly parameters = vibeWaitSchema;
	readonly strict = true;
	readonly interruptible = true;
	constructor(readonly session: ToolSession) {}

	async execute(
		toolCallId: string,
		params: typeof vibeWaitSchema.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<VibeToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<VibeToolDetails>> {
		const registry = vibeRegistry(this.session);
		// Live TV-wall frames while the wait blocks. Cards on the wall when the wait starts stay for its
		// duration, so a worker killed mid-wait can't vanish from the frame that settles it.
		const shown = new Set(wallOf(this.session, params.sessions).screens.map(screen => screen.id));
		const emitProgress = (): void => {
			onUpdate?.({
				content: [{ type: "text", text: "" }],
				details: {
					op: "wait",
					...wallOf(this.session, params.sessions, shown),
					wait: { settled: [], stillRunning: [], timedOut: false, waiting: true },
				},
			});
		};
		const progressTimer = onUpdate ? setInterval(emitProgress, WAIT_PROGRESS_INTERVAL_MS) : undefined;
		emitProgress();
		let outcome: VibeWaitOutcome;
		const call = context?.toolCall;
		try {
			outcome = await registry.wait(this.session, {
				sessions: params.sessions,
				timeoutMs: params.timeout !== undefined ? params.timeout * 1000 : undefined,
				signal,
				// A wait invoked by another tool does not make its enclosing call quiescent.
				toolCallId: call?.toolCalls[call.index]?.id === toolCallId ? toolCallId : undefined,
			});
		} finally {
			clearInterval(progressTimer);
		}
		// A worker that died as its turn settled keeps its card for the settled footer.
		for (const entry of outcome.settled) shown.add(entry.id);
		const details: VibeToolDetails = {
			op: "wait",
			...wallOf(this.session, params.sessions, shown),
			wait: {
				settled: outcome.settled.map(({ id, jobId, status }) => ({ id, jobId, status })),
				stillRunning: outcome.stillRunning,
				timedOut: outcome.timedOut,
			},
		};
		if (outcome.settled.length === 0 && outcome.stillRunning.length === 0) {
			return { ...textResult("No turns in flight to wait for.", details), useless: true, noop: true };
		}
		const lines = outcome.settled.flatMap(entry => [`## \`${entry.id}\` — ${entry.status}`, entry.resultText, ""]);
		if (outcome.stillRunning.length > 0) {
			lines.push(`Still running: ${outcome.stillRunning.map(id => `\`${id}\``).join(", ")}.`);
		}
		if (outcome.timedOut) {
			lines.push("Wait window elapsed. Pending results will arrive automatically.");
		}
		const result = textResult(lines.join("\n").trimEnd(), details);
		// A pure "still waiting" frame is noise once a newer wait exists.
		return outcome.settled.length === 0 ? { ...result, useless: true } : result;
	}
}

export class VibeKillTool implements AgentTool<typeof vibeKillSchema, VibeToolDetails> {
	readonly name = "vibe_kill";
	readonly approval = "read" as const;
	readonly label = "Vibe Kill";
	readonly summary = "Terminate a worker session";
	readonly description = prompt.render(vibeKillDescription);
	readonly parameters = vibeKillSchema;
	readonly strict = true;
	constructor(readonly session: ToolSession) {}

	async execute(_toolCallId: string, params: typeof vibeKillSchema.infer): Promise<AgentToolResult<VibeToolDetails>> {
		const outcome = await vibeRegistry(this.session).kill(this.session, params.session);
		const cancelNote = outcome.cancelledTurn ? " Its in-flight turn was cancelled." : "";
		return textResult(
			`Killed session \`${outcome.id}\`.${cancelNote} Transcript remains at history://${outcome.id}.`,
			{ op: "kill", ...wallOf(this.session), killed: outcome },
		);
	}
}

export class VibeListTool implements AgentTool<typeof vibeListSchema, VibeToolDetails> {
	readonly name = "vibe_list";
	readonly approval = "read" as const;
	readonly label = "Vibe List";
	readonly summary = "List worker sessions and their states";
	readonly description = prompt.render(vibeListDescription);
	readonly parameters = vibeListSchema;
	readonly strict = true;
	constructor(readonly session: ToolSession) {}

	async execute(): Promise<AgentToolResult<VibeToolDetails>> {
		const registry = vibeRegistry(this.session);
		const strategy = registry.getStrategyState(this.session);
		const { screens, hiddenKilled } = wallOf(this.session);
		const showStrategy = strategy.effective !== "director" || strategy.readonly;
		const lines = [
			...(showStrategy ? [`Strategy: ${strategy.effective}${strategy.readonly ? " · read-only" : ""}`] : []),
			...screens.map(screen =>
				[
					`- \`${screen.id}\` [Worker${screen.role ? ` · ${screen.role}` : ""}] ${screen.state}`,
					`${screen.turns} turn${screen.turns === 1 ? "" : "s"}`,
					screen.queued > 0 && `${screen.queued} queued`,
					screen.model,
					screen.lastActivity && `last: ${screen.lastActivity}`,
				]
					.filter(Boolean)
					.join(" · "),
			),
		];
		if (screens.length === 0) {
			lines.push(hiddenKilled ? "No live vibe sessions." : "No vibe sessions. Spawn one with vibe_spawn.");
		}
		if (hiddenKilled) {
			const recent = hiddenKilled.slice(-KILLED_IDS_LISTED).map(id => `\`${id}\``);
			const older = hiddenKilled.length - recent.length;
			if (older > 0) recent.push(`+${older} more`);
			lines.push(`Killed (${hiddenKilled.length}, transcripts at history://<id>): ${recent.join(", ")}`);
		}
		return textResult(lines.join("\n"), { op: "list", screens, hiddenKilled, strategy });
	}
}

export class VibeReportTool implements AgentTool<typeof vibeReportSchema, VibeToolDetails> {
	readonly name = "vibe_report";
	readonly approval = "read" as const;
	readonly label = "Vibe Report";
	readonly summary = "Read an archived worker report or record a Builder verdict";
	readonly description = prompt.render(vibeReportDescription);
	readonly parameters = vibeReportSchema;
	readonly strict = true;
	constructor(readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: typeof vibeReportSchema.infer,
	): Promise<AgentToolResult<VibeToolDetails>> {
		const registry = vibeRegistry(this.session);
		registry.noteDirectorToolCall(this.session);
		const text = await registry.directorReport(this.session, params);
		return textResult(text, {
			op: "report",
			...wallOf(this.session),
			report: {
				action: params.action,
				id: params.id,
				...(params.section !== undefined ? { section: params.section } : {}),
				...(params.evidence !== undefined ? { evidence: params.evidence } : {}),
			},
		});
	}
}

export class VibeFlowTool implements AgentTool<typeof vibeFlowSchema, VibeToolDetails> {
	readonly name = "vibe_flow";
	readonly approval = "exec" as const;
	readonly label = "Vibe Flow";
	readonly summary = "Add or inspect dependency-gated flow tasks";
	readonly description = prompt.render(vibeFlowDescription);
	readonly parameters = vibeFlowSchema;
	readonly strict = true;
	constructor(readonly session: ToolSession) {}

	async execute(_toolCallId: string, params: typeof vibeFlowSchema.infer): Promise<AgentToolResult<VibeToolDetails>> {
		const registry = vibeRegistry(this.session);
		registry.noteDirectorToolCall(this.session);
		const strategy = registry.getStrategyState(this.session);
		const tasks =
			params.action === "add"
				? await registry.addFlowTasks(this.session, params.tasks ?? [])
				: registry.listFlowTasks(this.session);
		const lines = tasks.map(
			task =>
				`- \`${task.id}\` ${task.state}${task.sessionId ? ` (session \`${task.sessionId}\`)` : ""}${task.dependsOn.length ? ` · depends on ${task.dependsOn.join(", ")}` : ""}${task.failure ? ` · failed: ${task.failure}` : ""}`,
		);
		if (lines.length === 0) lines.push("No flow tasks in this Vibe scope.");
		return textResult(lines.join("\n"), {
			op: "flow",
			...wallOf(this.session),
			strategy,
			flow: { action: params.action, tasks },
		});
	}
}

export function createVibeTools(session: ToolSession): Tool[] {
	return [
		new VibeSpawnTool(session),
		new VibeSendTool(session),
		new VibeKillTool(session),
		new VibeListTool(session),
		new VibeFlowTool(session),
		new VibeReportTool(session),
	];
}
