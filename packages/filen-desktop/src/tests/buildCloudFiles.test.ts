import path from "node:path"
import { describe, expect, it } from "vitest"
import {
	buildCloudFiles,
	CLOUD_FILES_COMMIT_ENV,
	cloudFilesArtifact,
	cloudFilesOutput,
	cloudFilesPrebuiltEnv,
	cloudFilesPrebuiltStamp,
	cloudFilesSource,
	helperRefusalFailure,
	type CloudFilesHost
} from "../../scripts/buildCloudFiles.ts"
import type { NativeArch } from "../../scripts/nativeArch.ts"

const packageDir = path.join(import.meta.dirname, "..", "..")
const submodule = path.join(packageDir, "filen-rs")

// A file's SHA-256 as the fake host answers it: one of its own per path, so a stamp naming another file's is caught.
const hashOf = (file: string) => `sha256(${file})`
// The release artifacts the submodule's build writes, and the triple=hash a stamp records for each.
const builtX64 = cloudFilesArtifact(path.join(submodule, "target"), "x64")
const builtArm64 = cloudFilesArtifact(path.join(submodule, "target"), "arm64")
const X64_BUILT = `x86_64-pc-windows-msvc=${hashOf(builtX64)}`
const ARM64_BUILT = `aarch64-pc-windows-msvc=${hashOf(builtArm64)}`

function fakeHost(
	overrides: Partial<CloudFilesHost> & {
		files?: Set<string>
		stamp?: string | null
		texts?: Map<string, string>
		hashes?: Map<string, string>
	} = {}
) {
	const runs: { args: string[]; cwd: string }[] = []
	const copies: [string, string][] = []
	const logs: string[] = []
	const stamps: string[] = []
	const files = overrides.files ?? new Set([path.join(submodule, "Cargo.toml"), path.join(submodule, "filen-cloud-files", "Cargo.toml")])
	const env: CloudFilesHost = {
		platform: "win32",
		arch: "x64",
		env: {},
		run: (_command, args, cwd) => {
			runs.push({ args: [...args], cwd })

			return 0
		},
		exists: file => files.has(file),
		cleanHead: () => "abc123",
		readStamp: () => overrides.stamp ?? null,
		readText: file => overrides.texts?.get(file) ?? null,
		sha256: file => overrides.hashes?.get(file) ?? hashOf(file),
		writeStamp: stamp => {
			stamps.push(stamp)
		},
		copy: (from, to) => {
			copies.push([from, to])
		},
		archOf: file => (file.includes("win-arm64") ? "arm64" : "x64") as NativeArch,
		log: message => {
			logs.push(message)
		},
		...overrides
	}

	return { env, runs, copies, logs, stamps, files }
}

const ARGS = (triple: string) => [
	"build",
	"-p",
	"filen-cloud-files",
	"--bin",
	"filen-cloud-files",
	"--features",
	"heif-decoder",
	"--release",
	"--locked",
	"--target",
	triple
]

describe("buildCloudFiles", () => {
	it("builds both arches from the submodule and copies them beside the sync addon", () => {
		const { env, runs, copies, stamps } = fakeHost()

		buildCloudFiles({ dev: false }, env)

		expect(runs).toEqual([
			{ args: ARGS("x86_64-pc-windows-msvc"), cwd: submodule },
			{ args: ARGS("aarch64-pc-windows-msvc"), cwd: submodule }
		])
		expect(copies).toEqual([
			[path.join(submodule, "target", "x86_64-pc-windows-msvc", "release", "filen-cloud-files.exe"), cloudFilesOutput("x64")],
			[path.join(submodule, "target", "aarch64-pc-windows-msvc", "release", "filen-cloud-files.exe"), cloudFilesOutput("arm64")]
		])
		expect(cloudFilesOutput("arm64")).toBe(path.join(packageDir, "build", "native", "win-arm64", "filen-cloud-files.exe"))
		expect(stamps).toEqual([`abc123 features=heif-decoder ${X64_BUILT} ${ARM64_BUILT}`])
	})

	it("takes the checkout from FILEN_DESKTOP_CLOUD_FILES_RS and the target from CARGO_TARGET_DIR", () => {
		const checkout = path.resolve("/src/filen-rs")
		const target = path.resolve("/build/target")
		const { env, runs, copies } = fakeHost({
			env: { FILEN_DESKTOP_CLOUD_FILES_RS: checkout, CARGO_TARGET_DIR: target },
			files: new Set([path.join(checkout, "Cargo.toml"), path.join(checkout, "filen-cloud-files", "Cargo.toml")])
		})

		expect(cloudFilesSource({ FILEN_DESKTOP_CLOUD_FILES_RS: checkout })).toBe(checkout)
		expect(cloudFilesSource({})).toBe(submodule)
		buildCloudFiles({ dev: true }, env)

		expect(runs).toEqual([{ args: ARGS("x86_64-pc-windows-msvc"), cwd: checkout }])
		expect(copies[0]?.[0]).toBe(cloudFilesArtifact(target, "x64"))
	})

	it("--dev builds this machine's arch only", () => {
		const { env, runs } = fakeHost({ arch: "arm64" })

		buildCloudFiles({ dev: true }, env)
		expect(runs.map(run => run.args.at(-1))).toEqual(["aarch64-pc-windows-msvc"])
	})

	it("--arch builds that arch only, whatever this machine's", () => {
		const { env, runs, stamps } = fakeHost({ arch: "x64" })

		buildCloudFiles({ dev: false, arch: "arm64" }, env)
		expect(runs.map(run => run.args.at(-1))).toEqual(["aarch64-pc-windows-msvc"])
		expect(stamps).toEqual([`abc123 features=heif-decoder ${ARM64_BUILT}`])
	})

	it("copies an arch's prebuilt helper instead of building it, and stamps only what it built", () => {
		const prebuilt = path.resolve("/artifacts/win-arm64/filen-cloud-files.exe")
		const { env, runs, copies, stamps, logs, files } = fakeHost({
			env: { [cloudFilesPrebuiltEnv("arm64")]: prebuilt },
			texts: new Map([[`${prebuilt}.stamp`, `abc123 features=heif-decoder aarch64-pc-windows-msvc=${hashOf(prebuilt)}`]])
		})

		files.add(prebuilt)
		expect(cloudFilesPrebuiltEnv("arm64")).toBe("FILEN_DESKTOP_CLOUD_FILES_EXE_ARM64")
		expect(cloudFilesPrebuiltStamp(prebuilt)).toBe(`${prebuilt}.stamp`)
		buildCloudFiles({ dev: false }, env)

		expect(runs).toEqual([{ args: ARGS("x86_64-pc-windows-msvc"), cwd: submodule }])
		expect(copies).toEqual([
			[prebuilt, cloudFilesOutput("arm64")],
			[path.join(submodule, "target", "x86_64-pc-windows-msvc", "release", "filen-cloud-files.exe"), cloudFilesOutput("x64")]
		])
		expect(stamps).toEqual([`abc123 features=heif-decoder ${X64_BUILT}`])
		expect(logs).toEqual(["buildCloudFiles: arm64 (prebuilt at abc123)", "buildCloudFiles: x64"])
	})

	it("needs no checkout or cargo when every arch is prebuilt, and refuses a missing or foreign prebuilt helper", () => {
		const x64 = path.resolve("/artifacts/x64.exe")
		const arm64 = path.resolve("/artifacts/arm64.exe")
		const prebuiltEnv = { [cloudFilesPrebuiltEnv("x64")]: x64, [cloudFilesPrebuiltEnv("arm64")]: arm64 }
		const texts = new Map([
			[`${x64}.stamp`, `abc123 features=heif-decoder x86_64-pc-windows-msvc=${hashOf(x64)}`],
			[`${arm64}.stamp`, `abc123 features=heif-decoder aarch64-pc-windows-msvc=${hashOf(arm64)}`]
		])
		const all = fakeHost({ env: prebuiltEnv, files: new Set([x64, arm64]), texts, run: () => null })

		buildCloudFiles({ dev: false }, all.env)
		expect(all.copies).toEqual([
			[x64, cloudFilesOutput("x64")],
			[arm64, cloudFilesOutput("arm64")]
		])
		expect(all.stamps).toEqual([])
		expect(all.logs).toEqual(["buildCloudFiles: x64 (prebuilt at abc123)", "buildCloudFiles: arm64 (prebuilt at abc123)"])

		expect(() => {
			buildCloudFiles({ dev: false }, fakeHost({ env: prebuiltEnv, files: new Set([x64]), texts }).env)
		}).toThrow(`${cloudFilesPrebuiltEnv("arm64")}: ${arm64} does not exist`)
		expect(() => {
			buildCloudFiles(
				{ dev: false, arch: "arm64" },
				fakeHost({ env: prebuiltEnv, files: new Set([arm64]), texts, archOf: () => "x64" }).env
			)
		}).toThrow("not arm64")
	})

	it("refuses a prebuilt helper without the stamp of its build, or built otherwise than this checkout builds it", () => {
		const prebuilt = path.resolve("/artifacts/filen-cloud-files.exe")
		const prebuiltEnv = { [cloudFilesPrebuiltEnv("arm64")]: prebuilt }
		const attempt =
			(stamp: string | null, hash = "same") =>
			() => {
				const { env, files } = fakeHost({
					env: prebuiltEnv,
					texts: stamp === null ? new Map() : new Map([[`${prebuilt}.stamp`, stamp]]),
					hashes: new Map([[prebuilt, hash]])
				})

				files.add(prebuilt)
				buildCloudFiles({ dev: false, arch: "arm64" }, env)
			}

		expect(attempt(null)).toThrow(`${prebuilt}.stamp`)
		// Built without the feature, from another commit than the checkout here, for the other arch, or changed since.
		expect(attempt("abc123 features= aarch64-pc-windows-msvc=same")).toThrow("features")
		expect(attempt("def456 features=heif-decoder aarch64-pc-windows-msvc=same")).toThrow("def456")
		expect(attempt("abc123 features=heif-decoder x86_64-pc-windows-msvc=same")).toThrow("aarch64-pc-windows-msvc")
		expect(attempt("abc123 features=heif-decoder aarch64-pc-windows-msvc=same", "other")).toThrow("aarch64-pc-windows-msvc")
		expect(attempt("abc123 features=heif-decoder aarch64-pc-windows-msvc=same")).not.toThrow()
	})

	// CI restores a cached helper without checking filen-rs out: the pin (git rev-parse HEAD:filen-rs) stands in for it.
	it("refuses a prebuilt helper of another commit than FILEN_DESKTOP_CLOUD_FILES_COMMIT names, without a checkout", () => {
		const prebuilt = path.resolve("/cache/x64/filen-cloud-files.exe")
		const attempt = (pin: string) => () => {
			const { env } = fakeHost({
				env: { [cloudFilesPrebuiltEnv("x64")]: prebuilt, [CLOUD_FILES_COMMIT_ENV]: pin },
				files: new Set([prebuilt]),
				texts: new Map([[`${prebuilt}.stamp`, `abc123 features=heif-decoder x86_64-pc-windows-msvc=${hashOf(prebuilt)}`]]),
				cleanHead: () => null
			})

			buildCloudFiles({ dev: false, arch: "x64" }, env)
		}

		expect(CLOUD_FILES_COMMIT_ENV).toBe("FILEN_DESKTOP_CLOUD_FILES_COMMIT")
		expect(attempt("def456")).toThrow("abc123, not from def456")
		expect(attempt("abc123")).not.toThrow()
	})

	it("builds again when an artifact is not the one it stamped, as another cargo build may have replaced it", () => {
		const stamp = "abc123 features=heif-decoder x86_64-pc-windows-msvc=built"
		const artifact = cloudFilesArtifact(path.join(submodule, "target"), "x64")
		const files = new Set([...fakeHost().files, artifact])
		const replaced = fakeHost({ files, stamp, hashes: new Map([[artifact, "featureless"]]) })

		buildCloudFiles({ dev: true }, replaced.env)
		expect(replaced.runs).toHaveLength(1)
		expect(replaced.stamps).toEqual(["abc123 features=heif-decoder x86_64-pc-windows-msvc=featureless"])

		const same = fakeHost({ files, stamp, hashes: new Map([[artifact, "built"]]) })

		buildCloudFiles({ dev: true }, same.env)
		expect(same.runs).toEqual([])
	})

	it("only copies while the checkout is clean at the stamped commit and the builds are there", () => {
		const stamp = `abc123 features=heif-decoder ${X64_BUILT} ${ARM64_BUILT}`
		const base = fakeHost().files
		const files = new Set([...base, builtX64, builtArm64])
		const clean = fakeHost({ files, stamp })

		buildCloudFiles({ dev: false }, clean.env)
		expect(clean.runs).toEqual([])
		expect(clean.copies).toHaveLength(2)
		expect(clean.stamps).toEqual([])

		const dirty = fakeHost({ files, stamp, cleanHead: () => null })

		buildCloudFiles({ dev: false }, dirty.env)
		expect(dirty.runs).toHaveLength(2)
		expect(dirty.stamps).toEqual([])

		const moved = fakeHost({ files, stamp, cleanHead: () => "def456" })

		buildCloudFiles({ dev: false }, moved.env)
		expect(moved.runs).toHaveLength(2)

		// Each target's own artifact: a stamp naming them the other way round is not the build there.
		const swapped = fakeHost({
			files,
			stamp: `abc123 features=heif-decoder x86_64-pc-windows-msvc=${hashOf(builtArm64)} aarch64-pc-windows-msvc=${hashOf(builtX64)}`
		})

		buildCloudFiles({ dev: false }, swapped.env)
		expect(swapped.runs).toHaveLength(2)
	})

	it("skips a checkout without the crate, with a message", () => {
		const { env, runs, logs } = fakeHost({ files: new Set([path.join(submodule, "Cargo.toml")]) })

		buildCloudFiles({ dev: false }, env)
		expect(runs).toEqual([])
		expect(logs).toEqual([`buildCloudFiles: filen-cloud-files not in ${submodule}; skipped`])
	})

	it("skips with a warning when cargo is missing", () => {
		const { env, copies, logs } = fakeHost({ run: () => null })

		buildCloudFiles({ dev: true }, env)
		expect(copies).toEqual([])
		expect(logs).toEqual(["buildCloudFiles: cargo not found; skipped (Filen in File Explorer is unavailable)"])
	})

	it("fails on a cargo error or a binary of another arch", () => {
		expect(() => {
			buildCloudFiles({ dev: true }, fakeHost({ run: () => 101 }).env)
		}).toThrow("cargo build failed")
		expect(() => {
			buildCloudFiles({ dev: true }, fakeHost({ archOf: () => "arm64" }).env)
		}).toThrow("not x64")
	})

	it("does nothing off Windows", () => {
		const { env, runs, logs } = fakeHost({ platform: "darwin" })

		buildCloudFiles({ dev: false }, env)
		expect(runs).toEqual([])
		expect(logs).toEqual(["buildCloudFiles: not Windows; skipped"])
	})
})

describe("helperRefusalFailure", () => {
	const usage = '{"t":"fatal","code":"usage","message":"--state-dir is required"}'

	it("takes exit 2 with the one usage line", () => {
		expect(helperRefusalFailure({ status: 2, stdout: `${usage}\r\n` })).toBeNull()
	})

	it("names what else the helper answered", () => {
		expect(helperRefusalFailure({ status: null, stdout: "" })).toContain("exit none")
		expect(helperRefusalFailure({ status: 3221225781, stdout: "" })).toContain("exit 3221225781")
		expect(helperRefusalFailure({ status: 0, stdout: usage })).toContain("exit 0")
		expect(helperRefusalFailure({ status: 2, stdout: "" })).toContain("no usage line")
		expect(helperRefusalFailure({ status: 2, stdout: `${usage}\n${usage}` })).toContain("no usage line")
		expect(helperRefusalFailure({ status: 2, stdout: '{"t":"fatal","code":"elevated","message":"x"}' })).toContain("no usage line")
		expect(helperRefusalFailure({ status: 2, stdout: "not json" })).toContain("no usage line")
	})
})
