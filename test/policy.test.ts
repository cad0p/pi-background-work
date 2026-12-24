import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crashRecoveryDecision, readBackgroundWorkPolicy } from "../src/policy";

let root: string;
let cwd: string;
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-bgwork-policy-"));
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

function writeUser(content: string): void {
	writeFileSync(join(agentDir, "background-work.json"), content);
}

function writeProject(content: string): void {
	writeFileSync(join(cwd, ".pi", "background-work.json"), content);
}

describe("readBackgroundWorkPolicy", () => {
	it("returns the defaults (30 minutes, 1 crash recovery) when no file exists", () => {
		expect(readBackgroundWorkPolicy({ cwd, agentDir })).toEqual({
			policy: { maxBackgroundWait: 30, maxCrashRecoveries: 1 },
			warnings: [],
		});
	});

	it("reads the user file", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 5, maxCrashRecoveries: 3 }));
		expect(readBackgroundWorkPolicy({ cwd, agentDir }).policy).toEqual({ maxBackgroundWait: 5, maxCrashRecoveries: 3 });
	});

	it("lets the project file override the user file per key", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 5, maxCrashRecoveries: 3 }));
		writeProject(JSON.stringify({ maxBackgroundWait: 10 }));
		expect(readBackgroundWorkPolicy({ cwd, agentDir }).policy).toEqual({ maxBackgroundWait: 10, maxCrashRecoveries: 3 });
	});

	it("falls back to the valid user value when the project value is invalid", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 7 }));
		writeProject(JSON.stringify({ maxBackgroundWait: "soon" }));
		const result = readBackgroundWorkPolicy({ cwd, agentDir });
		expect(result.policy.maxBackgroundWait).toBe(7);
		expect(result.warnings).toEqual([expect.stringMatching(/^Ignoring maxBackgroundWait in .*: must be a finite number greater than 0\.$/)]);
	});

	it("ignores invalid JSON with one warning and keeps the defaults", () => {
		writeUser("{not json");
		const result = readBackgroundWorkPolicy({ cwd, agentDir });
		expect(result.policy).toEqual({ maxBackgroundWait: 30, maxCrashRecoveries: 1 });
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toMatch(/^Ignoring .*background-work\.json: /);
	});

	it("ignores a file whose root is not an object", () => {
		writeUser("[1, 2]");
		const result = readBackgroundWorkPolicy({ cwd, agentDir });
		expect(result.policy.maxCrashRecoveries).toBe(1);
		expect(result.warnings).toEqual([expect.stringMatching(/expected a JSON object/)]);
	});

	it("rejects wrong types and out-of-range values per key, with one warning each", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 0, maxCrashRecoveries: 1.5 }));
		const result = readBackgroundWorkPolicy({ cwd, agentDir });
		expect(result.policy).toEqual({ maxBackgroundWait: 30, maxCrashRecoveries: 1 });
		expect(result.warnings).toEqual([
			expect.stringMatching(/maxBackgroundWait .*finite number greater than 0/),
			expect.stringMatching(/maxCrashRecoveries .*integer 0 or greater/),
		]);
	});

	it("accepts zero crash recoveries", () => {
		writeUser(JSON.stringify({ maxCrashRecoveries: 0 }));
		expect(readBackgroundWorkPolicy({ cwd, agentDir }).policy.maxCrashRecoveries).toBe(0);
	});

	it("honours PI_CODING_AGENT_DIR when no agentDir is passed", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 2 }));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		expect(readBackgroundWorkPolicy({ cwd }).policy.maxBackgroundWait).toBe(2);
	});

	it("expands a leading ~ in PI_CODING_AGENT_DIR", () => {
		const home = join(root, "home");
		mkdirSync(join(home, "agent"), { recursive: true });
		writeFileSync(join(home, "agent", "background-work.json"), JSON.stringify({ maxCrashRecoveries: 4 }));
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("PI_CODING_AGENT_DIR", "~/agent");
		expect(readBackgroundWorkPolicy({ cwd }).policy.maxCrashRecoveries).toBe(4);
	});

	it("reads the files on every call so edits apply without a restart", () => {
		expect(readBackgroundWorkPolicy({ cwd, agentDir }).policy.maxBackgroundWait).toBe(30);
		writeUser(JSON.stringify({ maxBackgroundWait: 12 }));
		expect(readBackgroundWorkPolicy({ cwd, agentDir }).policy.maxBackgroundWait).toBe(12);
	});

	it("lets a model's entry beat the base value, and leaves other models and calls without a model alone", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 20, modelOverrides: { "openai/gpt-6-luna": { maxBackgroundWait: 28 } } }));
		const wait = (model?: string) => readBackgroundWorkPolicy({ cwd, agentDir, model }).policy.maxBackgroundWait;
		expect(wait("openai/gpt-6-luna")).toBe(28);
		expect(wait("openai/other")).toBe(20);
		expect(wait()).toBe(20);
	});

	it("merges model entries per model, project over user, and a user entry beats the project's base", () => {
		writeUser(JSON.stringify({ modelOverrides: { "a/x": { maxBackgroundWait: 3 }, "a/y": { maxBackgroundWait: 4 } } }));
		writeProject(JSON.stringify({ maxBackgroundWait: 50, modelOverrides: { "a/x": { maxBackgroundWait: 6 } } }));
		const wait = (model: string) => readBackgroundWorkPolicy({ cwd, agentDir, model }).policy.maxBackgroundWait;
		expect(wait("a/x")).toBe(6);
		expect(wait("a/y")).toBe(4);
		expect(wait("a/z")).toBe(50);
	});

	it("gives an alias provider the base provider's entry unless it has its own", () => {
		writeUser(
			JSON.stringify({ modelOverrides: { "anthropic/m": { maxBackgroundWait: 9 }, "anthropic-3/m": { maxBackgroundWait: 11 } } }),
		);
		const aliasProviders = new Map([
			["anthropic-2", "anthropic"],
			["anthropic-3", "anthropic"],
		]);
		const wait = (model: string) => readBackgroundWorkPolicy({ cwd, agentDir, model, aliasProviders }).policy.maxBackgroundWait;
		expect(wait("anthropic-2/m")).toBe(9);
		expect(wait("anthropic-3/m")).toBe(11);
		expect(readBackgroundWorkPolicy({ cwd, agentDir, model: "anthropic-2/m" }).policy.maxBackgroundWait).toBe(30);
	});

	it("reports unusable model entries and falls back to the next file or the base value", () => {
		writeUser(JSON.stringify({ maxBackgroundWait: 8, modelOverrides: { "a/x": { maxBackgroundWait: 5 }, "a/y": 7, "a/z": {} } }));
		writeProject(JSON.stringify({ modelOverrides: { "a/x": { maxBackgroundWait: 0 } } }));
		const x = readBackgroundWorkPolicy({ cwd, agentDir, model: "a/x" });
		expect(x.policy.maxBackgroundWait).toBe(5);
		expect(x.warnings).toEqual([
			expect.stringMatching(/^Ignoring modelOverrides\["a\/x"\]\.maxBackgroundWait in .*project.*: must be a finite number greater than 0\.$/),
			expect.stringMatching(/^Ignoring modelOverrides\["a\/y"\] in .*agent.*: must be an object\.$/),
		]);
		expect(readBackgroundWorkPolicy({ cwd, agentDir, model: "a/y" }).policy.maxBackgroundWait).toBe(8);
		writeUser(JSON.stringify({ modelOverrides: [] }));
		expect(readBackgroundWorkPolicy({ cwd, agentDir, model: "a/z" })).toMatchObject({
			policy: { maxBackgroundWait: 30 },
			warnings: [expect.any(String), expect.stringMatching(/modelOverrides in .*keyed by "provider\/modelId"/)],
		});
	});
});

describe("crashRecoveryDecision", () => {
	const policy = { maxBackgroundWait: 30, maxCrashRecoveries: 1 };

	it("triggers a recovery turn up to and including maxCrashRecoveries", () => {
		expect(crashRecoveryDecision(0, policy)).toEqual({ triggerTurn: true });
		expect(crashRecoveryDecision(1, policy)).toEqual({ triggerTurn: true });
	});

	it("asks the user past maxCrashRecoveries, with a count-aware note", () => {
		expect(crashRecoveryDecision(2, policy)).toEqual({
			triggerTurn: false,
			note: "interrupted twice by a crash; ask the user before resuming",
		});
		expect(crashRecoveryDecision(3, policy)).toEqual({
			triggerTurn: false,
			note: "interrupted 3 times by a crash; ask the user before resuming",
		});
	});

	it("uses 'once' for one interruption when zero recoveries are allowed", () => {
		expect(crashRecoveryDecision(0, { ...policy, maxCrashRecoveries: 0 })).toEqual({ triggerTurn: true });
		expect(crashRecoveryDecision(1, { ...policy, maxCrashRecoveries: 0 })).toEqual({
			triggerTurn: false,
			note: "interrupted once by a crash; ask the user before resuming",
		});
	});
});
