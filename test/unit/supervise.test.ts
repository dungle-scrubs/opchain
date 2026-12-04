import { describe, expect, test } from "bun:test";

import {
  formatDuration,
  INITIAL_SUPERVISE_STATE,
  nextStart,
  parseChildArgs,
  recordExit,
  recordFailedRead,
  refreshDue,
  SUPERVISE_CHILD_COMMAND,
  superviseArgs,
  superviseSecondMs,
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

describe("recordFailedRead", () => {
  test("never starts the backoff over, however long ago the last failure was", () => {
    let state = recordFailedRead(INITIAL_SUPERVISE_STATE, 0, SECOND).state;
    const later = recordFailedRead(state, 12 * MINUTE, SECOND);
    expect(later.delayMs).toBe(MINUTE);
    expect(later.state.failingSinceMs).toBe(0);
    state = later.state;
    expect(recordFailedRead(state, 5 * HOUR, SECOND).delayMs).toBe(2 * MINUTE);
  });

  test("starts the failing stretch at the first failed read", () => {
    const first = recordFailedRead(INITIAL_SUPERVISE_STATE, 7 * SECOND, SECOND);
    expect(first.state.failingSinceMs).toBe(7 * SECOND);
    expect(first.delayMs).toBe(30 * SECOND);
  });
});

describe("nextStart", () => {
  test("restarts after the backoff delay while the program has not failed long", () => {
    const state = recordExit(INITIAL_SUPERVISE_STATE, 0, SECOND, SECOND).state;
    expect(nextStart(state, SECOND, 30 * SECOND, SECOND)).toEqual({
      delayMs: 30 * SECOND,
      refresh: false,
    });
  });

  test("reads again at the 6 h mark itself when the delay would pass it", () => {
    const state = recordExit(INITIAL_SUPERVISE_STATE, 0, SECOND, SECOND).state;
    const endedMs = 6 * HOUR - 10 * MINUTE;
    expect(nextStart(state, endedMs, 30 * MINUTE, SECOND)).toEqual({
      delayMs: 10 * MINUTE,
      refresh: true,
    });
  });

  test("reads again at once when the program ends past the 6 h mark", () => {
    const state = recordExit(INITIAL_SUPERVISE_STATE, 0, SECOND, SECOND).state;
    expect(nextStart(state, 7 * HOUR, 30 * MINUTE, SECOND)).toEqual({
      delayMs: 0,
      refresh: true,
    });
  });

  test("never reads again for a program that has not failed", () => {
    expect(
      nextStart(INITIAL_SUPERVISE_STATE, 7 * HOUR, 30 * SECOND, SECOND),
    ).toEqual({ delayMs: 30 * SECOND, refresh: false });
  });
});

describe("refreshDue", () => {
  test("turns true at the 6 h mark of failing, as after a late wake", () => {
    const state = recordExit(INITIAL_SUPERVISE_STATE, 0, SECOND, SECOND).state;
    expect(refreshDue(state, 6 * HOUR - SECOND, SECOND)).toBe(false);
    expect(refreshDue(state, 6 * HOUR, SECOND)).toBe(true);
    expect(refreshDue(state, 9 * HOUR, SECOND)).toBe(true);
  });

  test("is false for a program that has not failed", () => {
    expect(refreshDue(INITIAL_SUPERVISE_STATE, 9 * HOUR, SECOND)).toBe(false);
  });
});

describe("formatDuration", () => {
  test("says seconds under 2 min, minutes under 2 h, else hours", () => {
    expect(formatDuration(30 * SECOND, SECOND)).toBe("30s");
    expect(formatDuration(16 * MINUTE, SECOND)).toBe("16m");
    expect(formatDuration(6 * HOUR, SECOND)).toBe("6h");
  });
});

describe("superviseArgs", () => {
  const self = ["/usr/local/bin/opchain"];

  test("starts the loop in front of the program, which strips the token", () => {
    expect(
      superviseArgs(
        {
          opRun: ["run", "--env-file", "a.env.op", "--"],
          program: ["node", "app.js"],
          passToken: false,
        },
        self,
        SECOND,
        "/tmp/mark/refresh",
      ),
    ).toEqual([
      "run",
      "--env-file",
      "a.env.op",
      "--",
      "/usr/local/bin/opchain",
      SUPERVISE_CHILD_COMMAND,
      "--second-ms",
      "1000",
      "--refresh-file",
      "/tmp/mark/refresh",
      "--token",
      "strip",
      "--",
      "node",
      "app.js",
    ]);
  });

  test("with --pass-token, tells the loop to keep the token, and keeps a program's own --", () => {
    expect(
      superviseArgs(
        { opRun: ["run", "--"], program: ["prog", "--", "x"], passToken: true },
        self,
        SECOND,
        "/tmp/mark/refresh",
      ),
    ).toEqual([
      "run",
      "--",
      "/usr/local/bin/opchain",
      SUPERVISE_CHILD_COMMAND,
      "--second-ms",
      "1000",
      "--refresh-file",
      "/tmp/mark/refresh",
      "--token",
      "pass",
      "--",
      "prog",
      "--",
      "x",
    ]);
  });
});

describe("parseChildArgs", () => {
  test("reads back what superviseArgs writes", () => {
    for (const passToken of [false, true]) {
      const run = {
        opRun: ["run", "--"],
        program: ["prog", "--", "x"] as const,
        passToken,
      };
      const self = ["/usr/local/bin/opchain"];
      const argv = superviseArgs(run, self, SECOND, "/tmp/mark/refresh");
      const childArgv = argv.slice(argv.indexOf(SUPERVISE_CHILD_COMMAND) + 1);
      expect(parseChildArgs(childArgv)).toEqual({
        secondMs: SECOND,
        refreshFile: "/tmp/mark/refresh",
        passToken,
        program: ["prog", "--", "x"],
      });
    }
  });

  test("refuses any other shape", () => {
    const good = [
      "--second-ms",
      "1000",
      "--refresh-file",
      "/m",
      "--token",
      "strip",
      "--",
      "p",
    ];
    expect(parseChildArgs(good)).not.toBeNull();
    expect(parseChildArgs(good.with(5, "keep"))).toBeNull();
    expect(parseChildArgs(good.with(3, ""))).toBeNull();
    expect(parseChildArgs(good.with(7, ""))).toBeNull();
    expect(parseChildArgs(good.slice(0, 7))).toBeNull();
    expect(parseChildArgs(good.with(4, "--pass"))).toBeNull();
  });
});

describe("superviseSecondMs", () => {
  test("is 1000 unless a run from source asks for 1 to 1000", () => {
    expect(superviseSecondMs(undefined)).toBe(1_000);
    expect(superviseSecondMs("10")).toBe(10);
    expect(superviseSecondMs("1")).toBe(1);
    expect(superviseSecondMs("0")).toBe(1_000);
    expect(superviseSecondMs("3000000")).toBe(1_000);
    expect(superviseSecondMs("x")).toBe(1_000);
  });

  test("is always 1000 in the compiled binary", () => {
    expect(superviseSecondMs("10", true)).toBe(1_000);
    expect(superviseSecondMs("1", true)).toBe(1_000);
  });
});
