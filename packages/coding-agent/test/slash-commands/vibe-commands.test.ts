import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { tuiSlash } from "../helpers/codingagen-29";

function vibeHarness() {
	const handleVibeModeCommand = vi.fn(
		async (_prompt?: string, _input?: unknown, _strategy?: string, _plan?: boolean) => true,
	);
	return tuiSlash({ handleVibeModeCommand });
}

describe("vibe slash commands", () => {
	it("keeps /vibe inline prompt text intact", async () => {
		const h = vibeHarness();

		await h.run("/vibe keep  this text");
		expect(h.handleVibeModeCommand.mock.calls[0]?.[0]).toBe("keep  this text");
	});

	it.each([
		["/vibe-director fix this", "fix this", "director", false],
		["/vibe-swarm --plan fix this", "fix this", "swarm", true],
		["/vibe-flow --plan", undefined, "flow", true],
		["/vibe-director", undefined, "director", false],
		["/vibe-swarm --planning is not a flag", "--planning is not a flag", "swarm", false],
		["/vibe-flow fix --plan later", "fix --plan later", "flow", false],
		["/vibe-director --plan   space  kept", "space  kept", "director", true],
	] as const)("%s routes its strategy and leading --plan", async (input, prompt, strategy, plan) => {
		const h = vibeHarness();

		await h.run(input);
		const call = h.handleVibeModeCommand.mock.calls[0]!;
		expect(call[0]).toBe(prompt);
		expect(call[2]).toBe(strategy);
		expect(call[3]).toBe(plan);
	});

	it("strips leading --plan from rich text while preserving attachments", async () => {
		const h = vibeHarness();
		const images: ImageContent[] = [{ type: "image", data: "aW1n", mimeType: "image/png" }];
		const imageLinks = ["file:///bug.png"];

		await h.run("/vibe-swarm --plan inspect the bug", {
			input: { richText: ["/vibe-swarm --plan inspect the bug"], images, imageLinks },
		});
		const call = h.handleVibeModeCommand.mock.calls[0]!;
		expect(call[0]).toBe("inspect the bug");
		expect(call[1]).toMatchObject({ richText: ["inspect the bug"], images, imageLinks });
	});

	it.each([
		["/vibe-stats", "handleVibeStatsCommand"],
		["/vibe-status", "handleVibeStatusCommand"],
	] as const)("%s delegates to its command handler", async (input, handler) => {
		const h = tuiSlash({ [handler]: vi.fn(async () => {}) });

		expect(await h.run(input)).toBe(true);
		expect(h[handler]).toHaveBeenCalled();
	});

	it.each(["/vibe-board", "/vibe-tree", "/vibe-review", "/vibe-auto"])(
		"%s is no longer a Vibe command",
		async input => {
			const h = vibeHarness();

			expect(await h.run(`${input} --plan do work`)).toBe(false);
			expect(h.handleVibeModeCommand).not.toHaveBeenCalled();
		},
	);

	it("passes /vibe-compare arguments and prompt through raw", async () => {
		const h = tuiSlash({ handleVibeCompareCommand: vi.fn(async (_args: string) => {}) });
		const args = "director,swarm,flow --plan fix the memory leak";

		expect(await h.run(`/vibe-compare ${args}`)).toBe(true);
		expect(h.handleVibeCompareCommand.mock.calls[0]?.[0]).toBe(args);
	});
});
