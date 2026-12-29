import { describe, expect, it } from "vitest";
import { firstReportRound, nextReportRound, reportAskAt, reportCutDelay } from "../src/report-rounds";

const MINUTE = 60_000;

describe("report rounds", () => {
	it.each([
		{ cap: 30 * MINUTE, ask: 28 * MINUTE, cut: 29 * MINUTE },
		{ cap: 3 * MINUTE, ask: MINUTE, cut: 2 * MINUTE },
		{ cap: 2 * MINUTE, ask: MINUTE, cut: 1.5 * MINUTE },
		{ cap: 4_000, ask: 2_000, cut: 3_000 },
	])("asks and cuts before the end of a round of $cap ms", ({ cap, ask, cut }) => {
		const round = firstReportRound(cap, 1_000);
		expect(round).toEqual({ capMs: cap, due: 1_000 + cap });
		expect(reportAskAt(round)).toBe(1_000 + ask);
		expect(reportAskAt(round) + reportCutDelay(cap)).toBe(1_000 + cut);
	});

	it("ends the next round one cap later, however late the last one closed", () => {
		expect(nextReportRound({ capMs: 100, due: 1_000 }, 990)).toEqual({ capMs: 100, due: 1_100 });
		expect(nextReportRound({ capMs: 100, due: 1_000 }, 1_099)).toEqual({ capMs: 100, due: 1_100 });
	});

	it("starts a whole round from now when the next one has passed too", () => {
		expect(nextReportRound({ capMs: 100, due: 1_000 }, 1_100)).toEqual({ capMs: 100, due: 1_200 });
		expect(nextReportRound({ capMs: 100, due: 1_000 }, 5_000)).toEqual({ capMs: 100, due: 5_100 });
	});
});
