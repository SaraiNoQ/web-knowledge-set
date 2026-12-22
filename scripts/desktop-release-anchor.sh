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
