/**
 * When an agent that keeps working is asked for a report, and when the tool it runs is cut because none came. Only the
 * times: each host keeps its own timers, sends its own messages and cuts in its own way. All values are milliseconds.
 */
export interface ReportRound {
	/** How long a round lasts: `maxBackgroundWait`. */
	capMs: number;
	/** When this round ends. */
	due: number;
}

const MINUTE = 60_000;
/** Caps under this are divided by halves and quarters: two minutes would be most or all of the round. */
const FULL_LEAD_CAP_MS = 3 * MINUTE;

export function firstReportRound(capMs: number, from: number): ReportRound {
	return { capMs, due: from + capMs };
}

/** The round after this one ends one cap later. When that has passed too, as after a long wait for a person, it lasts a whole cap from now. */
export function nextReportRound({ capMs, due }: ReportRound, now: number): ReportRound {
	return { capMs, due: due + capMs > now ? due + capMs : now + capMs };
}

/** When the agent is asked for its report: two minutes before the round ends, or half the cap when the cap is under three minutes. */
export function reportAskAt({ capMs, due }: ReportRound): number {
	return due - (capMs >= FULL_LEAD_CAP_MS ? 2 * MINUTE : capMs / 2);
}

/** How long after the question the agent's tool is cut when no report came: one minute, or a quarter of the cap when the cap is under three minutes. */
export function reportCutDelay(capMs: number): number {
	return capMs >= FULL_LEAD_CAP_MS ? MINUTE : capMs / 4;
}
