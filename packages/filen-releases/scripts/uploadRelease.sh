#!/usr/bin/env bash
# The upload seam of releases without update manifests: Android's public APK, and the iOS and web archives the release
# Worker never serves. release-mobile.yml and release-web.yml publish through it; desktop has its own (uploadFeed.sh).
#
# Usage: uploadRelease.sh <android|ios-archive|web-archive> <dir> <version> [--meta <file>]
#
# <dir> holds exactly SHA256SUMS and the product's artifact (uploadPlan.ts product-files). android needs --meta: a file
# outside <dir> with {"versionCode", "certificateSha256"} of the built APK, which the pointer carries.
#
# A version whose artifact is already on R2 is a re-run: nothing is uploaded, and the stored SHA256SUMS must equal
# <dir>'s, or the run is a rebuild and is refused (stored versions are immutable). Otherwise SHA256SUMS goes up first
# and the artifact last. Either way both are then read back and checked. android then writes android/current.json last, unless a
# newer version is live (builds of two tags can overlap); a re-run of the live version keeps it.
#
# Environment: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CLOUDFLARE_ACCOUNT_ID and RELEASES_BUCKET, all required; the
# seam refuses before any request when one is empty. Exit: non-zero on the first failure.
set -euo pipefail

usage="usage: uploadRelease.sh <android|ios-archive|web-archive> <dir> <version> [--meta <file>]"

fail() {
	echo "::error::$1" >&2
	exit 1
}

if [ "$#" -ne 3 ] && [ "$#" -ne 5 ]; then
	fail "${usage}"
fi

product="$1"
dir="$2"
version="$3"
meta=""

if [ "$#" -eq 5 ]; then
	[ "$4" = "--meta" ] || fail "${usage}"
	meta="$5"
fi

case "${product}" in
	android) [ -n "${meta}" ] || fail "android needs --meta <file>" ;;
	ios-archive | web-archive) [ -z "${meta}" ] || fail "--meta is for android only" ;;
	*) fail "${usage}" ;;
esac

[ -d "${dir}" ] || fail "${dir} is not a directory"

missing=0

for name in R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY CLOUDFLARE_ACCOUNT_ID RELEASES_BUCKET; do
	if [ -z "${!name:-}" ]; then
		echo "::error::${name} is not set" >&2
		missing=1
	fi
done

[ "${missing}" -eq 0 ] || exit 1

export AWS_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID}" AWS_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY}" AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required

endpoint="https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com"
scripts="$(dirname "$0")"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

# Validated before any request: the version, the directory's two files, the sums naming exactly the artifact.
node "${scripts}/uploadPlan.ts" product-files "${product}" "${dir}" "${version}" > "${tmp}/files"

sums_key="$(sed -n '1p' "${tmp}/files" | cut -f2)"
artifact_key="$(sed -n '2p' "${tmp}/files" | cut -f2)"

# Exit 0 when the key is on R2 and 1 when it is not; any other failure stops the script.
exists() {
	if aws s3api head-object --endpoint-url "${endpoint}" --bucket "${RELEASES_BUCKET}" --key "$1" > /dev/null 2> "${tmp}/stderr"; then
		return 0
	fi

	if grep -q -e NoSuchKey -e '(404)' "${tmp}/stderr"; then
		return 1
	fi

	cat "${tmp}/stderr" >&2
	fail "could not check $1 on R2"
}

# The artifact goes up last, so its presence means the version is fully stored.
if exists "${artifact_key}"; then
	aws s3 cp --endpoint-url "${endpoint}" --only-show-errors "s3://${RELEASES_BUCKET}/${sums_key}" "${tmp}/stored-SHA256SUMS"

	if ! cmp -s "${tmp}/stored-SHA256SUMS" "${dir}/SHA256SUMS"; then
		echo "stored:" >&2
		cat "${tmp}/stored-SHA256SUMS" >&2
		echo "this run:" >&2
		cat "${dir}/SHA256SUMS" >&2
		fail "${product} ${version} on R2 is a different build than this run's; stored versions are never replaced"
	fi

	echo "::notice::${product} ${version} is already on R2 with the same SHA256SUMS; nothing uploaded"
else
	while IFS=$'\t' read -r -u 3 file key type; do
		aws s3 cp --endpoint-url "${endpoint}" --only-show-errors --content-type "${type}" "${dir}/${file}" "s3://${RELEASES_BUCKET}/${key}"
	done 3< "${tmp}/files"
fi

# Every stored object as R2 holds it, checked against this run's sums, on a re-run too: a run that stopped after its
# upload never verified it, and the pointer below must only ever name verified bytes.
mkdir "${tmp}/readback"

while IFS=$'\t' read -r -u 3 file key type; do
	aws s3 cp --endpoint-url "${endpoint}" --only-show-errors "s3://${RELEASES_BUCKET}/${key}" "${tmp}/readback/${file}"
done 3< "${tmp}/files"

cmp -s "${tmp}/readback/SHA256SUMS" "${dir}/SHA256SUMS" || fail "the SHA256SUMS read back from R2 differs from this run's"
(cd "${tmp}/readback" && sha256sum -c SHA256SUMS > /dev/null) || fail "an object read back from R2 does not match SHA256SUMS"

[ "${product}" = "android" ] || exit 0

# The live pointer; a bucket without one reads as empty.
if ! aws s3api get-object --endpoint-url "${endpoint}" --bucket "${RELEASES_BUCKET}" --key android/current.json "${tmp}/live.json" > /dev/null 2> "${tmp}/stderr"; then
	if grep -q -e NoSuchKey -e '(404)' "${tmp}/stderr"; then
		: > "${tmp}/live.json"
	else
		cat "${tmp}/stderr" >&2
		fail "could not read android/current.json from R2"
	fi
fi

status=0
node "${scripts}/uploadPlan.ts" android-pointer "${version}" --meta "${meta}" --live "${tmp}/live.json" > "${tmp}/current.json" || status=$?

case "${status}" in
	0)
		# Last, once the version it names is stored and read back.
		aws s3 cp --endpoint-url "${endpoint}" --only-show-errors --content-type application/json "${tmp}/current.json" "s3://${RELEASES_BUCKET}/android/current.json"
		;;
	10) echo "::notice::android ${version} is already live; pointer kept" ;;
	11) echo "::warning::android ${version} is older than the live version; uploaded, pointer left" ;;
	*) exit "${status}" ;;
esac
