import { expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { VibeScreenSnapshot, VibeToolDetails } from "../../../src/tools/details/vibe";
import "../../../src/ui/styles/tools/vibe";
import {
	vibeKillPresenter,
	vibeListPresenter,
	vibeReportPresenter,
	vibeSendPresenter,
	vibeSpawnPresenter,
	vibeWaitPresenter,
} from "../../../src/ui/tools/vibe";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows, toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/vibe_spawn", name: "vibe_spawn", presenter: vibeSpawnPresenter });
toolScreenSuite({ dir: "tools/vibe_send", name: "vibe_send", presenter: vibeSendPresenter });
toolScreenSuite({ dir: "tools/vibe_wait", name: "vibe_wait", presenter: vibeWaitPresenter });
toolScreenSuite({ dir: "tools/vibe_kill", name: "vibe_kill", presenter: vibeKillPresenter });
toolScreenSuite({ dir: "tools/vibe_list", name: "vibe_list", presenter: vibeListPresenter });

test("legacy fast/good spawn records render as Worker", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	for (const cli of ["fast", "good"] as const) {
		const call = new ToolCall({
			id: `legacy-spawn-${cli}`,
			name: "vibe_spawn",
			presenter: vibeSpawnPresenter,
			args: { cli, name: "Anna", prompt: "ship the fix" },
		});
		const callRows = plainToolRows(call, env).join("\n");
		expect(callRows).toContain("spawn Worker");
		expect(callRows).not.toMatch(/\b(fast|good)\b/);

		call.updateResult(
			{
				content: [{ type: "text", text: "Spawned." }],
				details: {
					op: "spawn",
					screens: [],
					spawned: { id: "Anna", cli, jobId: "job-1" },
				} satisfies VibeToolDetails,
			},
			false,
		);
		const resultRows = plainToolRows(call, env).join("\n");
		expect(resultRows).toContain("Worker");
		expect(resultRows).not.toMatch(/\b(fast|good)\b/);
	}
});

test("new spawn records present Worker and the optional group", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "new-spawn",
		name: "vibe_spawn",
		presenter: vibeSpawnPresenter,
		args: { name: "Rina", group: "backend", prompt: "wire the endpoint" },
	});
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).toContain("spawn Worker");
	expect(rows).toContain("Rina");
	expect(rows).toContain("backend");
	expect(rows).not.toMatch(/\b(fast|good)\b/);
});

test("role spawns and report calls present their workflow roles and report actions", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const spawn = new ToolCall({
		id: "role-spawn",
		name: "vibe_spawn",
		presenter: vibeSpawnPresenter,
		args: {
			role: "builder",
			reports: ["report-a", "report-b"],
			name: "Rina",
			prompt: "implement the approved plan",
		},
	});
	const spawnRows = plainToolRows(spawn, env).join("\n");
	expect(spawnRows).toContain("spawn Worker");
	expect(spawnRows).toContain("Builder");
	expect(spawnRows).toContain("2 reports");
	expect(spawnRows).toContain("Rina");
	spawn.updateResult(
		{
			content: [{ type: "text", text: "Spawned." }],
			details: {
				op: "spawn",
				screens: [],
				spawned: { id: "Rina", jobId: "job-1", role: "builder", reports: ["report-a", "report-b"] },
			} satisfies VibeToolDetails,
		},
		false,
	);
	const spawnResultRows = plainToolRows(spawn, env).join("\n");
	expect(spawnResultRows).toContain("Worker");
	expect(spawnResultRows).toContain("Builder");
	expect(spawnResultRows).toContain("Rina");

	const read = new ToolCall({
		id: "report-read",
		name: "vibe_report",
		presenter: vibeReportPresenter,
		args: { action: "read", id: "report-a", section: "UNKNOWN" },
	});
	const readCallRows = plainToolRows(read, env).join("\n");
	expect(readCallRows).toContain("report read");
	expect(readCallRows).toContain("report-a");
	expect(readCallRows).toContain("UNKNOWN");
	read.updateResult(
		{
			content: [{ type: "text", text: "Unverified performance impact." }],
			details: {
				op: "report",
				screens: [],
				report: { action: "read", id: "report-a", section: "UNKNOWN" },
			} satisfies VibeToolDetails,
		},
		false,
	);
	const readResultRows = plainToolRows(read, env).join("\n");
	expect(readResultRows).toContain("report read");
	expect(readResultRows).toContain("Unverified performance impact.");

	const accept = new ToolCall({
		id: "report-accept",
		name: "vibe_report",
		presenter: vibeReportPresenter,
		args: { action: "accept", id: "report-a", evidence: "read diff and reran focused test" },
	});
	accept.updateResult(
		{
			content: [{ type: "text", text: "Accepted Builder report `report-a`." }],
			details: {
				op: "report",
				screens: [],
				report: { action: "accept", id: "report-a", evidence: "read diff and reran focused test" },
			} satisfies VibeToolDetails,
		},
		false,
	);
	const acceptRows = plainToolRows(accept, env).join("\n");
	expect(acceptRows).toContain("report accept");
	expect(acceptRows).toContain("Accepted Builder report");
});

test("vibe walls badge every worker as Worker despite legacy cli snapshots", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const screens: VibeScreenSnapshot[] = [
		{
			id: "FastWorker",
			cli: "fast",
			state: "running",
			turns: 1,
			queued: 0,
			trace: ["read a"],
			outputTail: [],
			lastActivityAt: 0,
		},
		{
			id: "GoodWorker",
			cli: "good",
			state: "idle",
			turns: 2,
			queued: 0,
			trace: [],
			outputTail: [],
			lastActivityAt: 0,
		},
	];
	for (const [presenter, op, name] of [
		[vibeListPresenter, "list", "vibe_list"],
		[vibeWaitPresenter, "wait", "vibe_wait"],
	] as const) {
		const call = new ToolCall({ id: `wall-${op}`, name, presenter, args: {} });
		call.updateResult(
			{
				content: [{ type: "text", text: "wall" }],
				details: { op, screens } satisfies VibeToolDetails,
			},
			false,
		);
		const rows = plainToolRows(call, env).join("\n");
		expect(rows.match(/Worker/g)?.length).toBeGreaterThanOrEqual(2);
		expect(rows).not.toMatch(/\b(fast|good)\b/);
	}
});

test("vibe walls show role badges when snapshots carry roles", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const screens: VibeScreenSnapshot[] = [
		{
			id: "ExploreWorker",
			cli: "good",
			role: "explorer",
			state: "running",
			turns: 1,
			queued: 0,
			trace: [],
			outputTail: [],
			lastActivityAt: 0,
		},
	];
	const call = new ToolCall({ id: "wall-role", name: "vibe_list", presenter: vibeListPresenter, args: {} });
	call.updateResult(
		{
			content: [{ type: "text", text: "wall" }],
			details: { op: "list", screens } satisfies VibeToolDetails,
		},
		false,
	);
	const rows = plainToolRows(call, env).join("\n");
	expect(rows).toContain("Worker");
	expect(rows).toContain("Explorer");
});
