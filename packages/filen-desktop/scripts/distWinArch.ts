import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { DESKTOP_VARIANT_ENV, desktopIdentity, desktopVariant } from "../src/shared/desktopVariant.ts"
import { appendFeedFiles, type FeedFile, hashFile, parseFeed } from "./feed.ts"
import { ARCHS, packageDir } from "./paths.ts"

// The per-architecture Windows installers, after `pnpm run dist -- --win ...` built the universal one into release/: a
// second NSIS pass builds them into release-per-arch (signing as the first pass does, from the environment), copies
// each installer and its blockmap into release/ and lists the installers in release/latest.yml after the universal one,
// hashed as they are on disk. Pre-6.8 electron-updater clients keep taking files[0]; 6.8+ pick their architecture. A
// build without updates (the test build) has no latest.yml: its installers are copied alone, named after its identity.
//
//   node scripts/distWinArch.ts

const release = path.join(packageDir, "release")
const perArch = path.join(packageDir, "release-per-arch")
const manifestPath = path.join(release, "latest.yml")
const identity = desktopIdentity(desktopVariant(process.env[DESKTOP_VARIANT_ENV]))
const universalName = `${identity.artifactPrefix}_win.exe`
const result = spawnSync(
	process.execPath,
	[
		path.join(packageDir, "scripts", "dist.ts"),
		"--win",
		"nsis",
		...ARCHS.map(arch => `--${arch}`),
		"-c.nsis.buildUniversalInstaller=false",
		`-c.nsis.artifactName=${identity.artifactPrefix}_win_\${arch}.\${ext}`,
		`-c.directories.output=${path.basename(perArch)}`
	],
	{ cwd: packageDir, stdio: "inherit" }
)

if (result.status !== 0) {
	process.exit(result.status ?? 1)
}

if (!identity.updates) {
	for (const arch of ARCHS) {
		const name = `${identity.artifactPrefix}_win_${arch}.exe`

		copyFileSync(path.join(perArch, name), path.join(release, name))

		// Written only for a differential update, which a build without a feed has no use for.
		if (existsSync(path.join(perArch, `${name}.blockmap`))) {
			copyFileSync(path.join(perArch, `${name}.blockmap`), path.join(release, `${name}.blockmap`))
		}
	}

	console.log(`copied ${ARCHS.map(arch => `${identity.artifactPrefix}_win_${arch}.exe`).join(", ")} beside ${universalName}`)
	process.exit(0)
}

const text = readFileSync(manifestPath, "utf8")
const universal = parseFeed(text, "latest.yml").files[0]

if (universal?.url !== universalName) {
	console.error(`::error::latest.yml lists ${universal?.url ?? "nothing"} first, expected ${universalName}`)
	process.exit(1)
}

const files: FeedFile[] = []

for (const arch of ARCHS) {
	const name = `${identity.artifactPrefix}_win_${arch}.exe`

	for (const file of [name, `${name}.blockmap`]) {
		copyFileSync(path.join(perArch, file), path.join(release, file))
	}

	// Just copied, so it is there; hashFile answers null only for a missing file.
	const hashed = await hashFile(path.join(release, name))

	if (hashed) {
		files.push({ url: name, ...hashed, isAdminRightsRequired: universal.isAdminRightsRequired })
	}
}

writeFileSync(manifestPath, appendFeedFiles(text, files))
console.log(`latest.yml: listed ${files.map(file => file.url).join(", ")} after ${universalName}`)
