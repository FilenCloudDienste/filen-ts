// The R2 bucket layout. Imported by the Worker and, without node_modules, by the plain-Node release scripts: it must
// keep only erasable syntax and import nothing but import-free filen-shared modules, by relative path.

import { isManifestName, isObjectName, isStableVersion, STABLE_VERSION } from "../../filen-shared/src/releaseFiles.ts"

export { isManifestName, isObjectName, isStableVersion, STABLE_VERSION }

export const RELEASES_BUCKET = "filen-releases"

// The only mutable object in the bucket; written last, after every object of the version it names.
export const DESKTOP_POINTER_KEY = "desktop/current.json"

export const DESKTOP_FEED_URL = "https://releases.filen.io/desktop/latest/"

export function desktopReleaseKey(version: string, name: string): string {
	if (!isStableVersion(version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(version)}`)
	}

	if (!isObjectName(name)) {
		throw new Error(`Invalid release object name: ${JSON.stringify(name)}`)
	}

	return `desktop/releases/${version}/${name}`
}

// The version's sha256sum listing of every other object it holds, uploaded first.
export const SUMS_OBJECT = "SHA256SUMS"

// The Content-Type each release object is stored with; the Worker serves the stored one.
const CONTENT_TYPES: readonly (readonly [suffix: string, type: string])[] = [
	[".exe", "application/vnd.microsoft.portable-executable"],
	[".zip", "application/zip"],
	[".dmg", "application/x-apple-diskimage"],
	[".deb", "application/vnd.debian.binary-package"],
	[".rpm", "application/x-rpm"]
]

export function objectContentType(name: string): string {
	if (isManifestName(name)) {
		return "text/yaml; charset=utf-8"
	}

	if (name === SUMS_OBJECT) {
		return "text/plain; charset=utf-8"
	}

	return CONTENT_TYPES.find(([suffix]) => name.endsWith(suffix))?.[1] ?? "application/octet-stream"
}

// The manifest uploaded last of a version's objects: once it is on R2, every object of the version is.
export const LAST_OBJECT = "latest.yml"

// SHA256SUMS goes up first, so any stored object of a version comes with the sums the release workflow compares a
// rebuild with. Artifacts go up before the manifests that name them, so a manifest never points at a missing object,
// and LAST_OBJECT goes up last of all, so the upload seam can take its presence as the version being fully stored.
export function uploadOrder(names: readonly string[], version: string): { file: string; key: string; contentType: string }[] {
	if (!isStableVersion(version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(version)}`)
	}

	if (new Set(names).size !== names.length) {
		throw new Error("Duplicate release object name")
	}

	const artifacts: string[] = []
	const manifests: string[] = []

	for (const name of names) {
		if (!isObjectName(name)) {
			throw new Error(`Invalid release object name: ${JSON.stringify(name)}`)
		}

		if (isManifestName(name)) {
			manifests.push(name)
		} else {
			artifacts.push(name)
		}
	}

	if (manifests.length === 0) {
		throw new Error("No latest*.yml manifest to upload")
	}

	if (!manifests.includes(LAST_OBJECT)) {
		throw new Error(`No ${LAST_OBJECT} to upload`)
	}

	if (artifacts.length === 0) {
		throw new Error("No artifact to upload")
	}

	const others = manifests.filter(name => name !== LAST_OBJECT).sort()

	const sums = artifacts.filter(name => name === SUMS_OBJECT)
	const files = artifacts.filter(name => name !== SUMS_OBJECT).sort()

	return [...sums, ...files, ...others, LAST_OBJECT].map(file => ({
		file,
		key: desktopReleaseKey(version, file),
		contentType: objectContentType(file)
	}))
}

// Keys in a fixed order, so the same pointer always has the same bytes.
export function serializePointer(p: { version: string; stagingPercentage?: number }): string {
	if (!isStableVersion(p.version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(p.version)}`)
	}

	if (p.stagingPercentage === undefined) {
		return `${JSON.stringify({ version: p.version })}\n`
	}

	if (!Number.isInteger(p.stagingPercentage) || p.stagingPercentage < 0 || p.stagingPercentage > 100) {
		throw new Error(`Invalid stagingPercentage: ${p.stagingPercentage}`)
	}

	return `${JSON.stringify({ version: p.version, stagingPercentage: p.stagingPercentage })}\n`
}
