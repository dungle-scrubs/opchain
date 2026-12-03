import { afterEach, expect, test } from "bun:test";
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { force: true, recursive: true });
});

interface ReleaseResult extends SpawnSyncReturns<string> {
  readonly calls: readonly string[];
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
[[ "\${FAKE_BUILD_FAIL:-}" != 1 ]] || exit 1
if [[ "$*" == 'run build' ]]; then
  mkdir -p dist
  for name in opchain oprun; do printf '#!/bin/sh\\nexit 0\\n' > "dist/$name"; chmod +x "dist/$name"; done
fi`,
    codesign: `printf 'codesign %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$*" == *'--sign '* ]]; then
  [[ "\${FAKE_SIGN_FAIL:-}" != 1 ]] || exit 1
  printf '# signed fixture\\n' >> "\${!#}"
elif [[ "$1" == -dv ]]; then
  printf 'Identifier=dev.opchain.%s\\nCodeDirectory flags=0x10000(runtime)\\nTeamIdentifier=TEAM123\\n' "$(basename "\${!#}")" >&2
fi`,
    ditto: `touch "\${!#}"`,
    gh: `printf 'gh %s\\n' "$*" >> "$FAKE_LOG"
case "$1 $2" in
  'api repos/dungle-scrubs/opchain/actions/variables/MACOS_SIGNING_IDENTITY') echo 'Test Identity' ;;
  'api repos/dungle-scrubs/opchain/actions/variables/APPLE_TEAM_ID') echo TEAM123 ;;
  'release view')
    if [[ "$*" == *'--json isDraft'* ]]; then echo false; exit 0; fi
    [[ "\${FAKE_EXISTING:-}" == 1 || -f "$FAKE_PUBLISHED" ]] ;;
  'release create')
    touch "$FAKE_DRAFT"
    [[ "\${FAKE_UPLOAD_FAIL:-}" != 1 ]] || exit 1
    for arg in "$@"; do if [[ -f "$arg" ]]; then cp "$arg" "$FAKE_ASSETS/"; fi; done ;;
  'release edit') [[ -f "$FAKE_DRAFT" ]] && touch "$FAKE_PUBLISHED" ;;
  'release download')
    while [[ "$1" != --dir ]]; do shift; done
    mkdir -p "$2"; cp "$FAKE_ASSETS/"* "$2/" ;;
  *) exit 1 ;;
esac`,
    npm: `printf 'npm %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$1" == pack ]]; then
  printf '[{"files":['
  sep=''
  for path in LICENSE MIGRATION.md PACKAGING.md README.md SECURITY.md dist/opchain dist/oprun docs/reference.md package.json; do
    printf '%s{"path":"%s"}' "$sep" "$path"; sep=,
  done
  printf ']}]\\n'
elif [[ "$1" == publish ]]; then touch "$FAKE_NPM_PUBLISHED"; fi`,
    security: `printf 'security %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$1" == find-identity ]]; then echo '  1) ABC "Test Identity"'; fi`,
    uname: `if [[ "$1" == -s ]]; then echo "\${FAKE_OS:-Darwin}"; else echo arm64; fi`,
    xcrun: `printf 'xcrun %s\\n' "$*" >> "$FAKE_LOG"
if [[ "$2" == submit ]]; then
  printf '{"id":"fixture-1","status":"%s"}\\n' "\${FAKE_NOTARY_STATUS:-Accepted}"
else echo '{"issues":null}' > "\${!#}"; fi`,
  };
  for (const [name, body] of Object.entries(tools)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`);
    chmodSync(path, 0o755);
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    APPLE_API_KEY_ID: "discarded-legacy-secret",
    FAKE_ASSETS: assets,
    FAKE_DRAFT: join(root, "draft"),
    FAKE_LOG: log,
    FAKE_NPM_PUBLISHED: join(root, "npm-published"),
    FAKE_PUBLISHED: join(root, "published"),
    GITHUB_ACTIONS: "",
    GITHUB_REPOSITORY: "dungle-scrubs/opchain",
    GITHUB_STEP_SUMMARY: join(root, "summary"),
    HOME: home,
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
  const command = execFileSync(
    "ruby",
    [
      "-ryaml",
      "-e",
      'w=YAML.safe_load(STDIN.read); puts w["jobs"]["npm"]["steps"].find { |s| s["name"] == "Download the signed and notarized binaries" }.fetch("run")',
    ],
    {
      encoding: "utf8",
      input: readFileSync(
        join(process.cwd(), ".github/workflows/release.yml"),
        "utf8",
      ),
    },
  );
  const result = spawnSync("bash", ["-e", "-c", command], {
    cwd: f.repo,
    encoding: "utf8",
    env: f.env,
  });
  expect(result.status).not.toBe(0);
  expect(result.stdout).toContain("FAILED");
  expect(existsSync(join(f.root, "npm-published"))).toBe(false);
});

test("the real hosted steps consume the signed assets and keep the existing OIDC identity", () => {
  const f = fixture();
  expect(f.run().status).toBe(0);
  const yaml = readFileSync(
    join(process.cwd(), ".github/workflows/release.yml"),
    "utf8",
  );
  const parsed: unknown = JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        'w=YAML.safe_load(STDIN.read); w["on"]=w.delete(true) if w.key?(true); puts JSON.generate(w)',
      ],
      { encoding: "utf8", input: yaml },
    ),
  );
  expect(parsed).toHaveProperty("on.release.types", ["published"]);
  expect(parsed).not.toHaveProperty("on.push");
  expect(parsed).toHaveProperty("jobs.npm.runs-on", "ubuntu-latest");
  expect(parsed).toHaveProperty("jobs.npm.permissions.id-token", "write");
  expect(JSON.stringify(parsed)).not.toContain("self-hosted");
  expect(JSON.stringify(parsed)).not.toContain("secrets.");
  expect(
    existsSync(join(process.cwd(), ".github/macos-runner-exceptions.yml")),
  ).toBe(false);
  const steps: unknown = JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        'w=YAML.safe_load(STDIN.read); puts JSON.generate(w["jobs"]["npm"]["steps"].map { |s| s["run"] if s["name"] != "Install npm 11.21.0" }.compact)',
      ],
      { encoding: "utf8", input: yaml },
    ),
  );
  expect(Array.isArray(steps)).toBe(true);
  if (!Array.isArray(steps)) return;
  const hosted = join(f.root, "hosted");
  mkdirSync(hosted);
  writeFileSync(join(hosted, "package.json"), '{"version":"1.2.3"}\n');
  const commands: readonly unknown[] = steps;
  for (const step of commands) {
    expect(typeof step).toBe("string");
    if (typeof step !== "string") return;
    const result = spawnSync("bash", ["-e", "-c", step], {
      cwd: hosted,
      encoding: "utf8",
      env: f.env,
    });
    expect(result.status, result.stderr).toBe(0);
  }
  expect(existsSync(join(f.root, "npm-published"))).toBe(true);
  expect(readFileSync(join(hosted, "dist/opchain"), "utf8")).toContain(
    "signed fixture",
  );
});
