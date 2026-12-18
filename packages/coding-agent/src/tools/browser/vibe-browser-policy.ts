/** Host-side validation shared by the Vibe Explorer browser tool and the relay-only browser core. */
import { isRecord } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { TabCallStep } from "./tab-call";

const methodSet = (names: string): ReadonlySet<string> => new Set(names.trim().split(/\s+/));

const TAB_METHODS = methodSet(`
	url title goto back forward reload observe ariaSnapshot a11y extract form text html value attr count box styles
	isVisible isEnabled isChecked screenshot diffScreenshot pdf console errors requests request frames click dblclick
	hover focus check uncheck type fill press select scroll scrollIntoView highlight waitFor waitForSelector waitForText
	waitForUrl keyDown keyUp mouseMove mouseDown mouseUp clickAt wheel drag
`);
const ELEMENT_METHODS = methodSet(`
	click dblclick check uncheck highlight type fill press hover focus select scrollIntoView boundingBox isVisible
	isHidden text html value attr styles isEnabled isChecked
`);
const FRAME_METHODS = methodSet(`
	click fill type press text html value attr count isVisible ariaSnapshot waitFor waitForSelector screenshot
`);
const HANDLE_ROOTS = methodSet("id ref frame");
const BLOCKED_METHODS = methodSet(`
	run evaluate uploadFile waitForDownload downloads fetchFile allowDownloads cookies setCookies clearCookies storage
	setStorage clearStorage saveState loadState addInitScript removeInitScript initScripts route unroute routes emulate
	devices clipboardRead clipboardWrite clipboardCopy clipboardPaste webmcpList webmcpInvoke webmcpEvents traceStart
	traceStop profileStart profileStop recording recordStart recordStop recordRestart harStart harStop metrics
	dialog handleDialog setDialogs pageDialogs pushState
`);

const ALLOWED_TAB_METHODS = [...TAB_METHODS].join(", ");

/** Validate an http(s) URL; webpage navigation is limited to http and https. */
export function assertVibeBrowserHttpUrl(value: unknown, label: string, context?: Record<string, unknown>): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ToolError(`${label} must be a non-empty http(s) URL.`, context);
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new ToolError(`${label} must be a valid http(s) URL, got ${JSON.stringify(value)}.`, context);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new ToolError(`${label} must use http:// or https://, got ${JSON.stringify(value)}.`, context);
	}
	return value;
}

function assertPlainArgs(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) assertPlainArgs(item);
		return;
	}
	if (!isRecord(value)) return;
	if (Object.hasOwn(value, "__omp_fn") || Object.hasOwn(value, "__omp_re")) {
		throw new ToolError("vibe_browser arguments must be plain JSON data; function markers are not allowed.");
	}
	for (const item of Object.values(value)) assertPlainArgs(item);
}

function assertNoWorkspaceWriteOptions(method: string, args: readonly unknown[]): void {
	if (method !== "screenshot" && method !== "pdf" && method !== "diffScreenshot") return;
	for (const arg of args) {
		if (!isRecord(arg)) continue;
		if ((method === "screenshot" || method === "pdf") && Object.hasOwn(arg, "path")) {
			throw new ToolError(
				`vibe_browser does not allow ${method} \`path\` options: Explorer has no workspace write access. Omit \`path\` to use a temporary file.`,
			);
		}
		if (method === "diffScreenshot" && Object.hasOwn(arg, "output")) {
			throw new ToolError(
				"vibe_browser does not allow diffScreenshot `output`: Explorer has no workspace write access. Omit `output` to use a temporary file.",
			);
		}
	}
}

function blockedMethodMessage(method: string): string {
	if (BLOCKED_METHODS.has(method)) {
		return `vibe_browser does not allow tab method "${method}". It blocks run, evaluate, uploadFile, download helpers, cookies/storage/clipboard, init scripts, routing/emulation, recording/trace/profile, webmcp, HAR, and state helpers.`;
	}
	return `vibe_browser does not allow tab method "${method}". Allowed tab methods: ${ALLOWED_TAB_METHODS}; handles via id/ref/frame.`;
}

/** Validate a `vibe_browser` call chain before it reaches the browser core. */
export function validateVibeBrowserChain(chain: unknown): TabCallStep[] {
	if (!Array.isArray(chain) || chain.length === 0) {
		throw new ToolError("Action 'call' requires a non-empty 'chain'.");
	}
	if (chain.length > 2) {
		throw new ToolError("vibe_browser call chains support at most two steps (one handle hop).");
	}
	const steps: TabCallStep[] = [];
	for (const rawStep of chain) {
		if (!isRecord(rawStep)) {
			throw new ToolError("Each chain step must be an object with `method` and optional `args`.");
		}
		for (const key of Object.keys(rawStep)) {
			if (key !== "method" && key !== "args") {
				throw new ToolError(`Chain step has unsupported field ${JSON.stringify(key)}.`);
			}
		}
		const method = rawStep.method;
		if (typeof method !== "string" || method.trim().length === 0) {
			throw new ToolError("Each chain step requires a non-empty string `method`.");
		}
		const args = rawStep.args;
		if (args !== undefined && !Array.isArray(args)) {
			throw new ToolError(`Chain step "${method}" \`args\` must be an array.`);
		}
		const normalizedArgs = args ?? [];
		assertPlainArgs(normalizedArgs);
		steps.push({ method, args: normalizedArgs });
	}
	const root = steps[0]!;
	const second = steps[1];
	if (HANDLE_ROOTS.has(root.method)) {
		if (second === undefined) {
			throw new ToolError(
				`tab.${root.method}() returns a handle; call a supported method on it as the second chain step.`,
			);
		}
		const isFrame = root.method === "frame";
		const allowed = isFrame ? FRAME_METHODS : ELEMENT_METHODS;
		if (!allowed.has(second.method)) {
			throw new ToolError(
				`vibe_browser does not allow ${isFrame ? "frame" : "element"} method "${second.method}". Allowed: ${[...allowed].join(", ")}.`,
			);
		}
		assertPlainArgs(second.args);
		assertNoWorkspaceWriteOptions(second.method, second.args);
		return steps;
	}
	if (!TAB_METHODS.has(root.method)) {
		throw new ToolError(blockedMethodMessage(root.method));
	}
	if (second !== undefined) {
		throw new ToolError("Only tab.id(n), tab.ref(id), and tab.frame(selector) accept a chained second method.");
	}
	if (root.method === "goto") {
		assertVibeBrowserHttpUrl(root.args[0], "goto URL");
	}
	assertNoWorkspaceWriteOptions(root.method, root.args);
	return steps;
}
