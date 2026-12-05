import { constants as osConstants } from "node:os";

/**
 * Stop signals opchain forwards to its child and treats as a request to end.
 */
export const STOP_SIGNALS: readonly NodeJS.Signals[] = [
  "SIGTERM",
  "SIGINT",
  "SIGHUP",
];

/**
 * Maps a signal name to its operating-system number.
 *
 * @param signal - Signal name.
 * @returns {number} Signal number, or 0 for a name the table lacks.
 */
export function signalNumber(signal: NodeJS.Signals): number {
  return (
    (osConstants.signals as Record<string, number | undefined>)[signal] ?? 0
  );
}

/** A watch over the stop signals for one supervising loop. */
export type StopWatch = {
  /** The first stop signal received, if any. */
  readonly stopped: () => NodeJS.Signals | undefined;
  /** Sets what receives each stop signal while a child runs, or clears it. */
  readonly forwardTo: (
    forward: ((signal: NodeJS.Signals) => void) | undefined,
  ) => void;
  /** Waits `ms`, ending early on a stop signal; the signal when stopped. */
  readonly sleep: (ms: number) => Promise<NodeJS.Signals | undefined>;
  readonly dispose: () => void;
};

/**
 * Listens for the stop signals until disposed. The listeners keep the process
 * alive through a signal, so the loop decides how it ends.
 *
 * @returns {StopWatch} The watch.
 */
export function watchStopSignals(): StopWatch {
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
  return {
    stopped: () => stopSignal,
    forwardTo: (next) => {
      forward = next;
    },
    sleep: (ms) =>
      stopSignal !== undefined
        ? Promise.resolve(stopSignal)
        : new Promise<NodeJS.Signals | undefined>((resolve) => {
            const timer = setTimeout(() => {
              wake = undefined;
              resolve(undefined);
            }, ms);
            wake = () => {
              clearTimeout(timer);
              wake = undefined;
              resolve(stopSignal);
            };
          }),
    dispose: () => {
      for (const [signal, handler] of handlers) {
        process.removeListener(signal, handler);
      }
    },
  };
}
