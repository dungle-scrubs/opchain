import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

import {
  signalNumber,
  type StopWatch,
  watchStopSignals,
} from "./stop-signals.ts";
import {
  formatDuration,
  INITIAL_SUPERVISE_STATE,
  recordExit,
  shouldRefresh,
  superviseSecondMs,
  type SuperviseState,
} from "./supervise.ts";

/** Exit code when the program cannot be started at all, as a shell reports it. */
const NOT_STARTED_EXIT_CODE = 127;

const PREFIX = "opchain --supervise:";

type ChildArgs = {
  readonly secondMs: number;
  readonly refreshFile: string;
  readonly program: readonly [string, ...string[]];
};

type ProgramExit = {
  readonly exitCode: number;
  readonly description: string;
};

/**
 * Parses `--second-ms <n> --refresh-file <path> -- <program...>`, the only
 * shape opchain builds.
 *
 * @param argv - Arguments after the internal command name.
 * @returns {ChildArgs | null} The parsed shape, or null when malformed.
 */
function parseChildArgs(argv: readonly string[]): ChildArgs | null {
  const [secondFlag, second, refreshFlag, refreshFile, separator, command] =
    argv;
  if (
    secondFlag !== "--second-ms" ||
    second === undefined ||
    refreshFlag !== "--refresh-file" ||
    refreshFile === undefined ||
    refreshFile === "" ||
    separator !== "--" ||
    command === undefined ||
    command === ""
  ) {
    return null;
  }
  return {
    secondMs: superviseSecondMs(second),
    refreshFile,
    program: [command, ...argv.slice(6)],
  };
}

/**
 * Runs the program once, with stop signals forwarded to it.
 *
 * @param program - The program and its arguments.
 * @param stops - The loop's stop watch.
 * @returns {Promise<ProgramExit>} How it ended.
 */
function runProgram(
  program: readonly [string, ...string[]],
  stops: StopWatch,
): Promise<ProgramExit> {
  const [command, ...args] = program;
  return new Promise((resolve) => {
    const notStarted = (code: string | undefined): void => {
      stops.forwardTo(undefined);
      resolve({
        exitCode: NOT_STARTED_EXIT_CODE,
        description: `could not start (${code ?? "error"})`,
      });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { stdio: "inherit" });
    } catch (error) {
      notStarted((error as NodeJS.ErrnoException).code);
      return;
    }
    stops.forwardTo((signal) => {
      child.kill(signal);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      notStarted(error.code);
    });
    child.on("exit", (code, signal) => {
      stops.forwardTo(undefined);
      resolve(
        signal === null
          ? { exitCode: code ?? 1, description: `exited with ${code ?? 1}` }
          : {
              exitCode: 128 + signalNumber(signal),
              description: `was ended by ${signal} (${128 + signalNumber(signal)})`,
            },
      );
    });
  });
}

/**
 * Leaves the refresh mark and says why.
 *
 * @param refreshFile - Where opchain looks for the mark.
 * @param failingMs - How long the program has failed.
 * @param secondMs - Milliseconds in one policy second.
 * @returns {number} The exit code; opchain reads the mark, not the code.
 */
function refresh(
  refreshFile: string,
  failingMs: number,
  secondMs: number,
): number {
  writeFileSync(refreshFile, "", { mode: 0o600 });
  process.stderr.write(
    `${PREFIX} the program has failed for ${formatDuration(failingMs, secondMs)}; reading the secrets again now.\n`,
  );
  return 0;
}

/**
 * The supervise child: runs inside `op run`, so it holds the injected
 * secrets, and restarts the program each time it exits until a stop signal
 * arrives or the program has failed for 6 h. It prints no environment value
 * and no program argument.
 *
 * @param argv - Arguments after the internal command name.
 * @returns {Promise<number>} The program's exit code after a stop (128 plus
 *   the signal number during a delay), 0 after leaving the refresh mark, or 2
 *   for a malformed command line.
 */
export async function runSuperviseChild(
  argv: readonly string[],
): Promise<number> {
  const parsed = parseChildArgs(argv);
  if (parsed === null) {
    process.stderr.write(
      `${PREFIX} the internal command line is malformed; opchain --supervise starts it.\n`,
    );
    return 2;
  }
  const { secondMs, refreshFile, program } = parsed;
  const stops = watchStopSignals();
  try {
    let state: SuperviseState = INITIAL_SUPERVISE_STATE;
    for (;;) {
      const startedMs = performance.now();
      const exit = await runProgram(program, stops);
      if (stops.stopped() !== undefined) {
        return exit.exitCode;
      }
      const endedMs = performance.now();
      const recorded = recordExit(state, startedMs, endedMs, secondMs);
      state = recorded.state;
      const failingMs = (now: number): number =>
        now - (state.failingSinceMs ?? now);
      const ran = formatDuration(endedMs - startedMs, secondMs);
      if (shouldRefresh(state, endedMs, secondMs)) {
        process.stderr.write(
          `${PREFIX} the program ${exit.description} after ${ran}.\n`,
        );
        return refresh(refreshFile, failingMs(endedMs), secondMs);
      }
      process.stderr.write(
        `${PREFIX} the program ${exit.description} after ${ran}; restarting in ${formatDuration(recorded.delayMs, secondMs)}.\n`,
      );
      if (await stops.sleep(recorded.delayMs)) {
        return 128 + signalNumber(stops.stopped() ?? "SIGTERM");
      }
      // A delay can carry the failing stretch past the deadline.
      const now = performance.now();
      if (shouldRefresh(state, now, secondMs)) {
        return refresh(refreshFile, failingMs(now), secondMs);
      }
    }
  } finally {
    stops.dispose();
  }
}
