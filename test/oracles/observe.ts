import type { OraclePropertyOptions } from "@tanstack/oracles";

type Driver<T> = OraclePropertyOptions<T, unknown>["driver"];

// These commands and policy functions return results for all modeled inputs.
// Record a thrown error as data so a law can reject it at its checkpoint.
export function observeErrors<T>(drive: Driver<T>): Driver<T> {
  return async (plan, observe) => {
    try {
      await drive(plan, observe);
    } catch (error) {
      observe(
        "unexpected error",
        error instanceof Error ? error.name : "unknown",
      );
    }
  };
}
