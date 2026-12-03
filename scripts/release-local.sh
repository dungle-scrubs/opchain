#!/usr/bin/env bash
# Run explicitly on the signing Mac, never from a GitHub Actions runner.
set -euo pipefail
# Release credentials stay in Keychain; do not pass old CI secret variables to builds.
unset MACOS_SIGNING_KEYCHAIN_PASSWORD APPLE_API_KEY_P8_BASE64 APPLE_API_KEY_PATH APPLE_API_KEY_ID APPLE_API_ISSUER_ID

usage() {
  printf '%s\n' 'Usage: release-local.sh <vX.Y.Z>' \
    'Build, sign, notarize, and publish an existing tag from origin/main.' \
    'Requires the opchain-release notary Keychain profile; prompts to unlock the signing keychain.' \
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
for tool in git bun gh jq security xcrun tar shasum; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"
done
root="$(cd "$(dirname "$0")/.." && pwd)"
repo='dungle-scrubs/opchain'
keychain="$HOME/Library/Keychains/opchain-signing.keychain-db"
[[ -f "$keychain" ]] || fail 'the Mini signing keychain is missing'
common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)"
lock="$common/opchain-local-release.lock"
mkdir "$lock" 2>/dev/null || fail 'another local release is running; inspect the release lock before retrying'
work=''
unlocked=0
cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$unlocked" == 1 ]] && ! security lock-keychain "$keychain"; then
    printf 'error: could not relock the signing keychain\n' >&2
    status=1
  fi
  [[ -z "$work" ]] || rm -rf "$work"
  rmdir "$lock"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
work="$(mktemp -d)"
remote="$(git -C "$root" config --get remote.origin.url)"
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
# The CLI prompts for the password instead of putting it in argv or the environment.
unlocked=1
security unlock-keychain "$keychain"
"$root/scripts/sign-macos.sh" --identity "$identity" --keychain "$keychain" \
  --team-id "$team" --timestamp "$work/dist/opchain" "$work/dist/oprun"
security lock-keychain "$keychain"
unlocked=0
APPLE_NOTARY_PROFILE=opchain-release "$root/scripts/notarize-macos.sh" \
  "$work/dist/opchain" "$work/dist/oprun"
artifacts=()
for name in opchain oprun; do
  "$work/dist/$name" --help >/dev/null
  archive="$name-$tag-macos-arm64.tar.gz"
  tar -czf "$work/$archive" -C "$work/dist" "$name"
  (cd "$work" && shasum -a 256 "$archive" > "$archive.sha256")
  artifacts+=("$work/$archive" "$work/$archive.sha256")
done
# Publishing the draft last prevents the npm workflow racing the asset uploads.
gh release create "$tag" --repo "$repo" --verify-tag --draft \
  --title "$tag" --generate-notes "${artifacts[@]}"
gh release edit "$tag" --repo "$repo" --draft=false
printf 'Released %s from %s. Hosted Actions will publish npm from these artifacts.\n' "$tag" "$commit"
