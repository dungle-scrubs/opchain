import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The real helper, compiled once with the test-only dry-run flag, so no test
// reaches a keychain API.
const canCompile =
  process.platform === "darwin" &&
  spawnSync("xcrun", ["--find", "swiftc"], { stdio: "ignore" }).status === 0;

const REF = "op://Infra/item/password";
let root = "";
let helper = "";
let bin = "";

// A stand-in opchain: checks it was given a pipe on fd 3 and not on stdout,
// logs its arguments, then acts as the test asks.
const FAKE_OPCHAIN = `#!/usr/bin/env bash
set -eu
{ printf 'args %s\\n' "$*"; [[ -p /dev/fd/3 ]] && echo 'fd3 pipe'; [[ -p /dev/stdout ]] || echo 'stdout not pipe'; } >> "$FAKE_LOG"
[[ "\${FAKE_EXIT:-0}" == 0 ]] || exit "$FAKE_EXIT"
if [[ -n "\${FAKE_DESCENDANT:-}" ]]; then
  sleep 30 >&3 &
  printf '%s\\n' "$!" > "$FAKE_DESCENDANT"
fi
if [[ -n "\${FAKE_BIG:-}" ]]; then
  head -c 1048576 /dev/zero | tr '\\0' x >&3
  exit 0
fi
if [[ -n "\${FAKE_HANG:-}" ]]; then
  printf '%s\\n' "$$" > "$FAKE_HANG"
  exec sleep 30
fi
printf '%s' "\${FAKE_VALUE-fixture-keychain-password
}" >&3
`;

beforeAll(() => {
  if (!canCompile) {
    return;
  }
  root = mkdtempSync(join(tmpdir(), "opchain-unlock-"));
  bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "opchain"), FAKE_OPCHAIN);
  chmodSync(join(bin, "opchain"), 0o755);
  helper = join(root, "unlock-keychain");
  const compiled = spawnSync(
    "xcrun",
    [
      "swiftc",
      "-O",
      "-suppress-warnings",
      "-D",
      "UNLOCK_KEYCHAIN_DRY_RUN",
      "-o",
      helper,
      join(process.cwd(), "scripts/unlock-keychain.swift"),
    ],
    { encoding: "utf8" },
  );
  expect(compiled.status, compiled.stderr).toBe(0);
}, 180_000);

afterAll(() => {
  if (root !== "") {
    rmSync(root, { recursive: true, force: true });
  }
});

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    FAKE_LOG: join(root, `log-${Math.random()}`),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    ...extra,
  };
}

function run(extra: Record<string, string> = {}, args = ["/no/keychain", REF]) {
  const e = env(extra);
  const result = spawnSync(helper, args, {
    encoding: "utf8",
    env: e,
    timeout: 20_000,
  });
  const log = existsSync(e.FAKE_LOG ?? "")
    ? readFileSync(e.FAKE_LOG ?? "", "utf8")
    : "";
  return { ...result, log };
}

function alive(pidFile: string): boolean {
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!canCompile)("unlock-keychain helper", () => {
  test("reads the value through opchain's relay on a pipe at fd 3", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    // op read's trailing newline is dropped.
    expect(r.stdout).toBe("read 25 bytes\n");
    expect(r.log).toContain(`args primary --read --value-fd 3 op read ${REF}`);
    expect(r.log).toContain("fd3 pipe");
    expect(r.log).toContain("stdout not pipe");
    expect(r.stdout + r.stderr).not.toContain("fixture-keychain-password");
  });

  test("kills the relay's group, so a descendant holding the pipe cannot stall the read", () => {
    const pidFile = join(root, "descendant.pid");
    const started = Date.now();
    const r = run({ FAKE_DESCENDANT: pidFile });
    expect(r.status, r.stderr).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(pidFile)).toBe(false);
  });

  test("a failed relay is a failure", () => {
    const r = run({ FAKE_EXIT: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "opchain could not read the signing-keychain password",
    );
  });

  test("an empty value is refused", () => {
    const r = run({ FAKE_VALUE: "\n" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no signing-keychain password arrived");
  });

  test("a reference that is not op:// is refused before opchain runs", () => {
    const r = run({}, ["/no/keychain", "Infra/item"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("usage:");
    expect(r.log).toBe("");
  });

  test("a missing opchain is a failure", () => {
    const r = spawnSync(helper, ["/no/keychain", REF], {
      encoding: "utf8",
      env: { ...env(), PATH: "/usr/bin:/bin" },
      timeout: 20_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("could not start opchain");
  });

  test("a value over 4096 bytes is refused", () => {
    const r = run({ FAKE_VALUE: "x".repeat(5000) });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("too long");
  });

  test("a relay writing far more than a pipe holds is refused, not waited on", () => {
    const started = Date.now();
    const r = run({ FAKE_BIG: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("too long");
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("a relay that never finishes is stopped at the deadline", () => {
    const relayFile = join(root, "relay-deadline.pid");
    const started = Date.now();
    const r = run({ FAKE_HANG: relayFile });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("opchain did not finish within 3 s");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(relayFile)).toBe(false);
  });

  test("the dry run is compiled in, never switched on at run time", () => {
    const source = readFileSync(
      join(process.cwd(), "scripts/unlock-keychain.swift"),
      "utf8",
    );
    expect(source).toContain("#if UNLOCK_KEYCHAIN_DRY_RUN");
    expect(source).not.toContain("environment[");
  });

  test("the helper stops the relay and exits when the release script dies", async () => {
    const relayFile = join(root, "relay-orphan.pid");
    const helperFile = join(root, "helper-orphan.pid");
    // sh starts the helper, records its pid, then becomes a sleep we kill.
    const parent = spawn(
      "sh",
      [
        "-c",
        `"$0" /no/keychain ${REF} & echo $! > "$1"; exec sleep 30`,
        helper,
        helperFile,
      ],
      { env: env({ FAKE_HANG: relayFile }), stdio: "ignore" },
    );
    const deadline = Date.now() + 10_000;
    while (!existsSync(relayFile) && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    parent.kill("SIGKILL");
    const gone = Date.now() + 5_000;
    while ((alive(relayFile) || alive(helperFile)) && Date.now() < gone) {
      await Bun.sleep(50);
    }
    expect(alive(relayFile)).toBe(false);
    expect(alive(helperFile)).toBe(false);
  });

  for (const [signal, status] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const) {
    test(`${signal} while the relay runs kills its group and exits ${status}`, async () => {
      const relayFile = join(root, `relay-${signal}.pid`);
      const descendantFile = join(root, `descendant-${signal}.pid`);
      const child = spawn(helper, ["/no/keychain", REF], {
        env: env({ FAKE_DESCENDANT: descendantFile, FAKE_HANG: relayFile }),
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve) => {
        child.on("exit", (code) => resolve(code));
      });
      const deadline = Date.now() + 10_000;
      while (!existsSync(relayFile) && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      child.kill(signal);
      expect(await exited).toBe(status);
      expect(alive(relayFile)).toBe(false);
      expect(alive(descendantFile)).toBe(false);
    });
  }
});
