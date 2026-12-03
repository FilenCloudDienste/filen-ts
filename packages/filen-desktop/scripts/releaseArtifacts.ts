import { appendFileSync, copyFileSync, linkSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import path from "node:path"

// The packaged builds as Actions artifacts, one per e2e entry, so a test job downloads only its own installer and
// update files: <kind>-<os>-<arch>-<format> holds an entry's, <kind>-<os> the rest of the OS's (the manifests, the
// universal Windows installer, the zips no entry installs). Every file goes to exactly one artifact, so release
// publish merging desktop-{mac,windows,linux}* gets exactly what the jobs built. Kind desktop is N (the release's
// signed builds, or the e2e's own), e2e-prev N-1. Import-free: the plan and publish jobs run it on a sparse checkout.
//
//   node scripts/releaseArtifacts.ts split <kind> <os> <dir> <out>   one directory per artifact under <out>; outputs names
//   node scripts/releaseArtifacts.ts names                          every artifact a release run holds, as JSON

export const ARTIFACT_KINDS = ["desktop", "e2e-prev"] as const
export const ARTIFACT_OSES = ["mac", "windows", "linux"] as const

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]
export type ArtifactOs = (typeof ARTIFACT_OSES)[number]

// The most artifacts one split makes: Linux N, its six entries and the rest.
export const UPLOAD_SLOTS = 7

// The e2e entries (scripts/ci/e2ePlan.ts) by OS, as <arch>-<format>.
export const ARTIFACT_ENTRIES: Record<ArtifactOs, readonly string[]> = {
	windows: ["x64-nsis", "arm64-nsis"],
	mac: ["x64-dmg", "arm64-dmg"],
	linux: ["x64-deb", "x64-rpm", "x64-AppImage", "arm64-deb", "arm64-rpm", "arm64-AppImage"]
}

// What each build uploads at the top of its output directory.
const UPLOADED: Record<ArtifactKind, Record<ArtifactOs, RegExp>> = {
	desktop: {
		mac: /^(?:.+\.(?:dmg|zip|blockmap)|latest-mac\.yml)$/,
		windows: /^(?:.+\.(?:exe|zip|blockmap)|latest\.yml)$/,
		linux: /^(?:.+\.(?:deb|rpm|AppImage|zip)|latest-linux.*\.yml)$/
	},
	// The installers only: N-1 is never served as an update.
	"e2e-prev": {
		mac: /^.+\.dmg$/,
		windows: /^.+\.exe$/,
		linux: /^.+\.(?:deb|rpm|AppImage)$/
	}
}

// The OSes whose kind has files no entry takes (N's manifests, N-1's universal Windows installer), and those whose
// kind has a file per entry: N-1 on Windows is built without the per-architecture pass.
const SHARED: Record<ArtifactKind, readonly ArtifactOs[]> = {
	desktop: ["mac", "windows", "linux"],
	"e2e-prev": ["windows"]
}
const PER_ENTRY: Record<ArtifactKind, readonly ArtifactOs[]> = {
	desktop: ["mac", "windows", "linux"],
	"e2e-prev": ["mac", "linux"]
}

const ARCH_OF: Record<string, string> = { x64: "x64", amd64: "x64", x86_64: "x64", arm64: "arm64", aarch64: "arm64" }

// The entry (<arch>-<format>) a file is installed or updated from, or null for the OS's rest.
export function entryOf(os: ArtifactOs, file: string): string | null {
	const match =
		os === "windows"
			? /^Filen_win_(x64|arm64)\.exe(?:\.blockmap)?$/.exec(file)
			: os === "mac"
				? /^Filen_mac_(x64|arm64)\.(?:dmg|zip)(?:\.blockmap)?$/.exec(file)
				: /^Filen_linux_(amd64|x86_64|arm64|aarch64)\.(deb|rpm|AppImage)$/.exec(file)
	const arch = match === null ? undefined : ARCH_OF[match[1] ?? ""]

	if (match === null || arch === undefined) {
		return null
	}

	return `${arch}-${os === "windows" ? "nsis" : os === "mac" ? "dmg" : (match[2] ?? "")}`
}

export function artifactOf(kind: ArtifactKind, os: ArtifactOs, file: string): string {
	const entry = entryOf(os, file)

	return entry === null ? `${kind}-${os}` : `${kind}-${os}-${entry}`
}

// The artifacts one build of `kind` on `os` makes, the rest first.
export function expectedArtifacts(kind: ArtifactKind, os: ArtifactOs): string[] {
	return [
		...(SHARED[kind].includes(os) ? [`${kind}-${os}`] : []),
		...(PER_ENTRY[kind].includes(os) ? ARTIFACT_ENTRIES[os].map(entry => `${kind}-${os}-${entry}`) : [])
	]
}

// Every artifact a release run holds for its e2e and publish, sorted.
export function releaseArtifactNames(): string[] {
	return ARTIFACT_KINDS.flatMap(kind => ARTIFACT_OSES.flatMap(os => expectedArtifacts(kind, os))).sort()
}

// The uploaded files of `files` by artifact, in expectedArtifacts' order; throws unless it makes exactly those.
export function splitArtifacts(kind: ArtifactKind, os: ArtifactOs, files: readonly string[]): Map<string, string[]> {
	const expected = expectedArtifacts(kind, os)
	const groups = new Map<string, string[]>(expected.map(name => [name, []]))

	for (const file of files.filter(name => UPLOADED[kind][os].test(name)).sort()) {
		const name = artifactOf(kind, os, file)
		const group = groups.get(name)

		if (group === undefined) {
			throw new Error(`${file}: belongs to ${name}, which a ${kind} build on ${os} does not make`)
		}

		group.push(file)
	}

	const empty = [...groups].filter(([, group]) => group.length === 0).map(([name]) => name)

	if (empty.length > 0) {
		throw new Error(`no files for ${empty.join(", ")}`)
	}

	if (groups.size > UPLOAD_SLOTS) {
		throw new Error(`${String(groups.size)} artifacts, more than the upload action's ${String(UPLOAD_SLOTS)} slots`)
	}

	return groups
}

function link(from: string, to: string): void {
	try {
		linkSync(from, to)
	} catch {
		copyFileSync(from, to)
	}
}

function parse<T extends string>(value: string | undefined, known: readonly T[], what: string): T {
	const found = known.find(item => item === value)

	if (found === undefined) {
		throw new Error(`${what} ${value ?? "(none)"}: expected ${known.join(" or ")}`)
	}

	return found
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2)

	if (command === "names") {
		console.log(JSON.stringify(releaseArtifactNames()))
	} else if (command === "split" && args.length === 4) {
		const kind = parse(args[0], ARTIFACT_KINDS, "kind")
		const os = parse(args[1], ARTIFACT_OSES, "os")
		const dir = path.resolve(args[2] ?? "")
		const out = path.resolve(args[3] ?? "")
		const files = readdirSync(dir, { withFileTypes: true })
			.filter(entry => entry.isFile())
			.map(entry => entry.name)
		const groups = splitArtifacts(kind, os, files)

		rmSync(out, { recursive: true, force: true })

		for (const [name, group] of groups) {
			mkdirSync(path.join(out, name), { recursive: true })

			for (const file of group) {
				link(path.join(dir, file), path.join(out, name, file))
			}

			console.log(`${name}: ${group.join(", ")}`)
		}

		const outputs = process.env["GITHUB_OUTPUT"]

		if (outputs !== undefined && outputs.length > 0) {
			appendFileSync(outputs, `names=${JSON.stringify([...groups.keys()])}\ncount=${String(groups.size)}\n`)
		}
	} else {
		console.error("usage: releaseArtifacts.ts split <kind> <os> <dir> <out> | names")
		process.exit(2)
	}
}
