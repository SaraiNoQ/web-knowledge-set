#!/usr/bin/env bash
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/desktop-release-anchor.sh"
verify_desktop_dispatch_source
tag="v$VERSION"
mkdir release-assets
files=("Zhiye_${VERSION}_aarch64.dmg" "Zhiye_${VERSION}_aarch64.pkg" "Zhiye_${VERSION}_x64-setup.exe" "Zhiye_${VERSION}_amd64.deb" RELEASE_NOTES.md)
platforms=(macos macos windows linux macos)
# Check exact known filenames before any release/tag mutation. Never trust a
# manifest with arbitrary paths, nor accept missing installer entries.
for i in "${!files[@]}"; do
  dir="$ARTIFACT_DIR/${platforms[$i]}"
  file="${files[$i]}"
  test -s "$dir/$file"
  digest=$(sha256sum "$dir/$file" | cut -c1-64)
  tr -d '\r' < "$dir/SHA256SUMS" | grep -Fx "$digest  $file" >/dev/null
  cp "$dir/$file" release-assets/
done
(cd release-assets && sha256sum "${files[@]}" > SHA256SUMS)
ensure_tag "$(anchor_tag)"
ensure_tag "$tag"
verify_desktop_dispatch_source
if gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft > existing-release.json; then
  draft=$(jq -er '.isDraft | tostring' existing-release.json)
else
  gh release create "$tag" --repo "$GITHUB_REPOSITORY" --draft --verify-tag \
    --title "织页 $VERSION" --notes-file release-assets/RELEASE_NOTES.md release-assets/*
  draft=true
fi
mkdir downloaded-assets
gh release download "$tag" --repo "$GITHUB_REPOSITORY" --dir downloaded-assets
# Immutable releases are authoritative; on a draft resume bytes must match.
expected=$(printf '%s\n' "${files[@]}" SHA256SUMS | LC_ALL=C sort)
actual=$(find downloaded-assets -maxdepth 1 -type f -printf '%f\n' | LC_ALL=C sort)
test "$actual" = "$expected"
for file in "${files[@]}"; do
  digest=$(sha256sum "downloaded-assets/$file" | cut -c1-64)
  grep -Fx "$digest  $file" downloaded-assets/SHA256SUMS >/dev/null
done
if [[ "$draft" == true ]]; then
  cmp release-assets/SHA256SUMS downloaded-assets/SHA256SUMS
  verify_desktop_dispatch_source
  test "$(tag_sha "$tag")" = "$SOURCE_SHA"
  gh release edit "$tag" --repo "$GITHUB_REPOSITORY" --draft=false --latest=true
fi
test "$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json isDraft --jq .isDraft)" = false
printf 'All desktop installers: https://github.com/%s/releases/tag/%s\nSource: %s\n' "$GITHUB_REPOSITORY" "$tag" "$SOURCE_SHA" >> "$GITHUB_STEP_SUMMARY"
