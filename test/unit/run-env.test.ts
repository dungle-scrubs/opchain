import { describe, expect, test } from "bun:test";

import { planRunEnv, stripTokenArgs } from "../../src/op/run-env.ts";

/** The stripped `op` arguments for a run, or a failure when it is not one. */
function stripped(opArgs: readonly string[]): readonly string[] {
  const plan = planRunEnv(opArgs);
  if (plan.kind !== "run") {
    throw new Error(`not a run: ${plan.kind}`);
  }
  return stripTokenArgs(plan);
}

describe("planRunEnv", () => {
  test("splits a run at the first separator", () => {
    expect(planRunEnv(["run", "--", "node", "--", "x"])).toEqual({
      kind: "run",
      opRun: ["run", "--"],
      program: ["node", "--", "x"],
    });
  });
  test("strips the token from the run program environment", () => {
    expect(stripped(["run", "--", "node", "app.js"])).toEqual([
      "run",
      "--",
      "/usr/bin/env",
      "-u",
      "OP_SERVICE_ACCOUNT_TOKEN",
      "OP_BIOMETRIC_UNLOCK_ENABLED=false",
      "node",
      "app.js",
    ]);
  });
  test("inserts after only the first separator, preserving flags and program arguments", () => {
    expect(
      stripped([
        "run",
        "--env-file",
        ".env.op",
        "--",
        "pnpm",
        "dev",
        "--",
        "--port",
        "3000",
      ]),
    ).toEqual([
      "run",
      "--env-file",
      ".env.op",
      "--",
      "/usr/bin/env",
      "-u",
      "OP_SERVICE_ACCOUNT_TOKEN",
      "OP_BIOMETRIC_UNLOCK_ENABLED=false",
      "pnpm",
      "dev",
      "--",
      "--port",
      "3000",
    ]);
  });
  test("recognizes run after global op flags", () => {
    expect(stripped(["--account", "acme", "run", "--", "true"])).toEqual([
      "--account",
      "acme",
      "run",
      "--",
      "/usr/bin/env",
      "-u",
      "OP_SERVICE_ACCOUNT_TOKEN",
      "OP_BIOMETRIC_UNLOCK_ENABLED=false",
      "true",
    ]);
  });
  test("requires a separator before the program", () => {
    expect(planRunEnv(["run", "printenv"])).toEqual({ kind: "no-separator" });
  });
  test("does not insert env without a program", () => {
    expect(planRunEnv(["run", "--"])).toEqual({ kind: "no-program" });
  });
  test("leaves vault list alone", () => {
    expect(planRunEnv(["vault", "list"])).toEqual({ kind: "not-run" });
  });
  test("leaves read alone", () => {
    expect(planRunEnv(["read", "op://V/I/f"])).toEqual({ kind: "not-run" });
  });
  test("leaves other commands with separators alone", () => {
    expect(planRunEnv(["item", "get", "X", "--", "y"])).toEqual({
      kind: "not-run",
    });
  });
});
