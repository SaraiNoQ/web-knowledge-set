# shellcheck shell=bash
# Read exact tags; only HTTP 404 means absent. All other errors fail closed.
tag_sha() {
  local result
  if result=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$1" --jq .object.sha 2>&1); then
    [[ "$result" =~ ^[a-f0-9]{40}$ ]] || return 1
    # Resolve annotated legacy tags to the commit, not the tag object.
    gh api "repos/$GITHUB_REPOSITORY/commits/$1" --jq .sha
  elif [[ "$result" != *'(HTTP 404)'* ]]; then
    printf 'Unable to read tag %s: %s\n' "$1" "$result" >&2
    return 1
  fi
}
anchor_tag() { printf 'desktop-source-v%s' "$VERSION"; }
verify_authorized_source() {
  local main bound existing t relation
  main=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha) || return 1
  bound=$(tag_sha "$(anchor_tag)") || return 1
  for t in "v$VERSION" "v$VERSION-windows" "v$VERSION-linux"; do
    existing=$(tag_sha "$t") || return 1
    if [[ -n "$existing" && "$existing" != "$SOURCE_SHA" ]]; then
      printf 'Existing %s is bound to another commit\n' "$t" >&2; return 1
    fi
    if [[ -n "$existing" ]]; then
      [[ -z "$bound" || "$bound" == "$existing" ]] || return 1
      bound=$existing
    fi
  done
  if [[ -z "$bound" ]]; then
    [[ "$main" == "$SOURCE_SHA" ]]
  else
    [[ "$bound" == "$SOURCE_SHA" ]] || return 1
    relation=$(gh api "repos/$GITHUB_REPOSITORY/compare/$SOURCE_SHA...$main" --jq .status) || return 1
    [[ "$relation" == identical || "$relation" == ahead ]]
  fi
}
ensure_tag() {
  local current
  current=$(tag_sha "$1") || return 1
  if [[ -z "$current" ]]; then
    # A sibling publisher may win the cross-platform anchor race. Only its exact source may continue.
    gh api --method POST "repos/$GITHUB_REPOSITORY/git/refs" -f ref="refs/tags/$1" -f sha="$SOURCE_SHA" --silent || true
    current=$(tag_sha "$1") || return 1
  fi
  [[ "$current" == "$SOURCE_SHA" ]]
}

# Validate the event and immutable version binding without consulting moving
# branch tips. The source job (below) separately validates freshness at dispatch.
verify_desktop_release_binding() {
  local bound existing historical_tag tip
  [[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ && "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid release SHA or version" >&2; return 1; }
  case "$GITHUB_EVENT_NAME:$GITHUB_REF" in
    workflow_dispatch:refs/heads/main|workflow_dispatch:refs/heads/release/desktop-v"$VERSION") ;;
    push:refs/tags/desktop-build-v"$VERSION")
      [[ "$(tag_sha "desktop-build-v$VERSION")" == "$SOURCE_SHA" ]] || { echo "Build tag does not match source" >&2; return 1; }
      ;;
    *) echo "Select main or release/desktop-v$VERSION, or explicitly push desktop-build-v$VERSION" >&2; return 1 ;;
  esac
  bound=$(tag_sha "$(anchor_tag)") || return 1
  existing=$(tag_sha "v$VERSION") || return 1
  [[ -z "$existing" || "$existing" == "$SOURCE_SHA" ]] || { echo "Published version is bound to a different source" >&2; return 1; }
  [[ -z "$bound" || "$bound" == "$SOURCE_SHA" ]] || { echo "Version anchor is bound to a different source" >&2; return 1; }
  for historical_tag in "v$VERSION-windows" "v$VERSION-linux"; do
    tip=$(tag_sha "$historical_tag") || return 1
    [[ -z "$tip" ]] || { echo "Historical platform tag already exists: $historical_tag" >&2; return 1; }
  done
}

# Only at the start of a new run, verify the selected branch tip and current
# main ancestry. A retry of a previously anchored version remains possible.
verify_desktop_dispatch_source() {
  local main bound existing relation branch tip
  verify_desktop_release_binding || return 1
  bound=$(tag_sha "$(anchor_tag)") || return 1
  existing=$(tag_sha "v$VERSION") || return 1
  if [[ -z "$bound" && -z "$existing" ]]; then
    case "$GITHUB_REF" in
      refs/heads/main) branch=main ;;
      *) branch="release/desktop-v$VERSION" ;;
    esac
    tip=$(gh api "repos/$GITHUB_REPOSITORY/commits/$branch" --jq .sha) || return 1
    [[ "$tip" == "$SOURCE_SHA" ]] || { echo "Selected branch has advanced; start a fresh run at its exact tip" >&2; return 1; }
    main=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha) || return 1
    relation=$(gh api "repos/$GITHUB_REPOSITORY/compare/$main...$SOURCE_SHA" --jq .status) || return 1
    [[ "$relation" == identical || "$relation" == ahead ]] || { echo "Desktop source does not contain main at dispatch; merge main first" >&2; return 1; }
  fi
}

# Publishing uses the successful source job from THIS workflow run. Never
# re-resolve the moving main/desktop branch after authenticated builds complete.
# GITHUB_SHA is immutable for the run, and the source job requires HEAD to match.
verify_desktop_publish_source() {
  [[ "${GITHUB_SHA:-}" == "$SOURCE_SHA" && "${VALIDATED_SOURCE_SHA:-}" == "$SOURCE_SHA" ]] || {
    echo "Publish requires the exact source validated by this run" >&2
    return 1
  }
  verify_desktop_release_binding
}
