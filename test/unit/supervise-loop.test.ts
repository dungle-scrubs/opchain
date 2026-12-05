import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

import { type OpChildResult, superviseOpRun } from "../../src/commands/op.ts";

const REFUSED: OpChildResult = {
  exitCode: 1,
  ok: true,
  stderrBytes: 0,
  stdoutBytes: 0,
  timedOut: false,
};

describe("superviseOpRun", () => {
  test("a stop that arrives during a synchronous token lookup starts no further op run", async () => {
    let runs = 0;
    let reads = 0;
    const result = await superviseOpRun(
      () => ["run"],
      {},
      async () => {
        reads += 1;
        // A Keychain lookup run with spawnSync: the signal arrives while the
        // event loop is blocked, so its handler runs only afterwards.
        spawnSync("sh", ["-c", "kill -TERM $PPID; sleep 0.05"]);
        return { ok: true, value: {} };
      },
      1,
      async () => {
        runs += 1;
        return REFUSED;
      },
    );
    expect(reads).toBe(1);
    expect(runs).toBe(1);
    expect(result).toEqual({ ...REFUSED, exitCode: 143 });
  });
});
