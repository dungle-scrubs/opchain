/**
 * The supervisor schedules program exits and failed reads independently.
 * This checks recordExit, recordFailedRead, nextStart and refreshDue.
 *
 *   three short exits                // → 30s, 60s, 120s
 *   then a ten-minute run            // → 30s
 *   two slow read failures           // → 30s, 60s
 *   backoff ends at six hours        // → refresh instead of restart
 *   wake after the refresh deadline  // → refresh now
 *
 * What resets a long streak? For every sequence of exits, a run lasting
 * at least ten minutes starts the delay schedule over. For every series
 * of read failures, even slow ones, the delay keeps doubling to 30 min.
 * For every failing stretch, the six-hour deadline wins ties and a late
 * wake must trigger refresh (docs/reference.md, Supervised op run).
 *
 * A table gives the waits by position since recovery. The driver records
 * each actual delay. Separately compare a scheduled start and a wake
 * against an absolute deadline. Generated histories vary the time unit,
 * the starting instant and run lengths, with exact boundaries every run.
 * This tests the policy, not OS signal delivery, timers or process creation.
 */
import { observeErrors } from "./observe.ts";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
  INITIAL_SUPERVISE_STATE,
  recordExit,
  recordFailedRead,
  nextStart,
  refreshDue,
} from "../../src/op/supervise.ts";

const authority = "docs/reference.md:160-176 and test/unit/supervise.test.ts";
type Sequence = { origin: number; scale: number; durations: number[] };
type Timeline = {
  origin: number;
  scale: number;
  active: boolean;
  elapsed: number;
  delay: number;
};
const waits = [30, 60, 120, 240, 480, 960, 1800];
const scale = fc.integer({ min: 1, max: 1000 });
const origin = fc.integer({ min: 0, max: 1_000_000 });
const sequences = fc.record({
  scale,
  origin,
  durations: fc.array(fc.integer({ min: 0, max: 1200 }), {
    minLength: 1,
    maxLength: 24,
  }),
});
const streak = [0, 1, 1, 1, 1, 1, 1, 1, 599, 600, 601];
const sequenceHistories = {
  arbitrary: sequences,
  runs: 100,
  fixedSeeds: [1212],
  states: ["instant", "below", "exact", "above", "long streak"],
  constructed: [
    {
      name: "recovery",
      enters: ["instant", "below", "exact", "above", "long streak"],
      build: (p: Sequence) => ({ ...p, durations: streak }),
    },
  ],
};
function states({ durations }: Sequence) {
  return [
    ["instant", 0],
    ["below", 599],
    ["exact", 600],
    ["above", 601],
  ]
    .flatMap(([name, n]) =>
      durations.includes(Number(n)) ? [String(name)] : [],
    )
    .concat(
      durations.some(
        (_, i) =>
          durations.slice(i, i + 7).length === 7 &&
          durations.slice(i, i + 7).every((d) => d < 600),
      )
        ? ["long streak"]
        : [],
    );
}
function series(p: Sequence, kind: "exit" | "read") {
  let state = INITIAL_SUPERVISE_STATE,
    now = p.origin;
  return p.durations.map((duration) => {
    const end = now + duration * p.scale;
    const event =
      kind === "read"
        ? recordFailedRead(state, end, p.scale)
        : recordExit(state, now, end, p.scale);
    now = end + event.delayMs;
    state = event.state;
    return { delay: event.delayMs, since: state.failingSinceMs };
  });
}
oracleProperty({
  id: "recovery",
  owns: ["src/op/supervise.ts#recordExit"],
  law: {
    statement:
      "For every program exit double the delay up to 30 minutes, restarting the schedule after at least 600 seconds.",
    authority,
    limits:
      "Up to 24 exits, 0 to 1200 seconds per run. Refresh is checked separately.",
  },
  histories: sequenceHistories,
  reached: states,
  model: (p) => {
    let since = p.origin,
      now = p.origin;
    return p.durations.map((d, i) => {
      now += d * p.scale;
      if (d >= 600) since = now;
      const index =
        i -
        Math.max(
          0,
          p.durations.slice(0, i + 1).findLastIndex((n) => n >= 600),
        );
      const delay = (waits[index] ?? 1800) * p.scale;
      now += delay;
      return { delay, since };
    });
  },
  driver: observeErrors((p, observe) => observe("exits", series(p, "exit"))),
  check: (_, t, e) => differs("exits", "recovery", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "forgot recovery",
      law: "recovery",
      history: { constructed: "recovery" },
      corrupt: (_, p) => [{ checkpoint: "exits", value: seriesOfDelays(p) }],
    },
  ],
});
function seriesOfDelays(p: Sequence) {
  return p.durations.map((_, i) => ({
    delay: (waits[i] ?? 1800) * p.scale,
    since: p.origin + (p.durations[0] ?? 0) * p.scale,
  }));
}
oracleProperty({
  id: "read",
  owns: ["src/op/supervise.ts#recordFailedRead"],
  law: {
    statement:
      "For every series of failed reads the schedule advances to its cap regardless of duration.",
    authority,
    limits: "Up to 24 reads, 0 to 1200 seconds per attempt.",
  },
  histories: sequenceHistories,
  reached: states,
  model: seriesOfDelays,
  driver: observeErrors((p, observe) => observe("reads", series(p, "read"))),
  check: (_, t, e) => differs("reads", "read", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "slow read resets the delay",
      law: "read",
      history: { constructed: "recovery" },
      corrupt: (_, p) => [
        {
          checkpoint: "reads",
          value: seriesOfDelays(p).map((a, i) =>
            i === 9 ? { ...a, delay: 30 * p.scale } : a,
          ),
        },
      ],
    },
  ],
});
const timeline = fc.record({
  origin,
  scale,
  active: fc.boolean(),
  elapsed: fc.integer({ min: 0, max: 24000 }),
  delay: fc.constantFrom(...waits),
});
const edges = [
  ["early", 19799],
  ["tie", 19800],
  ["shorten", 19801],
  ["due", 21600],
  ["late", 21601],
] as const;
oracleProperty({
  id: "deadline",
  work: { ratio: 1.13 },
  owns: ["src/op/supervise.ts#nextStart", "src/op/supervise.ts#refreshDue"],
  law: {
    statement:
      "For every pending restart, refresh at six hours or immediately if overdue, including a delayed wake.",
    authority,
    limits: "Whole seconds up to 24,000, measured between runs.",
  },
  histories: {
    arbitrary: timeline,
    runs: 100,
    fixedSeeds: [1212],
    states: ["idle", ...edges.map(([name]) => name)],
    constructed: [
      {
        name: "idle",
        enters: ["idle"],
        build: (p) => ({ ...p, active: false }),
      },
      ...edges.map(([name, elapsed]) => ({
        name,
        enters: [name],
        build: (p: Timeline) => ({
          ...p,
          active: true,
          delay: 1800,
          elapsed,
        }),
      })),
    ],
  },
  reached: (p) =>
    p.active
      ? edges
          .filter(([, n]) => n === p.elapsed && p.delay === 1800)
          .map(([name]) => name)
      : ["idle"],
  model: (p) => {
    const deadline = p.active ? 21600 : Infinity;
    const planned = p.elapsed + p.delay;
    return {
      next: {
        delayMs:
          (Math.max(p.elapsed, Math.min(deadline, planned)) - p.elapsed) *
          p.scale,
        refresh: deadline <= planned,
      },
      due: deadline <= p.elapsed,
    };
  },
  driver: observeErrors((p, observe) => {
    const state = p.active
      ? recordExit(INITIAL_SUPERVISE_STATE, p.origin, p.origin, p.scale).state
      : INITIAL_SUPERVISE_STATE;
    const now = p.origin + p.elapsed * p.scale;
    observe("plan", {
      next: nextStart(state, now, p.delay * p.scale, p.scale),
      due: refreshDue(state, now, p.scale),
    });
  }),
  check: (_, t, e) => differs("plan", "deadline", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "restart on a tie",
      law: "deadline",
      history: { constructed: "tie" },
      corrupt: (_, p) => [
        {
          checkpoint: "plan",
          value: {
            next: { delayMs: p.delay * p.scale, refresh: false },
            due: false,
          },
        },
      ],
    },
  ],
});
