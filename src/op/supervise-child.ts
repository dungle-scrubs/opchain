import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { APP_INTEGRATION_OFF, STRIPPED_TOKEN_VARIABLE } from "./run-env.ts";
import {
  signalNumber,
  type StopWatch,
  watchStopSignals,
} from "./stop-signals.ts";
import {
  formatDuration,
  INITIAL_SUPERVISE_STATE,
  nextStart,
  recordExit,
  refreshDue,
  superviseSecondMs,
  type SuperviseState,
} from "./supervise.ts";

/** Exit code when the program cannot be started at all, as a shell reports it. */
const NOT_STARTED_EXIT_CODE = 127;

const PREFIX = "opchain --supervise:";

type ChildArgs = {
  readonly secondMs: number;
  readonly refreshFile: string;
  readonly passToken: boolean;
  readonly program: readonly [string, ...string[]];
};

type ProgramExit = {
  readonly exitCode: number;
  readonly description: string;
};

/**
 * Parses `--second-ms <n> --refresh-file <path> --token strip|pass --
 * <program...>`, the only shape opchain builds.
 *
 * @param argv - Arguments after the internal command name.
 * @returns {ChildArgs | null} The parsed shape, or null when malformed.
 */
function parseChildArgs(argv: readonly string[]): ChildArgs | null {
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
 * Unless the token is passed, drops it from this process's environment, which
 * each start of the program inherits, and turns off the 1Password app
 * integration, as `/usr/bin/env` does for a plain `op run`. This runs after
 * the runtime has loaded any env file, so no such file can put the token
 * back.
 *
 * @param passToken - Whether the program keeps the token.
 */
function prepareEnvironment(passToken: boolean): void {
  if (!passToken) {
    delete process.env[STRIPPED_TOKEN_VARIABLE];
    process.env[APP_INTEGRATION_OFF.name] = APP_INTEGRATION_OFF.value;
  }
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
        description: `could not start: ${code ?? "error"} (${NOT_STARTED_EXIT_CODE})`,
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
      if (signal === null) {
        resolve({
          exitCode: code ?? 1,
          description: `exited with ${code ?? 1}`,
        });
        return;
      }
      const exitCode = 128 + signalNumber(signal);
      resolve({
        exitCode,
        description: `was ended by ${signal} (${exitCode})`,
      });
    });
  });
}

/**
 * Leaves the refresh mark, creating its folder again if the system's temp
 * cleanup removed it during a long run.
 *
 * @param refreshFile - Where opchain looks for the mark.
 * @returns {number} The exit code; opchain reads the mark, not the code.
 */
function refresh(refreshFile: string): number {
  mkdirSync(dirname(refreshFile), { recursive: true, mode: 0o700 });
  writeFileSync(refreshFile, "", { mode: 0o600 });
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
  const { secondMs, refreshFile, passToken, program } = parsed;
  prepareEnvironment(passToken);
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
      const next = nextStart(state, endedMs, recorded.delayMs, secondMs);
      const wait = formatDuration(next.delayMs, secondMs);
      const failing = formatDuration(
        endedMs + next.delayMs - (state.failingSinceMs ?? endedMs),
        secondMs,
      );
      process.stderr.write(
        `${PREFIX} the program ${exit.description} after ${formatDuration(endedMs - startedMs, secondMs)}; ${
          next.refresh
            ? `it will have failed for ${failing}, so reading the secrets again in ${wait}`
            : `restarting in ${wait}`
        }.\n`,
      );
      const stopSignal = await stops.sleep(next.delayMs);
      if (stopSignal !== undefined) {
        return 128 + signalNumber(stopSignal);
      }
      if (next.refresh || refreshDue(state, performance.now(), secondMs)) {
        return refresh(refreshFile);
      }
    }
  } finally {
    stops.dispose();
  }
}
