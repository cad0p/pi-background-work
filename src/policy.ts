import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BackgroundWorkPolicy {
	/** Minutes a `bg_wait` may block before giving up, and the idle time after which an idle rewind may fire. */
	maxBackgroundWait: number;
	/** Crash-recovery wakes per item before the agent must ask the user. */
	maxCrashRecoveries: number;
}

const DEFAULT_POLICY: BackgroundWorkPolicy = { maxBackgroundWait: 30, maxCrashRecoveries: 1 };

export interface BackgroundWorkPolicyResult {
	policy: BackgroundWorkPolicy;
	warnings: string[];
}

export interface BackgroundWorkPolicyOptions {
	cwd: string;
	agentDir?: string;
	/** `provider/modelId` of the session's model: its `modelOverrides` entry beats the base value. */
	model?: string;
	/** Alias provider id to base provider id (pi-fallback-provider's map): an alias uses the base provider's entry when it has none of its own. */
	aliasProviders?: ReadonlyMap<string, string>;
}

export interface CrashRecoveryDecision {
	triggerTurn: boolean;
	note?: string;
}

interface PolicyFile {
	path: string;
	values: Record<string, unknown>;
}

const POLICY_FILE = "background-work.json";
const BACKGROUND_WAIT_RULE = "a finite number greater than 0";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agentDirectory(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR;
	if (!envDir) return join(homedir(), ".pi", "agent");
	return envDir === "~" || envDir.startsWith("~/") ? join(homedir(), envDir.slice(1)) : envDir;
}

function readPolicyFile(path: string, warnings: string[]): Record<string, unknown> {
	if (!existsSync(path)) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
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

/** `<base>/<modelId>` when the provider of `model` is an alias. */
function aliasBaseModel(model: string, aliasProviders: ReadonlyMap<string, string> | undefined): string | undefined {
	const slash = model.indexOf("/");
	const base = slash > 0 ? aliasProviders?.get(model.slice(0, slash)) : undefined;
	return base === undefined ? undefined : `${base}/${model.slice(slash + 1)}`;
}

/**
 * `maxBackgroundWait` per `provider/modelId`. The files merge per model (project over user), like pi's
 * `compaction.modelOverrides`; an invalid entry is reported and skipped, so the next file or the base value applies.
 */
function readModelWaits(files: PolicyFile[], warnings: string[]): Map<string, number> {
	const waits = new Map<string, number>();
	for (const file of files) {
		const overrides = file.values.modelOverrides;
		if (overrides === undefined) continue;
		if (!isRecord(overrides)) {
			warnings.push(`Ignoring modelOverrides in ${file.path}: must be an object keyed by "provider/modelId".`);
			continue;
		}
		for (const [model, entry] of Object.entries(overrides)) {
			if (!isRecord(entry)) {
				warnings.push(`Ignoring modelOverrides[${JSON.stringify(model)}] in ${file.path}: must be an object.`);
				continue;
			}
			const value = entry.maxBackgroundWait;
			if (value === undefined) continue;
			if (!isBackgroundWait(value)) {
				warnings.push(`Ignoring modelOverrides[${JSON.stringify(model)}].maxBackgroundWait in ${file.path}: must be ${BACKGROUND_WAIT_RULE}.`);
			} else if (!waits.has(model)) {
				waits.set(model, value);
			}
		}
	}
	return waits;
}

/** Read on every call so edits apply without a restart. Never throws. */
export function readBackgroundWorkPolicy(options: BackgroundWorkPolicyOptions): BackgroundWorkPolicyResult {
	const warnings: string[] = [];
	const files = [join(options.cwd, ".pi", POLICY_FILE), join(options.agentDir ?? agentDirectory(), POLICY_FILE)].map(
		(path): PolicyFile => ({ path, values: readPolicyFile(path, warnings) }),
	);
	const baseWait = resolveKey("maxBackgroundWait", files, BACKGROUND_WAIT_RULE, isBackgroundWait, warnings);
	const modelWaits = readModelWaits(files, warnings);
	const baseModel = options.model === undefined ? undefined : aliasBaseModel(options.model, options.aliasProviders);
	const modelWait =
		(options.model === undefined ? undefined : modelWaits.get(options.model)) ??
		(baseModel === undefined ? undefined : modelWaits.get(baseModel));
	return {
		policy: {
			maxBackgroundWait: modelWait ?? baseWait,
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
