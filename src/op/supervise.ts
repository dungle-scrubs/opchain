/**
 * `--supervise` keeps an `op run` program running on one read of its
 * secrets. `op run` injects the secrets once into a small opchain loop (the
 * supervise child), which restarts the program whenever it exits, with a
 * growing delay. Only after the program has failed for 6 h does the loop end,
 * so opchain reads the secrets again, in case one was rotated. A failed read
 * waits out the same delays before the next one.
 */

/** The internal command the supervise child runs as, inside `op run`. */
export const SUPERVISE_CHILD_COMMAND = "__supervise-child";

/** The supervise child's exit code that asks opchain to read the secrets again. */
export const SUPERVISE_REFRESH_EXIT_CODE = 75;

/** Delays and windows, in seconds of the policy's time unit. */
const FIRST_DELAY_SECONDS = 30;
const MAX_DELAY_SECONDS = 30 * 60;
const HEALTHY_RUN_SECONDS = 10 * 60;
const REFRESH_AFTER_SECONDS = 6 * 60 * 60;

/** Test control: the milliseconds in one policy second. */
const SECOND_MS_VARIABLE = "OPCHAIN_TEST_SUPERVISE_SECOND_MS";

/**
 * Consecutive short runs, and when the first of them started. A run lasting
 * HEALTHY_RUN_SECONDS or more clears both.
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
 * @param nowMs - Now.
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

/**
 * The milliseconds in one policy second: 1000 unless a test shortens it.
 *
 * @returns {number} Milliseconds per policy second.
 */
export function resolveSuperviseSecondMs(): number {
  const raw = process.env[SECOND_MS_VARIABLE];
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1_000;
}

/**
 * The argv that starts this opchain again: the binary alone when compiled,
 * else the runtime and the entry script.
 *
 * @returns {readonly string[]} The command that runs opchain.
 */
export function selfCommand(): readonly string[] {
  return Bun.main.startsWith("/$bunfs/")
    ? [process.execPath]
    : [process.execPath, Bun.main];
}

/**
 * Puts the supervise child in front of the `op run` program.
 *
 * @param childArgs - The `op` arguments, program last.
 * @param programLength - How many trailing tokens are the program and its arguments.
 * @param self - The command that runs opchain.
 * @param secondMs - Milliseconds in one policy second, passed to the child.
 * @returns {readonly string[]} The `op` arguments with the child inserted.
 */
export function superviseArgs(
  childArgs: readonly string[],
  programLength: number,
  self: readonly string[],
  secondMs: number,
): readonly string[] {
  const programStart = childArgs.length - programLength;
  return [
    ...childArgs.slice(0, programStart),
    ...self,
    SUPERVISE_CHILD_COMMAND,
    "--second-ms",
    String(secondMs),
    "--",
    ...childArgs.slice(programStart),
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
