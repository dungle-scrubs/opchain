import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeAutoReadWriteConfig } from "../helpers/write-opchain-config.ts";

const OP_FIXTURE = join(process.cwd(), "test/fixtures/bin/op");
const SECURITY_FIXTURE = join(process.cwd(), "test/fixtures/bin/security");

type Run = {
  readonly calls: () => readonly string[];
  readonly dir: string;
  readonly exited: Promise<{ status: number | null; stderr: string }>;
  readonly proc: ChildProcess;
  readonly stderr: () => string;
};

// Every supervised opchain a test starts; one a failed assertion left running
// gets SIGTERM, which stops its loop and program too.
const started: ChildProcess[] = [];

afterEach(async () => {
  for (const proc of started.splice(0)) {
    if (proc.exitCode === null && proc.signalCode === null) {
      const closed = new Promise((resolve) => proc.once("close", resolve));
      proc.kill("SIGTERM");
      await closed;
    }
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
    await sleep(25);
  }
  throw new Error("condition never held");
}

/**
 * Starts `opchain primary --read --supervise op run -- sh -c <script>` with
 * the fake op, which runs the program itself in place of a real read.
 */
function startSupervised(
  script: string,
  secondMs: number,
  extraEnv: Record<string, string> = {},
): Run {
  const dir = mkdtempSync(join(tmpdir(), "opchain-supervise-"));
  writeAutoReadWriteConfig(dir);
  const callsLog = join(dir, "op-calls.log");
  const proc = spawn(
    process.execPath,
    [
      "run",
      "src/index.ts",
      "primary",
      "--read",
      "--supervise",
      "op",
      "run",
      "--",
      "sh",
      "-c",
      script,
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DIR: dir,
        HOME: dir,
        OPCHAIN_OP_PATH: OP_FIXTURE,
        OPCHAIN_SECURITY_PATH: SECURITY_FIXTURE,
        OPCHAIN_TEST_OP_CALLS_LOG: callsLog,
        OPCHAIN_TEST_OP_RUN_EXEC: "1",
        OPCHAIN_TEST_SECURITY_TOKEN: "fake-token-123",
        OPCHAIN_TEST_SUPERVISE_SECOND_MS: String(secondMs),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  started.push(proc);
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  proc.stdout?.resume();
  const exited = new Promise<{ status: number | null; stderr: string }>(
    (resolve) => {
      proc.once("close", (status) => resolve({ status, stderr }));
    },
  );
  return {
    calls: () =>
      existsSync(callsLog)
        ? readFileSync(callsLog, "utf8").trim().split("\n")
        : [],
    dir,
    exited,
    proc,
    stderr: () => stderr,
  };
}

// The program counts its starts in $DIR/starts and, from its third start on,
// stays up until SIGTERM, which it answers with exit 0.
const FAILS_TWICE = `
printf '%s\\n' "\${OP_SERVICE_ACCOUNT_TOKEN:-absent}" >> "$DIR/starts"
if [ "$(wc -l < "$DIR/starts")" -ge 3 ]; then
  trap 'exit 0' TERM
  touch "$DIR/up"
  while :; do sleep 0.1; done
fi
exit 1
`;

describe("op run --supervise", () => {
  test("restarts a failing program on the same read, keeps the token out, and stops on SIGTERM", async () => {
    const run = startSupervised(FAILS_TWICE, 10);
    await waitUntil(() => existsSync(join(run.dir, "up")), 20_000);

    expect(run.calls()).toEqual(["run"]);
    expect(readFileSync(join(run.dir, "starts"), "utf8")).toBe(
      "absent\nabsent\nabsent\n",
    );
    expect(run.stderr()).toMatch(
      /^opchain --supervise: the program exited with 1 after \d+s; restarting in 30s\.$/m,
    );
    expect(run.stderr()).toContain("restarting in 60s.");

    run.proc.kill("SIGTERM");
    const { status } = await run.exited;
    expect(status).toBe(0);
    expect(run.calls()).toEqual(["run"]);
  }, 30_000);

  test("a stop while waiting to restart ends at once", async () => {
    const run = startSupervised("exit 3", 1_000);
    await waitUntil(() => run.stderr().includes("restarting in 30s"), 20_000);
    const stoppedAt = Date.now();
    run.proc.kill("SIGTERM");
    const { status } = await run.exited;
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    expect(status).toBe(143);
    expect(run.calls()).toEqual(["run"]);
  }, 30_000);

  test("a failed read waits before the next read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "opchain-supervise-fails-"));
    const failsFile = join(dir, "fails");
    writeFileSync(failsFile, "2\n");
    const run = startSupervised(FAILS_TWICE.replace("-ge 3", "-ge 1"), 10, {
      OPCHAIN_TEST_OP_RUN_FAILS_FILE: failsFile,
    });
    await waitUntil(() => existsSync(join(run.dir, "up")), 20_000);

    expect(run.calls()).toEqual(["run", "run", "run"]);
    expect(run.stderr()).toContain("Too many requests");
    expect(run.stderr()).toMatch(
      /^opchain --supervise: op run ended with 1 after \d+s; reading again in 30s\.$/m,
    );
    expect(run.stderr()).toContain("reading again in 60s.");

    run.proc.kill("SIGTERM");
    expect((await run.exited).status).toBe(0);
  }, 30_000);

  test("reads the secrets again after the program has failed for 6 h", async () => {
    // One policy second is 1 ms here, so 6 h of failing takes about 22 s.
    const run = startSupervised("exit 1", 1);
    await waitUntil(() => run.calls().length >= 2, 60_000);
    expect(run.stderr()).toContain("reading the secrets again.");
    run.proc.kill("SIGTERM");
    await run.exited;
  }, 90_000);

  test("refuses an op command other than run, and a run with no program", () => {
    const dir = mkdtempSync(join(tmpdir(), "opchain-supervise-refuse-"));
    writeAutoReadWriteConfig(dir);
    const env = {
      ...process.env,
      HOME: dir,
      OPCHAIN_OP_PATH: OP_FIXTURE,
      OPCHAIN_SECURITY_PATH: SECURITY_FIXTURE,
      OPCHAIN_TEST_SECURITY_TOKEN: "fake-token-123",
    };
    const notRun = spawnSync(
      process.execPath,
      ["run", "src/index.ts", "primary", "--supervise", "op", "vault", "list"],
      { cwd: process.cwd(), encoding: "utf8", env },
    );
    expect(notRun.status).toBe(1);
    expect(notRun.stderr).toBe("--supervise applies only to op run.\n");

    const noProgram = spawnSync(
      process.execPath,
      [
        "run",
        "src/index.ts",
        "primary",
        "--pass-token",
        "--supervise",
        "op",
        "run",
      ],
      { cwd: process.cwd(), encoding: "utf8", env },
    );
    expect(noProgram.status).toBe(1);
    expect(noProgram.stderr).toContain("--supervise needs the program after");
  });
});
