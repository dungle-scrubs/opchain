/**
 * `--supervise` keeps an `op run` program running on one read of its
 * secrets. `op run` injects the secrets once into a small opchain loop (the
 * supervise child), which restarts the program whenever it exits, with a
 * growing delay. Once the program has failed for 6 h the loop ends, leaving a
 * refresh mark, so opchain reads the secrets again in case one was rotated.
 * Any other end of `op run`, such as a refused read, waits out the same
 * delays before the next read.
 */

import type { SplitRun } from "./run-env.ts";

/** The internal command the supervise child runs as, inside `op run`. */
// It starts with `-`, which no identity name may, so it never takes an identity's place.
export const SUPERVISE_CHILD_COMMAND = "--supervise-child";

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
  // After a healthy run, the failing stretch starts at this exit.
  return advance(healthy ? INITIAL_SUPERVISE_STATE : state, {
    failingSinceMs: healthy ? endedMs : startedMs,
    secondMs,
  });
}

/**
 * Records a failed read of the secrets: however long it took, it never
 * clears the delays, so a slow refusal still backs off.
 *
 * @param state - State before this attempt.
 * @param endedMs - When the attempt ended.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {{ state: SuperviseState; delayMs: number }} The new state and the delay.
 */
export function recordFailedRead(
  state: SuperviseState,
  endedMs: number,
  secondMs: number,
): { readonly state: SuperviseState; readonly delayMs: number } {
  return advance(state, { failingSinceMs: endedMs, secondMs });
}

/**
 * Counts one more failure and gives the delay it earns.
 *
 * @param before - State the failure adds to.
 * @param opts - When the failing stretch starts if this is its first failure, and the policy second.
 * @returns {{ state: SuperviseState; delayMs: number }} The new state and the delay.
 */
function advance(
  before: SuperviseState,
  opts: { readonly failingSinceMs: number; readonly secondMs: number },
): { readonly state: SuperviseState; readonly delayMs: number } {
  const failures = before.failures + 1;
  const delaySeconds = Math.min(
    FIRST_DELAY_SECONDS * 2 ** (failures - 1),
    MAX_DELAY_SECONDS,
  );
  return {
    state: {
      failures,
      // A failing stretch already under way keeps its start.
      failingSinceMs: before.failingSinceMs ?? opts.failingSinceMs,
    },
    delayMs: delaySeconds * opts.secondMs,
  };
}

/** What the supervise child does after the program exits, and when. */
export type NextStart = {
  readonly delayMs: number;
  /** True when the secrets are read again instead of restarting the program. */
  readonly refresh: boolean;
};

/**
 * Decides what follows an exit: a restart after the backoff delay, or, when
 * the program will have failed for 6 h before that delay ends, a refresh at
 * the 6 h mark itself.
 *
 * @param state - State after this exit.
 * @param endedMs - When the run ended, on the same clock as the state.
 * @param delayMs - The backoff delay for this exit.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {NextStart} The wait, and whether a refresh follows it.
 */
export function nextStart(
  state: SuperviseState,
  endedMs: number,
  delayMs: number,
  secondMs: number,
): NextStart {
  if (state.failingSinceMs === undefined) {
    return { delayMs, refresh: false };
  }
  const untilRefreshMs =
    state.failingSinceMs + REFRESH_AFTER_SECONDS * secondMs - endedMs;
  return untilRefreshMs <= delayMs
    ? { delayMs: Math.max(0, untilRefreshMs), refresh: true }
    : { delayMs, refresh: false };
}

/**
 * Whether the program has failed for 6 h by now. The child checks this again
 * after each wait, since a process suspended mid-wait can wake past the mark.
 *
 * @param state - Current state.
 * @param nowMs - Now, on the same clock as the state.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {boolean} True once it has failed for 6 h.
 */
export function refreshDue(
  state: SuperviseState,
  nowMs: number,
  secondMs: number,
): boolean {
  return nextStart(state, nowMs, 0, secondMs).refresh;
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
 * @param compiled - Whether this opchain is the compiled binary.
 * @returns {number} Milliseconds per policy second.
 */
export function superviseSecondMs(
  requested: string | undefined,
  compiled: boolean = isCompiled(),
): number {
  if (compiled || requested === undefined) {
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
 * The argv that starts this opchain again with no working-directory env
 * file loaded: the binary alone when compiled (built without `.env` and
 * `bunfig.toml` autoloading), else the runtime with `--no-env-file` and the
 * entry script (a run from source still loads `bunfig.toml`).
 *
 * @returns {readonly string[]} The command that runs opchain.
 */
export function selfCommand(): readonly string[] {
  return isCompiled()
    ? [process.execPath]
    : [process.execPath, "--no-env-file", Bun.main];
}

/** The split `op run` the supervised argv is built from, and whether the program keeps the token. */
export type SupervisedRun = SplitRun & { readonly passToken: boolean };

/**
 * The `op` arguments that start the supervise child in front of the program.
 * The child, not `/usr/bin/env`, drops the token: it does so after the
 * runtime has loaded any env file, so no file can put the token back.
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
    ...self,
    SUPERVISE_CHILD_COMMAND,
    "--second-ms",
    String(secondMs),
    "--refresh-file",
    refreshFile,
    "--token",
    run.passToken ? "pass" : "strip",
    "--",
    ...run.program,
  ];
}

/** What the supervise child parses from its command line. */
export type ChildArgs = {
  readonly secondMs: number;
  readonly refreshFile: string;
  readonly passToken: boolean;
  readonly program: readonly [string, ...string[]];
};

/**
 * Parses `--second-ms <n> --refresh-file <path> --token strip|pass --
 * <program...>`, the only shape opchain builds.
 *
 * @param argv - Arguments after the internal command name.
 * @returns {ChildArgs | null} The parsed shape, or null when malformed.
 */
export function parseChildArgs(argv: readonly string[]): ChildArgs | null {
  const [
    secondFlag,
    second,
    refreshFlag,
    refreshFile,
    tokenFlag,
    token,
    separator,
    command,
  ] = argv;
  if (
    secondFlag !== "--second-ms" ||
    second === undefined ||
    refreshFlag !== "--refresh-file" ||
    refreshFile === undefined ||
    refreshFile === "" ||
    tokenFlag !== "--token" ||
    (token !== "strip" && token !== "pass") ||
    separator !== "--" ||
    command === undefined ||
    command === ""
  ) {
    return null;
  }
  return {
    secondMs: superviseSecondMs(second),
    refreshFile,
    passToken: token === "pass",
    program: [command, ...argv.slice(8)],
  };
}

/**
 * A duration as the log line says it: seconds under 2 min, minutes under
 * 2 h, else hours.
 *
 * @param ms - Duration in milliseconds.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {string} For example `30s`, `16m` or `6h`.
 */
export function formatDuration(ms: number, secondMs: number): string {
  const seconds = Math.round(ms / secondMs);
  if (seconds < 120) {
    return `${seconds}s`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 120 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}
