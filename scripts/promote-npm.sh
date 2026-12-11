#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Point the npm dist-tag latest at a pre-release that publish-npm.sh has just published (beta), so the plain
# `npx gource-online` runs it, for both packages: the protocol first, then the CLI.
#   scripts/promote-npm.sh <artifact-dir> <version>
# Only after the registry serves both versions with provenance and with the integrity of these exact tarballs, and
# only while latest is a lower pre-release: once a stable version is latest, a pre-release never takes it, and latest
# never moves back. A version without a pre-release part is already latest (publish-npm.sh). The release job runs
# this last, with npm trusted publishing: each package's trusted publisher needs its "Allow npm dist-tag" permission
# (npm 11.21 or later). Whatever fails, it prints the commands that finish the job by hand.
set -euo pipefail

dir=${1:?usage: promote-npm.sh <artifact-dir> <version>}
version=${2:?usage: promote-npm.sh <artifact-dir> <version>}
case "$version" in
  *-*) ;;
  *) echo "$version is not a pre-release: publish-npm.sh already made it latest"; exit 0 ;;
esac
dir=$(cd "$dir" && pwd)
packages=(@gource-online/protocol gource-online)

manual() {
  echo "Both packages and the GitHub Release are published; latest may not have moved. Check the step's log and npm dist-tag ls, then, with an npm login:" >&2
  for name in "${packages[@]}"; do echo "  npm dist-tag add $name@$version latest" >&2; done
}
trap 'status=$?; [ "$status" = 0 ] || manual' EXIT

integrity() { printf 'sha512-%s' "$(openssl dgst -sha512 -binary "$1" | openssl base64 -A)"; }

check() {
  local name=$1 tarball=$2 served attempt
  # The registry may take a moment to serve a version it has just accepted.
  for attempt in 1 2 3 4 5 6; do
    served=$(npm view "$name@$version" dist.integrity dist.attestations.provenance.predicateType --json) && break
    [ "$attempt" = 6 ] && { echo "$name@$version: the registry does not serve it" >&2; return 1; }
    sleep "${PROMOTE_WAIT:-20}"
  done
  node -e '
    const [served, integrity, name] = [JSON.parse(process.argv[1]), process.argv[2], process.argv[3]];
    if (served["dist.integrity"] !== integrity) throw new Error(`${name}: the registry serves another tarball`);
    if (served["dist.attestations.provenance.predicateType"] !== "https://slsa.dev/provenance/v1") throw new Error(`${name}: no provenance`);
  ' "$served" "$(integrity "$tarball")" "$name"
}

# promotes <current latest>: exit 0 when <version> should take latest from it. SemVer precedence.
promotes() {
  node -e '
    const parse = (v) => { const [core, pre] = v.split(/-(.*)/s); return { core: core.split(".").map(Number), pre: pre === undefined ? null : pre.split(".") }; };
    const cmp = (a, b) => {
      const x = parse(a), y = parse(b);
      for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
      if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
      for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
        const p = x.pre[i], q = y.pre[i];
        if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
        if (p === q) continue;
        const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
        if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
        if (pn !== qn) return pn ? -1 : 1;
        return p < q ? -1 : 1;
      }
      return 0;
    };
    const [version, latest] = process.argv.slice(1);
    process.exit(!latest.includes("-") || cmp(version, latest) <= 0 ? 1 : 0);
  ' "$version" "$1"
}

check @gource-online/protocol "$dir/gource-online-protocol-$version.tgz"
check gource-online "$dir/apps/cli/gource-online-$version.tgz"

move=()
for name in "${packages[@]}"; do
  latest=$(npm view "$name" dist-tags.latest)
  if promotes "$latest"; then
    move+=("$name")
  else
    echo "$name: latest stays $latest (a stable version, or not lower than $version)"
  fi
done
for name in ${move[@]+"${move[@]}"}; do npm dist-tag add "$name@$version" latest; done
for name in "${packages[@]}"; do npm dist-tag ls "$name"; done
