import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Browser, Page } from "puppeteer-core";
import {
	adaptSchemaForStrict,
	normalizeSchemaForGoogle,
	toolWireSchema,
	validateSchemaCompatibility,
	validateStrictSchemaEnforcement,
} from "@oh-my-pi/pi-ai/utils/schema";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isRecord } from "@oh-my-pi/pi-utils";
import { HIDDEN_TOOLS } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { VibeBrowserTool, vibeBrowserSchema } from "@oh-my-pi/pi-coding-agent/tools/browser/vibe-tool";
import { DownloadManager } from "@oh-my-pi/pi-coding-agent/tools/browser/downloads";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import * as registry from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { PuppeteerBrowserHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import * as probe from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { emitScreenshot } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import * as supervisor from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import {
	getTabsMapForTest,
	type TabSession,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import * as webkitInstall from "@oh-my-pi/pi-coding-agent/tools/browser/webkit/install";
import { PointerSpace } from "@oh-my-pi/pi-coding-agent/tools/browser/pointer-space";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { VibeWorkerToolGuard } from "@oh-my-pi/pi-coding-agent/vibe/worker-guard";
import { VIBE_BROWSER_TOOL } from "@oh-my-pi/pi-coding-agent/vibe/worker-policy";

const ENV_KEYS = [
	"PI_BROWSER_RELAY",
	"PI_BROWSER_WEBKIT",
	"PI_BROWSER_TERN",
	"PI_BROWSER_CMUX",
	"TERN_PANE_SOCKET",
	"TERN_PANE",
	"CMUX_SOCKET_PATH",
	"PI_TERMINAL_OWNER_PID",
] as const;

const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
const insertedTabs: string[] = [];

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	vi.restoreAllMocks();
	const tabs = getTabsMapForTest();
	for (const name of insertedTabs.splice(0)) tabs.delete(name);
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

function makeSession(overrides: Partial<ToolSession> = {}, settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getEvalKernelOwnerId: () => "vibe-explorer-owner",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.relay": true,
			"browser.relayUrl": "http://127.0.0.1:1",
			"browser.webkit": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
			...settings,
		}),
		...overrides,
	};
}

function sessionWithGuard(allowedTools: readonly string[], session = makeSession()): ToolSession {
	return {
		...session,
		vibeWorkerGuard: new VibeWorkerToolGuard({
			allowedTools,
			selfId: "worker-1",
			strategy: "director",
			accessKey: "director-1",
		}),
	};
}

function fakeRelayTab(
	name: string,
	ownerSessionId: string | undefined,
	overrides: Partial<TabSession> = {},
): TabSession {
	return {
		name,
		browser: {
			kind: { kind: "relay", cdpUrl: "http://127.0.0.1:9333" },
			browser: { connected: false },
		},
		targetId: `target-${name}`,
		state: "alive",
		info: { url: "https://example.test/", title: "Example", loading: false, shown: true, width: 800, height: 600 },
		pending: new Map(),
		kindTag: "relay",
		ownerSessionId,
		persist: false,
		lastActivityAt: Date.now(),
		frozen: false,
		backend: "worker",
		ownsPage: true,
		worker: {},
		uploadDir: "/tmp/omp-vibe-browser-test-uploads",
		...overrides,
	} as unknown as TabSession;
}

function insertTab(name: string, tab: TabSession): void {
	insertedTabs.push(name);
	getTabsMapForTest().set(name, tab);
}

function fakeWorker(onRun?: (message: unknown) => void) {
	return {
		mode: "inline" as const,
		send: vi.fn((message: unknown) => onRun?.(message)),
		onMessage: vi.fn(() => () => {}),
		onError: vi.fn(() => () => {}),
		onExit: vi.fn(() => () => {}),
		terminate: vi.fn(async () => {}),
	};
}

function fakeRelayBrowserHandle(): PuppeteerBrowserHandle {
	return {
		key: "relay:http://127.0.0.1:1",
		kind: { kind: "relay", cdpUrl: "http://127.0.0.1:1" },
		refCount: 0,
		browser: { connected: false },
		wsEndpoint: "ws://127.0.0.1:1/cdp",
		stealth: { browserSession: null, override: null },
	} as unknown as PuppeteerBrowserHandle;
}

function textContent(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.flatMap(part => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
}

describe("vibe_browser schema and hidden registration", () => {
	it("exposes a strict model-facing schema with only the supported actions and fields", () => {
		const json = vibeBrowserSchema.toJsonSchema();
		expect(isRecord(json.properties)).toBe(true);
		if (!isRecord(json.properties)) throw new Error("expected an object schema");
		expect(Object.keys(json.properties).sort()).toEqual(["action", "chain", "name", "timeout", "url", "wait_until"]);
		expect(json.required).toEqual(["action"]);
		expect(json.additionalProperties).toBe(false);
		expect(
			vibeBrowserSchema({ action: "open", url: "https://example.test", wait_until: "load", timeout: 10 }),
		).not.toBeInstanceOf(type.errors);
		expect(
			vibeBrowserSchema({ action: "call", chain: [{ method: "observe" }, { method: "click", args: ["#go"] }] }),
		).not.toBeInstanceOf(type.errors);
		for (const invalid of [
			{ action: "run", code: "return 1" },
			{ action: "allowDownloads", origin: "https://example.test" },
			{ action: "open", app: "chromium" },
			{ action: "open", target: "existing" },
			{ action: "close", all: true },
			{ action: "close", kill: true },
		]) {
			expect(vibeBrowserSchema(invalid) instanceof type.errors).toBe(true);
		}
	});

	it("is constructed only for a guard that actually allows it and keeps provider-compatible schema", async () => {
		const plain = makeSession();
		expect(await HIDDEN_TOOLS.vibe_browser(plain)).toBeNull();
		expect(await HIDDEN_TOOLS.vibe_browser(sessionWithGuard(["read"], plain))).toBeNull();

		const guarded = sessionWithGuard([VIBE_BROWSER_TOOL], plain);
		const tool = await HIDDEN_TOOLS.vibe_browser(guarded);
		expect(tool?.name).toBe(VIBE_BROWSER_TOOL);
		expect(tool?.approval).toBe("exec");
		expect(tool?.strict).toBe(true);
		expect(tool?.description).toContain("ChromeRelay");
		const schema = toolWireSchema(tool!);
		const strict = adaptSchemaForStrict(schema, true);
		expect(validateStrictSchemaEnforcement(schema, strict).compatible).toBe(true);
		expect(validateSchemaCompatibility(normalizeSchemaForGoogle(schema), "google").compatible).toBe(true);
	});
});

describe("vibe_browser host-side validation", () => {
	function captureTool(session = makeSession()) {
		const calls: Array<{ session: ToolSession; parameters: unknown; context: unknown; options: unknown }> = [];
		const tool = new VibeBrowserTool(session, async (callSession, parameters, context, options) => {
			calls.push({ session: callSession, parameters, context, options });
			return { content: [{ type: "text", text: "ok" }], details: {} };
		});
		return { tool, calls };
	}

	it("builds relay-only browser parameters for open, close, tabs, and allowlisted call chains", async () => {
		const session = makeSession();
		const { tool, calls } = captureTool(session);
		await tool.execute("t1", {
			action: "open",
			name: "bug",
			url: "https://example.test/login",
			wait_until: "domcontentloaded",
			timeout: 12,
		});
		expect(calls[0]?.parameters).toEqual({
			action: "open",
			name: "bug",
			app: "relay",
			url: "https://example.test/login",
			wait_until: "domcontentloaded",
			timeout: 12,
		});
		expect(calls[0]?.options).toEqual({ relayOnly: true });
		expect(isRecord(calls[0]?.context) ? calls[0]?.context.session : undefined).toBe(session);

		await tool.execute("t2", { action: "call", chain: [{ method: "observe" }] });
		expect(calls[1]?.parameters).toEqual({
			action: "call",
			name: "main",
			chain: [{ method: "observe", args: [] }],
		});

		await tool.execute("t3", {
			action: "call",
			name: "bug",
			chain: [
				{ method: "id", args: [3] },
				{ method: "fill", args: ["Ada"] },
			],
		});
		expect(calls[2]?.parameters).toMatchObject({
			action: "call",
			name: "bug",
			chain: [
				{ method: "id", args: [3] },
				{ method: "fill", args: ["Ada"] },
			],
		});

		for (const [method, args] of [
			["click", ["#submit"]],
			["fill", ["#name", "Ada"]],
			["screenshot", []],
			["waitForText", ["Done"]],
		] as const) {
			await tool.execute("td", { action: "call", name: "bug", chain: [{ method, args: [...args] }] });
		}
		await tool.execute("te", {
			action: "call",
			chain: [
				{ method: "ref", args: ["e1"] },
				{ method: "click", args: ["#go"] },
			],
		});
		await tool.execute("tf", {
			action: "call",
			chain: [{ method: "frame", args: ["#pay"] }, { method: "screenshot" }],
		});

		await tool.execute("t4", { action: "close", name: "bug" });
		expect(calls.at(-1)?.parameters).toEqual({ action: "close", name: "bug" });
		await tool.execute("t5", { action: "tabs" });
		expect(calls.at(-1)?.parameters).toEqual({ action: "tabs" });
	});

	it("rejects dangerous actions, methods, URL schemes, overrides, and file-writing options before dispatch", async () => {
		const { tool, calls } = captureTool();
		const invalidInputs: unknown[] = [
			{ action: "run", name: "main", code: "return 1" },
			{ action: "open", app: "chromium", url: "https://example.test" },
			{ action: "open", target: "user-tab" },
			{ action: "open", persist: true },
			{ action: "open", argv: ["--headless"] },
			{ action: "open", downloads: "/tmp" },
			{ action: "open", init_scripts: ["alert(1)"] },
			{ action: "open", url: "file:///etc/passwd" },
			{ action: "open", url: "javascript:alert(1)" },
			{ action: "open", url: "data:text/html,hi" },
			{ action: "close", name: "main", all: true },
			{ action: "close", name: "main", kill: true },
			{ action: "tabs", name: "main" },
			{ action: "open", name: "main", chain: [{ method: "title" }] },
			{ action: "close", name: "main", chain: [{ method: "title" }] },
			{ action: "call", chain: [] },
			{ action: "call", chain: [{ method: "run", args: ["return 1"] }] },
			{ action: "call", chain: [{ method: "evaluate", args: ["document.cookie"] }] },
			{ action: "call", chain: [{ method: "uploadFile", args: ["#f", "/etc/passwd"] }] },
			{ action: "call", chain: [{ method: "waitForDownload" }] },
			{ action: "call", chain: [{ method: "downloads" }] },
			{ action: "call", chain: [{ method: "fetchFile" }] },
			{ action: "call", chain: [{ method: "cookies" }] },
			{ action: "call", chain: [{ method: "setCookies" }] },
			{ action: "call", chain: [{ method: "storage" }] },
			{ action: "call", chain: [{ method: "saveState" }] },
			{ action: "call", chain: [{ method: "addInitScript", args: ["alert(1)"] }] },
			{ action: "call", chain: [{ method: "route", args: ["**/*"] }] },
			{ action: "call", chain: [{ method: "emulate" }] },
			{ action: "call", chain: [{ method: "recording" }] },
			{ action: "call", chain: [{ method: "traceStart" }] },
			{ action: "call", chain: [{ method: "profileStart" }] },
			{ action: "call", chain: [{ method: "webmcpInvoke" }] },
			{ action: "call", chain: [{ method: "harStart" }] },
			{ action: "call", chain: [{ method: "handleDialog" }] },
			{ action: "call", chain: [{ method: "pushState", args: ["/x"] }] },
			{ action: "call", chain: [{ method: "goto", args: ["file:///etc/passwd"] }] },
			{ action: "call", chain: [{ method: "title" }, { method: "focus" }] },
			{ action: "call", chain: [{ method: "id", args: [1] }] },
			{ action: "call", chain: [{ method: "id", args: [1] }, { method: "evaluate" }] },
			{
				action: "call",
				chain: [
					{ method: "ref", args: ["e1"] },
					{ method: "uploadFile", args: ["x"] },
				],
			},
			{ action: "call", chain: [{ method: "id", args: [1] }, { method: "click" }, { method: "focus" }] },
			{ action: "call", chain: [{ method: "waitFor", args: [{ __omp_fn: "() => true" }] }] },
			{ action: "call", chain: [{ method: "screenshot", args: [{ path: "out.png" }] }] },
			{ action: "call", chain: [{ method: "pdf", args: [{ path: "out.pdf" }] }] },
			{ action: "call", chain: [{ method: "diffScreenshot", args: ["base.png", { output: "diff.png" }] }] },
			{
				action: "call",
				chain: [
					{ method: "frame", args: ["#f"] },
					{ method: "screenshot", args: [{ path: "f.png" }] },
				],
			},
		];
		for (const input of invalidInputs) {
			await expect(
				tool.execute("invalid", input as never),
				`expected rejection for ${JSON.stringify(input)}`,
			).rejects.toBeInstanceOf(ToolError);
		}
		expect(calls).toHaveLength(0);
	});
});

describe("vibe_browser result rendering", () => {
	it("passes through text and images while rendering structured call values", async () => {
		const session = makeSession();
		const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
		const tool = new VibeBrowserTool(session, async (_session, _parameters, context) => {
			context.print?.("notice line\n");
			return {
				content: [{ type: "text", text: "caption" }, image],
				details: { action: "call", name: "main", value: { elements: [{ id: 1 }] } },
			};
		});
		const result = await tool.execute("render", { action: "call", chain: [{ method: "observe" }] });
		expect(result.content).toHaveLength(4);
		expect(result.content[0]).toEqual({ type: "text", text: "notice line" });
		expect(result.content[1]).toEqual({ type: "text", text: "caption" });
		expect(result.content[2]).toEqual(image);
		expect(result.content[3]).toMatchObject({ type: "text", text: expect.stringContaining('"elements"') });
		expect(result.details).toEqual({ action: "call", name: "main", value: { elements: [{ id: 1 }] } });

		const empty = new VibeBrowserTool(session, async () => ({ content: [], details: {} }));
		expect(
			textContent(await empty.execute("click", { action: "call", chain: [{ method: "click", args: ["#x"] }] })),
		).toBe("OK");
		expect(textContent(await empty.execute("tabs", { action: "tabs" }))).toBe("[]");
	});
});

describe("vibe_browser relay fail-closed and ownership", () => {
	it("fails closed when browser.enabled is false without touching browsers or installs", async () => {
		const acquire = spyOn(registry, "acquireBrowser");
		const chromium = spyOn(launch, "ensureChromiumExecutable");
		const webkit = spyOn(webkitInstall, "installWebKitEngine");
		const tool = new VibeBrowserTool(makeSession({}, { "browser.enabled": false }));
		await expect(tool.execute("disabled", { action: "open", url: "https://example.test" })).rejects.toThrow(
			/browser\.enabled=false/,
		);
		await expect(tool.execute("disabled-tabs", { action: "tabs" })).rejects.toThrow(/browser\.enabled=false/);
		expect(acquire).not.toHaveBeenCalled();
		expect(chromium).not.toHaveBeenCalled();
		expect(webkit).not.toHaveBeenCalled();
	});

	it("fails closed when PI_BROWSER_RELAY=0 would resolve to a managed browser", async () => {
		process.env.PI_BROWSER_RELAY = "0";
		const acquire = spyOn(registry, "acquireBrowser");
		const chromium = spyOn(launch, "ensureChromiumExecutable");
		const webkit = spyOn(webkitInstall, "installWebKitEngine");
		const tool = new VibeBrowserTool(makeSession());
		await expect(tool.execute("relay-off", { action: "open", url: "https://example.test" })).rejects.toThrow(
			/ChromeRelay.*never falls back/,
		);
		await expect(tool.execute("relay-off-tabs", { action: "tabs" })).rejects.toThrow(/ChromeRelay.*never falls back/);
		expect(acquire).not.toHaveBeenCalled();
		expect(chromium).not.toHaveBeenCalled();
		expect(webkit).not.toHaveBeenCalled();
	});

	it("skips WebKit/Chromium installation and disables relay restart on an explicit relay open", async () => {
		const stop = new Error("stop before connecting");
		const acquire = spyOn(registry, "acquireBrowser").mockRejectedValue(stop);
		const chromium = spyOn(launch, "ensureChromiumExecutable");
		const webkit = spyOn(webkitInstall, "installWebKitEngine");
		const tool = new VibeBrowserTool(makeSession());
		await expect(tool.execute("relay-open", { action: "open", url: "https://example.test" })).rejects.toBe(stop);
		expect(chromium).not.toHaveBeenCalled();
		expect(webkit).not.toHaveBeenCalled();
		expect(acquire).toHaveBeenCalledTimes(1);
		expect(acquire.mock.calls[0]?.[0]).toEqual({ kind: "relay", cdpUrl: "http://127.0.0.1:1" });
		expect(acquire.mock.calls[0]?.[1]).toMatchObject({ restartRelay: false });
	});

	it("does not restart an outdated relay or fall back when the relay is unavailable", async () => {
		spyOn(probe, "waitForRelayExtension").mockResolvedValue("outdated-relay");
		const restart = spyOn(probe, "requestRelayRestart");
		const chromium = spyOn(launch, "ensureChromiumExecutable");
		const webkit = spyOn(webkitInstall, "installWebKitEngine");
		const tool = new VibeBrowserTool(makeSession());
		await expect(tool.execute("outdated", { action: "open", url: "https://example.test" })).rejects.toThrow(
			/comes from an older omp/,
		);
		expect(restart).not.toHaveBeenCalled();
		expect(chromium).not.toHaveBeenCalled();
		expect(webkit).not.toHaveBeenCalled();
	});

	it("lists, calls, and closes only relay tabs it owns, never borrowed user or parent tabs", async () => {
		const session = makeSession();
		const ownName = `vibe-own-${crypto.randomUUID()}`;
		const foreignName = `vibe-foreign-${crypto.randomUUID()}`;
		const otherKindName = `vibe-other-kind-${crypto.randomUUID()}`;
		insertTab(ownName, fakeRelayTab(ownName, "vibe-explorer-owner"));
		insertTab(foreignName, fakeRelayTab(foreignName, "other-owner"));
		insertTab(
			otherKindName,
			fakeRelayTab(otherKindName, "vibe-explorer-owner", { kindTag: "headless", ownsPage: true }),
		);
		const tool = new VibeBrowserTool(session);

		const listed = await tool.execute("tabs", { action: "tabs" });
		expect(isRecord(listed.details) && Array.isArray(listed.details.value)).toBe(true);
		if (!isRecord(listed.details) || !Array.isArray(listed.details.value)) throw new Error("missing tabs value");
		const listedValue = listed.details.value;
		expect(listedValue.map(tab => (isRecord(tab) ? tab.name : undefined))).toEqual([ownName]);
		expect(textContent(listed)).toContain(ownName);
		expect(textContent(listed)).not.toContain(foreignName);
		expect(textContent(listed)).not.toContain(otherKindName);

		for (const input of [
			{ action: "open", name: foreignName, url: "https://example.test" },
			{ action: "open", name: otherKindName, url: "https://example.test" },
			{ action: "close", name: foreignName },
			{ action: "call", name: foreignName, chain: [{ method: "title" }] },
			{ action: "call", name: otherKindName, chain: [{ method: "title" }] },
		] as const) {
			await expect(tool.execute("foreign", input as never)).rejects.toBeInstanceOf(ToolError);
		}
		expect(getTabsMapForTest().has(foreignName)).toBe(true);
		expect(getTabsMapForTest().has(otherKindName)).toBe(true);

		const run = spyOn(supervisor, "runInTab").mockResolvedValue({
			displays: [{ type: "text", text: "observed" }],
			returnValue: { ok: true },
			screenshots: [],
		});
		const called = await tool.execute("own-call", {
			action: "call",
			name: ownName,
			chain: [{ method: "observe" }],
		});
		expect(run).toHaveBeenCalledWith(
			ownName,
			expect.objectContaining({
				callChain: [{ method: "observe", args: [] }],
				session,
			}),
		);
		expect(textContent(called)).toContain("observed");
		expect(textContent(called)).toContain('"ok": true');
		expect(called.details).toMatchObject({ action: "call", name: ownName, value: { ok: true } });

		const release = spyOn(supervisor, "releaseTab").mockResolvedValue(true);
		const closed = await tool.execute("own-close", { action: "close", name: ownName });
		expect(release).toHaveBeenCalledWith(ownName, expect.objectContaining({ kill: false }));
		expect(textContent(closed)).toContain(`Released managed tab "${ownName}"`);
	});
});

describe("vibe_browser workspace and download sandbox", () => {
	it("forces screenshots to temporary files even when browser.screenshotDir points at a workspace folder", async () => {
		const sentinel = await fs.mkdtemp(path.join(os.tmpdir(), "omp-vibe-screenshot-sentinel-"));
		const dests: string[] = [];
		const name = `vibe-shot-${crypto.randomUUID()}`;
		try {
			const session = makeSession({ cwd: sentinel }, { "browser.screenshotDir": sentinel });
			const worker = fakeWorker(message => {
				if (!isRecord(message) || message.type !== "run") return;
				const tab = getTabsMapForTest().get(name);
				if (!tab) return;
				const pending = [...tab.pending.values()][0];
				if (!pending) return;
				const snapshot = message.session;
				try {
					if (!isRecord(snapshot)) throw new Error("expected session snapshot");
					expect(snapshot.sandboxed).toBe(true);
					expect(snapshot.browserScreenshotDir).toBeUndefined();
					if (!isRecord(snapshot) || typeof snapshot.cwd !== "string") throw new Error("invalid snapshot");
					const output = new RunOutput();
					const bytes = encodeRawPng(new Uint8Array([255, 0, 0, 255]), 1, 1, 4);
					void emitScreenshot(
						{ bytes, mimeType: "image/png", area: "page", scale: 1 },
						{
							session: {
								cwd: snapshot.cwd,
								browserScreenshotDir: snapshot.browserScreenshotDir as string | undefined,
								sandboxed: snapshot.sandboxed === true,
							},
							output,
							pointer: new PointerSpace(),
							screenshots: [],
						},
					).then(
						dest => {
							dests.push(dest);
							pending.resolve({ displays: output.finish(), returnValue: dest, screenshots: [] });
						},
						error => pending.reject(error),
					);
				} catch (error) {
					pending.reject(error);
				}
			});
			insertTab(
				name,
				fakeRelayTab(name, "vibe-explorer-owner", {
					worker,
					pending: new Map(),
				}),
			);
			const tool = new VibeBrowserTool(session);
			const result = await tool.execute("shot", {
				action: "call",
				name,
				chain: [{ method: "screenshot" }],
			});
			expect(result.content.some(part => part.type === "image")).toBe(true);
			expect(dests).toHaveLength(1);
			expect(dests[0]).toStartWith(os.tmpdir());
			expect(dests[0]).not.toStartWith(sentinel);
			expect(await fs.readdir(sentinel)).toEqual([]);
		} finally {
			for (const dest of dests) await fs.rm(dest, { force: true });
			await fs.rm(sentinel, { recursive: true, force: true });
		}
	});

	it("refuses explicit screenshot paths inside the sandboxed emitter", async () => {
		const output = new RunOutput();
		await expect(
			emitScreenshot(
				{
					bytes: encodeRawPng(new Uint8Array([0, 0, 0, 255]), 1, 1, 4),
					mimeType: "image/png",
					area: "page",
					scale: 1,
					path: path.join(process.cwd(), "should-not-write.png"),
				},
				{
					session: { cwd: process.cwd(), sandboxed: true },
					output,
					pointer: new PointerSpace(),
					screenshots: [],
				},
			),
		).rejects.toThrow(/paths are not allowed in this sandboxed browser session/);
	});

	it("never sends global or browser-context download behavior settings for relay tabs", async () => {
		const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
		const page = {
			mainFrame: () => ({
				client: {
					send: async (method: string, params: Record<string, unknown>) => {
						sent.push({ method, params });
						return {};
					},
				},
			}),
			on: () => {},
			off: () => {},
		} as unknown as Page;
		const connection = {
			send: async (method: string, params: Record<string, unknown>) => {
				sent.push({ method, params });
				return {};
			},
			createSession: () => undefined,
			on: () => {},
			off: () => {},
		};
		const browser = { _connection: connection } as unknown as Browser;
		const downloads = new DownloadManager(browser, page, "PAGEx.1", {
			perTab: false,
			relay: true,
			notice: () => true,
		});
		await downloads.start();
		expect(sent.some(entry => entry.method.includes("setDownloadBehavior"))).toBe(false);
		expect(sent.some(entry => entry.method === "OMP.armDownloads")).toBe(true);
	});
});

describe("vibe_browser ownership TOCTOU guards", () => {
	it("rejects an open whose acquire critical section sees an ancestor's same-name tab appear during an await", async () => {
		const session = makeSession();
		const name = `vibe-toctou-open-${crypto.randomUUID()}`;
		const fakeBrowser = fakeRelayBrowserHandle();
		const acquire = spyOn(registry, "acquireBrowser").mockImplementation(async () => {
			insertTab(name, fakeRelayTab(name, "ancestor-owner"));
			return fakeBrowser;
		});
		spyOn(probe, "relayExtensionNotice").mockResolvedValue(null);
		const tool = new VibeBrowserTool(session);
		await expect(tool.execute("open", { action: "open", name, url: "https://example.test" })).rejects.toThrow(
			/may only reuse tab/,
		);
		expect(acquire).toHaveBeenCalledTimes(1);
		const tab = getTabsMapForTest().get(name);
		expect(tab?.ownerSessionId).toBe("ancestor-owner");
		expect(tab?.state).toBe("alive");
	});

	it("rejects a relayOnly run against another owner's tab without dispatching to its worker", async () => {
		const session = makeSession();
		const name = `vibe-toctou-call-${crypto.randomUUID()}`;
		const worker = fakeWorker();
		insertTab(name, fakeRelayTab(name, "ancestor-owner", { worker, pending: new Map() }));
		await expect(
			runInTab(name, {
				code: "return 1",
				timeoutMs: 1_000,
				session,
				relayOnlyOwnerId: "vibe-explorer-owner",
			}),
		).rejects.toThrow(/may only call tab/);
		expect(worker.send).not.toHaveBeenCalled();
	});

	it("revalidates the exact owner after the pre-run resume await before dispatching", async () => {
		const session = makeSession();
		const name = `vibe-toctou-owner-mutation-${crypto.randomUUID()}`;
		const worker = fakeWorker();
		const tab = fakeRelayTab(name, "vibe-explorer-owner", {
			worker,
			pending: new Map(),
		});
		let frozenReads = 0;
		Object.defineProperty(tab, "frozen", {
			configurable: true,
			get() {
				if (frozenReads++ === 0) tab.ownerSessionId = "ancestor-owner";
				return false;
			},
		});
		insertTab(name, tab);
		await expect(
			runInTab(name, {
				code: "return 1",
				timeoutMs: 1_000,
				session,
				relayOnlyOwnerId: "vibe-explorer-owner",
			}),
		).rejects.toThrow(/may only call tab/);
		expect(worker.send).not.toHaveBeenCalled();
		expect(tab.ownerSessionId).toBe("ancestor-owner");
	});

	it("rejects releasing another owner's tab and revalidates ownership at the close critical section", async () => {
		const session = makeSession();
		const foreignName = `vibe-toctou-close-foreign-${crypto.randomUUID()}`;
		const foreignWorker = fakeWorker();
		const foreign = fakeRelayTab(foreignName, "ancestor-owner", {
			worker: foreignWorker,
			pending: new Map(),
		});
		insertTab(foreignName, foreign);
		await expect(
			releaseTab(foreignName, { relayOnlyOwnerId: "vibe-explorer-owner", timeoutMs: 100 }),
		).rejects.toThrow(/may only close tab/);
		expect(foreign.state).toBe("alive");
		expect(foreignWorker.terminate).not.toHaveBeenCalled();

		const changingName = `vibe-toctou-close-change-${crypto.randomUUID()}`;
		const changingWorker = fakeWorker();
		const changing = fakeRelayTab(changingName, "vibe-explorer-owner", {
			worker: changingWorker,
			pending: new Map(),
		});
		let ownerReads = 0;
		Object.defineProperty(changing, "ownerSessionId", {
			configurable: true,
			get() {
				return ownerReads++ === 0 ? "vibe-explorer-owner" : "ancestor-owner";
			},
		});
		insertTab(changingName, changing);
		const tool = new VibeBrowserTool(session);
		await expect(tool.execute("close", { action: "close", name: changingName })).rejects.toThrow(
			/may only close tab/,
		);
		expect(changing.state).toBe("alive");
		expect(changingWorker.terminate).not.toHaveBeenCalled();
	});

	it("reuses an Explorer's own relay tab without sending download behavior settings", async () => {
		const session = makeSession();
		const name = `vibe-own-reuse-${crypto.randomUUID()}`;
		const fakeBrowser = fakeRelayBrowserHandle();
		const handlers = new Set<(message: unknown) => void>();
		const worker = {
			mode: "inline" as const,
			send: vi.fn((message: unknown) => {
				if (!isRecord(message) || message.type !== "info") return;
				for (const handler of handlers) {
					handler({
						type: "info",
						id: message.id,
						info: {
							url: "https://example.test/reuse",
							title: "Reuse",
							viewport: { width: 800, height: 600 },
							targetId: "target-own-reuse",
						},
					});
				}
			}),
			onMessage: vi.fn((handler: (message: unknown) => void) => {
				handlers.add(handler);
				return () => handlers.delete(handler);
			}),
			onError: vi.fn(() => () => {}),
			onExit: vi.fn(() => () => {}),
			terminate: vi.fn(async () => {}),
		};
		const own = fakeRelayTab(name, "vibe-explorer-owner", {
			browser: fakeBrowser,
			worker,
			pending: new Map(),
			info: {
				url: "https://example.test/reuse",
				title: "Reuse",
				viewport: { width: 800, height: 600 },
				targetId: "target-own-reuse",
			},
		});
		insertTab(name, own);
		spyOn(registry, "acquireBrowser").mockResolvedValue(fakeBrowser);
		spyOn(probe, "relayExtensionNotice").mockResolvedValue(null);
		const tool = new VibeBrowserTool(session);
		const result = await tool.execute("reuse", { action: "open", name });
		expect(textContent(result)).toContain(`Reused tab "${name}"`);
		expect(getTabsMapForTest().get(name)).toBe(own);
		expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: "info" }));
	});
});
