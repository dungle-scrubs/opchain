/**
 * createExpiryTracker must preserve completed edits while scanning.
 * The expiry handlers must reject malformed commands before changing state.
 *
 *   expires add op://V/A/key twice     // → one v/A
 *   scan overlaps an add of v/B        // → v/A and v/B
 *   scan overlaps removal of v/A       // → no v/A
 *   remove v/A beside v/C              // → keep v/C
 *   expires remove v/A/extra           // → exit 1, unchanged list
 *
 * Which records belong in a scan that finishes after another writer?
 * Only add and remove change membership. For every successful edit, the
 * saved and listed pairs must reflect the edit after the scan, even if
 * the scan reports a conflict. Vault and item IDs identify a record
 * (reference, Expiry tracking). Titles and order do not decide membership.
 *
 * For every malformed removal or trailing execution flag, reject the
 * request and leave the records untouched (reference, op-execution flags).
 * Decision by Kevin (GitHub dungle-scrubs), 2026-12-12: require one
 * nonempty pair and preserve successful edits across scans.
 *
 * A set predicts the pairs. An in-memory disk and a lookup callback let
 * an edit finish inside a scan without races between test processes.
 * The check reads the saved IDs and the list after the edit and the scan.
 * This covers valid item metadata, not provider errors or date parsing.
 */
import { files } from "./fixture.ts";
import { observeErrors } from "./observe.ts";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { vi } from "vitest";
import {
  resolveExpiryStatePath,
  resolveConfigPath,
} from "../../src/cli/paths.ts";
import { parseCliOptions } from "../../src/cli/options.ts";
import { findCommandDispatch } from "../../src/cli/routes.ts";
import { createExpiryTracker } from "../../src/expires/tracker.ts";
import * as items from "../../src/op/item-json.ts";
import { renderOpchainConfig } from "../helpers/write-opchain-config.ts";
import { createCliOptions } from "../helpers/create-cli-options.ts";

const authority =
  "docs/reference.md:18-21,29,269 and Kevin (GitHub dungle-scrubs), 2026-12-12";
const metadata = (id: string) => ({
  ok: true as const,
  value: {
    id,
    title: id,
    vault: { id: "v", name: "V" },
    expires_at: "2099-01-01T00:00:00Z",
  },
});
const state = resolveExpiryStatePath("primary");
function view() {
  const result = createExpiryTracker("primary").list();
  const stored = JSON.parse(files.get(state) ?? "null");
  return {
    saved: stored?.trackedItems
      .map(
        (i: { vaultUuid: string; itemUuid: string }) =>
          `${i.vaultUuid}/${i.itemUuid}`,
      )
      .sort(),
    listed: result.ok
      ? result.value.lines.map((line) => line.split(" ")[0]).sort()
      : result.error,
  };
}
function start() {
  files.clear();
  files.set(
    resolveConfigPath(),
    renderOpchainConfig({
      identities: {
        primary: {
          defaultMode: "auto",
          profiles: { read: "read" },
          vaults: ["V"],
        },
      },
    }),
  );
  const tracker = createExpiryTracker("primary");
  const lookup = vi
    .spyOn(items, "readOpItemJson")
    .mockImplementation((_, id) => metadata(id));
  const add = (id: string) => tracker.add("fixture", `op://V/${id}/key`);
  return { tracker, lookup, add };
}
const actions = ["add", "remove", "repeat"] as const;
const schedules = [false, true].flatMap((neighbor) =>
  actions.flatMap((edit) =>
    ["before", "during", "after"].map((when) => ({ edit, when, neighbor })),
  ),
);
oracleProperty({
  id: "membership",
  owns: ["src/expires/tracker.ts#createExpiryTracker"],
  law: {
    statement:
      "For every successful edit the saved and listed pairs reflect that edit even across a scan.",
    authority,
    limits:
      "One scan, one edit, one identity, valid metadata. A concurrent scan may report a conflict.",
  },
  histories: {
    enumerated: schedules,
    states: ["before", "during", "after", "add", "remove", "repeat"],
  },
  label: (p) => `${p.edit} ${p.when}${p.neighbor ? " beside C" : ""}`,
  reached: (p) => [p.when, p.edit],
  model: ({ edit, neighbor }) => {
    const ids = new Set(["v/A"]);
    if (neighbor) ids.add("v/C");
    if (edit === "remove") ids.delete("v/A");
    else ids.add(edit === "add" ? "v/B" : "v/A");
    const pairs = [...ids].sort();
    return { saved: pairs, listed: pairs };
  },
  driver: observeErrors(({ when, edit, neighbor }, observe) => {
    const { tracker, lookup, add } = start();
    try {
      observe("seed", add("A").ok && (!neighbor || add("C").ok));
      const change = () => {
        const result =
          edit === "remove"
            ? tracker.remove("v", "A")
            : add(edit === "add" ? "B" : "A");
        observe("edit", result.ok);
        observe("edited", view());
      };
      if (when === "before") change();
      if (when === "during")
        lookup.mockImplementationOnce((_, id) => {
          change();
          return metadata(id);
        });
      const scan = tracker.scan(createCliOptions(), "fixture", 14);
      observe(
        "scan",
        scan.ok || (when === "during" && /changed|conflict/i.test(scan.error)),
      );
      if (when === "after") change();
      observe("final", view());
    } finally {
      lookup.mockRestore();
    }
  }),
  check: (_, trace, expected) => {
    for (const key of ["seed", "edit", "edited", "scan", "final"]) {
      const failure = differs(
        key,
        "membership",
        trace.find((o) => o.checkpoint === key)?.value,
        key === "edited" || key === "final" ? expected : true,
      );
      if (failure) return failure;
    }
    return pass;
  },
  calibrations: [
    {
      name: "forgot the added item",
      law: "membership",
      history: { enumerated: 0 },
      corrupt: (t) =>
        t.map((o) =>
          o.checkpoint === "final"
            ? { ...o, value: { saved: ["v/A"], listed: ["v/A"] } }
            : o,
        ),
    },
  ],
});

const flags = [
  ["--read"],
  ["--write"],
  ["--profile", "read"],
  ["--value-fd", "5"],
  ["--supervise"],
  ["--allow-reveal"],
  ["--pass-token"],
  ["--allow-env-token"],
];
const requests = [
  ["list"],
  ["remove", "v/A"],
  ["scan"],
  ["add", "op://V/B/key"],
  ...[
    [],
    ["v"],
    ["v/"],
    ["/A"],
    ["v/A/extra"],
    ["v/A/"],
    ["v/ "],
    [" /A"],
    ["v/A", "v/B"],
  ].map((parts) => ["remove", ...parts]),
  ...flags.flatMap((flag) =>
    [["list"], ["remove", "v/A"], ["add", "op://V/B/key"], ["scan"]].map(
      (args) => [...args, ...flag],
    ),
  ),
];
function valid(args: string[]) {
  return (
    (args.length === 1 && (args[0] === "list" || args[0] === "scan")) ||
    (args.length === 2 &&
      args[0] === "add" &&
      args[1]?.startsWith("op://") === true) ||
    (args.length === 2 &&
      args[0] === "remove" &&
      /^[^/\s]+\/[^/\s]+$/.test(args[1] ?? ""))
  );
}
oracleProperty({
  id: "arguments",
  owns: [
    "src/commands/expires-remove.ts#runExpiresRemove",
    "src/commands/expires-list.ts#runExpiresList",
    "src/commands/expires-add.ts#runExpiresAdd",
    "src/commands/expires-scan.ts#runExpiresScan",
  ],
  law: {
    statement:
      "For every malformed removal or trailing op flag the command exits 1 without changing the records.",
    authority,
    limits: "One valid starting record and the documented execution flags.",
  },
  histories: { enumerated: requests, states: ["valid", "invalid"] },
  label: (p) => p.join(" "),
  reached: (p) => [valid(p) ? "valid" : "invalid"],
  model: (args) => {
    const remove = valid(args) && args[0] === "remove";
    return {
      exit: valid(args) ? 0 : 1,
      ids: remove
        ? []
        : valid(args) && args[0] === "add"
          ? ["v/A", "v/B"]
          : ["v/A"],
      unchanged: !valid(args) || args[0] === "list",
    };
  },
  driver: observeErrors(async (args, observe) => {
    const { lookup, add } = start();
    try {
      add("A");
      const before = files.get(state);
      const route = findCommandDispatch(
        parseCliOptions(["primary", "expires", ...args]),
      );
      const result = route ? await route.handler(route.request) : undefined;
      observe("result", {
        exit: route ? result?.exitCode : 1,
        ids: view().saved,
        unchanged: before === files.get(state),
      });
    } finally {
      lookup.mockRestore();
    }
  }),
  check: (_, t, e) => differs("result", "arguments", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "valid removal ignored",
      law: "arguments",
      history: { enumerated: 1 },
      corrupt: () => [
        {
          checkpoint: "result",
          value: { exit: 0, ids: ["v/A"], unchanged: true },
        },
      ],
    },
  ],
});
