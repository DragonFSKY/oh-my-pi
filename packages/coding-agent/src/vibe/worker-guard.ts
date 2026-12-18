import { isRecord } from "@oh-my-pi/pi-utils";
import { isArkSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { getEditInputPaths } from "../tools/details/edit";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import type { Tool } from "../tools/registry";
import { ToolError } from "../tools/tool-errors";

const PATH_KEY =
	/^(?:path|paths|file|files|file_?path|file_?paths|target|targets|destination|dest|source|sources|src|rename|move|to|from|url|urls|uri|uris|dir|directory|left|right|a|b|compare|ref|refs)$/i;
const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(["write", "edit", "apply_patch", "ast_edit"]);

/** The only internal URL schemes whose targets can name another session's transcript/output. */
const SCOPED_SCHEME = /^(agent|history|session):\/\//i;

function collectPathValues(value: unknown, out: string[], pathContext = false): void {
	if (typeof value === "string") {
		if (pathContext) out.push(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectPathValues(item, out, pathContext);
		return;
	}
	if (!isRecord(value)) return;
	for (const [key, entry] of Object.entries(value)) {
		collectPathValues(entry, out, pathContext || PATH_KEY.test(key));
	}
}

function extractToolTargets(toolName: string, args: unknown): string[] {
	const out: string[] = [];
	collectPathValues(args, out);
	if (toolName === "edit" && isRecord(args)) {
		if (typeof args.input === "string") out.push(...getEditInputPaths(args.input));
		if (Array.isArray(args.edits)) {
			for (const entry of args.edits) {
				if (isRecord(entry) && typeof entry.rename === "string") out.push(entry.rename);
			}
		}
	}
	return [...new Set(out)];
}

function denyForTarget(toolName: string, rawTarget: string, selfId: string): string | undefined {
	const candidate = unwrapHashlineHeaderPath(rawTarget.trim());
	const match = SCOPED_SCHEME.exec(candidate);
	if (!match) return undefined;
	const scheme = match[1]!.toLowerCase();
	const isWrite = WRITE_TOOL_NAMES.has(toolName);
	if (isWrite) {
		return `Vibe worker policy denies writing to ${scheme}:// internal URLs.`;
	}
	if (scheme === "session") {
		return `Vibe worker policy denies cross-scope ${scheme}:// access.`;
	}
	const targetId = candidate.slice(match[0].length).split(/[/?#:]/, 1)[0] ?? "";
	if (targetId !== selfId) {
		return `Vibe worker policy denies cross-scope ${scheme}:// access; use the scoped Vibe tools instead.`;
	}
	return undefined;
}

/**
 * Hard execution policy for a Vibe strategy worker. Wrapping the registered
 * tool catches every call site (model loop, eval bridge, tool lookup), not only
 * the model-facing active set.
 */
export class VibeWorkerToolGuard {
	readonly selfId: string;
	#allowedTools: Set<string>;
	#strategy: string;
	#accessKey: string;

	constructor(options: { allowedTools: Iterable<string>; selfId: string; strategy: string; accessKey: string }) {
		this.selfId = options.selfId;
		this.#allowedTools = new Set(options.allowedTools);
		this.#strategy = options.strategy;
		this.#accessKey = options.accessKey;
	}

	get allowedTools(): ReadonlySet<string> {
		return this.#allowedTools;
	}

	get strategy(): string {
		return this.#strategy;
	}

	get accessKey(): string {
		return this.#accessKey;
	}

	/** Narrowing a live worker to a subset of its registered tools (never widens). */
	shrink(allowedTools: Iterable<string>, accessKey: string, strategy: string): void {
		const next = new Set(allowedTools);
		for (const name of next) {
			if (!this.#allowedTools.has(name)) {
				throw new Error(`Vibe worker policy cannot widen tool "${name}" in place.`);
			}
		}
		this.#allowedTools = next;
		this.#accessKey = accessKey;
		this.#strategy = strategy;
	}

	denyReason(toolName: string, args: unknown): string | undefined {
		if (!this.#allowedTools.has(toolName)) {
			return `Vibe worker policy (${this.#strategy}) denies tool "${toolName}".`;
		}
		for (const target of extractToolTargets(toolName, args)) {
			const denial = denyForTarget(toolName, target, this.selfId);
			if (denial) return denial;
		}
		return undefined;
	}
}

/** Wrap one registered tool with the worker guard; all other tool behavior passes through. */
export function wrapVibeWorkerTool<T extends Tool>(tool: T, guard: VibeWorkerToolGuard): T {
	const originalExecute = tool.execute.bind(tool);
	const boundMethods = new Map<PropertyKey, unknown>();
	return new Proxy(tool, {
		get(target, prop) {
			if (prop === "execute") {
				return (...args: unknown[]) => {
					const reason = guard.denyReason(target.name, args[1]);
					if (reason) return Promise.reject(new ToolError(reason));
					return (originalExecute as (...callArgs: unknown[]) => Promise<unknown>)(...args);
				};
			}
			const value = Reflect.get(target, prop, target);
			// Callable schemas and other non-method properties can be functions without a usable bind;
			// leave them raw (same contract as applyToolProxy) so wire-schema hashing stays intact.
			if (typeof value !== "function" || isArkSchema(value) || typeof value.bind !== "function") return value;
			let bound = boundMethods.get(prop);
			if (bound === undefined) {
				bound = value.bind(target);
				boundMethods.set(prop, bound);
			}
			return bound;
		},
	}) as T;
}
