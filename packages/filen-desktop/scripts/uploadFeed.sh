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
#   uploads, and the pointer is left untouched. If the live pointer names a newer version (builds of two tags can
#   overlap, so an older tag may publish after a newer one), the version's objects are uploaded and the pointer is left
#   on the newer version.
#   --manifests-only (the rollout workflow's percentage and pause modes): rewrite only the pointer, from the version
#   and stagingPercentage of the manifests in <dir>. <version> must already be live.
#   --rollback (the rollout workflow's rollback mode): rewrite only the pointer, to <version>, with the manifests'
#   stagingPercentage. The R2 leg first checks that desktop/releases/<version>/ exists on R2 and is not already the
#   live version; otherwise it refuses with exit 1. Nothing else is uploaded or changed.
#   The release Worker serves each manifest byte-identical to <dir> by injecting stagingPercentage with
#   withStagingPercentage.
#
# Environment: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID and RELEASES_BUCKET, all required; the
# R2 leg refuses before any read or write when one is empty. The AWS CLI talks to R2's S3 API; the pointer and the
# upload order come from packages/filen-releases/scripts/uploadPlan.ts (plain Node, no node_modules).
#
# Outcome: on GitHub Actions the step output `pointer` is `written`, `unchanged` (the version was already live) or
# `left` (a newer version is live), so the caller reads the served feed back only when it names <version>.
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

# Records the outcome for the calling workflow step; a no-op outside GitHub Actions.
outcome() {
	if [ -n "${GITHUB_OUTPUT:-}" ]; then
		echo "pointer=$1" >> "${GITHUB_OUTPUT}"
	fi
}

upload_r2() {
	local name missing=0

	for name in R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY CLOUDFLARE_ACCOUNT_ID RELEASES_BUCKET; do
		if [ -z "${!name:-}" ]; then
			echo "::error::${name} is not set" >&2
			missing=1
		fi
	done

	if [ "${missing}" -ne 0 ]; then
		exit 1
	fi

	export AWS_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID}" AWS_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY}" AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required

	local endpoint="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
	local scripts
	scripts="$(dirname "$0")/../../filen-releases/scripts"
	tmp="$(mktemp -d)"
	trap 'rm -rf "${tmp}"' EXIT

	# The live pointer; a bucket without one reads as empty.
	if ! aws s3api get-object --endpoint-url "${endpoint}" --bucket "${RELEASES_BUCKET}" --key desktop/current.json "${tmp}/live.json" > /dev/null 2> "${tmp}/stderr"; then
		if grep -q -e NoSuchKey -e '(404)' "${tmp}/stderr"; then
			: > "${tmp}/live.json"
		else
			cat "${tmp}/stderr" >&2
			fail "could not read desktop/current.json from R2"
		fi
	fi

	local mode_flag=()

	case "${mode}" in
		manifests-only) mode_flag=(--manifests-only) ;;
		rollback)
			mode_flag=(--rollback)

			if ! aws s3api head-object --endpoint-url "${endpoint}" --bucket "${RELEASES_BUCKET}" --key "desktop/releases/${version}/latest.yml" > /dev/null 2> "${tmp}/stderr"; then
				cat "${tmp}/stderr" >&2
				fail "${version} is not on R2"
			fi
			;;
	esac

	# Computed and validated before any upload. 10: already live; 11: older than the live version (full mode only).
	local status=0
	node "${scripts}/uploadPlan.ts" pointer "${dir}" "${version}" --live "${tmp}/live.json" ${mode_flag[@]+"${mode_flag[@]}"} > "${tmp}/current.json" || status=$?

	local write_pointer=true

	case "${status}" in
		0) ;;
		10)
			echo "::notice::${version} is already live on R2; nothing to upload"
			outcome unchanged
			return 0
			;;
		11)
			if [ "${mode}" != "full" ]; then
				exit 11
			fi

			write_pointer=false
			;;
		*) exit "${status}" ;;
	esac

	if [ "${mode}" = "full" ]; then
		node "${scripts}/uploadPlan.ts" files "${dir}" "${version}" > "${tmp}/files"

		local file key

		while IFS=$'\t' read -r -u 3 file key; do
			aws s3 cp --endpoint-url "${endpoint}" --only-show-errors "${dir}/${file}" "s3://${RELEASES_BUCKET}/${key}"
		done 3< "${tmp}/files"
	fi

	if [ "${write_pointer}" = false ]; then
		local live
		live="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "${tmp}/live.json")"
		echo "::warning::${version} is older than the live ${live}; uploaded, pointer left"
		outcome left
		return 0
	fi

	# Last, once every object it names is on R2.
	aws s3 cp --endpoint-url "${endpoint}" --only-show-errors --content-type application/json "${tmp}/current.json" "s3://${RELEASES_BUCKET}/desktop/current.json"
	outcome written
}

upload_r2
