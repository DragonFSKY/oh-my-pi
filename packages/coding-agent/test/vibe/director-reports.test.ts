import { describe, expect, it } from "bun:test";
import {
	DIRECTOR_REPORT_MAX_COUNT,
	DIRECTOR_REPORT_MAX_OUTPUT_CHARS,
	DIRECTOR_REPORT_PREVIEW_MAX_CHARS,
	DirectorReports,
} from "../../src/vibe/director-reports";

function structuredOutput(overrides: Partial<Record<string, string>> = {}): string {
	const sections: Array<[string, string]> = [
		["SUMMARY", overrides.SUMMARY ?? "Fix the parser bug."],
		["FACTS", overrides.FACTS ?? "Parser drops trailing fields."],
		["EVIDENCE", overrides.EVIDENCE ?? "src/parser.ts:42 shows the drop."],
		["ASSUMPTIONS", overrides.ASSUMPTIONS ?? "Existing tests cover the happy path."],
		["COUNTEREXAMPLES", overrides.COUNTEREXAMPLES ?? "An empty input still fails."],
		["UNKNOWN", overrides.UNKNOWN ?? "Performance impact is unmeasured."],
		["DECISION", overrides.DECISION ?? "Approve the fix or request benchmarks."],
	];
	return sections.map(([label, body]) => `${label}\n${body}`).join("\n\n");
}

describe("DirectorReports archive", () => {
	it("records structured reports with readable sections, latest tracking, and an actionable preview", () => {
		const reports = new DirectorReports();
		const output = structuredOutput();
		const report = reports.record("worker-a", 2, "builder", output);
		expect(report).toMatchObject({
			workerId: "worker-a",
			turn: 2,
			role: "builder",
			output,
			formatted: true,
			truncated: false,
		});
		expect(reports.read(report.id)).toBe(output);
		expect(reports.read(report.id, "SUMMARY")).toBe("Fix the parser bug.");
		expect(reports.read(report.id, "UNKNOWN")).toBe("Performance impact is unmeasured.");
		expect(reports.read(report.id, "DECISION")).toBe("Approve the fix or request benchmarks.");
		expect(reports.latest("worker-a")?.id).toBe(report.id);
		expect(reports.latest("unknown-worker")).toBeUndefined();
		expect(report.preview.length).toBeLessThanOrEqual(DIRECTOR_REPORT_PREVIEW_MAX_CHARS);
		expect(report.preview).toContain("Fix the parser bug.");
		expect(report.preview).toContain("An empty input still fails.");
		expect(report.preview).toContain("Performance impact is unmeasured.");
		expect(report.preview).toContain("Approve the fix or request benchmarks.");
		expect(report.preview).toContain(`vibe_report(action=read,id=${report.id})`);
		expect(report.preview).not.toContain(`read("${report.id}")`);
		expect(report.verdict).toBeUndefined();
		expect(reports.stats().unaccepted).toBe(1);
	});

	it("keeps unformatted output explicit and bounded", () => {
		const reports = new DirectorReports();
		const raw = "SUMMARY: inline text is not a standalone heading\nsummary lowercase\nUNKNOWN details on same line";
		const report = reports.record("worker-raw", 1, "explorer", raw);
		expect(report.formatted).toBe(false);
		expect(reports.read(report.id)).toBe(raw);
		expect(report.preview.toLowerCase()).toContain("unformatted");
		expect(report.preview).toContain("UNKNOWN details on same line");
		expect(() => reports.read(report.id, "SUMMARY")).toThrow(/not present/);

		const longRaw = "unstructured worker prose ".repeat(400);
		const longReport = reports.record("worker-raw-2", 1, "reviewer", longRaw);
		expect(reports.read(longReport.id)).toBe(longRaw);
		expect(longReport.preview.length).toBeLessThanOrEqual(DIRECTOR_REPORT_PREVIEW_MAX_CHARS);
		expect(longReport.preview.toLowerCase()).toContain("unformatted");
		expect(longReport.preview).toContain(`vibe_report(action=read,id=${longReport.id})`);
	});

	it("caps previews at 800 characters without dropping risk, evidence, or decision content", () => {
		const reports = new DirectorReports();
		const output = [
			"SUMMARY",
			`SUMMARY-KEY ${"summary detail ".repeat(60)}`,
			"FACTS",
			`FACTS-DETAIL ${"fact detail ".repeat(60)}`,
			"EVIDENCE",
			`NEW-EVIDENCE ${"evidence detail ".repeat(60)}`,
			"ASSUMPTIONS",
			`ASSUMPTION-DETAIL ${"assumption detail ".repeat(60)}`,
			"COUNTEREXAMPLES",
			`RISK-COUNTER ${"counterexample detail ".repeat(60)}`,
			"UNKNOWN",
			`RISK-UNKNOWN ${"unknown detail ".repeat(60)}`,
			"DECISION",
			`DECISION-DETAIL ${"decision detail ".repeat(60)}`,
		].join("\n");
		const report = reports.record("worker-long", 3, "builder", output);
		expect(report.output).toBe(output);
		expect(report.preview.length).toBeLessThanOrEqual(DIRECTOR_REPORT_PREVIEW_MAX_CHARS);
		for (const marker of ["SUMMARY-KEY", "RISK-UNKNOWN", "RISK-COUNTER", "NEW-EVIDENCE", "DECISION-DETAIL"]) {
			expect(report.preview).toContain(marker);
		}
		expect(report.preview).toContain(`vibe_report(action=read,id=${report.id})`);
	});

	it("records consecutive identical same-role output under a new id with a short duplicate preview and no inherited verdict", () => {
		const reports = new DirectorReports();
		const output = "SUMMARY\nFix parser.\nEVIDENCE\nsrc/parser.ts:42.\nUNKNOWN\nUnmeasured perf.";
		const first = reports.record("worker-b", 1, "builder", output);
		reports.verdict(first.id, "reject", "focused test still fails");
		const duplicate = reports.record("worker-b", 2, "builder", output.replace(/\n/g, "\r\n"));
		expect(duplicate.id).not.toBe(first.id);
		expect(duplicate.turn).toBe(2);
		expect(duplicate.verdict).toBeUndefined();
		expect(reports.read(duplicate.id)).toBe(duplicate.output);
		expect(duplicate.preview.toLowerCase()).toMatch(/duplicate|no change/);
		expect(duplicate.preview.length).toBeLessThan(first.preview.length);
		expect(duplicate.preview).not.toContain("Fix parser.");
		expect(reports.latest("worker-b")?.id).toBe(duplicate.id);
		expect(reports.stats()).toMatchObject({ count: 2, duplicates: 1, rejected: 1, unaccepted: 1 });
	});

	it("only previews changed sections for consecutive structured reports while keeping full sections readable", () => {
		const reports = new DirectorReports();
		reports.record("worker-delta", 1, "builder", structuredOutput());
		const changed = reports.record(
			"worker-delta",
			2,
			"builder",
			structuredOutput({
				SUMMARY: "Fix the parser bug with a stricter guard.",
				EVIDENCE: "src/parser.ts:84 proves the guard.",
				UNKNOWN: "Large inputs may slow down.",
			}),
		);
		expect(changed.preview).not.toMatch(/duplicate|no change/i);
		expect(changed.preview).toContain("SUMMARY (changed): Fix the parser bug with a stricter guard.");
		expect(changed.preview).toContain("EVIDENCE (changed): src/parser.ts:84 proves the guard.");
		expect(changed.preview).toContain("UNKNOWN (changed): Large inputs may slow down.");
		expect(changed.preview).not.toContain("Parser drops trailing fields.");
		expect(changed.preview).not.toContain("Existing tests cover the happy path.");
		expect(changed.preview).not.toContain("An empty input still fails.");
		expect(changed.preview).not.toContain("Fix the parser bug.");
		expect(changed.preview).not.toContain("Approve the fix or request benchmarks.");
		expect(changed.preview).toContain(`vibe_report(action=read,id=${changed.id})`);
		expect(reports.read(changed.id, "FACTS")).toBe("Parser drops trailing fields.");
		expect(reports.read(changed.id, "ASSUMPTIONS")).toBe("Existing tests cover the happy path.");
		expect(reports.read(changed.id, "COUNTEREXAMPLES")).toBe("An empty input still fails.");
		expect(reports.read(changed.id, "DECISION")).toBe("Approve the fix or request benchmarks.");
		expect(reports.stats().duplicates).toBe(0);
	});

	it("reports risk section additions, removals, and changes beyond the clipped section preview", () => {
		const reports = new DirectorReports();
		const base = ["SUMMARY", "Stable summary.", "FACTS", `FACTS-PREFIX ${"f".repeat(80)}`].join("\n");
		reports.record("worker-risk", 1, "reviewer", base);
		const longRiskPrefix = `Shared risk prefix ${"x".repeat(50)}`;

		const addedBody = `${longRiskPrefix} ADDED-HIDDEN-MARKER`;
		const added = reports.record("worker-risk", 2, "reviewer", `${base}\nUNKNOWN\n${addedBody}`);
		expect(added.preview).toContain("UNKNOWN (changed: added): Shared risk prefix");
		expect(added.preview).not.toContain("ADDED-HIDDEN-MARKER");
		expect(added.preview).not.toContain("Stable summary.");
		expect(reports.read(added.id, "SUMMARY")).toBe("Stable summary.");
		expect(reports.read(added.id, "UNKNOWN")).toBe(addedBody);

		const changedBody = `${longRiskPrefix} CHANGED-HIDDEN-MARKER`;
		const changed = reports.record("worker-risk", 3, "reviewer", `${base}\nUNKNOWN\n${changedBody}`);
		expect(changed.preview).toContain("UNKNOWN (changed): Shared risk prefix");
		expect(changed.preview).not.toContain("CHANGED-HIDDEN-MARKER");
		expect(changed.preview).not.toMatch(/duplicate|no change/i);
		expect(reports.read(changed.id, "UNKNOWN")).toBe(changedBody);

		const removed = reports.record("worker-risk", 4, "reviewer", base);
		expect(removed.preview).toContain("UNKNOWN (changed: removed)");
		expect(removed.preview).not.toMatch(/duplicate|no change/i);
		expect(() => reports.read(removed.id, "UNKNOWN")).toThrow(/not present/);
		expect(reports.stats().duplicates).toBe(0);
	});

	it("keeps normal previews for consecutive unformatted reports instead of section deltas", () => {
		const reports = new DirectorReports();
		const first = reports.record("worker-unformatted", 1, "explorer", "plain first report");
		const second = reports.record("worker-unformatted", 2, "explorer", "plain second report");
		expect(first.formatted).toBe(false);
		expect(second.formatted).toBe(false);
		expect(second.preview).toContain("UNFORMATTED");
		expect(second.preview).toContain("Excerpt: plain second report");
		expect(second.preview).not.toContain("changed sections");
		expect(reports.stats().duplicates).toBe(0);
	});

	it("only treats output identical to the immediately preceding same-role report as duplicate", () => {
		const reports = new DirectorReports();
		const first = reports.record("worker-a", 1, "builder", "SUMMARY\nAlpha.");
		const middle = reports.record("worker-a", 2, "builder", "SUMMARY\nBeta.");
		const again = reports.record("worker-a", 3, "builder", "SUMMARY\nAlpha.");
		expect(again.id).not.toBe(first.id);
		expect(again.preview).toContain("Alpha.");
		expect(middle.preview).toContain("Beta.");
		expect(reports.stats().duplicates).toBe(0);

		const explorer = reports.record("worker-a", 4, "explorer", "SUMMARY\nAlpha.");
		expect(explorer.preview).toContain("Alpha.");
		expect(reports.stats().duplicates).toBe(0);

		const consecutive = reports.record("worker-a", 5, "explorer", "SUMMARY\nAlpha.");
		expect(consecutive.id).not.toBe(explorer.id);
		expect(consecutive.preview.toLowerCase()).toMatch(/duplicate|no change/);
		expect(reports.stats().duplicates).toBe(1);
	});

	it("bounds output, previews late risks after truncation, and evicts the oldest report", () => {
		const reports = new DirectorReports();
		const raw = `SUMMARY\n${"s".repeat(DIRECTOR_REPORT_MAX_OUTPUT_CHARS)}\nUNKNOWN\nLATE-RISK-VISIBLE`;
		const report = reports.record("worker-long", 4, "builder", raw);
		expect(report.truncated).toBe(true);
		expect(report.output.length).toBeLessThanOrEqual(DIRECTOR_REPORT_MAX_OUTPUT_CHARS);
		expect(report.output).toContain("[truncated: report exceeded");
		expect(report.output).toContain("worker transcript");
		expect(reports.read(report.id)).toBe(report.output);
		expect(report.preview.length).toBeLessThanOrEqual(DIRECTOR_REPORT_PREVIEW_MAX_CHARS);
		expect(report.preview).toContain("LATE-RISK-VISIBLE");
		expect(report.preview).toContain("TRUNCATED");
		expect(() => reports.read(report.id, "UNKNOWN")).toThrow(/truncated/i);

		const repeated = reports.record("worker-long", 5, "builder", raw);
		expect(repeated.id).not.toBe(report.id);
		expect(repeated.truncated).toBe(true);
		expect(repeated.preview).not.toMatch(/duplicate: no change/);
		expect(repeated.preview).toContain("LATE-RISK-VISIBLE");
		expect(repeated.preview).toContain("TRUNCATED");
		expect(reports.stats()).toMatchObject({ count: 2, duplicates: 0 });

		const tailReports = new DirectorReports();
		const padding = `SUMMARY\n${"common summary detail ".repeat(900)}`;
		const firstRaw = `${padding}\nUNKNOWN\nOLD-RISK-MARKER\nDECISION\nOLD-DECISION-MARKER`;
		const secondRaw = `${padding}\nUNKNOWN\nNEW-RISK-MARKER\nDECISION\nNEW-DECISION-MARKER`;
		expect(firstRaw.length).toBeGreaterThan(DIRECTOR_REPORT_MAX_OUTPUT_CHARS);
		const firstTail = tailReports.record("worker-tail", 1, "builder", firstRaw);
		const secondTail = tailReports.record("worker-tail", 2, "builder", secondRaw);
		expect(firstTail.truncated).toBe(true);
		expect(secondTail.truncated).toBe(true);
		expect(secondTail.output).toBe(firstTail.output);
		expect(secondTail.preview).not.toMatch(/duplicate|no change/i);
		expect(secondTail.preview).toContain("NEW-RISK-MARKER");
		expect(secondTail.preview).toContain("NEW-DECISION-MARKER");
		expect(tailReports.stats()).toMatchObject({ count: 2, duplicates: 0 });

		const restoredTails = new DirectorReports();
		restoredTails.restore({ ...firstTail, id: "long-1", turn: 1 });
		restoredTails.restore({
			id: "long-2",
			workerId: "worker-tail",
			turn: 2,
			role: "builder",
			output: secondTail.output,
			preview: secondTail.preview,
		});
		expect(restoredTails.stats()).toMatchObject({ count: 2, duplicates: 0 });

		const ring = new DirectorReports();
		const ids: string[] = [];
		for (let index = 0; index <= DIRECTOR_REPORT_MAX_COUNT; index++) {
			const entry = ring.record("worker-ring", index, "explorer", `SUMMARY\nreport ${index}`);
			ids.push(entry.id);
		}
		expect(ring.stats().count).toBe(DIRECTOR_REPORT_MAX_COUNT);
		expect(() => ring.read(ids[0]!)).toThrow(/Unknown or expired/);
		expect(ring.read(ids[1]!)).toContain("report 1");
		expect(ring.latest("worker-ring")?.id).toBe(ids[ids.length - 1]);
	});

	it("rejects malformed record inputs and unknown, expired, or absent section reads", () => {
		const reports = new DirectorReports();
		const output = "SUMMARY\nOnly summary.\nUNKNOWN\nRisk.";
		const report = reports.record("worker-read", 1, "explorer", output);
		expect(() => reports.read("missing-id")).toThrow(/Unknown or expired/);
		expect(() => reports.read("   ")).toThrow(/Invalid/);
		expect(() => reports.read(report.id, "FOO")).toThrow(/Unknown director report section/);
		expect(() => reports.read(report.id, "summary")).toThrow(/Unknown director report section/);
		expect(() => reports.read(report.id, "FACTS")).toThrow(/not present/);
		expect(reports.read(report.id, "UNKNOWN")).toBe("Risk.");
		expect(() => reports.record("", 1, "builder", "SUMMARY\nx")).toThrow(/workerId/);
		expect(() => reports.record("worker-read", -1, "builder", "SUMMARY\nx")).toThrow(/turn/);
		expect(() => reports.record("worker-read", 1.5, "builder", "SUMMARY\nx")).toThrow(/turn/);
		expect(() => reports.record("worker-read", 2, "builder", "   ")).toThrow(/must not be empty/);
		expect(() => reports.record("worker-read", 3, "admin" as never, "SUMMARY\nx")).toThrow(/role/i);

		const replay = reports.record("worker-read", 1, "explorer", output);
		expect(replay.id).toBe(report.id);
		expect(reports.stats().count).toBe(1);
	});

	it("allows one-time evidence-backed verdicts only for builder reports", () => {
		const reports = new DirectorReports();
		const explorer = reports.record("w-explorer", 1, "explorer", "SUMMARY\nExplored.");
		const reviewer = reports.record("w-reviewer", 1, "reviewer", "SUMMARY\nReviewed.");
		const builderOne = reports.record("w-builder-1", 1, "builder", "SUMMARY\nOne.\nDECISION\naccept");
		const builderTwo = reports.record("w-builder-2", 1, "builder", "SUMMARY\nTwo.");
		expect(() => reports.verdict(explorer.id, "accept", "read the file")).toThrow(/builder/i);
		expect(() => reports.verdict(reviewer.id, "accept", "read the file")).toThrow(/builder/i);
		expect(() => reports.verdict(builderOne.id, "accept", "   ")).toThrow(/evidence/i);
		expect(() => reports.verdict("missing-id", "accept", "evidence")).toThrow(/Unknown or expired/);
		expect(reports.stats()).toMatchObject({ count: 4, accepted: 0, rejected: 0, unaccepted: 2 });

		reports.verdict(builderOne.id, "accept", "read src/parser.ts and reran focused test");
		reports.verdict(builderTwo.id, "reject", "parser test still fails");
		expect(builderOne.verdict).toEqual({
			decision: "accept",
			evidence: "read src/parser.ts and reran focused test",
		});
		expect(() => reports.verdict(builderOne.id, "reject", "second verdict")).toThrow(/one-time/);
		expect(reports.stats()).toMatchObject({ accepted: 1, rejected: 1, unaccepted: 0 });
	});

	it("restores single reports incrementally, preserves existing entries and ids, and ignores carried verdicts", () => {
		const reports = new DirectorReports();
		const first = reports.record("w-a", 1, "builder", "SUMMARY\nFirst.\nUNKNOWN\nRisk one.");
		const second = reports.record("w-a", 2, "builder", "SUMMARY\nSecond.\nUNKNOWN\nRisk two.");

		const restored = new DirectorReports();
		restored.restore(first);
		restored.restore(second);
		expect(restored.stats()).toMatchObject({ count: 2, accepted: 0, rejected: 0, unaccepted: 2 });
		expect(restored.read(first.id)).toBe(first.output);
		expect(restored.read(second.id, "UNKNOWN")).toBe("Risk two.");
		expect(restored.latest("w-a")?.id).toBe(second.id);

		restored.verdict(first.id, "reject", "outer replay evidence");
		restored.restore({ ...first, output: "SUMMARY\nTampered.", preview: "Tampered preview." });
		expect(restored.stats()).toMatchObject({ count: 2, rejected: 1, unaccepted: 1 });
		expect(restored.read(first.id)).toBe(first.output);

		restored.restore({ ...second, id: "another-id" });
		expect(restored.stats().count).toBe(2);
		expect(restored.read(second.id)).toBe(second.output);

		restored.restore({
			id: "forged-builder",
			workerId: "w-forged",
			turn: 1,
			role: "builder",
			output: "SUMMARY\nForged.",
			preview: "Report forged-builder | Summary: Forged.",
			verdict: { decision: "accept", evidence: "self certified" },
		});
		expect(restored.latest("w-forged")?.verdict).toBeUndefined();
		expect(restored.stats()).toMatchObject({ accepted: 0, rejected: 1, unaccepted: 2 });

		const beforeInvalid = restored.stats();
		restored.restore("not-a-report");
		restored.restore({ version: 1, reports: [first] });
		restored.restore([first, second]);
		expect(restored.stats()).toEqual(beforeInvalid);
		expect(restored.read(first.id)).toBe(first.output);
	});

	it("restores distinct reports with identical content and derives flags from stored output", () => {
		const reports = new DirectorReports();
		const output = "SUMMARY\nRepeated text.\nUNKNOWN\nSame risk.";
		reports.restore({
			id: "id-1",
			workerId: "w1",
			turn: 1,
			role: "builder",
			output,
			preview: "Report id-1 | Summary: Repeated text.",
		});
		reports.restore({
			id: "id-2",
			workerId: "w1",
			turn: 2,
			role: "builder",
			output,
			preview: "Report id-2 | duplicate: no change",
		});
		expect(reports.stats()).toMatchObject({ count: 2, duplicates: 1, unaccepted: 2 });
		expect(reports.read("id-1")).toBe(output);
		expect(reports.read("id-2")).toBe(output);
		expect(reports.latest("w1")).toMatchObject({ id: "id-2", formatted: true, truncated: false });

		const truncatedOutput = `SUMMARY\n${"x".repeat(DIRECTOR_REPORT_MAX_OUTPUT_CHARS - 130)}\n[truncated: report exceeded ${DIRECTOR_REPORT_MAX_OUTPUT_CHARS} characters; read the original worker transcript for w2]`;
		reports.restore({
			id: "id-trunc",
			workerId: "w2",
			turn: 1,
			role: "explorer",
			output: truncatedOutput,
			preview: "Report id-trunc | TRUNCATED",
		});
		expect(reports.latest("w2")).toMatchObject({ truncated: true });
	});

	it("ignores invalid restored reports and keeps the archive bounded", () => {
		const reports = new DirectorReports();
		const valid = {
			id: "valid-id",
			workerId: "w1",
			turn: 0,
			role: "reviewer",
			output: "SUMMARY\nOK.",
			preview: "Report valid-id | Summary: OK.",
		};
		const invalidPayloads: unknown[] = [
			{ ...valid, id: "" },
			{ ...valid, id: "bad\nid" },
			{ ...valid, id: "x".repeat(65) },
			{ ...valid, workerId: "   " },
			{ ...valid, role: "admin" },
			{ ...valid, turn: -1 },
			{ ...valid, turn: 1.5 },
			{ ...valid, output: "   " },
			{ ...valid, output: "x".repeat(DIRECTOR_REPORT_MAX_OUTPUT_CHARS + 1) },
			{ ...valid, preview: "   " },
			{ ...valid, preview: "p".repeat(DIRECTOR_REPORT_PREVIEW_MAX_CHARS + 1) },
		];
		for (const payload of invalidPayloads) reports.restore(payload);
		expect(reports.stats().count).toBe(0);
		expect(() => reports.read("valid-id")).toThrow(/Unknown or expired/);

		for (let turn = 0; turn <= DIRECTOR_REPORT_MAX_COUNT; turn++) {
			reports.restore({
				id: `r-${turn}`,
				workerId: "ring-w",
				turn,
				role: "explorer",
				output: `SUMMARY\nrestored ${turn}`,
				preview: `Report r-${turn}`,
			});
		}
		expect(reports.stats().count).toBe(DIRECTOR_REPORT_MAX_COUNT);
		expect(() => reports.read("r-0")).toThrow(/Unknown or expired/);
		expect(reports.read("r-1")).toBe("SUMMARY\nrestored 1");
		expect(reports.latest("ring-w")?.id).toBe(`r-${DIRECTOR_REPORT_MAX_COUNT}`);
	});

	it("reports archive totals, duplicates, and builder-only verdict counts", () => {
		const reports = new DirectorReports();
		expect(reports.stats()).toEqual({
			count: 0,
			outputChars: 0,
			previewChars: 0,
			duplicates: 0,
			accepted: 0,
			rejected: 0,
			unaccepted: 0,
		});
		const explorer = reports.record("w-e", 1, "explorer", "SUMMARY\nExplore.");
		const builder = reports.record("w-b", 1, "builder", "SUMMARY\nBuild.\nDECISION\nReady?");
		const review = reports.record("w-r", 1, "reviewer", "SUMMARY\nReview.");
		const duplicate = reports.record("w-b", 2, "builder", "SUMMARY\nBuild.\nDECISION\nReady?");
		expect(duplicate.id).not.toBe(builder.id);
		expect(reports.stats()).toMatchObject({
			count: 4,
			outputChars: explorer.output.length + builder.output.length + review.output.length + duplicate.output.length,
			previewChars:
				explorer.preview.length + builder.preview.length + review.preview.length + duplicate.preview.length,
			duplicates: 1,
			accepted: 0,
			rejected: 0,
			unaccepted: 2,
		});
		reports.verdict(builder.id, "reject", "touched file verification failed");
		expect(reports.stats()).toMatchObject({ count: 4, duplicates: 1, accepted: 0, rejected: 1, unaccepted: 1 });
	});
});
