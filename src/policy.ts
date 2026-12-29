import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BackgroundWorkPolicy {
	/**
	 * Minutes a `bg_wait` may block before giving up, and the idle time after which an idle rewind may fire. Calculated
	 * for a `model` whose prompt-cache lifetime pi knows (`backgroundWaitForLifetime`), else the file's value.
	 */
	maxBackgroundWait: number;
	/** Crash-recovery wakes per item before the agent must ask the user. */
	maxCrashRecoveries: number;
}

const DEFAULT_POLICY: BackgroundWorkPolicy = { maxBackgroundWait: 30, maxCrashRecoveries: 1 };

export interface BackgroundWorkPolicyResult {
	policy: BackgroundWorkPolicy;
	warnings: string[];
}

/** The part of pi's `Model` that says how long the provider keeps a prompt cache, in seconds per retention tier. */
export interface PromptCacheModel {
	promptCache?: { short?: number; long?: number };
}

/** pi's `cacheWarming` setting. */
export type CacheWarmingMode = "off" | "streaming" | "idle";

export interface BackgroundWorkPolicyOptions {
	cwd: string;
	agentDir?: string;
	/** The session's model, for example `ctx.model`. */
	model?: PromptCacheModel;
	/** The text of a file, or null when there is none. A host that doesn't keep the user's files on its own disk passes its own reader. */
	readFile?: PolicyFileReader;
}

export type PolicyFileReader = (path: string) => string | null;

export interface CrashRecoveryDecision {
	triggerTurn: boolean;
	note?: string;
}

interface PolicyFile {
	path: string;
	values: Record<string, unknown>;
}

const POLICY_FILE = "background-work.json";
const SETTINGS_FILE = "settings.json";

/** pi-ai's `CACHE_WARMING_MAX_IDLE_AGE_MS`: no idle refresh goes out later than this after the last real request. */
const IDLE_WARMING_LIMIT_SECONDS = 30 * 60;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agentDirectory(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (!envDir) return join(homedir(), ".pi", "agent");
	return envDir === "~" || envDir.startsWith("~/") ? join(homedir(), envDir.slice(1)) : envDir;
}

function readFromDisk(path: string): string | null {
	return existsSync(path) ? readFileSync(path, "utf-8") : null;
}

function readPolicyFile(path: string, readFile: PolicyFileReader, warnings: string[]): Record<string, unknown> {
	let parsed: unknown;
	try {
		const text = readFile(path);
		if (text === null) return {};
		parsed = JSON.parse(text);
	} catch (error) {
		warnings.push(`Ignoring ${path}: ${error instanceof Error ? error.message : String(error)}`);
		return {};
	}
	if (!isRecord(parsed)) {
		warnings.push(`Ignoring ${path}: expected a JSON object.`);
		return {};
	}
	return parsed;
}

function isBackgroundWait(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isCrashRecoveries(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** First valid value in precedence order (project, then user), else the default. */
function resolveKey(
	key: keyof BackgroundWorkPolicy,
	files: PolicyFile[],
	rule: string,
	isValid: (value: unknown) => value is number,
	warnings: string[],
): number {
	let resolved: number | undefined;
	for (const file of files) {
		const value = file.values[key];
		if (value === undefined) continue;
		if (isValid(value)) resolved ??= value;
		else warnings.push(`Ignoring ${key} in ${file.path}: must be ${rule}.`);
	}
	return resolved ?? DEFAULT_POLICY[key];
}

/** pi-ai's `getCacheWarmingDelayMs`: refresh at 90% of the lifetime, at least ten seconds before its end. */
function refreshIntervalSeconds(lifetimeSeconds: number): number {
	return lifetimeSeconds <= 10 ? lifetimeSeconds : Math.min(lifetimeSeconds * 0.9, lifetimeSeconds - 10);
}

/**
 * Minutes the provider keeps the model's prompt cache after the last request that used it, or undefined when pi knows no
 * lifetime. It is pi's own `model.promptCache`, which `promptCache` in pi's models.json overrides. As in pi, the
 * `long` tier counts only with `PI_CACHE_RETENTION=long`.
 */
export function promptCacheLifetime(model: PromptCacheModel | undefined): number | undefined {
	const seconds = model?.promptCache?.[process.env.PI_CACHE_RETENTION === "long" ? "long" : "short"];
	return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds / 60 : undefined;
}

/**
 * `maxBackgroundWait` for a prompt cache that lives `lifetime` minutes: the lifetime times the refreshes pi sends while
 * idle. Without a refresh (warming is not `idle`, or none falls within pi's 30 minutes) it ends just before the cache
 * does, when a refresh would have been due.
 */
export function backgroundWaitForLifetime(lifetime: number, cacheWarming: CacheWarmingMode = "idle"): number {
	const interval = refreshIntervalSeconds(lifetime * 60);
	const refreshes = cacheWarming === "idle" ? Math.floor(IDLE_WARMING_LIMIT_SECONDS / interval) : 0;
	return refreshes > 0 ? lifetime * refreshes : interval / 60;
}

/** pi's `cacheWarming`, a user-only setting. pi itself reports a broken settings file. */
function readCacheWarming(agentDir: string, readFile: PolicyFileReader): CacheWarmingMode {
	const value = readPolicyFile(join(agentDir, SETTINGS_FILE), readFile, []).cacheWarming;
	return value === "off" || value === "streaming" ? value : "idle";
}

/** Read on every call so edits apply without a restart. Never throws. */
export function readBackgroundWorkPolicy(options: BackgroundWorkPolicyOptions): BackgroundWorkPolicyResult {
	const warnings: string[] = [];
	const agentDir = options.agentDir ?? agentDirectory();
	const readFile = options.readFile ?? readFromDisk;
	const files = [join(options.cwd, ".pi", POLICY_FILE), join(agentDir, POLICY_FILE)].map(
		(path): PolicyFile => ({ path, values: readPolicyFile(path, readFile, warnings) }),
	);
	const baseWait = resolveKey("maxBackgroundWait", files, "a finite number greater than 0", isBackgroundWait, warnings);
	const lifetime = promptCacheLifetime(options.model);
	return {
		policy: {
			maxBackgroundWait: lifetime === undefined ? baseWait : backgroundWaitForLifetime(lifetime, readCacheWarming(agentDir, readFile)),
			maxCrashRecoveries: resolveKey("maxCrashRecoveries", files, "an integer 0 or greater", isCrashRecoveries, warnings),
		},
		warnings,
	};
}

/** Trigger a recovery wake while the item has been interrupted at most `maxCrashRecoveries` times in a row. */
export function crashRecoveryDecision(consecutiveInterruptions: number, policy: BackgroundWorkPolicy): CrashRecoveryDecision {
	if (consecutiveInterruptions <= policy.maxCrashRecoveries) return { triggerTurn: true };
	const times = consecutiveInterruptions === 1 ? "once" : consecutiveInterruptions === 2 ? "twice" : `${consecutiveInterruptions} times`;
	return {
		triggerTurn: false,
		note: `interrupted ${times} by a crash; ask the user before resuming`,
	};
}
