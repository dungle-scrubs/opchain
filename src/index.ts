import { runCli } from "./cli/runtime.ts";
import { SUPERVISE_CHILD_COMMAND } from "./op/supervise.ts";
import { runSuperviseChild } from "./op/supervise-child.ts";

export { runCli as main };

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  // `--supervise` starts this binary again inside `op run` as its loop; that
  // run never reaches the CLI, its config or the Keychain.
  const exitCode =
    argv[0] === SUPERVISE_CHILD_COMMAND
      ? await runSuperviseChild(argv.slice(1))
      : await runCli(argv);
  process.exit(exitCode);
}
