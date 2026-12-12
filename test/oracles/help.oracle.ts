/**
 * buildProgram renders the root CLI's supported help flags.
 *
 *   opchain -h           // → the help flags, no help subcommand
 *   opchain --help       // → the same
 *
 * Commander can advertise a command that opchain's dispatcher never runs.
 * For every supported root help request, the displayed help must offer
 * both flags and no help command (docs/reference.md:25 and Kevin,
 * GitHub dungle-scrubs, 2026-12-12). Check the parser and rendered text
 * together, across debug modes. Other help wording can change freely.
 */
import { observeErrors } from "./observe.ts";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { parseCliOptions } from "../../src/cli/options.ts";
import { buildProgram } from "../../src/cli/program.ts";

oracleProperty({
  id: "help",
  work: { ratio: 1.02 },
  owns: ["src/cli/program.ts#buildProgram"],
  law: {
    statement:
      "For every root help request, advertise -h and --help with no help command.",
    authority:
      "docs/reference.md:25 and Kevin (GitHub dungle-scrubs), 2026-12-12",
    limits: "Root help in default, text and JSON debug modes.",
  },
  histories: {
    enumerated: [
      [],
      ["--debug"],
      ["--debug", "--debug-format", "json"],
    ].flatMap((prefix) =>
      [["-h"], ["--help"]].map((flag) => [...prefix, ...flag]),
    ),
  },
  label: (args) => args.join(" "),
  model: () => ({ requested: true, flags: true, command: false }),
  driver: observeErrors<string[]>((args, observe) => {
    const text = buildProgram().helpInformation();
    observe("help", {
      requested: parseCliOptions(args).help,
      flags: /-h,\s+--help\b/.test(text),
      command: /^\s*help(?:\s|$)/m.test(text),
    });
  }),
  check: (_, t, e) => differs("help", "help", t[0]?.value, e) ?? pass,
  calibrations: [
    {
      name: "advertised unsupported command",
      history: { enumerated: 0 },
      law: "help",
      corrupt: () => [
        {
          checkpoint: "help",
          value: { requested: true, flags: true, command: true },
        },
      ],
    },
  ],
});
