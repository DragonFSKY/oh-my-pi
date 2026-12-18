/**
 * Bounded, per-scope archive of normal successful Vibe worker reports.
 *
 * Instances hold no global state and perform no I/O. Callers journal each
 * report and replay journal entries one at a time through {@link DirectorReports.restore};
 * verdicts are replayed separately through {@link DirectorReports.verdict}.
 */

import { isRecord } from "@oh-my-pi/pi-utils";

export type DirectorRole = "explorer" | "builder" | "reviewer";
export type DirectorVerdictDecision = "accept" | "reject";

/** Fixed English section headings recognized on their own line. */
export const DIRECTOR_REPORT_SECTIONS = [
	"SUMMARY",
	"FACTS",
	"EVIDENCE",
	"ASSUMPTIONS",
	"COUNTEREXAMPLES",
	"UNKNOWN",
	"DECISION",
] as const;
export type DirectorReportSection = (typeof DIRECTOR_REPORT_SECTIONS)[number];

export const DIRECTOR_REPORT_PREVIEW_MAX_CHARS = 800;
export const DIRECTOR_REPORT_MAX_COUNT = 64;
export const DIRECTOR_REPORT_MAX_OUTPUT_CHARS = 16_000;

const DIRECTOR_REPORT_MAX_ID_CHARS = 64;
const DIRECTOR_REPORT_MAX_WORKER_ID_CHARS = 128;
const DIRECTOR_REPORT_MAX_EVIDENCE_CHARS = 4_000;
const TRUNCATION_TAG = "[truncated: report exceeded ";
const RISK_SECTIONS: readonly DirectorReportSection[] = ["UNKNOWN", "COUNTEREXAMPLES", "ASSUMPTIONS"];
const PENDING_VERDICT_LINE = "Pending verdict: accept/reject with evidence.";
const TRUNCATED_LINE = "Truncated: stored prefix only; see worker transcript.";
const UNFORMATTED_LINE = "Unformatted: no standalone section headings; not treated as verified success.";
const PREVIEW_LIMITS = {
	worker: 16,
	summary: 90,
	risk: 44,
	evidence: 48,
	decision: 44,
	facts: 28,
	excerpt: 320,
} as const;

export interface DirectorVerdict {
	decision: DirectorVerdictDecision;
	evidence: string;
}

export interface DirectorReport {
	id: string;
	workerId: string;
	turn: number;
	role: DirectorRole;
	output: string;
	preview: string;
	formatted: boolean;
	truncated: boolean;
	verdict?: DirectorVerdict;
}

export interface DirectorReportStats {
	/** Current bounded archive size (all roles). */
	count: number;
	/** Stored original-text characters across the current archive. */
	outputChars: number;
	/** Preview characters across the current archive. */
	previewChars: number;
	/** Consecutive identical same-role submissions archived for the same worker. */
	duplicates: number;
	/** Builder reports explicitly accepted by a one-time verdict. */
	accepted: number;
	/** Builder reports explicitly rejected by a one-time verdict. */
	rejected: number;
	/** Builder reports still lacking a verdict (verdicts apply to builders only). */
	unaccepted: number;
}

export interface ParsedReport {
	sections: Map<DirectorReportSection, string>;
	preamble: string;
}

interface ReportIdentity {
	id: string;
	workerId: string;
	turn: number;
	role: DirectorRole;
}

const SECTION_SET: ReadonlySet<string> = new Set(DIRECTOR_REPORT_SECTIONS);

function isDirectorRole(value: unknown): value is DirectorRole {
	return value === "explorer" || value === "builder" || value === "reviewer";
}

function isDirectorSection(value: string): value is DirectorReportSection {
	return SECTION_SET.has(value);
}

function validateWorkerId(workerId: unknown): string {
	if (typeof workerId !== "string") {
		throw new TypeError("Director report workerId must be a string.");
	}
	const normalized = workerId.trim();
	if (normalized.length === 0) {
		throw new Error("Director report workerId must not be empty.");
	}
	if (workerId.length > DIRECTOR_REPORT_MAX_WORKER_ID_CHARS) {
		throw new Error(`Director report workerId must be at most ${DIRECTOR_REPORT_MAX_WORKER_ID_CHARS} characters.`);
	}
	return normalized;
}

function validateTurn(turn: unknown): asserts turn is number {
	if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 0) {
		throw new Error("Director report turn must be a non-negative integer.");
	}
}

function validateRole(role: unknown): DirectorRole {
	if (!isDirectorRole(role)) {
		throw new Error(`Invalid director role: ${String(role)}`);
	}
	return role;
}

function isValidReportId(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > DIRECTOR_REPORT_MAX_ID_CHARS) {
		return false;
	}
	if (value.trim() !== value) return false;
	return !/[\u0000-\u001f\u007f]/.test(value);
}

function normalizeComparable(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

function sliceSafe(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= 0) return "";
	let end = maxChars;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff && end < text.length) {
		const next = text.charCodeAt(end);
		if (next >= 0xdc00 && next <= 0xdfff) end -= 1;
	}
	return text.slice(0, end);
}

function clipOneLine(text: string, maxChars: number): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length <= maxChars) return compact;
	if (maxChars <= 0) return "";
	if (maxChars === 1) return "…";
	return `${sliceSafe(compact, maxChars - 1)}…`;
}

function parseSectionHeading(line: string): DirectorReportSection | undefined {
	let candidate = line.trim();
	if (!candidate) return undefined;
	candidate = candidate.replace(/^#{1,6}\s+/, "").trim();
	if (candidate.startsWith("**") && candidate.endsWith("**") && candidate.length >= 4) {
		candidate = candidate.slice(2, -2).trim();
	}
	if (candidate.endsWith(":")) {
		candidate = candidate.slice(0, -1).trim();
	}
	return isDirectorSection(candidate) ? candidate : undefined;
}

export function parseReportSections(text: string): ParsedReport {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	const bodies = new Map<DirectorReportSection, string[]>();
	const preambleLines: string[] = [];
	let current: DirectorReportSection | undefined;
	for (const line of lines) {
		const heading = parseSectionHeading(line);
		if (heading) {
			current = heading;
			if (!bodies.has(heading)) bodies.set(heading, []);
			continue;
		}
		if (current) {
			bodies.get(current)!.push(line);
		} else {
			preambleLines.push(line);
		}
	}
	const sections = new Map<DirectorReportSection, string>();
	for (const section of DIRECTOR_REPORT_SECTIONS) {
		const sectionLines = bodies.get(section);
		if (sectionLines) sections.set(section, sectionLines.join("\n").trim());
	}
	return { sections, preamble: preambleLines.join("\n").trim() };
}

function boundOutput(output: string, workerId: string): { output: string; truncated: boolean } {
	if (output.length <= DIRECTOR_REPORT_MAX_OUTPUT_CHARS) return { output, truncated: false };
	const note = `\n\n${TRUNCATION_TAG}${DIRECTOR_REPORT_MAX_OUTPUT_CHARS} characters; read the original worker transcript for ${clipOneLine(workerId, 48)}]`;
	const budget = Math.max(0, DIRECTOR_REPORT_MAX_OUTPUT_CHARS - note.length);
	return { output: `${sliceSafe(output, budget)}${note}`, truncated: true };
}

function boundEvidence(evidence: string): string {
	if (evidence.length <= DIRECTOR_REPORT_MAX_EVIDENCE_CHARS) return evidence;
	const suffix = "\n…[verdict evidence truncated]";
	return `${sliceSafe(evidence, DIRECTOR_REPORT_MAX_EVIDENCE_CHARS - suffix.length)}${suffix}`;
}

function previewHeader(input: ReportIdentity, formatted: boolean, truncated: boolean): string {
	const parts = [
		`Report ${input.id}`,
		input.role,
		`worker=${clipOneLine(input.workerId, PREVIEW_LIMITS.worker)}`,
		`turn=${input.turn}`,
	];
	if (truncated) parts.push("TRUNCATED");
	if (!formatted) parts.push("UNFORMATTED");
	return parts.join(" | ");
}

function sectionLine(label: string, body: string, maxChars: number): string {
	const clipped = clipOneLine(body, maxChars);
	return `${label}: ${clipped.length > 0 ? clipped : "(empty)"}`;
}

function finalizePreview(lines: readonly string[]): string {
	const text = lines.filter(line => line.length > 0).join("\n");
	if (text.length <= DIRECTOR_REPORT_PREVIEW_MAX_CHARS) return text;
	return `${sliceSafe(text, DIRECTOR_REPORT_PREVIEW_MAX_CHARS - 1)}…`;
}

function buildDuplicatePreview(input: ReportIdentity, truncated: boolean): string {
	const parts = [
		`Report ${input.id}`,
		input.role,
		`worker=${clipOneLine(input.workerId, PREVIEW_LIMITS.worker)}`,
		`turn=${input.turn}`,
		"duplicate: no change",
	];
	if (truncated) parts.push("TRUNCATED");
	if (input.role === "builder") parts.push("verdict pending");
	return finalizePreview([parts.join(" | ")]);
}

function sectionPreviewLimit(section: DirectorReportSection): number {
	switch (section) {
		case "SUMMARY":
			return PREVIEW_LIMITS.summary;
		case "FACTS":
			return PREVIEW_LIMITS.facts;
		case "EVIDENCE":
			return PREVIEW_LIMITS.evidence;
		case "DECISION":
			return PREVIEW_LIMITS.decision;
		default:
			return PREVIEW_LIMITS.risk;
	}
}

type SectionChangeKind = "changed" | "added" | "removed";

interface SectionChange {
	label: string;
	kind: SectionChangeKind;
	body: string;
	limit: number;
}

function compareReportSections(previous: ParsedReport, current: ParsedReport): SectionChange[] {
	const changes: SectionChange[] = [];
	const previousPreamble = normalizeComparable(previous.preamble);
	const currentPreamble = normalizeComparable(current.preamble);
	if (previousPreamble !== currentPreamble) {
		const kind: SectionChangeKind =
			previous.preamble.length === 0 ? "added" : current.preamble.length === 0 ? "removed" : "changed";
		changes.push({
			label: "Preamble",
			kind,
			body: current.preamble,
			limit: PREVIEW_LIMITS.summary,
		});
	}
	for (const section of DIRECTOR_REPORT_SECTIONS) {
		const before = previous.sections.get(section);
		const after = current.sections.get(section);
		if (before === undefined && after === undefined) continue;
		if (before === undefined) {
			changes.push({ label: section, kind: "added", body: after ?? "", limit: sectionPreviewLimit(section) });
		} else if (after === undefined) {
			changes.push({ label: section, kind: "removed", body: "", limit: sectionPreviewLimit(section) });
		} else if (normalizeComparable(before) !== normalizeComparable(after)) {
			changes.push({ label: section, kind: "changed", body: after, limit: sectionPreviewLimit(section) });
		}
	}
	return changes;
}

function buildChangedSectionLine(change: SectionChange): string {
	if (change.kind === "removed") return `${change.label} (changed: removed)`;
	const marker = change.kind === "added" ? "changed: added" : "changed";
	const body = clipOneLine(change.body, change.limit);
	return `${change.label} (${marker}): ${body.length > 0 ? body : "(empty)"}`;
}

function buildDeltaPreview(input: ReportIdentity, previous: ParsedReport, current: ParsedReport): string {
	const changes = compareReportSections(previous, current);
	const parts = [
		`Report ${input.id}`,
		input.role,
		`worker=${clipOneLine(input.workerId, PREVIEW_LIMITS.worker)}`,
		`turn=${input.turn}`,
		"changed sections",
	];
	const lines: string[] = [parts.join(" | "), `Read: vibe_report(action=read,id=${input.id})`];
	if (changes.length === 0) {
		lines.push("Report text changed outside section bodies.");
	} else {
		for (const change of changes) lines.push(buildChangedSectionLine(change));
	}
	if (input.role === "builder") lines.push(PENDING_VERDICT_LINE);
	return finalizePreview(lines);
}

function isDuplicateOutput(previous: DirectorReport, role: DirectorRole, output: string, truncated: boolean): boolean {
	if (previous.role !== role) return false;
	if (previous.truncated || truncated) return false;
	return normalizeComparable(previous.output) === normalizeComparable(output);
}

function buildPreview(input: ReportIdentity, rawOutput: string, parsed: ParsedReport, truncated: boolean): string {
	const formatted = parsed.sections.size > 0;
	const lines: string[] = [
		previewHeader(input, formatted, truncated),
		`Read: vibe_report(action=read,id=${input.id})`,
	];
	if (!formatted) {
		lines.push(UNFORMATTED_LINE, sectionLine("Excerpt", rawOutput, PREVIEW_LIMITS.excerpt));
		if (input.role === "builder") lines.push(PENDING_VERDICT_LINE);
		if (truncated) lines.push(TRUNCATED_LINE);
		return finalizePreview(lines);
	}

	const summary = parsed.sections.get("SUMMARY") ?? parsed.preamble;
	lines.push(summary ? sectionLine("Summary", summary, PREVIEW_LIMITS.summary) : "Summary: (no SUMMARY section)");

	const presentRisks = RISK_SECTIONS.filter(section => parsed.sections.has(section));
	if (presentRisks.length === 0) lines.push("Risk/Unknown: not reported (no UNKNOWN/COUNTEREXAMPLES).");
	for (const section of presentRisks) {
		lines.push(sectionLine(section, parsed.sections.get(section) ?? "", PREVIEW_LIMITS.risk));
	}

	const evidence = parsed.sections.get("EVIDENCE");
	if (evidence !== undefined) lines.push(sectionLine("EVIDENCE", evidence, PREVIEW_LIMITS.evidence));
	const decision = parsed.sections.get("DECISION");
	if (decision !== undefined) lines.push(sectionLine("DECISION", decision, PREVIEW_LIMITS.decision));
	if (input.role === "builder") lines.push(PENDING_VERDICT_LINE);
	if (truncated) lines.push(TRUNCATED_LINE);

	const facts = parsed.sections.get("FACTS");
	if (facts !== undefined) lines.push(sectionLine("FACTS", facts, PREVIEW_LIMITS.facts));
	const present = DIRECTOR_REPORT_SECTIONS.filter(section => parsed.sections.has(section));
	lines.push(`Sections: ${present.join(", ")}`);
	return finalizePreview(lines);
}

function parseRestoredReport(value: unknown): DirectorReport | undefined {
	if (!isRecord(value)) return undefined;
	const { id, workerId, turn, role, output, preview } = value;
	if (!isValidReportId(id)) return undefined;
	if (typeof workerId !== "string") return undefined;
	const normalizedWorkerId = workerId.trim();
	if (normalizedWorkerId.length === 0 || workerId.length > DIRECTOR_REPORT_MAX_WORKER_ID_CHARS) return undefined;
	if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 0) return undefined;
	if (!isDirectorRole(role)) return undefined;
	if (typeof output !== "string" || output.trim().length === 0 || output.length > DIRECTOR_REPORT_MAX_OUTPUT_CHARS) {
		return undefined;
	}
	if (
		typeof preview !== "string" ||
		preview.trim().length === 0 ||
		preview.length > DIRECTOR_REPORT_PREVIEW_MAX_CHARS
	) {
		return undefined;
	}
	const parsed = parseReportSections(output);
	return {
		id,
		workerId: normalizedWorkerId,
		turn,
		role,
		output,
		preview,
		formatted: parsed.sections.size > 0,
		truncated: output.includes(TRUNCATION_TAG) && output.includes("worker transcript"),
	};
}

/**
 * Per-scope bounded archive. Instances hold no global state and perform no I/O;
 * the caller journals each report and replays journal entries one at a time
 * through {@link restore}, then replays verdicts through {@link verdict}.
 */
export class DirectorReports {
	readonly #reports: DirectorReport[] = [];
	readonly #byId = new Map<string, DirectorReport>();
	#duplicates = 0;

	/** Record a normal successful worker turn under a fresh immutable id and turn. */
	record(workerId: string, turn: number, role: DirectorRole, output: string): DirectorReport {
		const normalizedWorkerId = validateWorkerId(workerId);
		validateTurn(turn);
		const validatedRole = validateRole(role);
		if (typeof output !== "string") {
			throw new TypeError("Director report output must be a string.");
		}
		if (output.trim().length === 0) {
			throw new Error("Director report output must not be empty.");
		}

		const existingTurn = this.#findByWorkerTurn(normalizedWorkerId, turn);
		if (existingTurn) return existingTurn;

		const bounded = boundOutput(output, normalizedWorkerId);
		const previous = this.latest(normalizedWorkerId);
		const duplicate =
			previous !== undefined && isDuplicateOutput(previous, validatedRole, bounded.output, bounded.truncated);

		const id = this.#createId();
		const identity: ReportIdentity = { id, workerId: normalizedWorkerId, turn, role: validatedRole };
		const parsed = parseReportSections(output);
		const previousParsed =
			previous !== undefined &&
			previous.role === validatedRole &&
			!previous.truncated &&
			!bounded.truncated &&
			parsed.sections.size > 0
				? parseReportSections(previous.output)
				: undefined;
		let preview: string;
		if (duplicate) {
			preview = buildDuplicatePreview(identity, bounded.truncated);
		} else if (previousParsed && previousParsed.sections.size > 0) {
			preview = buildDeltaPreview(identity, previousParsed, parsed);
		} else {
			preview = buildPreview(identity, output, parsed, bounded.truncated);
		}
		const report: DirectorReport = {
			id,
			workerId: normalizedWorkerId,
			turn,
			role: validatedRole,
			output: bounded.output,
			preview,
			formatted: parsed.sections.size > 0,
			truncated: bounded.truncated,
		};
		this.#append(report);
		if (duplicate) this.#duplicates += 1;
		return report;
	}

	/** Read fixed stored original text, or one recognized section body. */
	read(id: string, section?: string): string {
		if (typeof id !== "string" || id.trim().length === 0) {
			throw new Error("Invalid director report id.");
		}
		const report = this.#byId.get(id);
		if (!report) {
			throw new Error(`Unknown or expired director report id: ${id}`);
		}
		if (section === undefined) return report.output;
		if (typeof section !== "string") {
			throw new Error("Director report section must be a string.");
		}
		const normalizedSection = section.trim();
		if (!isDirectorSection(normalizedSection)) {
			throw new Error(`Unknown director report section: ${section}`);
		}
		const parsed = parseReportSections(report.output);
		if (!parsed.sections.has(normalizedSection)) {
			const truncationHint = report.truncated ? " (report output is truncated; check the worker transcript)" : "";
			throw new Error(`Section ${normalizedSection} is not present in director report ${id}${truncationHint}`);
		}
		return parsed.sections.get(normalizedSection) ?? "";
	}

	/** Latest archived snapshot for a worker, if any is still within the bounded store. */
	latest(workerId: string): DirectorReport | undefined {
		if (typeof workerId !== "string") return undefined;
		const normalized = workerId.trim();
		if (normalized.length === 0) return undefined;
		for (let index = this.#reports.length - 1; index >= 0; index--) {
			const report = this.#reports[index]!;
			if (report.workerId === normalized) return report;
		}
		return undefined;
	}

	/** One-time director adjudication for a builder report, backed by non-empty evidence. */
	verdict(id: string, decision: DirectorVerdictDecision, evidence: string): void {
		if (decision !== "accept" && decision !== "reject") {
			throw new Error(`Invalid director verdict decision: ${String(decision)}`);
		}
		if (typeof evidence !== "string" || evidence.trim().length === 0) {
			throw new Error("Director verdict requires non-empty evidence.");
		}
		if (typeof id !== "string" || id.trim().length === 0) {
			throw new Error("Invalid director report id.");
		}
		const report = this.#byId.get(id);
		if (!report) {
			throw new Error(`Unknown or expired director report id: ${id}`);
		}
		if (report.role !== "builder") {
			throw new Error(`Director verdicts apply only to builder reports; report ${id} has role ${report.role}.`);
		}
		if (report.verdict) {
			throw new Error(`Director report ${id} already has a one-time ${report.verdict.decision} verdict.`);
		}
		report.verdict = { decision, evidence: boundEvidence(evidence.trim()) };
	}

	/**
	 * Incrementally insert one valid journaled report, preserving existing entries
	 * and ids. Replays are idempotent per report id and per worker turn; invalid
	 * payloads and carried verdicts are never accepted.
	 */
	restore(value: unknown): void {
		const report = parseRestoredReport(value);
		if (!report) return;
		if (this.#byId.has(report.id)) return;
		if (this.#findByWorkerTurn(report.workerId, report.turn)) return;
		const previous = this.latest(report.workerId);
		const duplicate =
			previous !== undefined && isDuplicateOutput(previous, report.role, report.output, report.truncated);
		this.#append(report);
		if (duplicate) this.#duplicates += 1;
	}

	stats(): DirectorReportStats {
		let outputChars = 0;
		let previewChars = 0;
		let accepted = 0;
		let rejected = 0;
		let unaccepted = 0;
		for (const report of this.#reports) {
			outputChars += report.output.length;
			previewChars += report.preview.length;
			if (report.role !== "builder") continue;
			if (!report.verdict) unaccepted += 1;
			else if (report.verdict.decision === "accept") accepted += 1;
			else rejected += 1;
		}
		return {
			count: this.#reports.length,
			outputChars,
			previewChars,
			duplicates: this.#duplicates,
			accepted,
			rejected,
			unaccepted,
		};
	}

	#append(report: DirectorReport): void {
		this.#reports.push(report);
		this.#byId.set(report.id, report);
		while (this.#reports.length > DIRECTOR_REPORT_MAX_COUNT) {
			const evicted = this.#reports.shift();
			if (!evicted) break;
			this.#byId.delete(evicted.id);
		}
	}

	#findByWorkerTurn(workerId: string, turn: number): DirectorReport | undefined {
		for (let index = this.#reports.length - 1; index >= 0; index--) {
			const report = this.#reports[index]!;
			if (report.workerId === workerId && report.turn === turn) return report;
		}
		return undefined;
	}

	#createId(): string {
		for (;;) {
			const id = crypto.randomUUID();
			if (!this.#byId.has(id)) return id;
		}
	}
}
