import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"

// The sync addon, the assistant's engine and rclone staged per arch (on macOS with the File Provider and macOS addons built beside them, and the extension
// built from the submodules unless FILEN_DESKTOP_FP_APPEX is set; on Windows with the drag-out addon, the Cloud Files helper and the Visual C++ runtime they import), the production bundle (which bakes in the Linux
// rclone digests), then electron-builder for the host (extra CLI args such as `--mac dir` are passed through).
// Uploading is the release workflow's job, so nothing is published from here.
process.env["NODE_ENV"] = "production"

// Loaded first so a missing web build fails before bundling.
const { macMinimum } = await import("../electron-builder.ts")
const { stageNapi } = await import("./stageNapi.ts")
const { buildFpAddon } = await import("./buildFpAddon.ts")
const { buildMacAddon } = await import("./buildMacAddon.ts")
const { buildDragAddon } = await import("./buildDragAddon.ts")
const { stageLlama } = await import("./stageLlama.ts")
const { buildCloudFiles } = await import("./buildCloudFiles.ts")
const { stageVcRuntime } = await import("./stageVcRuntime.ts")
const { ARCHS } = await import("./paths.ts")
const { DESKTOP_VARIANT_ENV, desktopIdentity, desktopVariant } = await import("../src/shared/desktopVariant.ts")

// The test build (FILEN_DESKTOP_VARIANT=test) ships neither the File Provider extension nor the Cloud Files helper.
const { fileProvider } = desktopIdentity(desktopVariant(process.env[DESKTOP_VARIANT_ENV]))

// `pnpm run dist -- --mac dir` forwards the "--"; electron-builder would treat everything after it as positional.
const args = process.argv.slice(2).filter(arg => arg !== "--")
// The Cloud Files helper builds only for the machine it runs on, so a package asked for one architecture
// (`--win nsis --arm64` on Windows on Arm) builds the helper and stages the runtime for that one alone; otherwise for both.
const [firstArch, ...otherArchs] = ARCHS.filter(arch => args.includes(`--${arch}`))
const onlyArch = firstArch !== undefined && otherArchs.length === 0 ? { arch: firstArch } : {}

stageNapi({ dev: false })
buildFpAddon({ dev: false })
buildMacAddon({ dev: false })
buildDragAddon({ dev: false })
if (fileProvider) {
	buildCloudFiles({ dev: false, ...onlyArch })
}

// Without either, electron-builder's beforePack names both ways to provide the extension.
if (fileProvider && process.platform === "darwin" && (process.env["FILEN_DESKTOP_FP_APPEX"] ?? "") === "") {
	const { buildFileProvider, fileProviderSubmodulesPresent } = await import("./buildFileProvider.ts")

	if (fileProviderSubmodulesPresent()) {
		process.env["FILEN_DESKTOP_FP_APPEX"] = buildFileProvider()
	}
}

await (await import("./stageRclone.ts")).stageRclone()
await import("./build.ts")
// After the bundle it copies, and after stageNapi, which replaces each staged directory.
stageLlama({ dev: false })
// Last: it reads what every staged module imports.
stageVcRuntime(onlyArch)

const cli = createRequire(import.meta.url).resolve("electron-builder/cli.js")
const result = spawnSync(process.execPath, [cli, "--publish", "never", ...args], { stdio: "inherit" })

if (result.status !== 0) {
	process.exit(result.status ?? 1)
}

// electron-builder never writes minimumSystemVersion; without it older macOS installs would download a build they
// cannot run.
const macFeed = path.join("release", "latest-mac.yml")

if (existsSync(macFeed)) {
	const feed = readFileSync(macFeed, "utf8")

	if (!/^minimumSystemVersion:/m.test(feed)) {
		writeFileSync(macFeed, `minimumSystemVersion: ${macMinimum.darwin}\n${feed}`)
	}
}
