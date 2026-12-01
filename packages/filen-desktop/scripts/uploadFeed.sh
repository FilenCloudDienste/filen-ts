#!/usr/bin/env bash
# The one upload seam of the desktop update feed. Both release-desktop.yml and rollout-desktop.yml publish through it.
#
# Usage: uploadFeed.sh <dir> <version> [--manifests-only | --rollback]. The two flags are mutually exclusive.
#
# Inputs:
#   <dir> holds one version's artifacts, its latest*.yml and SHA256SUMS (full mode), or only its latest*.yml
#   (--manifests-only and --rollback). The manifests carry the desired stagingPercentage; an absent key means 100.
#
# Up front the script refuses when any manifest's version differs from <version>. It checks with grep/sed, so no Node
# is needed.
#
# The only leg is R2 (upload_r2):
#   Pointer first: compute and validate desktop/current.json ({ "version": "<version>", "stagingPercentage": N }, with
#   the key only when present) before any upload.
#   Full mode: upload every file in <dir> under desktop/releases/<version>/: artifacts and SHA256SUMS first, then the
#   manifests; then write the pointer last. If the live pointer already names <version>, full mode is an R2 no-op: no
#   uploads, and the pointer is left untouched.
#   --manifests-only (the rollout workflow's percentage and pause modes): rewrite only the pointer, from the version
#   and stagingPercentage of the manifests in <dir>. <version> must already be live.
#   --rollback (the rollout workflow's rollback mode): rewrite only the pointer, to <version>, with the manifests'
#   stagingPercentage. The R2 leg first checks that desktop/releases/<version>/ exists on R2 and is not already the
#   live version; otherwise it refuses with exit 1. Nothing else is uploaded or changed.
#   The release Worker serves each manifest byte-identical to <dir> by injecting stagingPercentage with
#   withStagingPercentage.
#
# Until the R2 leg is implemented, upload_r2 fails, so a release can never skip the feed silently.
#
# Exit: non-zero on the first failure.
#
# SHA256SUMS: written in release/ by release-desktop.yml as `sha256sum -- <every file except SHA256SUMS>` (GNU
# format, sorted by name).
set -euo pipefail

usage="usage: uploadFeed.sh <dir> <version> [--manifests-only | --rollback]"

fail() {
	echo "::error::$1" >&2
	exit 1
}

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
	fail "${usage}"
fi

dir="$1"
version="$2"
mode="full"

if [ "$#" -eq 3 ]; then
	case "$3" in
		--manifests-only) mode="manifests-only" ;;
		--rollback) mode="rollback" ;;
		*) fail "${usage}" ;;
	esac
fi

if ! [[ "${version}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	fail "${version} is not a stable x.y.z version"
fi

if [ ! -d "${dir}" ]; then
	fail "${dir} is not a directory"
fi

shopt -s nullglob
manifests=("${dir}"/latest*.yml)
shopt -u nullglob

if [ "${#manifests[@]}" -eq 0 ]; then
	fail "no latest*.yml in ${dir}"
fi

for manifest in "${manifests[@]}"; do
	# The top-level version line, unquoted, with any trailing carriage return or whitespace dropped.
	found="$(grep -m 1 -E '^version:' "${manifest}" | sed -E "s/^version:[[:space:]]*//; s/[[:space:]]+\$//; s/^['\"](.*)['\"]\$/\\1/")" || true

	if [ "${found}" != "${version}" ]; then
		fail "${manifest} is version '${found}', not ${version}"
	fi
done

if [ "${mode}" = "full" ] && [ ! -f "${dir}/SHA256SUMS" ]; then
	fail "no SHA256SUMS in ${dir}"
fi

upload_r2() {
	echo "::error::the R2 upload leg is not implemented yet" >&2
	exit 1
}

upload_r2
