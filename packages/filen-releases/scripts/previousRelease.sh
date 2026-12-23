#!/usr/bin/env bash
# The start of a release's generated notes: prints the published release of the tag's product with the highest version
# below the tag's, or nothing when there is none. Without a start GitHub compares with the repository's previous
# release, which is usually another product's or a rolling test build. Prereleases count, drafts do not.
#
# Usage: previousRelease.sh <product>@<x.y.z>
#
# Environment: gh's GH_TOKEN and GH_REPO. Exit: non-zero when the releases cannot be listed.
set -euo pipefail

tag="$1"

gh release list --exclude-drafts --limit 1000 --json tagName --jq '.[].tagName' \
	| { grep -E "^${tag%@*}@[0-9]+\.[0-9]+\.[0-9]+$" || true; echo "${tag}"; } \
	| sort -uV \
	| awk -v tag="${tag}" '$0 == tag { print previous } { previous = $0 }'
