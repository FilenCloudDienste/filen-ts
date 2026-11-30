// The R2 bucket layout. Imported by the Worker and, without node_modules, by the plain-Node release scripts: it must
// keep no imports and only erasable syntax.

export const RELEASES_BUCKET = "filen-releases"

// The only mutable object in the bucket; written last, after every object of the version it names.
export const DESKTOP_POINTER_KEY = "desktop/current.json"

export const DESKTOP_FEED_URL = "https://releases.filen.io/desktop/latest/"

// Only stable releases are published.
export const STABLE_VERSION = /^\d+\.\d+\.\d+$/
const MANIFEST_NAME = /^latest.*\.yml$/

export function isStableVersion(v: string): boolean {
	return STABLE_VERSION.test(v)
}

// An electron-updater manifest (latest.yml, latest-mac.yml, latest-linux.yml, ...).
export function isManifestName(name: string): boolean {
	return MANIFEST_NAME.test(name)
}

// A single path segment that cannot escape or split its version directory.
export function isObjectName(name: string): boolean {
	if (name.length === 0 || name === "." || name === "..") {
		return false
	}

	for (let i = 0; i < name.length; i++) {
		const code = name.charCodeAt(i)

		// C0 controls, "/", "\" and DEL.
		if (code < 0x20 || code === 0x2f || code === 0x5c || code === 0x7f) {
			return false
		}
	}

	return true
}

export function desktopReleaseKey(version: string, name: string): string {
	if (!isStableVersion(version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(version)}`)
	}

	if (!isObjectName(name)) {
		throw new Error(`Invalid release object name: ${JSON.stringify(name)}`)
	}

	return `desktop/releases/${version}/${name}`
}

// Artifacts go up before the manifests that name them, so a manifest never points at a missing object.
export function uploadOrder(names: readonly string[], version: string): { file: string; key: string }[] {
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

	if (artifacts.length === 0) {
		throw new Error("No artifact to upload")
	}

	return [...artifacts.sort(), ...manifests.sort()].map(file => ({
		file,
		key: desktopReleaseKey(version, file)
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
