import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";

import {
  formatDuration,
  INITIAL_SUPERVISE_STATE,
  recordExit,
  shouldRefresh,
  SUPERVISE_REFRESH_EXIT_CODE,
  type SuperviseState,
} from "./supervise.ts";

/** Stop signals: each ends supervision and reaches the running program. */
const STOP_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];

/** Exit code when the program cannot be started at all, as a shell reports it. */
const NOT_STARTED_EXIT_CODE = 127;

const PREFIX = "opchain --supervise:";

type ProgramExit = {
  readonly exitCode: number;
  readonly description: string;
};

/**
 * Parses `--second-ms <n> -- <program...>`, the only shape opchain sends.
 *
 * @param argv - Arguments after the internal command name.
 * @returns {{ secondMs: number; program: readonly string[] } | null} The parsed shape, or null.
 */
function parseChildArgs(
  argv: readonly string[],
): { readonly secondMs: number; readonly program: readonly string[] } | null {
  if (argv[0] !== "--second-ms" || argv[2] !== "--" || argv.length < 4) {
    return null;
  }
  const secondMs = Number.parseInt(argv[1] ?? "", 10);
  if (!Number.isSafeInteger(secondMs) || secondMs <= 0) {
    return null;
  }
  return { secondMs, program: argv.slice(3) };
}

/**
 * Maps a signal name to its operating-system number.
 *
 * @param signal - Signal name.
 * @returns {number} Signal number, or 0 for a name the table lacks.
 */
function signalNumber(signal: NodeJS.Signals): number {
  return (
    (osConstants.signals as Record<string, number | undefined>)[signal] ?? 0
  );
}

/**
 * Runs the program once, forwarding stop signals to it.
 *
 * @param program - The program and its arguments.
 * @param onStart - Receives the stop forwarder while the program runs.
 * @returns {Promise<ProgramExit>} How it ended.
 */
function runProgram(
  program: readonly string[],
  onStart: (forward: ((signal: NodeJS.Signals) => void) | undefined) => void,
): Promise<ProgramExit> {
  const [command, ...args] = program as [string, ...string[]];
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit" });
    onStart((signal) => {
      child.kill(signal);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      onStart(undefined);
      resolve({
        exitCode: NOT_STARTED_EXIT_CODE,
        description: `could not start (${error.code ?? "error"})`,
      });
    });
    child.on("exit", (code, signal) => {
      onStart(undefined);
      resolve(
        signal === null
          ? { exitCode: code ?? 1, description: `exited with ${code ?? 1}` }
          : {
              exitCode: 128 + signalNumber(signal),
              description: `was ended by ${signal}`,
            },
      );
    });
  });
}

/**
 * The supervise child: runs inside `op run`, so it holds the injected
 * secrets, and restarts the program each time it exits until a stop signal
 * arrives. It prints no environment value and no program argument.
 *
 * @param argv - Arguments after the internal command name.
 * @returns {Promise<number>} The program's exit code after a stop, the
 *   refresh code after 6 h of failing, or 2 for a malformed command line.
 */
export async function runSuperviseChild(
  argv: readonly string[],
): Promise<number> {
  const parsed = parseChildArgs(argv);
  if (parsed === null) {
    process.stderr.write(
      `${PREFIX} internal command line is malformed; it is started only by opchain --supervise.\n`,
    );
    return 2;
  }
  const { secondMs, program } = parsed;

  let stopSignal: NodeJS.Signals | undefined;
  let forward: ((signal: NodeJS.Signals) => void) | undefined;
  let wake: (() => void) | undefined;
  const handlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of STOP_SIGNALS) {
    const handler = (): void => {
      stopSignal ??= signal;
      forward?.(signal);
      wake?.();
    };
    process.on(signal, handler);
    handlers.set(signal, handler);
  }

  try {
    let state: SuperviseState = INITIAL_SUPERVISE_STATE;
    for (;;) {
      const startedMs = Date.now();
      const exit = await runProgram(program, (next) => {
        forward = next;
      });
      if (stopSignal !== undefined) {
        return exit.exitCode;
      }
      const endedMs = Date.now();
      const recorded = recordExit(state, startedMs, endedMs, secondMs);
      state = recorded.state;
      const ran = formatDuration(endedMs - startedMs, secondMs);
      if (shouldRefresh(state, endedMs, secondMs)) {
        process.stderr.write(
          `${PREFIX} the program ${exit.description} after ${ran}, failing for ${formatDuration(endedMs - (state.failingSinceMs ?? endedMs), secondMs)}; reading the secrets again.\n`,
        );
        return SUPERVISE_REFRESH_EXIT_CODE;
      }
      process.stderr.write(
        `${PREFIX} the program ${exit.description} after ${ran}; restarting in ${formatDuration(recorded.delayMs, secondMs)}.\n`,
      );
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, recorded.delayMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      if (stopSignal !== undefined) {
        return 128 + signalNumber(stopSignal);
      }
    }
  } finally {
    for (const [signal, handler] of handlers) {
      process.removeListener(signal, handler);
    }
  }
}
