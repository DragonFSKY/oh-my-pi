import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import vibeBrowserDescription from "../../prompts/tools/vibe-browser.md" with { type: "text" };
import { VIBE_BROWSER_TOOL } from "../../vibe/worker-policy";
import type { EvalPreludeContext } from "../../eval/preludes";
import type { ToolSession } from "../registry";
import { enforceInlineByteCap, saveOutputArtifact } from "../streaming-output";
import { ToolError } from "../tool-errors";
import { type BrowserParams, type InvokeBrowserOptions, invokeBrowser } from "./actions";
import { assertVibeBrowserHttpUrl, validateVibeBrowserChain } from "./vibe-browser-policy";

const callStepSchema = type({
	method: type("string > 0").describe("allowlisted tab method"),
	"args?": type("unknown[]").describe("method arguments"),
	"+": "reject",
});

export const vibeBrowserSchema = type({
	action: type("'open' | 'close' | 'tabs' | 'call'").describe("browser operation"),
	"name?": type("string > 0").describe("owned relay tab name (default 'main')"),
	"url?": type("string").describe("open: http(s) URL to navigate to"),
	"wait_until?": type("'load' | 'domcontentloaded' | 'networkidle' | 'networkidle0' | 'networkidle2'").describe(
		"open: navigation wait condition",
	),
	"timeout?": type("number > 0").describe("open: timeout in seconds"),
	"chain?": callStepSchema.array().describe("call: 1-2 allowlisted tab method steps"),
	"+": "reject",
});

export type VibeBrowserParams = typeof vibeBrowserSchema.infer;

type VibeBrowserInvoker = (
	session: ToolSession,
	parameters: unknown,
	context: EvalPreludeContext,
	options?: InvokeBrowserOptions,
) => Promise<AgentToolResult<unknown>>;

const ACTION_KEYS: Record<VibeBrowserParams["action"], ReadonlySet<string>> = {
	open: new Set(["action", "name", "url", "wait_until", "timeout"]),
	close: new Set(["action", "name"]),
	tabs: new Set(["action"]),
	call: new Set(["action", "name", "chain"]),
};

function validateActionFields(action: VibeBrowserParams["action"], raw: unknown): void {
	if (!isRecord(raw)) throw new ToolError("vibe_browser arguments must be an object.");
	const allowed = ACTION_KEYS[action];
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) {
			throw new ToolError(`vibe_browser action "${action}" does not support field ${JSON.stringify(key)}.`);
		}
	}
}

function formatValue(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "OK";
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

/**
 * Browser tool injected only into a live Vibe Explorer profile. It binds to the
 * worker's own ToolSession, drives only Chrome through the omp browser relay,
 * and never falls back to a managed browser or borrows existing tabs.
 */
export class VibeBrowserTool implements AgentTool<typeof vibeBrowserSchema, unknown> {
	readonly name = VIBE_BROWSER_TOOL;
	readonly approval = "exec" as const;
	readonly label = "Vibe Browser";
	readonly summary = "Inspect or reproduce bugs in the user's Chrome via the omp ChromeRelay";
	readonly description = vibeBrowserDescription.trim();
	readonly parameters = vibeBrowserSchema;
	readonly strict = true;
	readonly intent = "omit" as const;

	constructor(
		private readonly session: ToolSession,
		private readonly invoke: VibeBrowserInvoker = invokeBrowser,
	) {}

	async execute(
		toolCallId: string,
		params: VibeBrowserParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<unknown>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<unknown>> {
		const parsed = vibeBrowserSchema(params);
		if (parsed instanceof type.errors) {
			throw new ToolError(`vibe_browser received invalid arguments: ${parsed.summary}`);
		}
		validateActionFields(parsed.action, params);
		const name = parsed.name ?? "main";
		let browserParams: BrowserParams;
		switch (parsed.action) {
			case "open": {
				const url = parsed.url === undefined ? undefined : assertVibeBrowserHttpUrl(parsed.url, "open url");
				browserParams = {
					action: "open",
					name,
					app: "relay",
					...(url === undefined ? {} : { url }),
					...(parsed.wait_until === undefined ? {} : { wait_until: parsed.wait_until }),
					...(parsed.timeout === undefined ? {} : { timeout: parsed.timeout }),
				};
				break;
			}
			case "close":
				browserParams = { action: "close", name };
				break;
			case "tabs":
				browserParams = { action: "tabs" };
				break;
			case "call": {
				if (parsed.chain === undefined) throw new ToolError("Action 'call' requires a non-empty 'chain'.");
				const chain = validateVibeBrowserChain(parsed.chain);
				browserParams = { action: "call", name, chain };
				break;
			}
		}
		const notices: string[] = [];
		const preludeContext: EvalPreludeContext = {
			session: this.session,
			toolCallId,
			...(signal === undefined ? {} : { signal }),
			...(context === undefined ? {} : { context }),
			...(onUpdate === undefined ? {} : { onUpdate }),
			print: text => notices.push(text),
		};
		const result = await this.invoke(this.session, browserParams, preludeContext, { relayOnly: true });
		return await this.#renderToolResult(parsed.action, result, notices);
	}

	async #renderToolResult(
		action: VibeBrowserParams["action"],
		result: AgentToolResult<unknown>,
		notices: readonly string[],
	): Promise<AgentToolResult<unknown>> {
		const content = [...result.content];
		const noticeText = notices.join("").trim();
		if (noticeText.length > 0) content.unshift({ type: "text", text: noticeText });
		const details = isRecord(result.details) ? result.details : undefined;
		const value = details?.value;
		let renderedValue: string | undefined;
		if (action === "tabs") {
			if (content.length === 0) renderedValue = formatValue(value ?? []);
		} else if (action === "call") {
			if (value !== undefined) renderedValue = formatValue(value);
			else if (content.length === 0) renderedValue = "OK";
		} else if (content.length === 0 && value !== undefined) {
			renderedValue = formatValue(value);
		}
		if (renderedValue !== undefined) {
			const text = await enforceInlineByteCap(renderedValue, {
				saveArtifact: full => saveOutputArtifact(this.session, full),
			});
			content.push({ type: "text", text });
		}
		return { ...result, content };
	}
}

/** Construct the hidden Vibe Explorer browser tool for a real child ToolSession. */
export function createVibeBrowserTool(session: ToolSession): VibeBrowserTool {
	return new VibeBrowserTool(session);
}
