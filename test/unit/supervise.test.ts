import { describe, expect, test } from "bun:test";

import {
  INITIAL_SUPERVISE_STATE,
  recordExit,
  shouldRefresh,
  SUPERVISE_CHILD_COMMAND,
  superviseArgs,
} from "../../src/op/supervise.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

describe("recordExit", () => {
  test("a short run waits 30 s first, then doubles up to 30 min", () => {
    let state = INITIAL_SUPERVISE_STATE;
    const delays: number[] = [];
    let now = 0;
    for (let index = 0; index < 9; index += 1) {
      const result = recordExit(state, now, now + SECOND, SECOND);
      state = result.state;
      delays.push(result.delayMs);
      now += SECOND + result.delayMs;
    }
    expect(delays).toEqual([
      30 * SECOND,
      MINUTE,
      2 * MINUTE,
      4 * MINUTE,
      8 * MINUTE,
      16 * MINUTE,
      30 * MINUTE,
      30 * MINUTE,
      30 * MINUTE,
    ]);
  });

  test("a run of 10 min or more starts the backoff over", () => {
    let state = recordExit(INITIAL_SUPERVISE_STATE, 0, SECOND, SECOND).state;
    state = recordExit(state, MINUTE, MINUTE + SECOND, SECOND).state;
    const afterHealthy = recordExit(state, 2 * MINUTE, 12 * MINUTE, SECOND);
    expect(afterHealthy.delayMs).toBe(30 * SECOND);
    expect(afterHealthy.state.failingSinceMs).toBe(12 * MINUTE);
  });

  test("the time unit scales every delay", () => {
    expect(recordExit(INITIAL_SUPERVISE_STATE, 0, 1, 10).delayMs).toBe(300);
  });
});

describe("shouldRefresh", () => {
  test("is false while the program has not failed", () => {
    expect(shouldRefresh(INITIAL_SUPERVISE_STATE, 7 * HOUR, SECOND)).toBe(
      false,
    );
  });

  test("turns true after 6 h of failing", () => {
    const state = recordExit(INITIAL_SUPERVISE_STATE, 0, SECOND, SECOND).state;
    expect(shouldRefresh(state, 6 * HOUR - SECOND, SECOND)).toBe(false);
    expect(shouldRefresh(state, 6 * HOUR + SECOND, SECOND)).toBe(true);
  });
});

describe("superviseArgs", () => {
  const self = ["/usr/local/bin/opchain"];

  test("puts the loop between the token strip and the program", () => {
    expect(
      superviseArgs(
        [
          "run",
          "--env-file",
          "a.env.op",
          "--",
          "/usr/bin/env",
          "-u",
          "OP_SERVICE_ACCOUNT_TOKEN",
          "OP_BIOMETRIC_UNLOCK_ENABLED=false",
          "node",
          "app.js",
        ],
        2,
        self,
        SECOND,
      ),
    ).toEqual([
      "run",
      "--env-file",
      "a.env.op",
      "--",
      "/usr/bin/env",
      "-u",
      "OP_SERVICE_ACCOUNT_TOKEN",
      "OP_BIOMETRIC_UNLOCK_ENABLED=false",
      "/usr/local/bin/opchain",
      SUPERVISE_CHILD_COMMAND,
      "--second-ms",
      "1000",
      "--",
      "node",
      "app.js",
    ]);
  });

  test("passes a program's own -- through untouched", () => {
    expect(
      superviseArgs(["run", "--", "prog", "--", "x"], 3, self, SECOND),
    ).toEqual([
      "run",
      "--",
      "/usr/local/bin/opchain",
      SUPERVISE_CHILD_COMMAND,
      "--second-ms",
      "1000",
      "--",
      "prog",
      "--",
      "x",
    ]);
  });
});
