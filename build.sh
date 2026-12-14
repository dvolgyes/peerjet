#!/usr/bin/env bash
# Usage: ./build.sh [VERSION]
#
# Prepares a release on the current branch: stops if a tracked file has changes or npm audit finds an advisory,
# sets the package version (the next patch version, or VERSION as MAJOR.MINOR.PATCH), commits it, and makes the
# annotated tag vVERSION. It pushes nothing; pushing the tag starts the release workflow.
set -euo pipefail

cd "$(dirname "$0")"

fail() {
	echo "build.sh: $*" >&2
	exit 1
}

[[ $# -le 1 ]] || fail "give at most one version, for example: ./build.sh 0.2.0"
if [[ $# -eq 1 && ! $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	fail "the version '$1' is not MAJOR.MINOR.PATCH"
fi

git update-index -q --refresh
if ! git diff --quiet || ! git diff --cached --quiet; then
	git status --short --untracked-files=no >&2
	fail "commit or discard the changes to tracked files first"
fi

npm audit --audit-level=low >&2 || fail "npm audit found advisories"

npm version "${1:-patch}" --no-git-tag-version >/dev/null
version=$(node -p 'require("./package.json").version')
tag="v$version"
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
	git checkout -- package.json package-lock.json
	fail "the tag $tag exists already"
fi

git add package.json package-lock.json
if ! git commit -q -m "Release $version"; then
	git restore --staged --worktree package.json package-lock.json
	fail "the commit of version $version failed"
fi
git tag -a "$tag" -m "Release $version"
echo "Tagged $tag. Push the branch, then the tag: git push && git push origin $tag" >&2
echo "$tag"
