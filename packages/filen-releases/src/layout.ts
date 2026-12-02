// The R2 bucket layout. Imported by the Worker and, without node_modules, by the plain-Node release scripts: it must
// keep only erasable syntax and import nothing but the import-free release rules beside it, by relative path.

import { isManifestName, isObjectName, isStableVersion, STABLE_VERSION } from "./releaseFiles.ts"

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
	[".rpm", "application/x-rpm"],
	[".apk", "application/vnd.android.package-archive"],
	[".ipa", "application/octet-stream"],
	[".tar.gz", "application/gzip"]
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

// Releases without update manifests: Android's public APK, and archives of the iOS and web builds the Worker never serves.
export type Product = "android" | "ios-archive" | "web-archive"

// Each version holds SHA256SUMS and this one artifact, under the same name in every version.
export const PRODUCT_ARTIFACT: Readonly<Record<Product, string>> = {
	android: "Filen.apk",
	"ios-archive": "Filen.ipa",
	"web-archive": "filen-web.tar.gz"
}

const PRODUCT_PREFIX: Readonly<Record<Product, string>> = {
	android: "android/releases/",
	"ios-archive": "archive/ios/",
	"web-archive": "archive/web/"
}

// Android's only mutable object, written last, after the version it names is stored and read back.
export const ANDROID_POINTER_KEY = "android/current.json"

export function productPrefix(product: Product): string {
	return PRODUCT_PREFIX[product]
}

export function productReleaseKey(product: Product, version: string, name: string): string {
	if (!isStableVersion(version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(version)}`)
	}

	if (!isObjectName(name)) {
		throw new Error(`Invalid release object name: ${JSON.stringify(name)}`)
	}

	return `${PRODUCT_PREFIX[product]}${version}/${name}`
}

// SHA256SUMS first, so a stored version always comes with the sums a rebuild is compared with; the artifact last, so
// its presence means the version is fully stored.
export function productUploadOrder(
	product: Product,
	names: readonly string[],
	version: string
): { file: string; key: string; contentType: string }[] {
	const artifact = PRODUCT_ARTIFACT[product]

	if (names.length !== 2 || !names.includes(SUMS_OBJECT) || !names.includes(artifact)) {
		throw new Error(`A ${product} release holds exactly ${SUMS_OBJECT} and ${artifact}, not ${JSON.stringify(names)}`)
	}

	return [SUMS_OBJECT, artifact].map(file => ({
		file,
		key: productReleaseKey(product, version, file),
		contentType: objectContentType(file)
	}))
}

const CERTIFICATE_SHA256 = /^[0-9a-f]{64}$/

// Keys in a fixed order, so the same pointer always has the same bytes.
export function serializeAndroidPointer(p: { version: string; versionCode: number; certificateSha256: string }): string {
	if (!isStableVersion(p.version)) {
		throw new Error(`Invalid release version: ${JSON.stringify(p.version)}`)
	}

	if (!Number.isSafeInteger(p.versionCode) || p.versionCode < 1) {
		throw new Error(`Invalid versionCode: ${p.versionCode}`)
	}

	if (!CERTIFICATE_SHA256.test(p.certificateSha256)) {
		throw new Error(`Invalid certificateSha256: ${JSON.stringify(p.certificateSha256)}`)
	}

	return `${JSON.stringify({ version: p.version, versionCode: p.versionCode, certificateSha256: p.certificateSha256 })}\n`
}
