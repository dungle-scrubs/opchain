import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../helpers/run-cli.ts";
import { writeAutoReadWriteConfig } from "../helpers/write-opchain-config.ts";

const OP_FIXTURE = join(process.cwd(), "test/fixtures/bin/op");
const OP_SIGNALS_FIXTURE = join(process.cwd(), "test/fixtures/bin/op-signals");
const SECURITY_FIXTURE = join(process.cwd(), "test/fixtures/bin/security");
const ENTRY = join(process.cwd(), "src/index.ts");

type Run = {
  /** Each `op` call: its first argument and when it started, in ms. */
  readonly calls: () => readonly { arg: string; atMs: number }[];
  readonly dir: string;
  readonly exited: Promise<number | null>;
  readonly proc: ChildProcess;
  readonly stderr: () => string;
};

// Every supervised opchain a test starts, and its temp directory. One a failed
// assertion left running gets SIGTERM, which stops its loop and program too.
const started: { proc: ChildProcess; dir: string }[] = [];

afterEach(async () => {
  for (const { proc, dir } of started.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = new Promise((resolve) => proc.once("close", resolve));
      proc.kill("SIGTERM");
      await closed;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(check: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await sleep(50);
  }
  throw new Error("condition never held");
}

/**
 * Registers a started process for cleanup and collects its stderr and exit.
 */
function track(
  proc: ChildProcess,
  dir: string,
): { readonly exited: Promise<number | null>; readonly stderr: () => string } {
  started.push({ proc, dir });
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  proc.stdout?.resume();
  return {
    exited: new Promise((resolve) => proc.once("close", resolve)),
    stderr: () => stderr,
  };
}

/**
 * Starts `opchain primary --read --supervise op run -- sh -c <script>` with a
 * fake op. The default fake runs the program itself in place of a real read;
 * `op-signals` runs it as a child and forwards stop signals, as op does.
 */
function startSupervised(
  script: string,
  secondMs: number,
  options: {
    readonly env?: Record<string, string>;
    readonly op?: string;
    readonly cwd?: string;
    /** opchain flags after `--read`, such as `--pass-token`. */
    readonly flags?: readonly string[];
  } = {},
): Run {
  const dir = mkdtempSync(join(tmpdir(), "opchain-supervise-"));
  writeAutoReadWriteConfig(dir);
  const callsLog = join(dir, "op-calls.log");
  const proc = spawn(
    process.execPath,
    [
      // Like the compiled binary, which is built without .env autoloading.
      "--no-env-file",
      "run",
      ENTRY,
      "primary",
      "--read",
      ...(options.flags ?? []),
      "--supervise",
      "op",
      "run",
      "--",
      "sh",
      "-c",
      script,
    ],
    {
      cwd: options.cwd ?? process.cwd(),
      env: {
        ...process.env,
        DIR: dir,
        HOME: dir,
        OPCHAIN_OP_PATH: options.op ?? OP_FIXTURE,
        OPCHAIN_SECURITY_PATH: SECURITY_FIXTURE,
        OPCHAIN_TEST_OP_CALLS_LOG: callsLog,
        OPCHAIN_TEST_OP_RUN_EXEC: "1",
        OPCHAIN_TEST_SECURITY_TOKEN: "fake-token-123",
        OPCHAIN_TEST_SUPERVISE_SECOND_MS: String(secondMs),
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const { exited, stderr } = track(proc, dir);
  return {
    calls: () =>
      existsSync(callsLog)
        ? readFileSync(callsLog, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const [arg = "", at = "0"] = line.split(" ");
              return { arg, atMs: Number.parseFloat(at) * 1000 };
            })
        : [],
    dir,
    exited,
    proc,
    stderr,
  };
}

// Counts its starts in $DIR/starts with the token it sees and, from its
// third start on, stays up until a stop signal: TERM exits 42, INT 43, HUP 44.
const FAILS_TWICE = `
printf '%s\\n' "\${OP_SERVICE_ACCOUNT_TOKEN:-absent}" >> "$DIR/starts"
if [ "$(wc -l < "$DIR/starts")" -ge 3 ]; then
  trap 'exit 42' TERM
  trap 'exit 43' INT
  trap 'exit 44' HUP
  touch "$DIR/up"
  while :; do sleep 0.1; done
fi
exit 1
`;

const up = (run: Run) => () => existsSync(join(run.dir, "up"));

describe("op run --supervise", () => {
  test("restarts a failing program on the same read, without the token", async () => {
    const run = startSupervised(FAILS_TWICE, 10);
    await waitUntil(up(run), 20_000);

    expect(run.calls().map((call) => call.arg)).toEqual(["run"]);
    expect(readFileSync(join(run.dir, "starts"), "utf8")).toBe(
      "absent\nabsent\nabsent\n",
    );
    const lines = run.stderr().trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^opchain --supervise: the program exited with 1 after \d+s; restarting in 30s\.$/,
    );
    expect(lines[1]).toMatch(
      /^opchain --supervise: the program exited with 1 after \d+s; restarting in 60s\.$/,
    );
    expect(run.stderr()).not.toContain("fake-token-123");
    // The lines carry no program argument.
    expect(run.stderr()).not.toContain("wc -l");
  }, 30_000);

  test("restarts a program that exits 0, on the same read", async () => {
    const run = startSupervised(
      `echo x >> "$DIR/starts"; if [ "$(wc -l < "$DIR/starts")" -ge 3 ]; then touch "$DIR/up"; trap 'exit 0' TERM; while :; do sleep 0.1; done; fi; exit 0`,
      10,
    );
    await waitUntil(up(run), 20_000);
    expect(run.calls().map((call) => call.arg)).toEqual(["run"]);
    expect(run.stderr()).toMatch(
      /the program exited with 0 after \d+s; restarting in 30s\.$/m,
    );
  }, 30_000);

  test("a stop while waiting to read again ends at once with 128 plus the signal", async () => {
    const failsDir = mkdtempSync(join(tmpdir(), "opchain-fails-stop-"));
    const failsFile = join(failsDir, "n");
    writeFileSync(failsFile, "5\n");
    const run = startSupervised("exit 0", 1_000, {
      env: { OPCHAIN_TEST_OP_RUN_FAILS_FILE: failsFile },
    });
    await waitUntil(
      () => run.stderr().includes("reading again in 30s"),
      20_000,
    );
    const stoppedAt = Date.now();
    run.proc.kill("SIGHUP");
    expect(await run.exited).toBe(129);
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    rmSync(failsDir, { recursive: true, force: true });
  }, 30_000);

  test("a stop while the token is being got again ends supervision without starting the program", async () => {
    const failsDir = mkdtempSync(join(tmpdir(), "opchain-token-stop-"));
    const failsFile = join(failsDir, "n");
    writeFileSync(failsFile, "1\n");
    // Each token lookup takes 3 s; the delay after the refused read is 30 ms.
    const run = startSupervised('touch "$DIR/up"; exec sleep 60', 1, {
      env: {
        OPCHAIN_TEST_OP_RUN_FAILS_FILE: failsFile,
        OPCHAIN_TEST_SECURITY_SLEEP_MS: "3000",
      },
    });
    await waitUntil(
      () => run.stderr().includes("reading again in 30s"),
      20_000,
    );
    await sleep(1_000);
    run.proc.kill("SIGTERM");
    expect(await run.exited).toBe(143);
    expect(run.calls().map((call) => call.arg)).toEqual(["run"]);
    expect(existsSync(join(run.dir, "up"))).toBe(false);
    rmSync(failsDir, { recursive: true, force: true });
  }, 30_000);

  for (const [signal, status] of [
    ["SIGTERM", 42],
    ["SIGINT", 43],
    ["SIGHUP", 44],
  ] as const) {
    test(`${signal} reaches the program through op, and opchain exits with its code`, async () => {
      const run = startSupervised(FAILS_TWICE, 10, { op: OP_SIGNALS_FIXTURE });
      await waitUntil(up(run), 20_000);
      run.proc.kill(signal);
      expect(await run.exited).toBe(status);
      expect(readFileSync(join(run.dir, "starts"), "utf8")).toBe(
        "absent\nabsent\nabsent\n",
      );
    }, 30_000);
  }

  test("a program a signal ends is logged with the signal and its status", async () => {
    const run = startSupervised(
      `touch "$DIR/up"; [ -e "$DIR/again" ] && { trap 'exit 0' TERM; while :; do sleep 0.1; done; }; touch "$DIR/again"; kill -TERM $$`,
      10,
    );
    await waitUntil(up(run), 20_000);
    await waitUntil(() => run.stderr().includes("restarting"), 20_000);
    expect(run.stderr()).toMatch(
      /^opchain --supervise: the program was ended by SIGTERM \(143\) after \d+s; restarting in 30s\.$/m,
    );
  }, 30_000);

  test("with --pass-token, the program keeps the token", async () => {
    const run = startSupervised(
      `printf '%s\\n' "\${OP_SERVICE_ACCOUNT_TOKEN:-absent}" > "$DIR/seen"; touch "$DIR/up"; trap 'exit 0' TERM; while :; do sleep 0.1; done`,
      10,
      { flags: ["--pass-token"] },
    );
    await waitUntil(up(run), 20_000);
    expect(readFileSync(join(run.dir, "seen"), "utf8")).toBe(
      "fake-token-123\n",
    );
  }, 30_000);

  test("a stop while waiting to restart ends at once with 128 plus the signal", async () => {
    const run = startSupervised("exit 3", 1_000, { op: OP_SIGNALS_FIXTURE });
    await waitUntil(() => run.stderr().includes("restarting in 30s"), 20_000);
    const stoppedAt = Date.now();
    run.proc.kill("SIGTERM");
    expect(await run.exited).toBe(143);
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
  }, 30_000);

  test("a failed read waits out the delays before the next read, whatever op's exit code", async () => {
    const failsDir = mkdtempSync(join(tmpdir(), "opchain-fails-"));
    const failsFile = join(failsDir, "n");
    writeFileSync(failsFile, "2\n");
    const run = startSupervised(FAILS_TWICE.replace("-ge 3", "-ge 1"), 10, {
      env: {
        OPCHAIN_TEST_OP_RUN_FAILS_FILE: failsFile,
        // The child's old refresh code: without the child's mark it is a failed read.
        OPCHAIN_TEST_OP_RUN_FAIL_CODE: "75",
      },
    });
    await waitUntil(up(run), 20_000);

    const calls = run.calls();
    expect(calls.map((call) => call.arg)).toEqual(["run", "run", "run"]);
    const [first, second, third] = calls.map((call) => call.atMs);
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(300);
    expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(600);
    expect(run.stderr()).toMatch(
      /^opchain --supervise: op run ended with 75 after \d+s; reading again in 30s\.$/m,
    );
    expect(run.stderr()).toMatch(/reading again in 60s\.$/m);
    rmSync(failsDir, { recursive: true, force: true });
  }, 30_000);

  test("a slow failed read still counts as a failure, so the next delay doubles", async () => {
    const failsDir = mkdtempSync(join(tmpdir(), "opchain-slow-fails-"));
    const failsFile = join(failsDir, "n");
    writeFileSync(failsFile, "2\n");
    // At 1 ms per second a 10 min run lasts 600 ms; each refusal takes 700 ms.
    const run = startSupervised(FAILS_TWICE.replace("-ge 3", "-ge 1"), 1, {
      env: {
        OPCHAIN_TEST_OP_RUN_FAILS_FILE: failsFile,
        OPCHAIN_TEST_OP_RUN_FAIL_AFTER: "0.7",
      },
    });
    await waitUntil(up(run), 20_000);
    expect(run.stderr()).toMatch(/reading again in 30s\.$/m);
    expect(run.stderr()).toMatch(/reading again in 60s\.$/m);
    rmSync(failsDir, { recursive: true, force: true });
  }, 30_000);

  test("each read gets the token again, and a token that cannot be got is a failed read", async () => {
    const work = mkdtempSync(join(tmpdir(), "opchain-token-rotate-"));
    const tokenFile = join(work, "token");
    const failsFile = join(work, "n");
    const tokensLog = join(work, "tokens");
    writeFileSync(tokenFile, "old-token\n");
    writeFileSync(failsFile, "1\n");
    // 30 policy seconds is 600 ms here, time enough to change the token.
    const run = startSupervised(FAILS_TWICE.replace("-ge 3", "-ge 1"), 20, {
      env: {
        OPCHAIN_TEST_OP_RUN_FAILS_FILE: failsFile,
        OPCHAIN_TEST_OP_RUN_TOKENS_LOG: tokensLog,
        OPCHAIN_TEST_SECURITY_TOKEN_FILE: tokenFile,
      },
    });
    // The first read is refused; then the Keychain item goes away.
    await waitUntil(() => existsSync(tokensLog), 20_000);
    rmSync(tokenFile);
    await waitUntil(
      () => run.stderr().includes("could not get the token"),
      20_000,
    );
    // The token is replaced; the next read uses it.
    writeFileSync(tokenFile, "new-token\n");
    await waitUntil(up(run), 20_000);

    expect(readFileSync(tokensLog, "utf8")).toBe("old-token\nnew-token\n");
    expect(run.stderr()).toMatch(
      /^opchain --supervise: op run ended with 1 after \d+s; reading again in 30s\.$/m,
    );
    expect(run.stderr()).toMatch(
      /^opchain --supervise: could not get the token \(.+\); reading again in 60s\.$/m,
    );
    expect(run.stderr()).not.toContain("old-token");
    expect(run.stderr()).not.toContain("new-token");
    rmSync(work, { recursive: true, force: true });
  }, 60_000);

  test("reads the secrets again only after the program has failed for 6 h", async () => {
    // One policy second is 1 ms here, so 6 h of failing takes 21.6 s.
    // Each start of the program notes when it began, on the fixture's clock.
    const run = startSupervised(
      `perl -MTime::HiRes=time -e 'printf "%.6f\\n", time' >> "$DIR/starts"; exit 1`,
      1,
    );
    await waitUntil(() => run.calls().length >= 2, 60_000);
    const [first, second] = run.calls().map((call) => call.atMs);
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(21_600);
    // No start of the program on the first read comes after the 6 h mark.
    const starts = readFileSync(join(run.dir, "starts"), "utf8")
      .trim()
      .split("\n")
      .map((line) => Number.parseFloat(line) * 1000)
      .filter((atMs) => atMs < (second ?? 0));
    expect(starts.length).toBeGreaterThan(5);
    for (const atMs of starts) {
      expect(atMs - (first ?? 0)).toBeLessThan(21_600);
    }
    expect(run.stderr()).toMatch(
      /^opchain --supervise: the program exited with 1 after \d+s; it will have failed for 6h, so reading the secrets again in \d+m\.$/m,
    );
    expect(run.stderr()).not.toContain("op run ended");
  }, 90_000);

  test("a .env in the working directory does not put the token in the program's environment", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opchain-dotenv-"));
    writeFileSync(
      join(cwd, ".env"),
      "OP_SERVICE_ACCOUNT_TOKEN=from-dotenv\nDOTENV_MARKER=from-dotenv\n",
    );
    const run = startSupervised(
      `printf '%s %s %s\\n' "\${OP_SERVICE_ACCOUNT_TOKEN:-absent}" "\${DOTENV_MARKER:-absent}" "\${OP_BIOMETRIC_UNLOCK_ENABLED:-unset}" > "$DIR/seen"; touch "$DIR/up"; trap 'exit 0' TERM; while :; do sleep 0.1; done`,
      10,
      { cwd },
    );
    await waitUntil(up(run), 20_000);
    // No token, nothing else from the .env, and the app integration off.
    expect(readFileSync(join(run.dir, "seen"), "utf8")).toBe(
      "absent absent false\n",
    );
    rmSync(cwd, { recursive: true, force: true });
  }, 30_000);

  test("refuses an op command other than run, and a run with no program, before reading", () => {
    const dir = mkdtempSync(join(tmpdir(), "opchain-supervise-refuse-"));
    writeAutoReadWriteConfig(dir);
    const opchain = (args: readonly string[]) =>
      runCli(["primary", ...args], {
        HOME: dir,
        OPCHAIN_OP_PATH: OP_FIXTURE,
        OPCHAIN_SECURITY_PATH: SECURITY_FIXTURE,
        // Written by every op call, before the fixture answers any command.
        OPCHAIN_TEST_OP_LOG: join(dir, "op-calls.log"),
        OPCHAIN_TEST_SECURITY_TOKEN: "fake-token-123",
      });

    // An identity-like word is never taken for the internal command.
    const identityLike = runCli(
      ["__supervise-child", "--read", "op", "vault", "list"],
      {
        HOME: dir,
      },
    );
    expect(identityLike.stderr).not.toContain("internal command line");

    const notRun = opchain(["--supervise", "op", "vault", "list"]);
    expect(notRun.status).toBe(1);
    expect(notRun.stderr).toBe("--supervise applies only to op run.\n");

    for (const args of [
      ["--read", "--supervise", "op", "run", "--"],
      ["--read", "--supervise", "op", "run", "--", ""],
      ["--read", "--pass-token", "--supervise", "op", "run"],
    ]) {
      const refused = opchain(args);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("--supervise needs the program after");
    }
    expect(existsSync(join(dir, "op-calls.log"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the supervise child", () => {
  /** Starts `opchain --supervise-child` directly with a fake token in its environment. */
  function startChild(
    args: readonly string[],
    options: { readonly cwd?: string; readonly path?: string } = {},
  ): {
    readonly exited: Promise<number | null>;
    readonly proc: ChildProcess;
    readonly stderr: () => string;
  } {
    const dir = mkdtempSync(join(tmpdir(), "opchain-supervise-child-"));
    const proc = spawn(
      process.execPath,
      ["run", ENTRY, "--supervise-child", ...args],
      {
        cwd: options.cwd ?? process.cwd(),
        env: {
          ...process.env,
          DIR: dir,
          OP_SERVICE_ACCOUNT_TOKEN: "fake-token-123",
          ...(options.path === undefined ? {} : { PATH: options.path }),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return { ...track(proc, dir), proc };
  }

  test("with --token pass, the program keeps the token", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-token-pass-"));
    const child = startChild([
      "--second-ms",
      "10",
      "--refresh-file",
      join(out, "mark"),
      "--token",
      "pass",
      "--",
      "sh",
      "-c",
      `printf '%s\\n' "\${OP_SERVICE_ACCOUNT_TOKEN:-absent}" > "${out}/seen"; kill -TERM $PPID; sleep 1`,
    ]);
    expect(await child.exited).toBe(143);
    expect(readFileSync(join(out, "seen"), "utf8")).toBe("fake-token-123\n");
    rmSync(out, { recursive: true, force: true });
  }, 30_000);

  test("a child that wakes past the 6 h mark reads again without starting the program", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-late-wake-"));
    const child = startChild([
      "--second-ms",
      "1",
      "--refresh-file",
      join(out, "mark"),
      "--token",
      "strip",
      "--",
      "sh",
      "-c",
      `echo start >> "${out}/starts"; exit 1`,
    ]);
    const startCount = () =>
      readFileSync(join(out, "starts"), "utf8").trim().split("\n").length;
    // At 1 ms per second, the 30 min delay lasts 1.8 s; suspend the child in it
    // until well past the 6 h mark (21.6 s after the first start).
    await waitUntil(() => child.stderr().includes("restarting in 30m"), 20_000);
    child.proc.kill("SIGSTOP");
    let before: number;
    try {
      before = startCount();
      await sleep(23_000);
    } finally {
      child.proc.kill("SIGCONT");
    }
    expect(await child.exited).toBe(0);
    expect(startCount()).toBe(before);
    expect(
      child
        .stderr()
        .match(
          /^opchain --supervise: the program has failed for \d+[smh]; reading the secrets again now instead of restarting\.$/gm,
        ),
    ).toHaveLength(1);
    expect(existsSync(join(out, "mark"))).toBe(true);
    rmSync(out, { recursive: true, force: true });
  }, 60_000);

  test("an executable file with no #! line runs through /bin/sh", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-no-shebang-"));
    const script = join(out, "script");
    writeFileSync(
      script,
      `echo "ran $1" > "${out}/seen"\nkill -TERM $PPID\nsleep 1\n`,
      {
        mode: 0o755,
      },
    );
    const child = startChild([
      "--second-ms",
      "10",
      "--refresh-file",
      join(out, "mark"),
      "--token",
      "strip",
      "--",
      script,
      "arg",
    ]);
    expect(await child.exited).toBe(143);
    expect(readFileSync(join(out, "seen"), "utf8")).toBe("ran arg\n");
    rmSync(out, { recursive: true, force: true });
  }, 30_000);

  test("a bare name with no #! line runs the file on PATH, not one in the working directory", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-no-shebang-path-"));
    const bin = join(out, "bin");
    const cwd = join(out, "cwd");
    mkdirSync(bin);
    mkdirSync(cwd);
    const body = (which: string) =>
      `echo ${which} > "${out}/seen"\nkill -TERM $PPID\nsleep 1\n`;
    writeFileSync(join(bin, "noshebang-prog"), body("from-path"), {
      mode: 0o755,
    });
    writeFileSync(join(cwd, "noshebang-prog"), body("from-cwd"), {
      mode: 0o755,
    });
    const child = startChild(
      [
        "--second-ms",
        "10",
        "--refresh-file",
        join(out, "mark"),
        "--token",
        "strip",
        "--",
        "noshebang-prog",
      ],
      { cwd, path: `${bin}:${process.env.PATH ?? ""}` },
    );
    expect(await child.exited).toBe(143);
    expect(readFileSync(join(out, "seen"), "utf8")).toBe("from-path\n");
    rmSync(out, { recursive: true, force: true });
  }, 30_000);

  test("a no-#! program found through a PATH entry starting with - is run as a file, not read as an option", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-no-shebang-dash-"));
    mkdirSync(join(out, "-bin"));
    writeFileSync(
      join(out, "-bin", "dash-prog"),
      `echo ran > "${out}/seen"\nkill -TERM $PPID\nsleep 1\n`,
      { mode: 0o755 },
    );
    // A relative PATH entry resolves to -bin/dash-prog, which sh would read as options.
    const child = startChild(
      [
        "--second-ms",
        "10",
        "--refresh-file",
        join(out, "mark"),
        "--token",
        "strip",
        "--",
        "dash-prog",
      ],
      { cwd: out, path: `-bin:${process.env.PATH ?? ""}` },
    );
    expect(await child.exited).toBe(143);
    expect(readFileSync(join(out, "seen"), "utf8")).toBe("ran\n");
    rmSync(out, { recursive: true, force: true });
  }, 30_000);

  test("a no-#! program found through a symlinked PATH entry ending in .. is the file the kernel finds", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-no-shebang-symlink-"));
    mkdirSync(join(out, "a", "b", "real"), { recursive: true });
    symlinkSync(join(out, "a", "b", "real"), join(out, "link"));
    const body = (which: string) =>
      `echo ${which} > "${out}/seen"\nkill -TERM $PPID\nsleep 1\n`;
    // The kernel resolves link/.. to a/b; folding the .. by text gives out.
    writeFileSync(join(out, "a", "b", "sym-prog"), body("kernel"), {
      mode: 0o755,
    });
    writeFileSync(join(out, "sym-prog"), body("lexical"), { mode: 0o755 });
    const child = startChild(
      [
        "--second-ms",
        "10",
        "--refresh-file",
        join(out, "mark"),
        "--token",
        "strip",
        "--",
        "sym-prog",
      ],
      { path: `${join(out, "link")}/..:${process.env.PATH ?? ""}` },
    );
    expect(await child.exited).toBe(143);
    expect(readFileSync(join(out, "seen"), "utf8")).toBe("kernel\n");
    rmSync(out, { recursive: true, force: true });
  }, 30_000);

  test("a program that cannot start is logged with 127, and the refresh mark's folder is made again", async () => {
    const out = mkdtempSync(join(tmpdir(), "opchain-not-started-"));
    // The mark's folder does not exist, as after the system's temp cleanup.
    const mark = join(out, "gone", "refresh");
    const child = startChild([
      "--second-ms",
      "1",
      "--refresh-file",
      mark,
      "--token",
      "strip",
      "--",
      join(out, "no-such-program"),
    ]);
    expect(await child.exited).toBe(0);
    expect(child.stderr()).toMatch(
      /^opchain --supervise: the program could not start: ENOENT \(127\) after \d+s; restarting in 30s\.$/m,
    );
    expect(existsSync(mark)).toBe(true);
    rmSync(out, { recursive: true, force: true });
  }, 60_000);
});
