#!/usr/bin/env bash
# Run explicitly on the signing Mac, never from a GitHub Actions runner.
set -euo pipefail
# Release credentials stay in Keychain; do not pass old CI secret variables to builds.
unset MACOS_SIGNING_KEYCHAIN_PASSWORD APPLE_API_KEY_P8_BASE64 APPLE_API_KEY_PATH APPLE_API_KEY_ID APPLE_API_ISSUER_ID

usage() {
  printf '%s\n' 'Usage: release-local.sh <vX.Y.Z>' \
    'Build, sign, notarize, and publish an existing tag from origin/main.' \
    'Requires the opchain-release notary Keychain profile. With SIGNING_KEYCHAIN_PASSWORD_REF set to' \
    'an op:// reference, reads the signing-keychain password through opchain; otherwise prompts for it.' \
    'Exit 0: released; 1: validation or release failed; 2: usage error.'
}
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }
if [[ $# == 1 && "$1" == --help ]]; then usage; exit 0; fi
if [[ $# != 1 || ! "$1" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$ ]]; then
  usage >&2
  exit 2
fi
tag="$1"
[[ "${GITHUB_ACTIONS:-}" != true ]] || fail 'run this command directly on the Mini, outside Actions'
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]] || fail 'an Apple silicon Mac is required'
for tool in git bun gh jq security xcrun tar shasum perl mkfifo; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"
done
if [[ -n "${SIGNING_KEYCHAIN_PASSWORD_REF-}" ]]; then
  [[ "$SIGNING_KEYCHAIN_PASSWORD_REF" == op://* ]] || fail 'SIGNING_KEYCHAIN_PASSWORD_REF must be an op:// reference'
  command -v opchain >/dev/null 2>&1 || fail 'opchain is required to read the signing-keychain password'
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
repo='dungle-scrubs/opchain'
keychain="$HOME/Library/Keychains/opchain-signing.keychain-db"
[[ -f "$keychain" ]] || fail 'the Mini signing keychain is missing'
common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)"
lock="$common/opchain-local-release.lock"
mkdir "$lock" 2>/dev/null || fail "another local release may be running; inspect lock $lock before retrying"
work=''
helpers=''
hashes=''
unlocked=0
relay_pid=''
helper_pid=''
cleanup() {
  local status=$?
  trap - EXIT
  # A stop while the password is being read: end both process groups first.
  # Before setpgrp has run, the group does not exist yet: kill the process itself.
  for pid in "$relay_pid" "$helper_pid"; do
    [[ -z "$pid" ]] || kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  done
  if [[ "$unlocked" == 1 ]] && ! security lock-keychain "$keychain"; then
    printf 'error: could not relock the signing keychain\n' >&2
    status=1
  fi
  [[ -z "$work" ]] || rm -rf "$work"
  [[ -z "$helpers" ]] || rm -rf "$helpers"
  [[ -z "$hashes" ]] || rm -rf "$hashes"
  rmdir "$lock" || printf 'warning: could not remove lock %s\n' "$lock" >&2
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
work="$(mktemp -d)"
remote="$(git -C "$root" config --get remote.origin.url)" || fail 'origin must be dungle-scrubs/opchain on GitHub'
case "$remote" in
  git@github.com:dungle-scrubs/opchain|git@github.com:dungle-scrubs/opchain.git|https://github.com/dungle-scrubs/opchain|https://github.com/dungle-scrubs/opchain.git|ssh://git@github.com/dungle-scrubs/opchain.git) ;;
  *) fail 'origin must be dungle-scrubs/opchain on GitHub' ;;
esac
git -C "$root" fetch --no-tags origin \
  '+refs/heads/main:refs/remotes/origin/main' "refs/tags/$tag:refs/tags/$tag"
commit="$(git -C "$root" rev-parse --verify "refs/tags/$tag^{commit}")"
git -C "$root" merge-base --is-ancestor "$commit" refs/remotes/origin/main || fail 'release tag must be part of origin/main'
git -C "$root" archive "$commit" | tar -x -C "$work"
version="$(jq -r .version "$work/package.json")"
[[ "$tag" == "v$version" ]] || fail 'tag does not match the tagged package.json version'
for script in sign-macos.sh notarize-macos.sh; do
  [[ -f "$work/scripts/$script" && ! -L "$work/scripts/$script" ]] || fail "tag is missing regular scripts/$script"
done
if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  fail 'a release or draft already exists for this tag; inspect it before retrying'
fi
identity="$(gh api "repos/$repo/actions/variables/MACOS_SIGNING_IDENTITY" --jq .value)"
team="$(gh api "repos/$repo/actions/variables/APPLE_TEAM_ID" --jq .value)"
[[ -n "$identity" && "$identity" != null && -n "$team" && "$team" != null ]] || fail 'repository signing identity and team variables are required'
(
  cd "$work"
  bun install --frozen-lockfile
  bun run lint
  bun run typecheck
  bun run test:unit
  bun run test:integration
  bun run build
) >&2
# Create helpers from the immutable commit after all tag-controlled build steps.
helpers="$(mktemp -d)"
for script in sign-macos.sh notarize-macos.sh; do
  git --no-replace-objects -C "$root" show "$commit:scripts/$script" > "$helpers/$script"
  chmod 700 "$helpers/$script"
done
unlocked=1
if [[ -n "${SIGNING_KEYCHAIN_PASSWORD_REF-}" ]]; then
  # The password goes from opchain's relay descriptor straight into the
  # helper's stdin: never argv, a file, a variable or an environment.
  cat > "$helpers/unlock-keychain.swift" <<'SWIFT'
import Foundation
import Security

func fail(_ message: String) -> Never {
  FileHandle.standardError.write(Data("error: \(message)\n".utf8))
  exit(1)
}

var password = [UInt8](FileHandle.standardInput.readDataToEndOfFile())
// `op read` ends the value with one newline.
if password.last == 0x0A { password.removeLast() }
guard !password.isEmpty else { fail("no signing-keychain password arrived") }
var opened: SecKeychain?
guard SecKeychainOpen(CommandLine.arguments[1], &opened) == errSecSuccess, let keychain = opened else {
  fail("could not open the signing keychain")
}
// usePassword true: a wrong password fails here and never opens a dialog.
let status = password.withUnsafeBufferPointer {
  SecKeychainUnlock(keychain, UInt32($0.count), $0.baseAddress, true)
}
guard status == errSecSuccess else { fail("could not unlock the signing keychain (\(status))") }
SWIFT
  # A FIFO in the private helpers folder carries the value; it holds no data at rest.
  mkfifo -m 600 "$helpers/keychain-password"
  # Each side runs in its own process group (SECURITY.md: the relay's process
  # lifecycle is the caller's), so cleanup can kill everything either started.
  perl -e 'setpgrp(0, 0) or die "setpgrp: $!"; exec { $ARGV[0] } @ARGV or die "exec: $!"' \
    xcrun swift -suppress-warnings "$helpers/unlock-keychain.swift" "$keychain" \
    < "$helpers/keychain-password" &
  helper_pid=$!
  perl -e 'setpgrp(0, 0) or die "setpgrp: $!"; exec { $ARGV[0] } @ARGV or die "exec: $!"' \
    opchain primary --read --value-fd 3 op read "$SIGNING_KEYCHAIN_PASSWORD_REF" \
    3> "$helpers/keychain-password" >/dev/null &
  relay_pid=$!
  relay_status=0
  wait "$relay_pid" || relay_status=$?
  # Kill the relay's group after it exits and before waiting for the FIFO's EOF:
  # a descendant holding the write end would otherwise keep the helper waiting.
  kill -KILL -- "-$relay_pid" 2>/dev/null || true
  relay_pid=''
  helper_status=0
  wait "$helper_pid" || helper_status=$?
  helper_pid=''
  [[ "$relay_status" == 0 ]] || fail "could not read the signing-keychain password (opchain exited $relay_status)"
  [[ "$helper_status" == 0 ]] || fail 'could not unlock the signing keychain'
else
  # The CLI prompts for the password instead of putting it in argv or the environment.
  security unlock-keychain "$keychain"
fi
"$helpers/sign-macos.sh" --identity "$identity" --keychain "$keychain" \
  --team-id "$team" --timestamp "$work/dist/opchain" "$work/dist/oprun"
security lock-keychain "$keychain"
unlocked=0
hashes="$(mktemp -d)"
(cd "$work/dist" && shasum -a 256 opchain oprun) > "$hashes/notarized.sha256"
APPLE_NOTARY_PROFILE=opchain-release "$helpers/notarize-macos.sh" \
  "$work/dist/opchain" "$work/dist/oprun"
for name in opchain oprun; do
  cp "$work/dist/$name" "$helpers/$name"
  "$helpers/$name" --help >/dev/null
done
(cd "$work/dist" && shasum -a 256 -c "$hashes/notarized.sha256") || fail 'binary bytes changed after signing or notarization'
artifacts=()
for name in opchain oprun; do
  archive="$name-$tag-macos-arm64.tar.gz"
  tar -czf "$work/$archive" -C "$work/dist" "$name"
  (cd "$work" && shasum -a 256 "$archive" > "$archive.sha256")
  artifacts+=("$work/$archive" "$work/$archive.sha256")
done
# Recheck the remote tag, peeling annotated tags, after the build and notarization.
refs="$(git -C "$root" ls-remote --exit-code origin "refs/tags/$tag" "refs/tags/$tag^{}")" || fail 'release tag disappeared before release creation'
remote_commit=''
while read -r sha ref; do
  if [[ "$ref" == "refs/tags/$tag^{}" ]]; then remote_commit="$sha";
  elif [[ "$ref" == "refs/tags/$tag" && -z "$remote_commit" ]]; then remote_commit="$sha"; fi
done <<< "$refs"
[[ "$remote_commit" == "$commit" ]] || fail 'release tag moved before release creation'
if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  fail 'a release or draft appeared before release creation'
fi
# Publishing the draft last prevents the npm workflow racing the asset uploads.
gh release create "$tag" --repo "$repo" --verify-tag --draft \
  --title "$tag" --generate-notes "${artifacts[@]}"
gh release edit "$tag" --repo "$repo" --draft=false
if ! gh workflow run release.yml --repo "$repo" --ref main -f "tag=$tag"; then
  printf 'error: GitHub release %s is published, but npm publishing was not dispatched.\n' "$tag" >&2
  printf 'Retry: gh workflow run release.yml --repo %s --ref main -f tag=%s\n' "$repo" "$tag" >&2
  exit 1
fi
printf 'Released %s from %s. npm publishing was dispatched on main; gh prints the run URL above when available.\n' "$tag" "$commit"
