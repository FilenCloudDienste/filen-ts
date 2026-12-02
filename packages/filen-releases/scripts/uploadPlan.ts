import { readdirSync, readFileSync, writeSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
// Relative, not @filen/releases: the plain-Node CI jobs that run this script have no node_modules to resolve a package from.
import { compareStableVersions, MANIFEST_TOP_LINE, manifestLines, unquoteManifestScalar } from "../src/releaseFiles.ts"
import { canonicalStagingPercentage, parseStagingPercentage } from "../src/stagingPercentage.ts"
import {
	isManifestName,
	isStableVersion,
	PRODUCT_ARTIFACT,
	productUploadOrder,
	serializeAndroidPointer,
	serializePointer,
	SUMS_OBJECT,
	uploadOrder,
	type Product
} from "../src/layout.ts"

// Plans a desktop release's R2 upload from the local release directory, before anything goes up.
//
//   node scripts/uploadPlan.ts files <dir> <version>
//     One "<file>\t<key>\t<content type>" line per object in upload order (layout.ts uploadOrder).
//   node scripts/uploadPlan.ts pointer <dir> <version> --live <file> [--stored] [--resume]
//   node scripts/uploadPlan.ts pointer <dir> <version> --live <file> --manifests-only | --rollback | --promote
//     The pointer to write last, from the manifests' version and stagingPercentage, checked against the live pointer
//     in <file> (empty: none). Full mode: --stored says <version> is already on R2; --resume says its GitHub release
//     was never published, so a stored version is a run that stopped before its pointer write. Printing nothing:
//       10  <version> is live: a re-run; upload nothing and keep the pointer, with any staging a rollout set.
//       11  <version> is not stored and a newer version is live: upload its objects and leave the pointer.
//       12  <version> is stored and a newer version is live: upload nothing and leave the pointer.
//       13  <version> is stored, an older version is live and the release was published, as after a rollback: upload
//           nothing and leave the pointer.
//     A stored version with no live pointer, or with an older one and --resume, is pointed at (exit 0).
//     --manifests-only needs <version> live; --rollback a newer live version; --promote an older one or none.
//
//   node scripts/uploadPlan.ts product-files <android|ios-archive|web-archive> <dir> <version>
//     As files, for a release without manifests: <dir> holds exactly SHA256SUMS, listing only the product's artifact,
//     and the artifact.
//   node scripts/uploadPlan.ts android-pointer <version> --meta <file> --live <file>
//     The Android pointer to write last, from <file>'s {"versionCode","certificateSha256"}; 10 and 11 as above.
//
// Every refusal exits 1 with an ::error:: line.

const usage =
	"usage: node scripts/uploadPlan.ts files <dir> <version> | pointer <dir> <version> --live <file> [--stored] [--resume] | pointer <dir> <version> --live <file> --manifests-only | --rollback | --promote | product-files <product> <dir> <version> | android-pointer <version> --meta <file> --live <file>"
const ALREADY_LIVE = 10
const OLDER_THAN_LIVE = 11
const STORED_BEHIND_LIVE = 12
const STORED_AFTER_PUBLISH = 13

// Written synchronously: process.exit does not wait for a pending write to a pipe (asynchronous on macOS).
function fail(message: string): never {
	writeSync(2, `::error::${message}\n`)
	process.exit(1)
}

function attempt<T>(fn: () => T): T {
	try {
		return fn()
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error))
	}
}

// Only regular files go up: a subdirectory or anything else would be silently left behind or misread.
function releaseFiles(dir: string): string[] {
	const names: string[] = []

	for (const entry of attempt(() => readdirSync(dir, { withFileTypes: true }))) {
		if (entry.isDirectory()) {
			fail(`${path.join(dir, entry.name)} is a directory; a release directory holds only files`)
		}

		if (!entry.isFile()) {
			fail(`${path.join(dir, entry.name)} is not a regular file`)
		}

		names.push(entry.name)
	}

	return names
}

// A manifest's top-level version and stagingPercentage lines; a repeated key is refused.
function manifestFields(text: string, manifest: string): { version: string | undefined; staging: string | undefined } {
	const fields = new Map<string, string>()

	for (const line of attempt(() => manifestLines(text, manifest))) {
		const match = MANIFEST_TOP_LINE.exec(line)
		const key = match?.[1]

		if (key !== "version" && key !== "stagingPercentage") {
			continue
		}

		if (fields.has(key)) {
			fail(`${manifest}: more than one top-level ${key}`)
		}

		fields.set(key, unquoteManifestScalar(match?.[2] ?? ""))
	}

	return { version: fields.get("version"), staging: fields.get("stagingPercentage") }
}

function newPointer(dir: string, version: string): string {
	const manifests = releaseFiles(dir).filter(isManifestName).sort()

	if (manifests.length === 0) {
		fail(`no latest*.yml in ${dir}`)
	}

	let staging: number | null | undefined

	for (const manifest of manifests) {
		const fields = manifestFields(
			attempt(() => readFileSync(path.join(dir, manifest), "utf8")),
			manifest
		)

		if (fields.version !== version) {
			fail(`${manifest}: version ${JSON.stringify(fields.version ?? null)}, expected ${JSON.stringify(version)}`)
		}

		// Compared canonically: 100 and no key both mean a full rollout.
		const value = attempt(() => canonicalStagingPercentage(parseStagingPercentage(fields.staging, manifest)))

		if (staging !== undefined && value !== staging) {
			fail(`the manifests disagree on stagingPercentage (${staging ?? "none"} and ${value ?? "none"} in ${manifest})`)
		}

		staging = value
	}

	return attempt(() =>
		serializePointer(staging === null || staging === undefined ? { version } : { version, stagingPercentage: staging })
	)
}

// The live pointer's version; null for an empty file or one that does not parse as a pointer.
function liveVersion(file: string): string | null {
	const text = attempt(() => readFileSync(file, "utf8"))

	if (text.trim() === "") {
		return null
	}

	let json: unknown

	try {
		json = JSON.parse(text)
	} catch {
		return null
	}

	if (typeof json !== "object" || json === null || !("version" in json)) {
		return null
	}

	return typeof json.version === "string" && isStableVersion(json.version) ? json.version : null
}

const { values, positionals } = attempt(() =>
	parseArgs({
		allowPositionals: true,
		options: {
			live: { type: "string" },
			stored: { type: "boolean", default: false },
			resume: { type: "boolean", default: false },
			"manifests-only": { type: "boolean", default: false },
			rollback: { type: "boolean", default: false },
			promote: { type: "boolean", default: false },
			meta: { type: "string" }
		}
	})
)

const PRODUCTS: readonly Product[] = ["android", "ios-archive", "web-archive"]
const SUMS_LINE = /^([0-9a-f]{64}) [ *](.+)$/
const META_KEYS = ["certificateSha256", "versionCode"]

// The sha256sum listing must name exactly the artifact, so the stored sums describe the stored version and nothing else.
function checkProductSums(dir: string, artifact: string): void {
	const lines = attempt(() => readFileSync(path.join(dir, SUMS_OBJECT), "utf8"))
		.split("\n")
		.filter(line => line !== "")
	const names = lines.map(line => SUMS_LINE.exec(line)?.[2])

	if (names.length !== 1 || names[0] !== artifact) {
		fail(`${SUMS_OBJECT} must list exactly ${artifact} with its sha256; got ${JSON.stringify(lines)}`)
	}
}

function androidMeta(file: string): { versionCode: number; certificateSha256: string } {
	let json: unknown

	try {
		json = JSON.parse(attempt(() => readFileSync(file, "utf8")))
	} catch {
		fail(`${file} is not JSON`)
	}

	if (
		typeof json !== "object" ||
		json === null ||
		Object.keys(json).sort().join() !== META_KEYS.join() ||
		!("versionCode" in json) ||
		!("certificateSha256" in json) ||
		typeof json.versionCode !== "number" ||
		typeof json.certificateSha256 !== "string"
	) {
		fail(`${file} must hold exactly {"versionCode", "certificateSha256"}`)
	}

	return { versionCode: json.versionCode, certificateSha256: json.certificateSha256 }
}

if (positionals[0] === "product-files" || positionals[0] === "android-pointer") {
	const productCommand = positionals[0]

	if (values.stored || values.resume || values["manifests-only"] || values.rollback || values.promote) {
		fail(usage)
	}

	if (productCommand === "product-files") {
		const [, product, productDir, productVersion, ...rest] = positionals
		const known = PRODUCTS.find(candidate => candidate === product)

		if (
			known === undefined ||
			!productDir ||
			!productVersion ||
			rest.length > 0 ||
			values.live !== undefined ||
			values.meta !== undefined
		) {
			fail(usage)
		}

		const plan = attempt(() => productUploadOrder(known, releaseFiles(productDir), productVersion))

		checkProductSums(productDir, PRODUCT_ARTIFACT[known])
		process.stdout.write(plan.map(({ file, key, contentType }) => `${file}\t${key}\t${contentType}\n`).join(""))
	} else {
		const [, productVersion, ...rest] = positionals

		if (!productVersion || rest.length > 0 || values.live === undefined || values.meta === undefined) {
			fail(usage)
		}

		const next = attempt(() => serializeAndroidPointer({ version: productVersion, ...androidMeta(values.meta ?? "") }))
		const current = liveVersion(values.live)

		if (current === productVersion) {
			process.exit(ALREADY_LIVE)
		}

		// Builds of two tags can overlap, so an older tag may publish after a newer one: it must not take the pointer back.
		if (current !== null && compareStableVersions(current, productVersion) > 0) {
			process.exit(OLDER_THAN_LIVE)
		}

		process.stdout.write(next)
	}

	process.exit(0)
}

if (values.meta !== undefined) {
	fail(usage)
}

const [command, dir, version, ...extra] = positionals

if (!dir || !version || extra.length > 0) {
	fail(usage)
}

if (!isStableVersion(version)) {
	fail(`Invalid release version: ${JSON.stringify(version)}`)
}

if (command === "files") {
	if (values.live !== undefined || values.stored || values.resume || values["manifests-only"] || values.rollback || values.promote) {
		fail(usage)
	}

	const plan = attempt(() => uploadOrder(releaseFiles(dir), version))

	process.stdout.write(plan.map(({ file, key, contentType }) => `${file}\t${key}\t${contentType}\n`).join(""))
} else if (command === "pointer") {
	if (
		values.live === undefined ||
		[values.stored || values.resume, values["manifests-only"], values.rollback, values.promote].filter(Boolean).length > 1
	) {
		fail(usage)
	}

	const pointer = newPointer(dir, version)
	const current = liveVersion(values.live)

	if (values["manifests-only"]) {
		if (current !== version) {
			fail(`manifests-only needs ${version} live on R2; live: ${current ?? "none or unreadable"}`)
		}
	} else if (values.rollback) {
		if (current === null) {
			fail("rollback needs a live pointer on R2")
		}

		if (current === version) {
			fail(`${version} is already live; nothing to roll back to`)
		}

		if (!(compareStableVersions(current, version) > 0)) {
			fail(`rollback needs a live version newer than ${version}; live: ${current}`)
		}
	} else if (values.promote) {
		// Points a stored release past the live one, as when a release run stopped before writing its pointer.
		if (current !== null && !(compareStableVersions(current, version) < 0)) {
			fail(`promote needs a live version older than ${version}; live: ${current}`)
		}
	} else if (current === version) {
		process.exit(ALREADY_LIVE)
	} else if (values.stored && current !== null && compareStableVersions(current, version) > 0) {
		process.exit(STORED_BEHIND_LIVE)
	} else if (values.stored && current !== null && !values.resume) {
		process.exit(STORED_AFTER_PUBLISH)
	} else if (current !== null && compareStableVersions(current, version) > 0) {
		// Builds of two tags can overlap, so an older tag may publish after a newer one: it must not take the feed back.
		process.exit(OLDER_THAN_LIVE)
	}

	process.stdout.write(pointer)
} else {
	fail(usage)
}
