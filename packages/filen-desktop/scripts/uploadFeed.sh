#!/usr/bin/env bash
# The one upload seam of the desktop update feed. Both release-desktop.yml and rollout-desktop.yml publish through it.
#
# Usage: uploadFeed.sh <dir> <version> [--resume | --manifests-only | --rollback | --promote]. The flags are mutually
# exclusive; --resume is full mode.
#
# Inputs:
#   <dir> holds one version's artifacts, its latest*.yml and SHA256SUMS (full mode), or only its latest*.yml
#   (--manifests-only, --rollback and --promote). The manifests carry the desired stagingPercentage; an absent key
#   means 100.
#
# Up front the script refuses when any manifest's version differs from <version>. It checks with grep/sed, so no Node
# is needed.
#
# The only leg is R2 (upload_r2):
#   Pointer first: compute and validate desktop/current.json ({ "version": "<version>", "stagingPercentage": N }, with
#   the key only when present) before any upload.
#   Full mode: upload every file in <dir> under desktop/releases/<version>/, each with its content type: artifacts and
#   SHA256SUMS first, then the manifests (latest.yml last); then write the pointer last. A version already stored on
#   R2 (desktop/releases/<version>/latest.yml exists) is a re-run and nothing is uploaded. Its pointer is kept when it
#   is live, so a rollout's staging stays; left when a newer version is live, or an older one and the release was
#   published, as after a rollback; and written when there is no pointer or, with --resume (the caller's GitHub release
#   was never published), an older version is live: a run that stopped before its pointer write. Before that write the
#   stored SHA256SUMS must equal <dir>'s. If the live pointer names a newer version and <version> is not stored (builds
#   of two tags can overlap, so an older tag may publish after a newer one), its objects are uploaded and the pointer
#   is left on the newer version.
#   --manifests-only (the rollout workflow's percentage and pause modes): rewrite only the pointer, from the version
#   and stagingPercentage of the manifests in <dir>. <version> must already be live.
#   --rollback (the rollout workflow's rollback mode): rewrite only the pointer, to <version>, with the manifests'
#   stagingPercentage. The R2 leg first checks that desktop/releases/<version>/ exists on R2 and is not already the
#   live version, and that the live version is newer; otherwise it refuses with exit 1. Nothing else is uploaded or
#   changed.
#   --promote (the rollout workflow's promote mode): as --rollback, but the live version must be older, or there must
#   be no pointer. It points the feed at a newer stored version by hand.
#   The release Worker serves each manifest byte-identical to <dir> by injecting stagingPercentage with
#   withStagingPercentage.
#
# Environment: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID and RELEASES_BUCKET, all required; the
# R2 leg refuses before any read or write when one is empty. The AWS CLI talks to R2's S3 API; the pointer and the
# upload order come from packages/filen-releases/scripts/uploadPlan.ts (plain Node, no node_modules).
#
# Outcome: on GitHub Actions the step output `pointer` is `written` (the pointer now names <version>), `live` (a
# re-run of the live version; the pointer was kept) or `left` (the pointer names another version). The caller reads
# the served feed back only after `written`, and otherwise the version's own stored copies.
#
# Exit: non-zero on the first failure.
#
# SHA256SUMS: written in release/ by release-desktop.yml as `sha256sum -- <every file except SHA256SUMS>` (GNU
# format, sorted by name).
set -euo pipefail

usage="usage: uploadFeed.sh <dir> <version> [--resume | --manifests-only | --rollback | --promote]"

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
resume=false

if [ "$#" -eq 3 ]; then
	case "$3" in
		--resume) resume=true ;;
		--manifests-only) mode="manifests-only" ;;
		--rollback) mode="rollback" ;;
		--promote) mode="promote" ;;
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

# Exit 0 when desktop/releases/<version>/latest.yml is on R2 and 1 when it is not; any other failure stops the script.
# uploadOrder (packages/filen-releases/src/layout.ts, LAST_OBJECT) puts latest.yml last of a version's objects and
# requires it, so its presence means every object of the version is stored.
stored() {
	if aws s3api head-object --endpoint-url "${endpoint}" --bucket "${RELEASES_BUCKET}" --key "desktop/releases/${version}/latest.yml" > /dev/null 2> "${tmp}/stderr"; then
		return 0
	fi

	if grep -q -e NoSuchKey -e '(404)' "${tmp}/stderr"; then
		return 1
	fi

	cat "${tmp}/stderr" >&2
	fail "could not check desktop/releases/${version}/ on R2"
}

# The live pointer's version, for messages; uploadPlan.ts has already parsed it.
live_version() {
	node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "${tmp}/live.json"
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

	endpoint="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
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
		full)
			if stored; then
				mode_flag=(--stored)
			fi

			if [ "${resume}" = true ]; then
				mode_flag+=(--resume)
			fi
			;;
		manifests-only) mode_flag=(--manifests-only) ;;
		rollback | promote)
			mode_flag=("--${mode}")

			if ! stored; then
				fail "${version} is not on R2"
			fi
			;;
	esac

	# Computed and validated before any upload. Full mode only, see uploadPlan.ts: 10 the version is live; 11 not stored,
	# a newer version live; 12 stored, a newer version live; 13 stored, an older version live, release published.
	local status=0
	node "${scripts}/uploadPlan.ts" pointer "${dir}" "${version}" --live "${tmp}/live.json" ${mode_flag[@]+"${mode_flag[@]}"} > "${tmp}/current.json" || status=$?

	if [ "${status}" -ge 10 ] && [ "${status}" -le 13 ] && [ "${mode}" != "full" ]; then
		exit "${status}"
	fi

	case "${status}" in
		0) ;;
		10)
			echo "::notice::${version} is already live on R2; nothing uploaded, pointer kept"
			outcome live
			return 0
			;;
		11) ;;
		12)
			echo "::notice::${version} is already on R2 and the live pointer names the newer $(live_version); nothing uploaded, pointer left"
			outcome left
			return 0
			;;
		13)
			echo "::warning::${version} is already on R2 and its GitHub release is published, but the live pointer names the older $(live_version), as after a rollback; nothing uploaded, pointer left. To point the feed at ${version}, dispatch rollout-desktop.yml with mode promote."
			outcome left
			return 0
			;;
		*) exit "${status}" ;;
	esac

	if [ "${mode}" = "full" ] && [ "${mode_flag[0]:-}" = "--stored" ]; then
		# A run that stopped before its pointer write: the stored copies are immutable and must be this run's artifacts.
		aws s3 cp --endpoint-url "${endpoint}" --only-show-errors "s3://${RELEASES_BUCKET}/desktop/releases/${version}/SHA256SUMS" "${tmp}/SHA256SUMS"

		if ! cmp -s "${tmp}/SHA256SUMS" "${dir}/SHA256SUMS"; then
			fail "the SHA256SUMS stored for ${version} on R2 differs from this run's; re-run the failed jobs of the run that uploaded it"
		fi

		echo "::notice::${version} is already on R2 and nothing newer is live; pointing the feed at it without uploading again"
	elif [ "${mode}" = "full" ]; then
		node "${scripts}/uploadPlan.ts" files "${dir}" "${version}" > "${tmp}/files"

		local file key type

		while IFS=$'\t' read -r -u 3 file key type; do
			aws s3 cp --endpoint-url "${endpoint}" --only-show-errors --content-type "${type}" "${dir}/${file}" "s3://${RELEASES_BUCKET}/${key}"
		done 3< "${tmp}/files"
	fi

	if [ "${status}" -eq 11 ]; then
		echo "::warning::${version} is older than the live $(live_version); uploaded, pointer left"
		outcome left
		return 0
	fi

	# Last, once every object it names is on R2.
	aws s3 cp --endpoint-url "${endpoint}" --only-show-errors --content-type application/json "${tmp}/current.json" "s3://${RELEASES_BUCKET}/desktop/current.json"
	outcome written
}

upload_r2
