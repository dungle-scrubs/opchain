# Packaging and local trust notes

This document covers the current local packaging flow for opchain.

## Current status

Implemented now:

- compiled Bun binary build
- npm package `@dungle-scrubs/opchain`, published by the release workflow
- local install into `~/.local/bin/opchain`
- `doctor` reports binary path and config path
- package metadata for release-readiness review
- hardened-runtime code signing through `scripts/sign-macos.sh`
- Apple notarization through `scripts/notarize-macos.sh`
- explicit local releases on the Mini through `bun run release:local vX.Y.Z`
- hosted npm publishing through an explicit dispatch of `main`'s
  `.github/workflows/release.yml` after the GitHub release is published

Not implemented yet:

- stapling: a bare Mach-O binary cannot be stapled, so Gatekeeper checks the
  notarization ticket online on first run

Release-readiness and manual GitHub settings are tracked in
`RELEASE_READINESS.md`.

## Build a local binary

```bash
bun run build
```

That writes compiled binaries to:

```text
dist/opchain
dist/oprun
```

## Install locally

```bash
bun run install-local
```

That installs the binaries to:

```text
~/.local/bin/opchain
~/.local/bin/oprun
```

## Signing and notarization

The release signs both binaries with a Developer ID Application identity, the
hardened runtime, and a secure timestamp, then notarizes them with an App Store
Connect API key.

The release runs directly on the Mini, outside GitHub Actions. Its dedicated
keychain, `~/Library/Keychains/opchain-signing.keychain-db`, holds the
non-extractable Developer ID Application private key with `codesign` access,
plus Apple's Developer ID G2 intermediate. The release command reads the
keychain password from 1Password with no prompt, unlocks the keychain only
around signing, and relocks it on failure as well as success. See "How the
signing keychain is unlocked" below.

Notarization uses the local Keychain profile `opchain-release`. It uses the
existing App Store Connect API key; it does not need a new token. GitHub no
longer runs signing code on the Mini or receives its signing credentials.

To rebuild the keychain on a new signing Mac, create it, import the
intermediate and then the `.p12` with `security import ... -x -T
/usr/bin/codesign`, run `security set-key-partition-list -S
apple-tool:,apple:,codesign: -s`, and append it to `security list-keychains -d
user -s`.

The local command reads the existing repository variables
`MACOS_SIGNING_IDENTITY` and `APPLE_TEAM_ID` through your authenticated `gh` CLI.
The old Actions signing secrets are unused. No new npm token is needed. The
existing trusted publisher must be replaced with one bound to the `npm-publish`
environment before the first release.

### One-time publishing protection

After this PR is merged, Kevin configures these settings before releasing:

1. Before any dispatch, create `npm-publish` in the GitHub repository's
   Settings > Environments. Under Deployment branches and tags, choose Selected
   branches and tags and add only the branch `main`. Do not allow tags or other
   branches. A run that names a missing environment creates it without protection.
2. Right before the first real release, replace the npm trusted publisher.
   Existing connections cannot be edited in place. With npm 11.15.0 or later,
   list the publisher, then replace `<id from list>` with its ID below. Stop if
   any command fails; revocation must succeed before creating the scoped publisher.

```bash
npm trust list @dungle-scrubs/opchain
npm trust revoke @dungle-scrubs/opchain --id '<id from list>' &&
  npm trust github @dungle-scrubs/opchain --file release.yml \
    --repo dungle-scrubs/opchain --environment npm-publish --allow-publish
```

A new publisher must complete its first successful publish within 2 days or it
expires. If it expires, revoke and recreate it before publishing. Do not leave
an unscoped publisher active. See [npm's trusted-publisher setup and expiry rules](https://docs.npmjs.com/trusted-publishers/).

The `environment: npm-publish` line is inert as a security boundary until both
settings are configured. The line alone does not restrict a workflow on another
branch. No settings are changed by the release command or the automated tests.

### One-time notarization setup on the Mini

The API key is already in 1Password, Infra, in the document
`App Store Connect API key GJ2FC3XRK3 (notarization)`. Use the issuer UUID for
that key from App Store Connect or the existing release setup. Run this on the
Mini, entering that UUID when prompted:

```bash
opchain_notary_dir="$(mktemp -d)"
opchain primary --read op document get \
  'App Store Connect API key GJ2FC3XRK3 (notarization)' \
  --vault Infra --out-file "$opchain_notary_dir/AuthKey.p8"
printf 'App Store Connect issuer UUID for this API key: '
IFS= read -r opchain_issuer_id
xcrun notarytool store-credentials opchain-release \
  --key "$opchain_notary_dir/AuthKey.p8" --key-id GJ2FC3XRK3 \
  --issuer "$opchain_issuer_id"
rm -f "$opchain_notary_dir/AuthKey.p8"
rmdir "$opchain_notary_dir"
unset opchain_issuer_id opchain_notary_dir
```

`store-credentials` validates the credential before saving it. Do not proceed
with a release if validation fails. This setup and the first real release need
Kevin's one-time check; automated tests use fake Apple and publishing tools.

Entitlements: none. The binaries run under the hardened runtime with no
exceptions. This turns off Bun's JIT: measured on an M5 Max with Bun 1.3.14, a
3e8-iteration loop took 6.2 s instead of 1.8 s, while `opchain --help` startup
stayed at 21 to 27 ms. opchain's commands are short and wait on `op`, so no
exception is taken. If a future Bun needs it, add only
`com.apple.security.cs.allow-jit`, which restored full speed in the same
measurement.

For local signed installs:

```bash
OPCHAIN_CODESIGN_IDENTITY="Developer ID Application: <Name> (<TEAMID>)" bun run install-local
```

## npm

The package `@dungle-scrubs/opchain` ships the signed, notarized `dist/opchain`
and `dist/oprun` for Apple silicon Macs, with no runtime dependencies.

After the local command uploads all signed artifacts to a draft release, it
publishes the draft, then dispatches `main`'s `release.yml` with the published
tag as input. `gh` prints the created workflow run URL when available. The publishing
workflow has only a `workflow_dispatch` trigger, so a release event cannot run
the tag's copy of the workflow. The dispatch starts a `macos-15` verification
job with a 15-minute timeout. It requires the tag commit to be on main, checks each archive
against the checksum entry for its exact filename, and verifies both binaries
with strict code-signature validation, the configured Developer ID team, and an
online Apple notarization check. Bare CLI binaries cannot be stapled; the gate
uses `codesign --check-notarization` with an explicit `notarized` requirement.

The verifier uploads only those verified binary bytes as a workflow artifact.
The `npm` job on `ubuntu-latest` depends on it, checks out its immutable commit,
and publishes those bytes after checking the npm package contents. It never
re-downloads mutable GitHub release assets. The workflow filename remains
`release.yml`, preserving the existing OIDC trusted-publisher identity and
provenance. No npm token is used.

If dispatch fails, the GitHub release is already published, but npm publishing
has not started. Do not repeat signing or run the local release command again.
Retry the dispatch on `main`, using the published tag:

```bash
gh workflow run release.yml --repo dungle-scrubs/opchain --ref main -f "tag=$opchain_tag"
```

Use the same dispatch to retry a failed hosted publication. It re-verifies the
published binaries before npm; an unpublished draft is refused. Manual dispatch
publishes to npm and is not a signing dry run.

### Release from the Mini

First merge a version bump through a pull request. From an up-to-date Opchain
checkout on the Mini, create and push its version tag, then run the local command:

```bash
opchain_tag="v$(jq -r .version package.json)"
git tag "$opchain_tag"
git push origin "$opchain_tag"
bun run release:local "$opchain_tag"
```

The command fetches the tag and main from `dungle-scrubs/opchain`, requires the
tagged commit to be part of main, checks the tagged package version, and builds
that immutable commit in a temporary directory. Before dependency installation,
it checks that the tag's signing and notarization helpers are regular files,
not symlinks. After the tests and build, it creates both helpers in a separate
temporary directory from the immutable Git commit, with replacement objects
disabled, immediately before unlocking the signing keychain.

It runs lint, types, unit and integration tests before building and signing.
After signing it records both binary hashes in a separate temporary directory
that helpers and smoke copies do not use. It notarizes, smoke-tests copies, and
checks the hashes again before packaging. It rechecks the remote tag and release
absence immediately before creating the draft. To start from another Mac, use
`ssh mini` first.

### How the signing keychain is unlocked

The release asks for no password, so an agent can run it. The
signing-keychain password is in the 1Password item
`opchain signing keychain (mini)` in the `Infra` vault, and the script reads
it through `opchain primary` by its reference,
`op://Infra/5a2lsfcj452rmb3uo63tswi3he/password`.
`SIGNING_KEYCHAIN_PASSWORD_REF` overrides the reference.

After the build, the script compiles `scripts/unlock-keychain.swift` from the
working checkout and runs it in the foreground, so a stop sent to the script
takes effect only after the helper ends, and the relock always follows it. A
terminal's Ctrl-C or hangup reaches the helper directly. The helper:

1. Starts `opchain primary --read --value-fd 3 op read <reference>` with
   descriptor 3 on a private pipe, in its own process group set at spawn.
2. Reads the pipe while the relay runs, for at most 60 s. Once the relay exits, before reaping
   it, kills its process group and reads the pipe to EOF, as SECURITY.md asks
   of a relay caller. A stop signal kills the group and exits with 128 plus
   the signal number; if the release script dies, the helper kills the group
   and exits without unlocking.
3. Drops `op read`'s trailing newline, refuses an empty value, and unlocks
   the keychain with `SecKeychainUnlock`, which fails rather than opening a
   dialog when the password is wrong.

The password never appears in argv, a file, a shell variable or an
environment. A failed read or unlock stops the release before signing, and
the script relocks the keychain on every exit.

Only an explicit local invocation starts a release. Pushing a tag alone no
longer runs code on the Mini. Exit codes: 0 means released, 1 means validation
or a release step failed, and 2 means invalid command usage. `--help` exits 0.

An existing release or draft makes the command stop before signing. If an upload
fails, the draft remains unpublished and npm does not start. Inspect that draft
before retrying; the command never deletes or overwrites a release automatically.

A release lock also prevents concurrent local releases. If a crashed process
leaves a stale lock, the error prints its full path. Check the Mini's running
processes and release terminals first. Only after confirming no release is
running, remove the empty lock directory from the checkout:

```bash
rmdir "$(git rev-parse --path-format=absolute --git-common-dir)/opchain-local-release.lock"
```

Do not remove a live release's lock. `rmdir` refuses a nonempty directory.

## Verify the install

```bash
~/.local/bin/opchain --help
~/.local/bin/opchain doctor
~/.local/bin/oprun --help
```

`doctor` should report:

- the current binary path
- the config path

## Distribution dry run

The package is MIT-licensed. The release workflow checks these contents before it
publishes a release.

After building binaries, inspect the package contents with:

```bash
bun run build
bun run pack:dry-run
```

The dry run should include the compiled `dist/opchain` and `dist/oprun`
entrypoints declared in `package.json#bin`.

## Debug flags and JSON events

Supported debug flags:

```bash
--debug
--debug-format text
--debug-format json
```

JSON debug output uses newline-delimited event objects on stderr.

Current event families include:

- config loading and identity resolution
- token provider attempt, success, and failure
- `op` command classification and execution
- `.env.op` scan and validation
- expiry scan and threshold evaluation
- migration planning and apply

The event shape stays OTEL-compatible at a structural level:

- `timestamp`
- `trace_id`
- `span_id`
- `parent_span_id`
- `name`
- `status`
- `duration_ms`
- `attributes`

## Local trust notes

Local installs are ad-hoc signed unless a signing identity is present. Release
binaries are Developer ID signed and notarized.

Current practical guidance:

- install under a user-owned path like `~/.local/bin`
- inspect the source before building

## Justfile entrypoints

Current packaging-related entrypoints:

```bash
just build
just install-local
```
