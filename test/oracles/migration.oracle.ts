/**
 * migrate-v1 previews and writes the same effective settings. The next
 * command must be able to load them. This covers runMigrateV1, the legacy
 * reader, the plan and applyMigrationPlan.
 *
 *   projects_dir=~/dev + migrate-v1 --dry-run  // → <home>/dev, no files
 *   read_account= + migrate-v1                 // → exit 1, no files
 *   migrate-v1 twice                           // → guarded retry, no rollback
 *
 * Missing settings have defaults. An explicit blank is different. For every
 * supported import, preview must show the effective mappings, path and days
 * without writing. For every apply, valid settings reload with those values
 * and the state reader sees an empty primary list. Blank required settings
 * fail before either target appears.
 * For every guarded retry, both targets stay untouched and the event reports
 * no rollback. A lock failure after writing the config does require rollback.
 * See MIGRATION.md (dry-run, apply, guard and debug telemetry), and Kevin
 * (GitHub dungle-scrubs), 2026-12-12, on blanks and effective defaults.
 *
 * A finite product varies home, relative, absolute and omitted paths, both
 * account mappings and threshold. The driver uses an in-memory disk, the
 * command handler and the normal config reader. No legacy expiry records,
 * concurrent migrations or operating-system failures beyond a held lock.
 */
import { files } from "./fixture.ts";
import { observeErrors } from "./observe.ts";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { vi } from "vitest";
import {
  resolveConfigPath,
  resolveExpiryStatePath,
  resolveLegacyConfigPath,
} from "../../src/cli/paths.ts";
import * as telemetry from "../../src/cli/telemetry.ts";
import { runMigrateV1 } from "../../src/commands/migrate.ts";
import { loadConfig } from "../../src/config/load-config.ts";
import { loadExpiryState } from "../../src/expires/state.ts";
import { createCliOptions } from "../helpers/create-cli-options.ts";

const authority =
  "MIGRATION.md:19-31,42-69,100-103, docs/reference.md:224-228, Kevin (GitHub dungle-scrubs), 2026-12-12";
const limits = "Synthetic single-machine settings, no legacy expiry records.";
const config = resolveConfigPath(),
  state = resolveExpiryStatePath("primary");
const paths = ["dev", "/work", "~", "~/work", undefined, '~/my "team"'];
const complete = paths.flatMap((path) =>
  [true, false].flatMap((accounts) =>
    [true, false].map((days) => ({ path, accounts, days })),
  ),
);
type Settings = (typeof complete)[number];
const blanks = [
  "projects_dir",
  "read_account",
  "write_account",
  "expires_threshold",
];
const base =
  "projects_dir=dev\nread_account=r\nwrite_account=w\nexpires_threshold=7";
function legacy(p: Settings) {
  return [
    p.path === undefined ? "" : `projects_dir=${p.path}`,
    p.accounts ? "read_account=r\nwrite_account=w" : "",
    p.days ? "expires_threshold=7" : "",
  ].join("\n");
}
function effective(p: Settings) {
  const path = p.path ?? "~/dev";
  return {
    path: path.replace(/^~(?=\/|$)/, "/fixture"),
    days: p.days ? 7 : 14,
    read: p.accounts ? "r" : "opchain-read",
    write: p.accounts ? "w" : "opchain-write",
  };
}
function reset(text: string) {
  files.clear();
  files.set(resolveLegacyConfigPath(), text);
}
function migrate(...trailingArgs: string[]) {
  return runMigrateV1({
    kind: "top",
    options: createCliOptions({ debug: true }),
    trailingArgs,
  });
}
async function capture(apply: () => Promise<void>) {
  const log = vi
    .spyOn(telemetry, "writeTelemetry")
    .mockImplementation(() => {});
  try {
    await apply();
    return log.mock.calls.find(([, e]) => e.name === "migration.apply")?.[1]
      .attributes.rollback_performed;
  } finally {
    log.mockRestore();
  }
}
oracleProperty({
  id: "preview",
  owns: [
    "src/migrate/plan.ts#buildMigrationPlan",
    "src/commands/migrate.ts#runMigrateV1",
  ],
  law: {
    statement:
      "For every supported input dry-run shows the effective settings without writing.",
    authority,
    limits,
  },
  histories: { enumerated: complete, states: ["default", "home", "literal"] },
  label: (p) => JSON.stringify(p),
  reached: (p) => [
    p.path === undefined
      ? "default"
      : p.path.startsWith("~")
        ? "home"
        : "literal",
  ],
  model: (p) => {
    const v = effective(p);
    return {
      exit: 0,
      unchanged: true,
      lines: [
        `Map ${v.read} -> primary.read`,
        `Map ${v.write} -> primary.write`,
        `Set defaults.projects_dir -> ${v.path}`,
        `Set defaults.expires_threshold_days -> ${v.days}`,
      ],
    };
  },
  driver: observeErrors(async (p, observe) => {
    const text = legacy(p);
    reset(text);
    await capture(async () => {
      const r = await migrate("--dry-run");
      observe("preview", {
        exit: r.exitCode,
        unchanged:
          files.size === 1 && files.get(resolveLegacyConfigPath()) === text,
        lines: r.stdout
          .split("\n")
          .filter((s) => /^(Map |Set defaults\.)/.test(s)),
      });
    });
  }),
  check: (_, t, e) => differs("preview", "preview", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "preview wrote output",
      history: { enumerated: 0 },
      law: "preview",
      corrupt: (t) =>
        t.map((o) => ({
          ...o,
          value: { ...Object(o.value), unchanged: false },
        })),
    },
  ],
});
oracleProperty({
  id: "reload",
  owns: [
    "src/migrate/plan.ts#buildMigrationPlan",
    "src/migrate/load-legacy-config.ts#loadLegacyConfig",
    "src/migrate/apply.ts#applyMigrationPlan",
  ],
  law: {
    statement:
      "For every apply, valid settings reload as planned and blanks fail before writing.",
    authority,
    limits,
  },
  histories: {
    enumerated: [...complete, ...blanks],
    states: ["blank", "valid"],
  },
  label: (p) => JSON.stringify(p),
  reached: (p) => [typeof p === "string" ? "blank" : "valid"],
  model: (p) =>
    typeof p === "string"
      ? { exit: 1, wroteConfig: false, state: null, loaded: null }
      : {
          exit: 0,
          wroteConfig: true,
          state: { identity: "primary", trackedItems: [], version: 1 },
          loaded: effective(p),
        },
  driver: observeErrors(async (p, observe) => {
    reset(typeof p === "string" ? `${p}=` : legacy(p));
    await capture(async () => {
      const result = await migrate();
      const c = await loadConfig(config);
      const profiles = c.ok ? c.value.identities.primary?.profiles : undefined;
      observe("apply", {
        exit: result.exitCode,
        wroteConfig: files.has(config),
        state: files.has(state) ? loadExpiryState(state) : null,
        loaded: c.ok
          ? {
              path: c.value.defaults.projectsDir,
              days: c.value.defaults.expiresThresholdDays,
              read: profiles?.read?.keychainAccount,
              write: profiles?.write?.keychainAccount,
            }
          : null,
      });
    });
  }),
  check: (_, t, e) => differs("apply", "reload", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "missing state",
      law: "reload",
      history: { enumerated: 0 },
      corrupt: (t) =>
        t.map((o) => ({
          ...o,
          value: { ...Object(o.value), state: null },
        })),
    },
  ],
});
oracleProperty({
  id: "rollback",
  owns: [
    "src/migrate/apply.ts#applyMigrationPlan",
    "src/commands/migrate.ts#runMigrateV1",
  ],
  law: {
    statement:
      "For every guarded retry or held state lock, preserve existing files and report rollback only when an output was undone.",
    authority,
    limits,
  },
  histories: {
    enumerated: ["lock", "config", "state", "both"],
    states: ["guard", "rollback"],
  },
  label: (p) => p,
  reached: (p) => [p === "lock" ? "rollback" : "guard"],
  model: (p) => ({ exit: 1, unchanged: true, rollback: p === "lock" }),
  driver: observeErrors(async (p, observe) => {
    reset(base);
    if (p === "lock") files.set(`${state}.lock`, "held");
    if (p === "config" || p === "both") files.set(config, "old settings");
    if (p === "state" || p === "both") files.set(state, "old records");
    const before = new Map(files);
    let exit: number | undefined;
    const rollback = await capture(async () => {
      exit = (await migrate()).exitCode;
    });
    observe("refusal", {
      exit,
      unchanged:
        files.size === before.size &&
        [...before].every(([k, v]) => files.get(k) === v),
      rollback,
    });
  }),
  check: (_, t, e) => differs("refusal", "rollback", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "forgot the rollback",
      law: "rollback",
      history: { enumerated: 0 },
      corrupt: () => [
        {
          checkpoint: "refusal",
          value: { exit: 1, unchanged: true, rollback: false },
        },
      ],
    },
  ],
});
