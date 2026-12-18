import { describe, expect, it } from "bun:test";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { VibeWorkerToolGuard } from "@oh-my-pi/pi-coding-agent/vibe/worker-guard";
import {
	resolveVibeWorkerAccess,
	VIBE_BROWSER_TOOL,
	VIBE_PLAN_READONLY_TOOLS,
	validateVibeWorkerTools,
} from "@oh-my-pi/pi-coding-agent/vibe/worker-policy";
import {
	createVibeWorkerTools,
	type VibeWorkerRuntime,
	type VibeWorkerToolsContext,
} from "@oh-my-pi/pi-coding-agent/vibe/worker-tools";

const scope = { ownerId: "owner", parentSessionId: "parent", parentSessionFile: null };

describe("Vibe worker access profiles", () => {
	it("keeps Plan readonly to native Plan builtins and strips task/todo", () => {
		const resolved = resolveVibeWorkerAccess(
			{ strategy: "plan-readonly", builtinTools: VIBE_PLAN_READONLY_TOOLS },
			{ tools: ["task", "todo", "read", "write", "grep", "glob", "web_search", "bash"] },
			false,
		);
		expect(resolved.planReadonly).toBe(true);
		expect(resolved.builtins).toEqual(["read", "grep", "glob", "web_search"]);
		expect(resolved.allowedTools).toEqual(["read", "grep", "glob", "web_search"]);
	});

	it("removes ordinary task nesting from strategy workers and adds yield only for structured runs", () => {
		const plain = resolveVibeWorkerAccess(
			{ strategy: "swarm", builtinTools: ["read", "task", "todo", "write"] },
			{},
			false,
		);
		expect(plain.allowedTools).toEqual(["read", "write"]);

		const structured = resolveVibeWorkerAccess({ strategy: "flow", builtinTools: ["read"] }, {}, true);
		expect(structured.allowedTools).toEqual(["read", "yield"]);
	});

	it("adds vibe_browser only for browser-enabled worker profiles and changes the access key", () => {
		const explorer = resolveVibeWorkerAccess(
			{ strategy: "director", builtinTools: VIBE_PLAN_READONLY_TOOLS, browser: true },
			{},
			false,
		);
		const plan = resolveVibeWorkerAccess({ strategy: "director", builtinTools: VIBE_PLAN_READONLY_TOOLS }, {}, false);
		expect(explorer.planReadonly).toBe(true);
		expect(explorer.browser).toBe(true);
		expect(explorer.allowedTools).toEqual(["read", "grep", "glob", "web_search", VIBE_BROWSER_TOOL]);
		expect(plan.browser).toBe(false);
		expect(plan.allowedTools).toEqual(["read", "grep", "glob", "web_search"]);
		expect(explorer.accessKey).not.toBe(plan.accessKey);

		const structured = resolveVibeWorkerAccess(
			{ strategy: "director", builtinTools: VIBE_PLAN_READONLY_TOOLS, browser: true },
			{},
			true,
		);
		expect(structured.allowedTools).toEqual(["read", "grep", "glob", "web_search", VIBE_BROWSER_TOOL, "yield"]);
	});

	it("rejects injected tools that shadow builtin or MCP tools", () => {
		for (const name of ["write", "task", "mcp__server_tool", "yield", VIBE_BROWSER_TOOL]) {
			const tool = { name } as CustomTool;
			expect(() => validateVibeWorkerTools([tool])).toThrow();
		}
	});
});

describe("Vibe worker execution guard", () => {
	it("denies unregistered tools and cross-scope internal URLs", () => {
		const guard = new VibeWorkerToolGuard({
			allowedTools: ["read", "grep", "glob", "web_search", "write", "edit"],
			selfId: "worker-1",
			strategy: "swarm",
			accessKey: "swarm-1",
		});
		expect(guard.denyReason("read", { path: "agent://worker-1" })).toBeUndefined();
		expect(guard.denyReason("read", { path: "agent://worker-1/data" })).toBeUndefined();
		expect(guard.denyReason("read", { path: "agent://worker-2" })).toContain("cross-scope");
		expect(guard.denyReason("read", { path: "agent://peers?json" })).toContain("cross-scope");
		expect(guard.denyReason("read", { path: "history://worker-2" })).toContain("cross-scope");
		expect(guard.denyReason("read", { path: "session://other" })).toContain("cross-scope");
		expect(guard.denyReason("read", { paths: ["src/a.ts", "agent://worker-2"] })).toContain("cross-scope");
		expect(guard.denyReason("bash", { command: "ls" })).toContain('denies tool "bash"');
		expect(guard.denyReason(VIBE_BROWSER_TOOL, { action: "tabs" })).toContain(`denies tool "${VIBE_BROWSER_TOOL}"`);

		const explorerGuard = new VibeWorkerToolGuard({
			allowedTools: [VIBE_BROWSER_TOOL],
			selfId: "worker-1",
			strategy: "director",
			accessKey: "director-browser",
		});
		expect(
			explorerGuard.denyReason(VIBE_BROWSER_TOOL, {
				action: "open",
				name: "main",
				url: "https://example.test",
			}),
		).toBeUndefined();
		expect(
			explorerGuard.denyReason(VIBE_BROWSER_TOOL, {
				action: "call",
				chain: [{ method: "goto", args: ["https://example.test"] }],
			}),
		).toBeUndefined();
	});

	it("blocks raw agent:// writes and edit patches targeting agent://", () => {
		const guard = new VibeWorkerToolGuard({
			allowedTools: ["write", "edit"],
			selfId: "worker-1",
			strategy: "director",
			accessKey: "director-1",
		});
		expect(guard.denyReason("write", { path: "agent://worker-2", content: "hi" })).toContain("denies writing");
		expect(guard.denyReason("write", { path: "src/a.ts", content: "agent://worker-2" })).toBeUndefined();
		const patch = "*** Begin Patch\n*** Update File: agent://worker-2\n@@\n-a\n+b\n*** End Patch\n";
		expect(guard.denyReason("edit", { input: patch })).toContain("denies writing");
	});

	it("can narrow a live worker but never widen it in place", () => {
		const guard = new VibeWorkerToolGuard({
			allowedTools: ["read", "write"],
			selfId: "worker-1",
			strategy: "director",
			accessKey: "director-1",
		});
		guard.shrink(["read"], "plan-1", "plan-readonly");
		expect(guard.strategy).toBe("plan-readonly");
		expect(guard.denyReason("write", { path: "src/a.ts" })).toContain('denies tool "write"');
		expect(() => guard.shrink(["read", "write"], "director-2", "director")).toThrow("cannot widen");
	});
});

describe("Vibe worker scoped tools", () => {
	const calls: string[] = [];
	const runtime: VibeWorkerRuntime = {
		sendPublicMessage: (_scope, fromId, input) => {
			calls.push(`message:${fromId}:${input.to}:${input.text}`);
			return { id: "m-1", from: fromId, to: input.to, text: input.text };
		},
		listFlowTasks: (_scope, actorId) => {
			calls.push(`tasks:${actorId}`);
			return [];
		},
	};
	const context: VibeWorkerToolsContext = {
		registry: runtime,
		scope,
		workerId: "worker-1",
		capabilities: ["swarm-message", "flow-task"],
	};

	it("binds the actor to the factory and forbids broadcast or flow mutation", async () => {
		calls.length = 0;
		const tools = createVibeWorkerTools(context);
		const byName = new Map(tools.map(tool => [tool.name, tool]));
		expect([...byName.keys()]).toEqual(["vibe_message", "vibe_task"]);

		const message = byName.get("vibe_message")!;
		await expect(
			message.execute("t1", { to: "*", text: "hello" }, undefined, {} as never, undefined),
		).rejects.toThrow("cannot broadcast");
		await message.execute("t2", { to: "worker-2", text: "hello" }, undefined, {} as never, undefined);
		expect(calls).toContain("message:worker-1:worker-2:hello");

		const task = byName.get("vibe_task")!;
		await expect(task.execute("t3", { action: "add" }, undefined, {} as never, undefined)).rejects.toThrow("list");
		await task.execute("t4", { action: "list" }, undefined, {} as never, undefined);
		expect(calls).toContain("tasks:worker-1");
	});

	it("respects capability and include narrowing", async () => {
		const flowOnly = createVibeWorkerTools({
			...context,
			capabilities: ["flow-task"],
		});
		expect(flowOnly.map(tool => tool.name)).toEqual(["vibe_task"]);

		const narrowed = createVibeWorkerTools({
			...context,
			include: ["vibe_message"],
		});
		expect(narrowed.map(tool => tool.name)).toEqual(["vibe_message"]);
	});
});
