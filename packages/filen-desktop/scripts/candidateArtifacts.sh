#!/usr/bin/env bash
# The artifacts a release-desktop.yml run holds for its e2e: the signed builds (desktop-*) and the N-1 builds its e2e
# made (e2e-prev-*), each split per e2e entry (scripts/releaseArtifacts.ts), the newest unexpired artifact of each name
# with its id and digest, as one line of sorted JSON.
# desktop-e2e.yml's candidate run downloads exactly these ids and records the line; release-desktop.yml's publish
# compares it with its own run's. A rebuilt artifact has a new id. Fails when one of them is missing or expired.
# Needs gh (GH_TOKEN with actions: read), jq, Node and GITHUB_REPOSITORY.
set -euo pipefail

run="${1:-}"
if ! [[ "${run}" =~ ^[0-9]+$ ]]; then
	echo "usage: candidateArtifacts.sh <run-id>" >&2
	exit 2
fi

dir="$(dirname "$0")"
names="$(node "${dir}/releaseArtifacts.ts" names)"

gh api --paginate "repos/${GITHUB_REPOSITORY}/actions/runs/${run}/artifacts?per_page=100" --jq '.artifacts[]' |
	jq -s -S -c --argjson names "${names}" '
		[.[] | select(.expired | not) | select(.name as $name | $names | index($name))]
		| group_by(.name)
		| map(max_by(.created_at) | {key: .name, value: {id, digest}})
		| from_entries
		| if keys == $names then . else error("run artifacts missing or expired: \($names - keys | join(", "))") end'
