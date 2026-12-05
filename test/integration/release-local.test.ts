import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { strict as assert } from "node:assert";
import type { SpawnSyncReturns } from "node:child_process";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Each test runs the whole release script against stand-in tools, so its
// time scales with machine load; 5 s was exceeded under load (#62).
setDefaultTimeout(30_000);

const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
const realShasum = execFileSync("which", ["shasum"], {
  encoding: "utf8",
}).trim();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

interface ReleaseResult extends SpawnSyncReturns<string> {
  readonly calls: readonly string[];
}

function releaseWorkflow(): unknown {
  return JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        'w=YAML.safe_load(STDIN.read); w["on"]=w.delete(true) if w.key?(true); puts JSON.generate(w)',
      ],
      {
        encoding: "utf8",
        input: readFileSync(
          join(process.cwd(), ".github/workflows/release.yml"),
          "utf8",
        ),
      },
    ),
  );
}

function workflowStepField(
  job: "verify" | "npm",
  name: string,
  ...path: readonly string[]
): unknown {
  return JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        'w=YAML.safe_load(STDIN.read); s=w["jobs"][ARGV[0]]["steps"].find { |step| step["name"] == ARGV[1] }; abort "missing workflow step" unless s; puts JSON.generate(s.dig(*ARGV.drop(2)))',
        job,
        name,
        ...path,
      ],
      {
        encoding: "utf8",
        input: readFileSync(
          join(process.cwd(), ".github/workflows/release.yml"),
          "utf8",
        ),
      },
    ),
  );
}

function workflowCommands(job: "verify" | "npm"): readonly string[] {
  const parsed: unknown = JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        'w=YAML.safe_load(STDIN.read); puts JSON.generate(w["jobs"][ARGV[0]]["steps"].map { |s| s["run"] }.compact)',
        job,
      ],
      {
        encoding: "utf8",
        input: readFileSync(
          join(process.cwd(), ".github/workflows/release.yml"),
          "utf8",
        ),
      },
    ),
  );
  assert(Array.isArray(parsed));
  const entries: readonly unknown[] = parsed;
  return entries.map((entry) => {
    assert(typeof entry === "string");
    return entry;
  });
}

function runJob(
  f: ReturnType<typeof fixture>,
  job: "verify" | "npm",
  overrides: NodeJS.ProcessEnv = {},
): SpawnSyncReturns<string> {
  const directory = join(f.root, job);
  execFileSync(
    "git",
    ["clone", "--quiet", join(f.root, "origin.git"), directory],
    { stdio: "ignore" },
  );
  const sha =
    job === "verify"
      ? "refs/tags/v1.2.3"
      : readFileSync(join(f.root, "outputs"), "utf8")
          .trim()
          .replace(/^sha=/, "");
  execFileSync(
    "git",
    ["-C", directory, "checkout", "--quiet", "--detach", sha],
    { stdio: "ignore" },
  );
  if (job === "npm") {
    mkdirSync(join(directory, "dist"));
    for (const name of ["opchain", "oprun"]) {
      copyFileSync(
        join(f.root, "verify/dist", name),
        join(directory, "dist", name),
      );
      chmodSync(join(directory, "dist", name), 0o644);
    }
  }
  const temporary = join(f.root, `runner-${job}`);
  mkdirSync(temporary);
  const env: NodeJS.ProcessEnv = {
    ...f.env,
    NPM_CONFIG_IGNORE_SCRIPTS: job === "npm" ? "true" : "",
    RUNNER_TEMP: temporary,
    ...overrides,
  };
  const commands = workflowCommands(job);
  let result = spawnSync("true", { encoding: "utf8" });
  for (const command of commands) {
    result = spawnSync("bash", ["-e", "-c", command], {
      cwd: directory,
      encoding: "utf8",
      env,
    });
    if (result.status !== 0) break;
  }
  return result;
}

function fixture(): {
  readonly assets: string;
  readonly env: NodeJS.ProcessEnv;
  readonly git: (args: readonly string[]) => string;
  readonly home: string;
  readonly repo: string;
  readonly root: string;
  readonly run: (
    args?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => ReleaseResult;
} {
  const root = mkdtempSync(join(tmpdir(), "opchain-release-"));
  roots.push(root);
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  const home = join(root, "home");
  const assets = join(root, "assets");
  const log = join(root, "calls");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(join(home, "Library/Keychains"), { recursive: true });
  mkdirSync(bin);
  mkdirSync(assets);
  writeFileSync(
    join(home, "Library/Keychains/opchain-signing.keychain-db"),
    "fake keychain",
  );
  for (const name of [
    "release-local.sh",
    "sign-macos.sh",
    "notarize-macos.sh",
  ]) {
    copyFileSync(
      join(process.cwd(), "scripts", name),
      join(repo, "scripts", name),
    );
    chmodSync(join(repo, "scripts", name), 0o755);
  }
  writeFileSync(join(repo, "package.json"), '{"version":"1.2.3"}\n');
  const git = (args: readonly string[]): string =>
    execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git(["init", "--initial-branch=main"]);
  git(["config", "user.email", "fixture@example.invalid"]);
  git(["config", "user.name", "Fixture"]);
  git(["add", "package.json", "scripts"]);
  git(["commit", "-m", "fixture"]);
  git(["tag", "v1.2.3"]);
  execFileSync(
    "git",
    ["init", "--bare", "--initial-branch=main", join(root, "origin.git")],
    { stdio: "ignore" },
  );
  git(["remote", "add", "origin", "git@github.com:dungle-scrubs/opchain.git"]);
  git([
    "config",
    `url.${join(root, "origin.git")}.insteadOf`,
    "git@github.com:dungle-scrubs/opchain.git",
  ]);
  git(["push", "origin", "main", "refs/tags/v1.2.3"]);
  const tools = {
    bun: `printf 'bun %s\\n' "$*" >> "$FAKE_LOG"
for name in MACOS_SIGNING_KEYCHAIN_PASSWORD APPLE_API_KEY_P8_BASE64 APPLE_API_KEY_PATH APPLE_API_KEY_ID APPLE_API_ISSUER_ID; do
  if [[ \${!name+x} ]]; then printf 'legacy-env %s\\n' "$name" >> "$FAKE_LOG"; fi
done
[[ "\${FAKE_BUILD_FAIL:-}" != 1 ]] || exit "\${FAKE_BUILD_EXIT:-1}"
if [[ "$1" == install && "\${FAKE_MUTATE_HELPERS:-}" == 1 ]]; then
  printf '#!/bin/sh\\nexit 78\\n' > scripts/sign-macos.sh
  printf '#!/bin/sh\\nexit 79\\n' > scripts/notarize-macos.sh
fi
if [[ "$*" == 'run test:unit' ]]; then
  printf 'no staged helpers during tests\\n' >> "$FAKE_LOG"
fi
if [[ "$*" == 'run build' ]]; then
  mkdir -p dist
  for name in opchain oprun; do
    cat > "dist/$name" <<'BINARY'
#!/bin/sh
printf 'smoke %s %s\\n' "$(basename "$0")" "$*" >> "$FAKE_LOG"
if [ "\${FAKE_SMOKE_MUTATE:-}" = 1 ]; then echo '# smoke mutated' >> "$0"; fi
exit 0
BINARY
    chmod +x "dist/$name"
  done
  if [[ -n "\${FAKE_MOVE_TAG:-}" ]]; then git --git-dir="$FAKE_ORIGIN" update-ref refs/tags/v1.2.3 "$FAKE_MOVE_TAG"; fi
fi`,
    codesign: `printf 'codesign %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$*" == *'--sign '* ]]; then
  [[ "\${FAKE_SIGN_FAIL:-}" != 1 ]] || exit 1
  printf '%s\\n' "\${!#}" > "$FAKE_LOG.signed"
  printf '# signed fixture\\n' >> "\${!#}"
elif [[ "$*" == *--check-notarization* ]]; then
  [[ "\${FAKE_VERIFY_FAIL:-}" != 1 && "\${FAKE_TICKET_FAIL:-}" != 1 ]] || exit 1
elif [[ "$1" == -dv ]]; then
  printf 'Identifier=dev.opchain.%s\\nCodeDirectory flags=0x10000(runtime)\\nTeamIdentifier=%s\\n' "$(basename "\${!#}")" "\${FAKE_TEAM:-TEAM123456}" >&2
fi`,
    ditto: `touch "\${!#}"`,
    gh: `printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
case "$1 $2" in
  'api repos/dungle-scrubs/opchain/actions/variables/MACOS_SIGNING_IDENTITY') echo 'Test Identity' ;;
  'api repos/dungle-scrubs/opchain/actions/variables/APPLE_TEAM_ID') echo TEAM123456 ;;
  'release view')
    if [[ "$*" == *'--json isDraft'* ]]; then echo false; exit 0; fi
    count=$(cat "$FAKE_LOG.views" 2>/dev/null || echo 0)
    count=$((count + 1)); echo "$count" > "$FAKE_LOG.views"
    [[ "\${FAKE_EXISTING:-}" == 1 || -f "$FAKE_PUBLISHED" || ( "\${FAKE_RELEASE_APPEARS:-}" == 1 && "$count" -gt 1 ) ]] ;;
  'release create')
    touch "$FAKE_DRAFT"
    [[ "\${FAKE_UPLOAD_FAIL:-}" != 1 ]] || exit 1
    for arg in "$@"; do if [[ -f "$arg" ]]; then cp "$arg" "$FAKE_ASSETS/"; fi; done ;;
  'release edit') [[ -f "$FAKE_DRAFT" ]] && touch "$FAKE_PUBLISHED" ;;
  'release download')
    while [[ "$1" != --dir ]]; do shift; done
    mkdir -p "$2"; cp "$FAKE_ASSETS/"* "$2/" ;;
  'workflow run')
    [[ "\${FAKE_DISPATCH_FAIL:-}" != 1 ]] || exit 1
    [[ -f "$FAKE_PUBLISHED" ]] || exit 1
    echo 'https://github.com/dungle-scrubs/opchain/actions/runs/123456' ;;
  *) exit 1 ;;
esac`,
    git: `case "$*" in
  *':scripts/sign-macos.sh'*|*':scripts/notarize-macos.sh'*) printf 'helper-refresh %s\\n' "$*" >> "$FAKE_LOG" ;;
esac
exec "$FAKE_REAL_GIT" "$@"`,
    npm: `printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$1" == pack ]]; then
  printf '[{"files":['
  sep=''
  for path in LICENSE MIGRATION.md PACKAGING.md README.md SECURITY.md dist/opchain dist/oprun docs/reference.md package.json; do
    printf '%s{"path":"%s"}' "$sep" "$path"; sep=,
  done
  printf ']}]\\n'
elif [[ "$1" == publish ]]; then touch "$FAKE_NPM_PUBLISHED"; fi`,
    // A compiled binary in real use: it must not trace its own value under xtrace.
    opchain: `set +x
printf 'opchain %s\\n' "$*" >> "$FAKE_LOG"
[[ "\${FAKE_RELAY_FAIL:-}" != 1 ]] || exit 1
if [[ -n "\${FAKE_RELAY_DESCENDANT:-}" ]]; then
  # A descendant that keeps the FIFO's write end open after opchain exits.
  sleep 30 >&3 &
  printf '%s\\n' "$!" > "$FAKE_RELAY_DESCENDANT"
fi
if [[ -n "\${FAKE_RELAY_HANG:-}" ]]; then
  printf '%s\\n' "$$" > "$FAKE_RELAY_HANG"
  exec sleep 30
fi
printf 'fixture-keychain-password\\n' >&3`,
    rmdir: `[[ "\${FAKE_RMDIR_FAIL:-}" != 1 ]] || exit 1
exec /bin/rmdir "$@"`,
    security: `printf 'security %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$1" == find-identity ]]; then echo '  1) ABC "Test Identity"'; fi`,
    shasum: `if [[ "$*" == *' -c '* ]]; then printf 'hash-check %s\\n' "\${!#}" >> "$FAKE_LOG"; fi
exec "$FAKE_REAL_SHASUM" "$@"`,
    uname: `if [[ "$1" == -s ]]; then echo "\${FAKE_OS:-Darwin}"; else echo arm64; fi`,
    xcrun: `printf 'xcrun %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$1" == swift ]]; then
  cat > "$FAKE_LOG.unlock-stdin"
  [[ "\${FAKE_UNLOCK_FAIL:-}" != 1 ]] || exit 1
  exit 0
fi
if [[ "$2" == submit ]]; then
  printf '{"id":"fixture-1","status":"%s"}\\n' "\${FAKE_NOTARY_STATUS:-Accepted}"
  if [[ "\${FAKE_MUTATE_NOTARIZED:-}" == 1 ]]; then printf '# changed after notarization\\n' >> "$(cat "$FAKE_LOG.signed")"; fi
else echo '{"issues":null}' > "\${!#}"; fi`,
  };
  for (const [name, body] of Object.entries(tools)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`);
    chmodSync(path, 0o755);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APPLE_API_ISSUER_ID: "discarded-legacy-secret",
    APPLE_API_KEY_ID: "discarded-legacy-secret",
    APPLE_API_KEY_P8_BASE64: "discarded-legacy-secret",
    APPLE_API_KEY_PATH: "discarded-legacy-secret",
    APPLE_TEAM_ID: "TEAM123456",
    FAKE_ASSETS: assets,
    FAKE_DRAFT: join(root, "draft"),
    FAKE_LOG: log,
    FAKE_NPM_PUBLISHED: join(root, "npm-published"),
    FAKE_ORIGIN: join(root, "origin.git"),
    FAKE_PUBLISHED: join(root, "published"),
    FAKE_REAL_GIT: realGit,
    FAKE_REAL_SHASUM: realShasum,
    GITHUB_ACTIONS: "",
    GITHUB_REPOSITORY: "dungle-scrubs/opchain",
    GITHUB_STEP_SUMMARY: join(root, "summary"),
    GITHUB_OUTPUT: join(root, "outputs"),
    HOME: home,
    MACOS_SIGNING_KEYCHAIN_PASSWORD: "discarded-legacy-secret",
    PATH: `${bin}:${process.env.PATH}`,
    RELEASE_TAG: "v1.2.3",
    RUNNER_TEMP: join(root, "runner"),
  };
  return {
    assets,
    env,
    git,
    home,
    repo,
    root,
    run(args = ["v1.2.3"], overrides = {}): ReleaseResult {
      const result = spawnSync(
        "bash",
        [join(repo, "scripts/release-local.sh"), ...args],
        {
          encoding: "utf8",
          env: { ...env, ...overrides },
        },
      );
      expect(result.stdout).not.toContain("discarded-legacy-secret");
      expect(result.stderr).not.toContain("discarded-legacy-secret");
      return {
        ...result,
        calls: existsSync(log)
          ? readFileSync(log, "utf8").trim().split("\n")
          : [],
      };
    },
  };
}

test("builds the immutable tag, signs, relocks, notarizes, uploads a draft, then publishes", () => {
  const f = fixture();
  writeFileSync(join(f.repo, "package.json"), '{"version":"9.9.9"}\n');
  const r = f.run();
  expect(r.status).toBe(0);
  expect(readFileSync(join(f.repo, "package.json"), "utf8")).toContain("9.9.9");
  expect(r.calls.filter((line) => line.startsWith("bun "))).toEqual([
    "bun install --frozen-lockfile",
    "bun run lint",
    "bun run typecheck",
    "bun run test:unit",
    "bun run test:integration",
    "bun run build",
  ]);
  const lock = r.calls.findIndex((line) =>
    line.startsWith("security lock-keychain"),
  );
  const notary = r.calls.findIndex((line) =>
    line.startsWith("xcrun notarytool submit"),
  );
  const create = r.calls.findIndex((line) =>
    line.startsWith("gh release create"),
  );
  const publish = r.calls.findIndex((line) =>
    line.startsWith("gh release edit"),
  );
  expect(lock).toBeGreaterThan(
    r.calls.findIndex((line) => line.startsWith("codesign --force")),
  );
  expect(notary).toBeGreaterThan(lock);
  expect(create).toBeGreaterThan(notary);
  expect(publish).toBeGreaterThan(create);
  expect(r.calls[create]).toContain("--verify-tag --draft");
  expect(r.calls[publish]).toContain("--draft=false");
  expect(r.calls[notary]).toContain("--keychain-profile opchain-release");
  expect(r.calls.filter((line) => line.startsWith("legacy-env "))).toEqual([]);
  expect(r.calls.filter((line) => line.startsWith("smoke "))).toEqual([
    "smoke opchain --help",
    "smoke oprun --help",
  ]);
  expect(r.calls).toContain(
    "gh workflow run release.yml --repo dungle-scrubs/opchain --ref main -f tag=v1.2.3",
  );
  expect(r.stdout).toContain(
    "https://github.com/dungle-scrubs/opchain/actions/runs/123456",
  );
  expect(
    r.calls.find((line) => line.startsWith("security unlock-keychain")),
  ).not.toContain(" -p ");
  expect(existsSync(join(f.root, "published"))).toBe(true);
  expect(existsSync(join(f.repo, ".git/opchain-local-release.lock"))).toBe(
    false,
  );
  execFileSync(
    "shasum",
    ["-a", "256", "-c", "opchain-v1.2.3-macos-arm64.tar.gz.sha256"],
    { cwd: f.assets, stdio: "ignore" },
  );
});

const PASSWORD_REF = "op://Infra/opchain-release-signing/keychain-password";

test("reads the signing-keychain password through the relay into the unlock helper", () => {
  const f = fixture();
  const r = f.run(undefined, { SIGNING_KEYCHAIN_PASSWORD_REF: PASSWORD_REF });
  expect(r.status, r.stderr).toBe(0);
  expect(r.calls).toContain(
    `opchain primary --read --value-fd 3 op read ${PASSWORD_REF}`,
  );
  const unlock = r.calls.findIndex((line) => line.startsWith("xcrun swift "));
  const keychain = join(
    f.home,
    "Library/Keychains/opchain-signing.keychain-db",
  );
  expect(r.calls[unlock]).toMatch(
    /^xcrun swift -suppress-warnings \S+\/unlock-keychain\.swift \S+$/,
  );
  expect(r.calls[unlock]?.endsWith(` ${keychain}`)).toBe(true);
  // The relay's bytes reach the helper's stdin and nothing else.
  expect(readFileSync(join(f.root, "calls.unlock-stdin"), "utf8")).toBe(
    "fixture-keychain-password\n",
  );
  expect(
    r.calls.some((line) => line.startsWith("security unlock-keychain")),
  ).toBe(false);
  expect(unlock).toBeGreaterThan(r.calls.indexOf("bun run build"));
  expect(unlock).toBeLessThan(
    r.calls.findIndex((line) => line.startsWith("codesign --force")),
  );
  expect(r.calls.join("\n")).not.toContain("fixture-keychain-password");
  expect(r.stdout + r.stderr).not.toContain("fixture-keychain-password");
});

for (const [name, override] of [
  ["the relay", { FAKE_RELAY_FAIL: "1" }],
  ["the unlock helper", { FAKE_UNLOCK_FAIL: "1" }],
] as const) {
  test(`a failure in ${name} signs nothing and relocks`, () => {
    const f = fixture();
    const r = f.run(undefined, {
      ...override,
      SIGNING_KEYCHAIN_PASSWORD_REF: PASSWORD_REF,
    });
    expect(r.status).toBe(1);
    expect(r.calls.some((line) => line.includes("--sign "))).toBe(false);
    expect(
      r.calls.some((line) => line.startsWith("security lock-keychain")),
    ).toBe(true);
    expect(r.calls.some((line) => line.startsWith("gh release create"))).toBe(
      false,
    );
  });
}

test("kills the relay's process group, so a descendant holding the pipe cannot stall the unlock", () => {
  const f = fixture();
  const pidFile = join(f.root, "descendant.pid");
  const started = Date.now();
  const r = f.run(undefined, {
    FAKE_RELAY_DESCENDANT: pidFile,
    SIGNING_KEYCHAIN_PASSWORD_REF: PASSWORD_REF,
  });
  expect(r.status, r.stderr).toBe(0);
  expect(Date.now() - started).toBeLessThan(20_000);
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(() => process.kill(pid, 0)).toThrow();
  expect(readFileSync(join(f.root, "calls.unlock-stdin"), "utf8")).toBe(
    "fixture-keychain-password\n",
  );
});

test("a stop while the password is being read kills the relay's group and relocks", () => {
  const f = fixture();
  const descendantFile = join(f.root, "descendant.pid");
  const relayFile = join(f.root, "relay.pid");
  const result = spawnSync(
    "bash",
    [join(f.repo, "scripts/release-local.sh"), "v1.2.3"],
    {
      encoding: "utf8",
      env: {
        ...f.env,
        FAKE_RELAY_DESCENDANT: descendantFile,
        FAKE_RELAY_HANG: relayFile,
        SIGNING_KEYCHAIN_PASSWORD_REF: PASSWORD_REF,
      },
      killSignal: "SIGTERM",
      timeout: 8_000,
    },
  );
  expect(result.status).toBe(143);
  for (const file of [descendantFile, relayFile]) {
    const pid = Number(readFileSync(file, "utf8").trim());
    expect(() => process.kill(pid, 0)).toThrow();
  }
  const calls = readFileSync(join(f.root, "calls"), "utf8");
  expect(calls).toContain("security lock-keychain");
  expect(calls).not.toContain("--sign ");
});

test("refuses a password reference that is not op:// before releasing", () => {
  const f = fixture();
  const r = f.run(undefined, { SIGNING_KEYCHAIN_PASSWORD_REF: "Infra/item" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("must be an op:// reference");
  expect(r.calls).toEqual([]);
});

test("traced and auto-exporting shells carry no password, only the reference", () => {
  const f = fixture();
  const r = f.run(undefined, {
    SHELLOPTS: "xtrace:allexport",
    SIGNING_KEYCHAIN_PASSWORD_REF: PASSWORD_REF,
  });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stderr).toContain(PASSWORD_REF);
  expect(r.stdout + r.stderr).not.toContain("fixture-keychain-password");
});

test("rejects usage, CI execution, and a non-Mac before invoking release tools", () => {
  const f = fixture();
  expect(f.run(["--help"]).status).toBe(0);
  expect(f.run([]).status).toBe(2);
  expect(f.run(["../tag"]).status).toBe(2);
  expect(f.run(undefined, { GITHUB_ACTIONS: "true" }).status).toBe(1);
  expect(f.run(undefined, { FAKE_OS: "Linux" }).status).toBe(1);
  expect(f.run(["--help"]).calls).toEqual([]);
});

test("refuses a fork remote before fetching or releasing", () => {
  const f = fixture();
  f.git(["config", "remote.origin.url", "git@github.com:someone/opchain.git"]);
  const r = f.run();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("origin must be dungle-scrubs/opchain");
  expect(r.calls).toEqual([]);
});

test("reports a missing origin and the stale lock's path", () => {
  const f = fixture();
  f.git(["remote", "remove", "origin"]);
  const missing = f.run();
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("origin must be dungle-scrubs/opchain");
  const lock = join(f.repo, ".git/opchain-local-release.lock");
  mkdirSync(lock);
  const stale = f.run();
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain(lock);
  expect(existsSync(lock)).toBe(true);
});

test("creates helpers from the unreplaced commit only after tag tests and build", () => {
  const f = fixture();
  const r = f.run();
  expect(r.status, r.stderr).toBe(0);
  expect(r.calls).toContain("no staged helpers during tests");
  const refreshes = r.calls.filter((line) =>
    line.startsWith("helper-refresh "),
  );
  expect(refreshes).toHaveLength(2);
  const build = r.calls.indexOf("bun run build");
  const unlock = r.calls.findIndex((line) =>
    line.startsWith("security unlock-keychain"),
  );
  expect(build).toBeGreaterThan(-1);
  for (const refresh of refreshes) {
    expect(refresh).toContain("--no-replace-objects");
    expect(r.calls.indexOf(refresh)).toBeGreaterThan(build);
    expect(r.calls.indexOf(refresh)).toBeLessThan(unlock);
  }
  expect(
    r.calls.filter((line) => line.startsWith("codesign --force")),
  ).toHaveLength(2);
});

test("the notary helper cannot replace the separate signed-byte manifest", () => {
  const f = fixture();
  const path = join(f.repo, "scripts/notarize-macos.sh");
  const original = readFileSync(path, "utf8");
  const changed = original.replace(
    "  exit 0\nfi\nprintf 'error: notarization",
    `  helper_manifest="$(dirname "$0")/notarized.sha256"
  (cd "$(dirname "$1")" && shasum -a 256 opchain oprun) > "$helper_manifest"
  printf 'helper-manifest %s\\n' "$helper_manifest" >> "$FAKE_LOG"
  (cd "$(dirname "$1")" && shasum -a 256 -c "$helper_manifest")
  exit 0
fi
printf 'error: notarization`,
  );
  expect(changed).not.toBe(original);
  writeFileSync(path, changed);
  f.git(["add", "scripts/notarize-macos.sh"]);
  f.git(["commit", "-m", "helper manifest attack fixture"]);
  f.git(["tag", "-f", "v1.2.3"]);
  f.git(["push", "--force", "origin", "main", "refs/tags/v1.2.3"]);
  const r = f.run(undefined, { FAKE_MUTATE_NOTARIZED: "1" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("binary bytes changed");
  const written = r.calls.find((line) => line.startsWith("helper-manifest "));
  assert(written);
  const helperManifest = written.slice("helper-manifest ".length);
  const checks = r.calls
    .filter((line) => line.startsWith("hash-check "))
    .map((line) => line.slice("hash-check ".length));
  expect(checks).toHaveLength(2);
  expect(checks[0]).toBe(helperManifest);
  const signedManifest = checks[1];
  assert(signedManifest);
  expect(dirname(signedManifest)).not.toBe(dirname(helperManifest));
  expect(r.stdout).toContain("oprun: OK");
  expect(r.stdout).toContain("oprun: FAILED");
  expect(r.calls.some((line) => line.startsWith("gh release create"))).toBe(
    false,
  );
});

test.each([
  { env: { FAKE_RMDIR_FAIL: "1" }, expected: 0 },
  {
    env: { FAKE_BUILD_EXIT: "7", FAKE_BUILD_FAIL: "1", FAKE_RMDIR_FAIL: "1" },
    expected: 7,
  },
])("lock cleanup preserves the release result %j", ({ env, expected }) => {
  const r = fixture().run(undefined, env);
  expect(r.status, r.stderr).toBe(expected);
  expect(r.stderr).toContain("warning: could not remove lock");
});

test("uses the tag's staged helpers despite caller and build-directory edits", () => {
  const f = fixture();
  for (const name of ["sign-macos.sh", "notarize-macos.sh"])
    writeFileSync(join(f.repo, "scripts", name), "#!/bin/sh\nexit 77\n");
  const r = f.run(undefined, { FAKE_MUTATE_HELPERS: "1" });
  expect(r.status, r.stderr).toBe(0);
  expect(existsSync(join(f.root, "published"))).toBe(true);
});

test("a smoke test that changes its executable only changes the copy", () => {
  const f = fixture();
  const r = f.run(undefined, { FAKE_SMOKE_MUTATE: "1" });
  expect(r.status, r.stderr).toBe(0);
  const archived = execFileSync(
    "tar",
    ["-xOzf", join(f.assets, "opchain-v1.2.3-macos-arm64.tar.gz"), "opchain"],
    { encoding: "utf8" },
  );
  expect(archived).not.toContain("# smoke mutated\n# signed fixture");
  expect(archived.endsWith("# signed fixture\n")).toBe(true);
});

test("rejects changed bytes after notarization", () => {
  const f = fixture();
  const r = f.run(undefined, { FAKE_MUTATE_NOTARIZED: "1" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("binary bytes changed");
  expect(r.calls.some((line) => line.startsWith("gh release create"))).toBe(
    false,
  );
});

test("rejects a moved remote tag right before creating the release", () => {
  const f = fixture();
  writeFileSync(join(f.repo, "new-file"), "new main commit");
  f.git(["add", "new-file"]);
  f.git(["commit", "-m", "next"]);
  f.git(["push", "origin", "main"]);
  const r = f.run(undefined, { FAKE_MOVE_TAG: f.git(["rev-parse", "HEAD"]) });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("release tag moved");
  expect(r.calls.some((line) => line.startsWith("gh release create"))).toBe(
    false,
  );
});

test("peels an annotated remote tag when rechecking the commit", () => {
  const f = fixture();
  f.git(["tag", "-f", "-a", "v1.2.3", "-m", "annotated"]);
  f.git(["push", "--force", "origin", "refs/tags/v1.2.3"]);
  expect(f.run().status).toBe(0);
});

test("rechecks release absence after notarization", () => {
  const r = fixture().run(undefined, { FAKE_RELEASE_APPEARS: "1" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("release or draft appeared");
  expect(r.calls.some((line) => line.startsWith("gh release create"))).toBe(
    false,
  );
});

test("refuses an existing release before building or unlocking", () => {
  const r = fixture().run(undefined, { FAKE_EXISTING: "1" });
  expect(r.status).toBe(1);
  expect(
    r.calls.some(
      (line) => line.startsWith("bun ") || line.startsWith("security "),
    ),
  ).toBe(false);
});

test("refuses a tag whose package version differs", () => {
  const f = fixture();
  f.git(["tag", "v1.2.4"]);
  f.git(["push", "origin", "refs/tags/v1.2.4"]);
  const r = f.run(["v1.2.4"]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("tag does not match");
  expect(r.calls).toEqual([]);
});

test("refuses a tag outside main", () => {
  const f = fixture();
  f.git(["switch", "-c", "unreviewed"]);
  writeFileSync(join(f.repo, "package.json"), '{"version":"1.2.4"}\n');
  f.git(["add", "package.json"]);
  f.git(["commit", "-m", "unreviewed"]);
  f.git(["tag", "v1.2.4"]);
  f.git(["push", "origin", "refs/tags/v1.2.4"]);
  const r = f.run(["v1.2.4"]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("must be part of origin/main");
  expect(r.calls).toEqual([]);
});

test("a failed build never unlocks or publishes", () => {
  const r = fixture().run(undefined, { FAKE_BUILD_FAIL: "1" });
  expect(r.status).toBe(1);
  expect(
    r.calls.some(
      (line) =>
        line.startsWith("security ") || line.startsWith("gh release create"),
    ),
  ).toBe(false);
});

test("a failed signature relocks the keychain and never notarizes or publishes", () => {
  const r = fixture().run(undefined, { FAKE_SIGN_FAIL: "1" });
  expect(r.status).toBe(1);
  expect(
    r.calls.some((line) => line.startsWith("security lock-keychain")),
  ).toBe(true);
  expect(
    r.calls.some(
      (line) =>
        line.startsWith("xcrun ") || line.startsWith("gh release create"),
    ),
  ).toBe(false);
});

test("rejected notarization prevents creating a release", () => {
  const r = fixture().run(undefined, { FAKE_NOTARY_STATUS: "Invalid" });
  expect(r.status).toBe(1);
  expect(r.calls.some((line) => line.startsWith("gh release create"))).toBe(
    false,
  );
});

test("a failed main-branch dispatch keeps the release published and gives an npm retry command", () => {
  const f = fixture();
  const r = f.run(undefined, { FAKE_DISPATCH_FAIL: "1" });
  expect(r.status).toBe(1);
  expect(existsSync(join(f.root, "published"))).toBe(true);
  expect(existsSync(join(f.root, "npm-published"))).toBe(false);
  expect(r.stderr).toContain(
    "GitHub release v1.2.3 is published, but npm publishing was not dispatched",
  );
  expect(r.stderr).toContain(
    "gh workflow run release.yml --repo dungle-scrubs/opchain --ref main -f tag=v1.2.3",
  );
});

test("a failed draft upload cannot publish a release", () => {
  const f = fixture();
  const r = f.run(undefined, { FAKE_UPLOAD_FAIL: "1" });
  expect(r.status).toBe(1);
  expect(existsSync(join(f.root, "draft"))).toBe(true);
  expect(existsSync(join(f.root, "published"))).toBe(false);
});

test("the hosted download step rejects a changed artifact before npm publishing", () => {
  const f = fixture();
  expect(f.run().status).toBe(0);
  writeFileSync(
    join(f.assets, "opchain-v1.2.3-macos-arm64.tar.gz"),
    "changed artifact",
  );
  const result = runJob(f, "verify");
  expect(result.status).not.toBe(0);
  expect(result.stdout).toContain("FAILED");
  expect(existsSync(join(f.root, "npm-published"))).toBe(false);
});

test("a decoy checksum cannot stand in for either expected archive", () => {
  const f = fixture();
  expect(f.run().status).toBe(0);
  const decoy = "decoy-macos-arm64.tar.gz";
  writeFileSync(join(f.assets, decoy), "decoy");
  const checksum = execFileSync("shasum", ["-a", "256", decoy], {
    cwd: f.assets,
    encoding: "utf8",
  });
  for (const name of ["opchain", "oprun"])
    writeFileSync(
      join(f.assets, `${name}-v1.2.3-macos-arm64.tar.gz.sha256`),
      checksum,
    );
  const result = runJob(f, "verify");
  expect(result.status).not.toBe(0);
  expect(result.stdout).toContain("Missing or invalid checksum");
  expect(existsSync(join(f.root, "npm-published"))).toBe(false);
});

test.each([
  { FAKE_VERIFY_FAIL: "1" },
  { FAKE_TEAM: "OTHER12345" },
  { FAKE_TICKET_FAIL: "1" },
])("hosted verification rejects %j", (env) => {
  const f = fixture();
  expect(f.run().status).toBe(0);
  const result = runJob(f, "verify", env);
  expect(result.status).not.toBe(0);
  expect(existsSync(join(f.root, "npm-published"))).toBe(false);
});

test("hosted verification rejects a release tag outside origin/main", () => {
  const f = fixture();
  expect(f.run().status).toBe(0);
  f.git(["switch", "-c", "off-main"]);
  writeFileSync(join(f.repo, "off-main"), "not merged");
  f.git(["add", "off-main"]);
  f.git(["commit", "-m", "off main"]);
  f.git(["tag", "-f", "v1.2.3"]);
  f.git(["push", "--force", "origin", "refs/tags/v1.2.3"]);
  const result = runJob(f, "verify");
  expect(result.status).not.toBe(0);
  expect(readFileSync(join(f.root, "calls"), "utf8")).not.toContain(
    "gh release download",
  );
});

test("the real hosted steps consume the signed assets and keep the existing OIDC identity", () => {
  const f = fixture();
  expect(f.run().status).toBe(0);
  const parsed = releaseWorkflow();
  assert(parsed !== null && typeof parsed === "object" && "on" in parsed);
  assert(parsed.on !== null && typeof parsed.on === "object");
  expect(Object.keys(parsed.on)).toEqual(["workflow_dispatch"]);
  expect(parsed).toHaveProperty(
    "on.workflow_dispatch.inputs.tag.required",
    true,
  );
  expect(parsed).toHaveProperty("jobs.npm.runs-on", "ubuntu-latest");
  expect(parsed).toHaveProperty("jobs.npm.permissions.id-token", "write");
  expect(parsed).toHaveProperty("jobs.npm.needs", "verify");
  expect(parsed).toHaveProperty("jobs.npm.environment", "npm-publish");
  expect(parsed).toHaveProperty("jobs.verify.timeout-minutes", 15);
  expect(parsed).toHaveProperty("jobs.verify.runs-on", "macos-15");
  expect(parsed).toHaveProperty(
    "jobs.verify.env.APPLE_TEAM_ID",
    `\${{ vars.APPLE_TEAM_ID }}`,
  );
  expect(
    workflowStepField("npm", "Check out the verified commit", "with", "ref"),
  ).toBe(`\${{ needs.verify.outputs.commit }}`);
  const uploadName = workflowStepField(
    "verify",
    "Preserve the verified bytes for npm",
    "with",
    "name",
  );
  expect(uploadName).toBe("verified-release-binaries");
  expect(
    workflowStepField(
      "npm",
      "Download only the verified binaries",
      "with",
      "name",
    ),
  ).toBe(uploadName);
  expect(
    workflowStepField(
      "npm",
      "Publish npm release with the existing trusted publisher",
      "env",
      "NPM_CONFIG_IGNORE_SCRIPTS",
    ),
  ).toBe("true");
  expect(workflowCommands("npm").join("\n")).toContain(
    "npm publish --provenance --access public",
  );
  expect(workflowCommands("npm").join("\n")).not.toContain(
    "gh release download",
  );
  expect(JSON.stringify(parsed)).not.toContain("self-hosted");
  expect(JSON.stringify(parsed)).not.toContain("secrets.");
  expect(
    existsSync(join(process.cwd(), ".github/macos-runner-exceptions.yml")),
  ).toBe(false);
  const verified = runJob(f, "verify");
  expect(verified.status, verified.stderr).toBe(0);
  for (const name of ["opchain", "oprun"])
    writeFileSync(
      join(f.assets, `${name}-v1.2.3-macos-arm64.tar.gz`),
      "replaced after verification",
    );
  const published = runJob(f, "npm");
  expect(published.status, published.stderr).toBe(0);
  expect(existsSync(join(f.root, "npm-published"))).toBe(true);
  expect(readFileSync(join(f.root, "npm/dist/opchain"), "utf8")).toContain(
    "signed fixture",
  );
  expect(statSync(join(f.root, "npm/dist/opchain")).mode & 0o111).toBe(0o111);
  const calls = readFileSync(join(f.root, "calls"), "utf8");
  const checks = calls
    .split("\n")
    .filter((line) =>
      line.startsWith("codesign --verify --strict --check-notarization"),
    );
  expect(checks).toHaveLength(2);
  for (const check of checks) {
    expect(check).toContain("anchor apple generic");
    expect(check).toContain(
      "certificate 1[field.1.2.840.113635.100.6.2.6] exists",
    );
    expect(check).toContain(
      "certificate leaf[field.1.2.840.113635.100.6.1.13] exists",
    );
    expect(check).toContain(
      'certificate leaf[subject.OU] = "TEAM123456" and notarized',
    );
  }
});
