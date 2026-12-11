#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Tag a merged release pull request and start its release (.github/workflows/tag-release.yml).
#   scripts/tag-release.sh <commit>
# Runs in a checkout of <commit>, the new main, with GITHUB_REPOSITORY and GH_TOKEN set and `origin` writable.
# A version that already has its v tag is not a release: nothing happens, except when the tag is on <commit> and
# release.yml never ran on it (an earlier run tagged, then failed to start it): then it starts release.yml, so a re-run
# of this job recovers. A new version is tagged only when <commit>
# merged exactly one pull request from release/v<version> in this repository, whose one commit has the same tree, the
# release title and the maintainer's identity. Then the annotated tag v<version> goes on <commit>, once (no force:
# the rulesets keep v tags final), and release.yml starts on it. Its publish job waits for the `release`
# environment's approval. Anything else stops with an error and creates nothing.
set -euo pipefail
name=joe-byounghern-kim
email=9066602+joe-byounghern-kim@users.noreply.github.com
stop() { echo "not tagged: $*" >&2; exit 1; }

sha="${1:?usage: tag-release.sh <commit>}"
repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"
[ "$(git rev-parse HEAD)" = "$sha" ] || stop "the checkout is not $sha"
version="$(node -p "require('./packages/protocol/package.json').version")"
node scripts/check-versions.mjs --expect "$version" >/dev/null || stop "the packages do not all name $version"
tag="v$version"

start_release() {
  # A tag pushed with GITHUB_TOKEN starts no workflow on its own; release.yml checks the tag again and publishes only
  # after the release environment's approval.
  gh workflow run release.yml --repo "$repo" --ref "$tag" -f dry_run=false
  echo "release.yml started on $tag: approve its release environment to publish"
}

if remote_tag="$(git ls-remote --exit-code --tags origin "refs/tags/$tag^{}" "refs/tags/$tag")"; then
  # The commit the tag names (an annotated tag lists it as <tag>^{}).
  tagged="$(awk -v ref="refs/tags/$tag^{}" '$2 == ref { print $1 }' <<<"$remote_tag")"
  [ -n "$tagged" ] || tagged="$(awk -v ref="refs/tags/$tag" '$2 == ref { print $1 }' <<<"$remote_tag")"
  if [ "$tagged" != "$sha" ]; then
    echo "$tag already exists: $sha is not a release"
    exit 0
  fi
  # By commit, then by the run's ref: a run on a tag names the tag as its branch, whether a push or a dispatch.
  runs="$(gh api "repos/$repo/actions/workflows/release.yml/runs?head_sha=$sha&per_page=100" \
    --jq "[.workflow_runs[] | select(.head_branch == \"$tag\")] | length")" ||
    stop "cannot list release.yml's runs on $tag"
  if [ "$runs" != 0 ]; then
    echo "$tag is on $sha and release.yml has run on it: nothing to do"
    exit 0
  fi
  echo "$tag is on $sha but release.yml never ran on it: starting it"
  start_release
  exit 0
else
  status=$?
  [ "$status" = 2 ] || stop "cannot list the tags (git ls-remote exited $status)"
fi

# The pull request this push merged. GitHub links a merge commit to its pull request a moment after the merge.
merged='[.[] | select(.merged_at != null and .merge_commit_sha == $sha and .base.ref == "main")]'
pulls='[]'
for attempt in 1 2 3 4 5 6; do
  pulls="$(gh api "repos/$repo/commits/$sha/pulls" | jq -c --arg sha "$sha" "$merged")"
  [ "$(jq length <<<"$pulls")" = 0 ] || break
  [ "$attempt" = 6 ] || sleep "${TAG_RELEASE_WAIT:-10}"
done
[ "$(jq length <<<"$pulls")" = 1 ] || stop "$version is new, but $sha is not the merge of one pull request into main"
head_ref="$(jq -r '.[0].head.ref' <<<"$pulls")"
head_repo="$(jq -r '.[0].head.repo.full_name' <<<"$pulls")"
head_sha="$(jq -r '.[0].head.sha' <<<"$pulls")"
number="$(jq -r '.[0].number' <<<"$pulls")"
[ "$head_ref" = "release/$tag" ] && [ "$head_repo" = "$repo" ] ||
  stop "pull request #$number is $head_repo:$head_ref, not $repo:release/$tag"

# The release commit itself: what was reviewed is what main now holds.
git fetch -q --no-tags --depth=1 origin "$head_sha"
[ "$(git rev-parse "$head_sha^{tree}")" = "$(git rev-parse "$sha^{tree}")" ] ||
  stop "main's tree differs from the tree of pull request #$number: did main move before the merge?"
[ "$(git log -1 --format='%an <%ae>|%cn <%ce>|%s' "$head_sha")" = "$name <$email>|$name <$email>|Gource Online $version" ] ||
  stop "the release commit $head_sha does not carry the release title and the maintainer's identity"

git -c user.name="$name" -c user.email="$email" tag -a "$tag" -m "Gource Online $version" "$sha"
git push -q origin "refs/tags/$tag"
echo "tagged $tag -> $sha (pull request #$number)"
start_release
