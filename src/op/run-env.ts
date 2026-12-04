import { describeOpCommand } from "./reveal-guard.ts";

/** `op run [flags] -- <program...>`, split at the first `--`. */
export type SplitRun = {
  /** `run` and its flags, up to and including the first `--`. */
  readonly opRun: readonly string[];
  readonly program: readonly [string, ...string[]];
};

/** How `op run` arguments are prepared for the delegated child. */
export type RunEnvPlan =
  | { readonly kind: "not-run" }
  | { readonly kind: "no-separator" }
  | { readonly kind: "no-program" }
  | ({ readonly kind: "run" } & SplitRun);

/**
 * What the program's environment loses and gains unless `--pass-token`: no
 * service-account token, and the 1Password app integration turned off, so a
 * program that calls `op` itself fails instead of raising the desktop
 * CLI-access prompt.
 */
export const STRIPPED_TOKEN_VARIABLE = "OP_SERVICE_ACCOUNT_TOKEN";
export const APP_INTEGRATION_OFF = {
  name: "OP_BIOMETRIC_UNLOCK_ENABLED",
  value: "false",
} as const;

/** What a plain `op run` starts in front of the program, unless `--pass-token`. */
const TOKEN_STRIP_PREFIX: readonly string[] = [
  "/usr/bin/env",
  "-u",
  STRIPPED_TOKEN_VARIABLE,
  `${APP_INTEGRATION_OFF.name}=${APP_INTEGRATION_OFF.value}`,
];

/**
 * Splits `op run` arguments at the first `--` into op's part and the program.
 *
 * @param opArgs - Arguments passed after the `op` token.
 * @returns {RunEnvPlan} The plan for this command.
 */
export function planRunEnv(opArgs: readonly string[]): RunEnvPlan {
  if (describeOpCommand(opArgs) !== "run") {
    return { kind: "not-run" };
  }
  const separatorIndex = opArgs.indexOf("--");
  if (separatorIndex === -1) {
    return { kind: "no-separator" };
  }
  const [command, ...args] = opArgs.slice(separatorIndex + 1);
  if (command === undefined) {
    return { kind: "no-program" };
  }
  return {
    kind: "run",
    opRun: opArgs.slice(0, separatorIndex + 1),
    program: [command, ...args],
  };
}

/**
 * The `op run` arguments that start the program through `/usr/bin/env`,
 * which drops `OP_SERVICE_ACCOUNT_TOKEN` and turns off the 1Password app
 * integration, so a program that calls `op` itself fails instead of raising
 * the desktop CLI-access prompt.
 *
 * @param run - The split `op run`.
 * @returns {readonly string[]} The `op` arguments.
 */
export function stripTokenArgs(run: SplitRun): readonly string[] {
  return [...run.opRun, ...TOKEN_STRIP_PREFIX, ...run.program];
}
