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

# Explicit dispatch for desktop-only branches: a new release source must be the
# exact selected branch tip and contain current main; a retry may use its pinned
# version anchor even after main advances.
verify_desktop_dispatch_source() {
  local main bound existing relation branch tip historical_tag
  [[ "$SOURCE_SHA" =~ ^[a-f0-9]{40}$ && "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  case "$GITHUB_EVENT_NAME:$GITHUB_REF" in
    workflow_dispatch:refs/heads/main) branch=main ;;
    workflow_dispatch:refs/heads/release/desktop-v"$VERSION") branch="release/desktop-v$VERSION" ;;
    push:refs/tags/desktop-build-v"$VERSION")
      [[ "$(tag_sha "desktop-build-v$VERSION")" == "$SOURCE_SHA" ]] || return 1
      branch="release/desktop-v$VERSION"
      ;;
    *) echo "Select main or release/desktop-v$VERSION, or explicitly push desktop-build-v$VERSION" >&2; return 1 ;;
  esac
  bound=$(tag_sha "$(anchor_tag)") || return 1
  existing=$(tag_sha "v$VERSION") || return 1
  [[ -z "$existing" || "$existing" == "$SOURCE_SHA" ]] || return 1
  [[ -z "$bound" || "$bound" == "$SOURCE_SHA" ]] || return 1
  # Do not republish a historical split release under a new policy.
  for historical_tag in "v$VERSION-windows" "v$VERSION-linux"; do
    tip=$(tag_sha "$historical_tag") || return 1
    [[ -z "$tip" ]] || return 1
  done
  if [[ -z "$bound" && -z "$existing" ]]; then
    tip=$(gh api "repos/$GITHUB_REPOSITORY/commits/$branch" --jq .sha) || return 1
    [[ "$tip" == "$SOURCE_SHA" ]] || return 1
    main=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha) || return 1
    relation=$(gh api "repos/$GITHUB_REPOSITORY/compare/$main...$SOURCE_SHA" --jq .status) || return 1
    [[ "$relation" == identical || "$relation" == ahead ]] || return 1
  fi
}
