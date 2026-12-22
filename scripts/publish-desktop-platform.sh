#!/usr/bin/env bash
set -euo pipefail
[[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ && "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
case "$PLATFORM" in
  macos) tag="v$VERSION"; files=("Zhiye_${VERSION}_aarch64.dmg" "Zhiye_${VERSION}_aarch64.pkg");;
  windows) tag="v$VERSION-windows"; files=("Zhiye_${VERSION}_x64-setup.exe");;
  linux) tag="v$VERSION-linux"; files=("Zhiye_${VERSION}_amd64.deb");;
  *) exit 1;;
esac
status() { printf '\n### %s: %s\n\n[Release](https://github.com/%s/releases/tag/%s)\n' "$PLATFORM" "$1" "$GITHUB_REPOSITORY" "$tag" >> "$GITHUB_STEP_SUMMARY"; }
source "$(dirname -- "${BASH_SOURCE[0]}")/desktop-release-anchor.sh"
verify_authorized_source
(cd "$ARTIFACT_DIR" && sha256sum --strict --check SHA256SUMS)
mkdir release-assets
for file in "${files[@]}"; do
  test -f "$ARTIFACT_DIR/$file"
  tr -d '\r' < "$ARTIFACT_DIR/SHA256SUMS" | cut -c 67- | grep -Fx "$file" >/dev/null
  cp "$ARTIFACT_DIR/$file" release-assets/
done
(cd release-assets && sha256sum "${files[@]}" > SHA256SUMS)
if gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft > existing-release.json; then
  test "$(gh api "repos/$GITHUB_REPOSITORY/commits/$tag" --jq .sha)" = "$SOURCE_SHA"
  draft=$(jq -r .isDraft existing-release.json)
  mkdir existing-assets
  gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir existing-assets
  # Existing immutable release is authoritative; check integrity and required files,
  # then leave it untouched even if this rebuild is not byte-identical.
  (cd existing-assets && sha256sum --strict --check SHA256SUMS)
  for file in "${files[@]}"; do
    test -f "existing-assets/$file"
    tr -d '\r' < existing-assets/SHA256SUMS | cut -c 67- | grep -Fx "$file" >/dev/null
  done
  if [[ "$draft" == true ]]; then
    # An interrupted draft may be completed only with exactly matching bytes.
    cmp release-assets/SHA256SUMS existing-assets/SHA256SUMS
    verify_authorized_source
    gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false --latest=false
    status 'recovered verified draft'
  else
    status 'already published; existing assets verified, no writes'
  fi
  exit 0
fi
# Serialize publishers by version. The first verified platform pins the source.
verify_authorized_source
ensure_tag "$(anchor_tag)"
ensure_tag "$tag"
test "$(gh api "repos/$GITHUB_REPOSITORY/commits/$tag" --jq .sha)" = "$SOURCE_SHA"
notes="Installation package for $PLATFORM only, built from $SOURCE_SHA. See all platforms: https://github.com/$GITHUB_REPOSITORY/releases"
gh release create "$tag" --repo "$GITHUB_REPOSITORY" --draft --verify-tag \
  --title "织页 $VERSION ($PLATFORM)" --notes "$notes" release-assets/*
mkdir downloaded-assets
gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir downloaded-assets
cmp release-assets/SHA256SUMS downloaded-assets/SHA256SUMS
(cd downloaded-assets && sha256sum --strict --check SHA256SUMS)
verify_authorized_source
test "$(gh api "repos/$GITHUB_REPOSITORY/commits/$tag" --jq .sha)" = "$SOURCE_SHA"
gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false --latest=false
test "$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft --jq .isDraft)" = false
status published
