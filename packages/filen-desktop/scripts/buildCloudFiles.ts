import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { windowsTriple } from "./buildDragAddon.ts"
import { nativeArchOf, type NativeArch } from "./nativeArch.ts"

// Builds Filen in File Explorer's helper (filen-rs's crate filen-cloud-files, binary filen-cloud-files.exe) per
// architecture and copies it to build/native/win-<arch>/, beside the staged sync addon, so electron-builder ships it
// and the app finds it in development. Runs after scripts/stageNapi.ts, which clears those directories.
//
// The source is the filen-rs submodule, or FILEN_DESKTOP_CLOUD_FILES_RS (a filen-rs checkout) for a local build. A
// checkout without the crate (the submodule's pin before the helper landed) is skipped with a message; a Windows
// package then fails in electron-builder's beforePack. cargo is package-scoped, takes the checkout's own pinned
// toolchain and honours CARGO_TARGET_DIR. The helper is built with its `heif-decoder` feature (HEIC, HEIF and AVIF
// thumbnails), which compiles filen-rs's vendored libheif, libde265 and dav1d: the checkout's own submodules under
// heif-decoder/deps, cmake, clang, meson and ninja, and nasm for x64 or, for arm64, an aarch64 Rust toolchain and
// LLVM's clang-cl and lld-link on PATH (dav1d is compiled with clang-cl there, which needs meson 0.58 or newer). It is
// not run again while the checkout is clean at the commit the last build stamped and every artifact is still the one
// that build made: the stamp (build/cloudFiles/stamp) holds the commit, the features and each target's SHA-256, so an
// artifact another cargo build of the crate wrote over (other features, another commit) is built again. Without cargo
// it warns and skips. A no-op off Windows.
//
// That C and C++ only builds for the machine it runs on (heif-decoder has no MSVC cross build), so the release and e2e
// workflows build the arm64 helper on an arm64 runner and hand it to the x64 packaging job: an architecture whose
// FILEN_DESKTOP_CLOUD_FILES_EXE_<X64|ARM64> names a built helper is copied from there instead of built. The stamp of
// the build that made it goes with it, as `<exe>.stamp`: it must name the features this script builds, the exe's own
// SHA-256 for that target and, while the checkout here holds the crate and is clean, its commit, or the helper is
// refused. FILEN_DESKTOP_CLOUD_FILES_COMMIT names the commit it must be built from where no checkout is (CI restoring a
// cached helper takes it from the superproject's pin).
//
// `--dev` builds this machine's architecture only, `--arch=<x64|arm64>` that one. `--check=<exe>` runs a helper built
// for this machine with no arguments and fails unless it refuses with its one usage line and exit code 2 (which touches
// no sync root or key), so a helper that links but cannot start fails where it was built.
//
//   node scripts/buildCloudFiles.ts [--dev | --arch=<x64|arm64>]
//   node scripts/buildCloudFiles.ts --check=<exe>

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const ARCHS: NativeArch[] = ["x64", "arm64"]

export const CLOUD_FILES_HELPER_FILE = "filen-cloud-files.exe"

export const CLOUD_FILES_SOURCE_ENV = "FILEN_DESKTOP_CLOUD_FILES_RS"

// The filen-rs commit a prebuilt helper must be stamped with, checkout or not.
export const CLOUD_FILES_COMMIT_ENV = "FILEN_DESKTOP_CLOUD_FILES_COMMIT"

// The variable naming a helper already built for `arch`, which is copied instead of built.
export function cloudFilesPrebuiltEnv(arch: NativeArch): string {
	return `FILEN_DESKTOP_CLOUD_FILES_EXE_${arch.toUpperCase()}`
}

export const cloudFilesStampFile = path.join(packageDir, "build", "cloudFiles", "stamp")

// The stamp a helper named by cloudFilesPrebuiltEnv carries: the one the build that made it wrote.
export function cloudFilesPrebuiltStamp(file: string): string {
	return `${file}.stamp`
}

export function cloudFilesOutput(arch: NativeArch): string {
	return path.join(packageDir, "build", "native", `win-${arch}`, CLOUD_FILES_HELPER_FILE)
}

// The filen-rs checkout to build from.
export function cloudFilesSource(env: NodeJS.ProcessEnv): string {
	const override = env[CLOUD_FILES_SOURCE_ENV]

	return override !== undefined && override.length > 0 ? path.resolve(override) : path.join(packageDir, "filen-rs")
}

// What cargo builds for `arch`.
export function cloudFilesArtifact(targetDir: string, arch: NativeArch): string {
	return path.join(targetDir, windowsTriple(arch), "release", CLOUD_FILES_HELPER_FILE)
}

// The helper's cargo features: HEIC, HEIF and AVIF thumbnails.
export const CLOUD_FILES_FEATURES = ["heif-decoder"]

export function cloudFilesCargoArgs(arch: NativeArch): string[] {
	return [
		"build",
		"-p",
		"filen-cloud-files",
		"--bin",
		"filen-cloud-files",
		"--features",
		CLOUD_FILES_FEATURES.join(","),
		"--release",
		"--locked",
		"--target",
		windowsTriple(arch)
	]
}

export interface CloudFilesHost {
	platform: NodeJS.Platform
	arch: string
	env: NodeJS.ProcessEnv
	// The exit status, or null when the command could not be started (not on PATH).
	run(command: string, args: readonly string[], cwd: string): number | null
	exists(file: string): boolean
	// HEAD of the checkout, or null when it is not a clean git checkout.
	cleanHead(dir: string): string | null
	readStamp(): string | null
	writeStamp(stamp: string): void
	// The file's text, or null when it is not there.
	readText(file: string): string | null
	sha256(file: string): string
	copy(from: string, to: string): void
	archOf(file: string): NativeArch | null
	log(message: string): void
}

function git(dir: string, args: string[]): string | null {
	const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" })

	return result.status === 0 ? result.stdout.trim() : null
}

const host: CloudFilesHost = {
	platform: process.platform,
	arch: process.arch,
	env: process.env,
	run: (command, args, cwd) => {
		const result = spawnSync(command, args, { cwd, stdio: "inherit" })

		return result.error === undefined ? result.status : null
	},
	exists: existsSync,
	cleanHead: dir => (git(dir, ["status", "--porcelain"]) === "" ? git(dir, ["rev-parse", "HEAD"]) : null),
	readStamp: () => (existsSync(cloudFilesStampFile) ? readFileSync(cloudFilesStampFile, "utf8") : null),
	writeStamp: stamp => {
		mkdirSync(path.dirname(cloudFilesStampFile), { recursive: true })
		writeFileSync(cloudFilesStampFile, stamp)
	},
	readText: file => (existsSync(file) ? readFileSync(file, "utf8") : null),
	sha256: file => createHash("sha256").update(readFileSync(file)).digest("hex"),
	copy: (from, to) => {
		mkdirSync(path.dirname(to), { recursive: true })
		copyFileSync(from, to)
	},
	archOf: nativeArchOf,
	log: message => {
		console.log(message)
	}
}

const FEATURES_FIELD = `features=${CLOUD_FILES_FEATURES.join(",")}`

// What a build at `head` stamps: the commit, the features and each target with its artifact's SHA-256.
function stampOf(head: string, targets: { triple: string; sha256: string }[]): string {
	return [head, FEATURES_FIELD, ...targets.map(({ triple, sha256 }) => `${triple}=${sha256}`)].join(" ")
}

function holdsCrate(source: string, env: CloudFilesHost): boolean {
	return env.exists(path.join(source, "Cargo.toml")) && env.exists(path.join(source, "filen-cloud-files", "Cargo.toml"))
}

// Copies the helper built elsewhere for `arch` to where the package takes it from, once the stamp beside it says it is
// this exe, built with the features this script builds and, while the checkout here is clean, from its commit.
function copyPrebuilt(arch: NativeArch, file: string, env: CloudFilesHost): void {
	const variable = cloudFilesPrebuiltEnv(arch)

	if (!env.exists(file)) {
		throw new Error(`${variable}: ${file} does not exist`)
	}

	const stampFile = cloudFilesPrebuiltStamp(file)
	const stamp = env.readText(stampFile)?.trim()

	if (stamp === undefined) {
		throw new Error(`${variable}: ${stampFile} does not exist; hand the helper over with the stamp of the build that made it`)
	}

	const [commit = "", features, ...targets] = stamp.split(" ")

	if (features !== FEATURES_FIELD) {
		throw new Error(`${variable}: ${file} was built with ${features ?? "no features"}, not ${FEATURES_FIELD}`)
	}

	if (!targets.includes(`${windowsTriple(arch)}=${env.sha256(file)}`)) {
		throw new Error(`${variable}: ${stampFile} does not stamp ${file} as built for ${windowsTriple(arch)}`)
	}

	const source = cloudFilesSource(env.env)
	const head = holdsCrate(source, env) ? env.cleanHead(source) : null

	if (head !== null && commit !== head) {
		throw new Error(`${variable}: ${file} was built from ${commit}, not from ${head}, where ${source} is`)
	}

	const pinned = env.env[CLOUD_FILES_COMMIT_ENV]

	if (pinned !== undefined && pinned.length > 0 && commit !== pinned) {
		throw new Error(`${variable}: ${file} was built from ${commit}, not from ${pinned}, which ${CLOUD_FILES_COMMIT_ENV} names`)
	}

	const output = cloudFilesOutput(arch)

	env.copy(file, output)

	const found = env.archOf(output)

	if (found !== arch) {
		throw new Error(`${output} (from ${file}) is built for ${found ?? "an unknown architecture"}, not ${arch}`)
	}

	env.log(`buildCloudFiles: ${arch} (prebuilt at ${commit})`)
}

export function buildCloudFiles(options: { dev: boolean; arch?: NativeArch }, env: CloudFilesHost = host): void {
	if (env.platform !== "win32") {
		env.log("buildCloudFiles: not Windows; skipped")

		return
	}

	const wanted = ARCHS.filter(arch => (options.arch !== undefined ? arch === options.arch : !options.dev || arch === env.arch))
	const prebuilt = (arch: NativeArch) => {
		const file = env.env[cloudFilesPrebuiltEnv(arch)]

		return file !== undefined && file.length > 0 ? path.resolve(file) : null
	}

	for (const arch of wanted) {
		const file = prebuilt(arch)

		if (file !== null) {
			copyPrebuilt(arch, file, env)
		}
	}

	const archs = wanted.filter(arch => prebuilt(arch) === null)

	if (archs.length === 0) {
		return
	}

	const source = cloudFilesSource(env.env)

	if (!holdsCrate(source, env)) {
		env.log(`buildCloudFiles: filen-cloud-files not in ${source}; skipped`)

		return
	}

	const targetOverride = env.env["CARGO_TARGET_DIR"]
	const targetDir = targetOverride !== undefined && targetOverride.length > 0 ? path.resolve(targetOverride) : path.join(source, "target")
	const head = env.cleanHead(source)
	// What the artifacts there are now, stamped as built at `commit`.
	const stampNow = (commit: string) =>
		stampOf(
			commit,
			archs.map(arch => ({ triple: windowsTriple(arch), sha256: env.sha256(cloudFilesArtifact(targetDir, arch)) }))
		)
	const built =
		head !== null && archs.every(arch => env.exists(cloudFilesArtifact(targetDir, arch))) && env.readStamp() === stampNow(head)

	for (const arch of archs) {
		const artifact = cloudFilesArtifact(targetDir, arch)

		if (!built) {
			const status = env.run("cargo", cloudFilesCargoArgs(arch), source)

			if (status === null) {
				env.log("buildCloudFiles: cargo not found; skipped (Filen in File Explorer is unavailable)")

				return
			}

			if (status !== 0) {
				throw new Error(`cargo build failed for ${CLOUD_FILES_HELPER_FILE} (${arch})`)
			}
		}

		const output = cloudFilesOutput(arch)

		env.copy(artifact, output)

		const found = env.archOf(output)

		if (found !== arch) {
			throw new Error(`${output} is built for ${found ?? "an unknown architecture"}, not ${arch}`)
		}

		env.log(`buildCloudFiles: ${arch}`)
	}

	if (head !== null && !built) {
		env.writeStamp(stampNow(head))
	}
}

// Why a helper run with no arguments did not refuse as it must (exit 2 and its one usage line), or null when it did.
export function helperRefusalFailure(run: { status: number | null; stdout: string }): string | null {
	if (run.status !== 2) {
		return `exit ${run.status ?? "none"}, not 2`
	}

	const lines = run.stdout.split("\n").filter(line => line.trim().length > 0)
	let message: unknown = null

	if (lines.length === 1) {
		try {
			message = JSON.parse(lines[0]!)
		} catch {
			message = null
		}
	}

	const usage =
		typeof message === "object" &&
		message !== null &&
		"t" in message &&
		message.t === "fatal" &&
		"code" in message &&
		message.code === "usage"

	return usage ? null : "no usage line"
}

// Runs the helper `file` with no arguments: why it did not refuse as it must, or null.
export function checkCloudFilesHelper(file: string): string | null {
	const run = spawnSync(file, [], { encoding: "utf8", timeout: 30_000, windowsHide: true })

	return run.error !== undefined ? run.error.message : helperRefusalFailure({ status: run.status, stdout: run.stdout })
}

if (import.meta.main) {
	const check = process.argv.find(arg => arg.startsWith("--check="))

	if (check !== undefined) {
		const file = path.resolve(check.slice("--check=".length))
		const failure = checkCloudFilesHelper(file)

		if (failure !== null) {
			throw new Error(`${file}: did not answer an empty command line with its usage line (${failure})`)
		}

		console.log(`buildCloudFiles: ${file} refuses an empty command line with its usage line`)
		process.exit(0)
	}

	const flag = process.argv.find(arg => arg.startsWith("--arch="))
	const arch = ARCHS.find(known => flag === `--arch=${known}`)

	if (flag !== undefined && arch === undefined) {
		throw new Error(`${flag}: expected --arch=${ARCHS.join(" or --arch=")}`)
	}

	buildCloudFiles({ dev: process.argv.includes("--dev"), ...(arch === undefined ? {} : { arch }) })
}
