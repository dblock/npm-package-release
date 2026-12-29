import console from "node:console";
import process from "node:process";
import { declaredChannel } from "./channel.js";
import { command } from "./command.js";
import type { Configuration, ReleaseOptions, ReleaseState } from "./contracts.js";
import { lifecycleFor, lifecycleOptions } from "./lifecycle.js";
import { DirectoryReleaseStore } from "./services.js";
import { artifactDirectory } from "./steps.js";

type Callback = "successCommand" | "failureCommand";

/** The validated `successCommand` and `failureCommand`, as frozen program and argument lists. */
export function callbackOptions(config: Configuration): Pick<Configuration, Callback> {
  const options: { successCommand?: readonly string[]; failureCommand?: readonly string[] } = {};
  for (const option of ["successCommand", "failureCommand"] as const) {
    const value: unknown = config[option];
    if (value === undefined) continue;
    if (!Array.isArray(value) || !value.every((part) => typeof part === "string") || !value[0]) {
      throw new Error(`${option} must be a nonempty array of program and argument strings.`);
    }
    options[option] = Object.freeze([...value as string[]]);
  }
  return options;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A failed command's message holds all of its output, which can be too long for an environment variable.
function errorVariable(error: string): string {
  return error.replaceAll("\0", "").slice(0, 4000);
}

async function invoke(argv: readonly string[], options: ReleaseOptions, variables: Record<string, string | undefined>): Promise<void> {
  const { cwd = process.cwd(), env = process.env, run = command, log = console.log } = options;
  const root = await run("git", ["rev-parse", "--show-toplevel"], { cwd, env }).then((path) => path.trim() || cwd, () => cwd);
  const [program, ...args] = argv;
  const output = await run(program, args, {
    cwd: root,
    // Variables that don't apply are cleared, so the command never sees ones inherited from an outer release.
    env: {
      ...env, NPR_TAG: undefined, NPR_RELEASE_COMMIT: undefined, NPR_VERIFICATION: undefined, NPR_ERROR: undefined, ...variables,
    },
  });
  if (output.trim()) log(output.trimEnd());
}

function identity(state: ReleaseState | undefined, config: Configuration, options: ReleaseOptions): Record<string, string> {
  return {
    NPR_RELEASE_VERSION: state?.version ?? "",
    NPR_NEXT_VERSION: state?.nextVersion ?? "",
    // A release may fail because the version names no channel, so this only looks the name up.
    NPR_CHANNEL: state?.channel ?? declaredChannel(config, options.version) ?? "",
  };
}

/** Runs a whole release, then `successCommand` once, or `failureCommand` once without replacing the release's error. */
export async function releaseWithCallbacks(config: Configuration, options: ReleaseOptions,
  release: (options: ReleaseOptions) => Promise<ReleaseState>): Promise<ReleaseState> {
  const tracked = lifecycleOptions(config, options);
  let state: ReleaseState;
  try {
    state = await release(tracked);
  } catch (error) {
    try {
      await failed(config, options, lifecycleFor(tracked)?.state, message(error));
    } catch (callback) {
      (options.log ?? console.log)(`[npr] ${message(callback)}`);
    }
    throw error;
  }
  if (config.successCommand) {
    try {
      await invoke(config.successCommand, options, {
        ...identity(state, config, options), NPR_STATUS: "success", NPR_TAG: `v${state.version}`,
        NPR_RELEASE_COMMIT: state.releaseCommit ?? "", NPR_VERIFICATION: state.verification ?? "",
      });
    } catch (error) {
      throw new Error(`The release of v${state.version} succeeded, but the successCommand failed. ${message(error)}`, { cause: error });
    }
  }
  return state;
}

async function failed(config: Configuration, options: ReleaseOptions, state: ReleaseState | undefined, error: string): Promise<void> {
  if (!config.failureCommand) return;
  try {
    await invoke(config.failureCommand, options, { ...identity(state, config, options), NPR_STATUS: "failure", NPR_ERROR: errorVariable(error) });
  } catch (cause) {
    throw new Error(`The failureCommand failed. ${message(cause)}`, { cause });
  }
}

/**
 * Runs `failureCommand` for a release that failed outside `npr release`, such as during `npr prepare` or the upload of
 * the prepared artifacts, with the version and error that preparation retained.
 */
export async function notifyReleaseFailure(config: Configuration, options: ReleaseOptions): Promise<void> {
  if (!config.failureCommand) return;
  const { cwd = process.cwd(), env = process.env, run = command } = options;
  let state: ReleaseState | undefined;
  try {
    const directory = await artifactDirectory(cwd, (program, args) => run(program, args, { cwd, env }), options.artifactDirectory);
    const retained = await new DirectoryReleaseStore(directory).read();
    // A release that reached verification finished earlier, so it is not the one that just failed.
    if (retained.verification === undefined) state = retained;
  } catch {
    // The release failed before it retained anything.
  }
  await failed(config, options, state, state?.error ?? "The release failed before publication; see the job log.");
}
