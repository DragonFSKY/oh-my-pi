import { describe, expect, it } from "bun:test";
import { renderVibeStrategyInstructions } from "@oh-my-pi/pi-coding-agent/vibe/strategy-prompt";
import type { VibeStrategy, VibeStrategyState } from "@oh-my-pi/pi-coding-agent/vibe/strategy";

function state(requested: VibeStrategy, overrides: Partial<VibeStrategyState> = {}): VibeStrategyState {
	return {
		requested,
		effective: requested,
		source: "command",
		updatedAt: 0,
		readonly: false,
		...overrides,
	};
}

const guidance: ReadonlyArray<[VibeStrategy, string]> = [
	["director", "Baseline director:"],
	["swarm", "Swarm strategy:"],
	["flow", "Flow strategy:"],
];

describe("Vibe strategy prompt rendering", () => {
	for (const [requested, heading] of guidance) {
		it(`${requested} renders only its own guidance`, () => {
			const text = renderVibeStrategyInstructions(state(requested));
			expect(text).toContain(heading);
			for (const [, other] of guidance) {
				if (other !== heading) expect(text).not.toContain(other);
			}
		});
	}

	it("swarm targets named peers without broadcasts", () => {
		const text = renderVibeStrategyInstructions(state("swarm"));
		expect(text).toContain("named peers only");
		expect(text).toContain("no broadcasts");
	});

	it("readonly renders the read-only lock with flow guidance", () => {
		const text = renderVibeStrategyInstructions(state("flow", { readonly: true }));
		expect(text).toContain("read-only locked");
		expect(text).toContain("Flow strategy:");
	});

	it("advertises Explorer browser investigation while withholding it under read-only locks", () => {
		const director = renderVibeStrategyInstructions(state("director"));
		expect(director).toContain("vibe_browser");
		expect(director).toContain("ChromeRelay");
		expect(director).toContain("Reviewer is workspace read-only and has no browser tool");

		const locked = renderVibeStrategyInstructions(state("director", { readonly: true }));
		expect(locked).toContain("read-only locked");
		expect(locked).toContain("no `vibe_browser` or writes");
	});
});
