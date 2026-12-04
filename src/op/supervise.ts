/**
 * `--supervise` keeps an `op run` program running on one read of its
 * secrets. `op run` injects the secrets once into a small opchain loop (the
 * supervise child), which restarts the program whenever it exits, with a
 * growing delay. Only after the program has failed for 6 h does the loop
 * end, leaving a refresh mark, so opchain reads the secrets again in case one
 * was rotated. Any other end of `op run`, such as a refused read, waits out
 * the same delays before the next read.
 */

import { TOKEN_STRIP_PREFIX } from "./run-env.ts";

/** The internal command the supervise child runs as, inside `op run`. */
export const SUPERVISE_CHILD_COMMAND = "__supervise-child";

/** Delays and windows, in seconds of the policy's time unit. */
const FIRST_DELAY_SECONDS = 30;
const MAX_DELAY_SECONDS = 30 * 60;
const HEALTHY_RUN_SECONDS = 10 * 60;
const REFRESH_AFTER_SECONDS = 6 * 60 * 60;

/** Milliseconds in one policy second; only a test run from source shortens it. */
const SECOND_MS = 1_000;

/** Test control, honoured only when opchain runs from source. */
const SECOND_MS_VARIABLE = "OPCHAIN_TEST_SUPERVISE_SECOND_MS";

/**
 * Consecutive short runs, and when the first of them started, on the
 * monotonic clock. A run lasting HEALTHY_RUN_SECONDS or more clears both.
 */
export type SuperviseState = {
  readonly failures: number;
  readonly failingSinceMs: number | undefined;
};

export const INITIAL_SUPERVISE_STATE: SuperviseState = {
  failures: 0,
  failingSinceMs: undefined,
};

/**
 * Records one exit and returns the delay before the next start.
 *
 * @param state - State before this exit.
 * @param startedMs - When the run that just ended started.
 * @param endedMs - When it ended.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {{ state: SuperviseState; delayMs: number }} The new state and the delay.
 */
export function recordExit(
  state: SuperviseState,
  startedMs: number,
  endedMs: number,
  secondMs: number,
): { readonly state: SuperviseState; readonly delayMs: number } {
  const healthy = endedMs - startedMs >= HEALTHY_RUN_SECONDS * secondMs;
  const before = healthy ? INITIAL_SUPERVISE_STATE : state;
  const failures = before.failures + 1;
  const delaySeconds = Math.min(
    FIRST_DELAY_SECONDS * 2 ** (failures - 1),
    MAX_DELAY_SECONDS,
  );
  return {
    state: {
      failures,
      // After a healthy run, the failing stretch starts at this exit.
      failingSinceMs: before.failingSinceMs ?? (healthy ? endedMs : startedMs),
    },
    delayMs: delaySeconds * secondMs,
  };
}

/**
 * Whether the program has failed long enough that the secrets are read again.
 *
 * @param state - Current state.
 * @param nowMs - Now, on the same clock as the state.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {boolean} True once it has failed for REFRESH_AFTER_SECONDS.
 */
export function shouldRefresh(
  state: SuperviseState,
  nowMs: number,
  secondMs: number,
): boolean {
  return (
    state.failingSinceMs !== undefined &&
    nowMs - state.failingSinceMs >= REFRESH_AFTER_SECONDS * secondMs
  );
}

/** Whether this opchain is the compiled binary rather than a run from source. */
function isCompiled(): boolean {
  return Bun.main.startsWith("/$bunfs/");
}

/**
 * Milliseconds in one policy second. The compiled binary always uses 1000, so
 * the released command has no timing control; a test run from source may
 * shorten it to between 1 and 1000.
 *
 * @param requested - The test's requested value, or undefined.
 * @returns {number} Milliseconds per policy second.
 */
export function superviseSecondMs(requested: string | undefined): number {
  if (isCompiled() || requested === undefined) {
    return SECOND_MS;
  }
  const parsed = Number.parseInt(requested, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= SECOND_MS
    ? parsed
    : SECOND_MS;
}

/**
 * The test's requested policy second, from opchain's own environment.
 *
 * @returns {string | undefined} The raw value, or undefined.
 */
export function requestedSecondMs(): string | undefined {
  return process.env[SECOND_MS_VARIABLE];
}

/**
 * The argv that starts this opchain again with no `.env` or `bunfig.toml`
 * loaded: the binary alone when compiled (built without autoloading), else
 * the runtime with autoloading off and the entry script.
 *
 * @returns {readonly string[]} The command that runs opchain.
 */
export function selfCommand(): readonly string[] {
  return isCompiled()
    ? [process.execPath]
    : [process.execPath, "--no-env-file", Bun.main];
}

/** The parts of `op run [flags] -- <program...>` the supervised argv is built from. */
export type SupervisedRun = {
  /** `run` and its flags, up to and including `--`. */
  readonly opRun: readonly string[];
  readonly program: readonly string[];
  readonly passToken: boolean;
};

/**
 * The `op` arguments that start the supervise child in front of the program.
 *
 * @param run - The parsed `op run`.
 * @param self - The command that runs opchain.
 * @param secondMs - Milliseconds in one policy second.
 * @param refreshFile - Where the child leaves its refresh mark.
 * @returns {readonly string[]} The `op` arguments.
 */
export function superviseArgs(
  run: SupervisedRun,
  self: readonly string[],
  secondMs: number,
  refreshFile: string,
): readonly string[] {
  return [
    ...run.opRun,
    ...(run.passToken ? [] : TOKEN_STRIP_PREFIX),
    ...self,
    SUPERVISE_CHILD_COMMAND,
    "--second-ms",
    String(secondMs),
    "--refresh-file",
    refreshFile,
    "--",
    ...run.program,
  ];
}

/**
 * A duration as the log line says it: seconds under 2 min, else minutes.
 *
 * @param ms - Duration in milliseconds.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {string} For example `30s` or `16m`.
 */
export function formatDuration(ms: number, secondMs: number): string {
  const seconds = Math.round(ms / secondMs);
  return seconds < 120 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}
