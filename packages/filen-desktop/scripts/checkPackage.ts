import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { isFeedPlatform } from "./feed.ts"
import { APPEX_NAME } from "../src/main/fileProvider/addon.ts"
import { APPEX_EXECUTABLE } from "./fileProviderAppex.ts"
import { checkCloudFilesHelper } from "./buildCloudFiles.ts"
import { LEGACY_EXECUTABLE, LINUX_INSTALL_DIR, listsLegacyExecutableLink } from "./legacyExecutable.ts"
import { nativeArchOf } from "./nativeArch.ts"
import { MAC_TEAM } from "./signRclone.ts"
import { missingVcRuntime } from "./stageVcRuntime.ts"

// Checks the unpacked apps electron-builder leaves in release/: the web build, Electron's and Chromium's license files, tray assets, the sync addon and rclone
// (both built for the app's arch) and, on Windows, WinFsp's installer made it in, and the app-update.yml baked into
// each app polls the builder config's feed with no channel and single-range requests. On Linux, rclone must be the binary whose sha256 the main bundle
// carries, and the deb and rpm, where built, must install 3.x's executable name as a link to it. With --signed, the Windows one must also pin the publisher, which is what makes the updater verify an
// update's signature, and rclone.exe must carry the publisher's valid Authenticode signature; on macOS the addon and
// rclone must carry the team's valid signature (the hardened runtime loads nothing else), rclone with the hardened
// runtime, a secure timestamp and exactly build/entitlements.rclone.plist. A macOS app also carries the File Provider
// addon, filen-mac.node and the extension (Contents/PlugIns) built for its arch; with --signed the app and the extension carry the hardened
// runtime, a secure timestamp and exactly their entitlements (build/entitlements.mac.plist, .fileprovider.plist).
// A Windows app carries filen-drag.node (drag-out to Explorer) and filen-cloud-files.exe (the Filen in File Explorer
// helper) built for its arch, with --signed both Authenticode-signed by the publisher; the helper of the host's arch
// must run and refuse an empty command line with its usage line (exit 2), which touches no sync root or key. Every
// module under resources/native must have the Visual C++ runtime DLLs it imports beside it.
// DESKTOP_FEED_URL, when set, must equal the builder config's feed, so a workflow cannot upload somewhere else.
//
//   node scripts/checkPackage.ts <mac|win|linux> <x64|arm64>... [--signed]

const { values, positionals } = parseArgs({ options: { signed: { type: "boolean", default: false } }, allowPositionals: true })
const [platform, ...archs] = positionals

if (!isFeedPlatform(platform) || archs.length === 0 || archs.some(arch => arch !== "x64" && arch !== "arm64")) {
	console.error("usage: node scripts/checkPackage.ts <mac|win|linux> <x64|arm64>... [--signed]")
	process.exit(1)
}

const { default: config } = await import("../electron-builder.ts")
const publish = Array.isArray(config.publish) ? config.publish[0] : config.publish
const feedUrl = typeof publish === "object" && publish !== null && "url" in publish ? publish.url : undefined
const winConfig = config.win
const publisher = typeof winConfig === "object" && winConfig !== null ? winConfig.azureSignOptions?.publisherName : undefined
const failures: string[] = []

if (typeof feedUrl !== "string") {
	throw new Error("electron-builder.ts has no generic publish url")
}

const normalise = (url: string) => url.replace(/\/+$/, "")
const workflowFeed = process.env["DESKTOP_FEED_URL"]

if (workflowFeed !== undefined && normalise(workflowFeed) !== normalise(feedUrl)) {
	failures.push(`DESKTOP_FEED_URL ${workflowFeed} differs from the builder config's ${feedUrl}`)
}

// A plist as canonical JSON (keys sorted at every level), so two plists compare by value.
function plistValue(xml: string): string {
	const converted = spawnSync("plutil", ["-convert", "json", "-o", "-", "-"], { input: xml, encoding: "utf8" })

	if (converted.status !== 0) {
		return `unparsable: ${converted.stderr.trim()}`
	}

	const sorted = (value: unknown): unknown =>
		Array.isArray(value)
			? value.map(sorted)
			: typeof value === "object" && value !== null
				? Object.fromEntries(
						Object.entries(value)
							.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
							.map(([key, inner]) => [key, sorted(inner)])
					)
				: value

	return JSON.stringify(sorted(JSON.parse(converted.stdout)))
}

// Problems with a Mach-O's (or a bundle's) Developer ID signature; `entitlements`, when given, is the plist it must
// carry exactly (keys and values), along with the hardened runtime and a secure timestamp.
function macSignatureProblems(file: string, entitlements?: string): string[] {
	const problems: string[] = []
	const verify = spawnSync("codesign", ["--verify", "--strict", file], { encoding: "utf8" })
	const details = spawnSync("codesign", ["-dv", file], { encoding: "utf8" })

	if (verify.status !== 0) {
		problems.push(`${file}: signature does not verify: ${verify.stderr.trim()}`)
	}

	if (!new RegExp(`^TeamIdentifier=${MAC_TEAM}$`, "m").test(details.stderr)) {
		problems.push(`${file}: not signed by team ${MAC_TEAM}`)
	}

	if (entitlements === undefined) {
		return problems
	}

	if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b/m.test(details.stderr)) {
		problems.push(`${file}: no hardened runtime`)
	}

	if (!/^Timestamp=/m.test(details.stderr)) {
		problems.push(`${file}: no secure timestamp`)
	}

	const carried = plistValue(spawnSync("codesign", ["-d", "--entitlements", "-", "--xml", file], { encoding: "utf8" }).stdout)
	const expected = plistValue(readFileSync(entitlements, "utf8"))

	if (carried !== expected) {
		problems.push(`${file}: entitlements ${carried} differ from ${entitlements} (${expected})`)
	}

	return problems
}

// Status and signer subject of a file's Authenticode signature (Windows).
function authenticode(file: string): { status: string; subject: string } {
	const result = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"$s = Get-AuthenticodeSignature -LiteralPath $env:CHECK_FILE; $s.Status; $s.SignerCertificate.Subject"
		],
		{ encoding: "utf8", env: { ...process.env, CHECK_FILE: file } }
	)
	const [status = "", subject = ""] = result.stdout.trim().split(/\r?\n/)

	return { status: status.trim(), subject: subject.trim() }
}

// Checks that `file` is in `app` and built for `arch` and, with `authenticode`, that it carries the publisher's valid
// Authenticode signature. False when it is missing.
function checkBinary(app: string, file: string, arch: string, options: { authenticode: boolean }): boolean {
	if (!existsSync(file)) {
		failures.push(`${app}: ${file} is missing`)

		return false
	}

	const found = nativeArchOf(file)

	if (found !== arch) {
		failures.push(`${file}: built for ${found ?? "an unknown architecture"}, not ${arch}`)
	}

	if (options.authenticode) {
		const { status, subject } = authenticode(file)

		if (status !== "Valid" || publisher === undefined || !subject.includes(publisher.replace(/ \(.*$/, ""))) {
			failures.push(`${file}: Authenticode status ${status}, signed by ${subject || "nobody"}`)
		}
	}

	return true
}

const rcloneDigests: Partial<Record<string, string>> =
	platform === "linux" && existsSync(path.join("build", "rclone", "manifest.json"))
		? (JSON.parse(readFileSync(path.join("build", "rclone", "manifest.json"), "utf8")) as Partial<Record<string, string>>)
		: {}

function resourcesOf(arch: string): { app: string; resources: string; executable: string } {
	const suffix = arch === "x64" ? "" : `-${arch}`

	switch (platform) {
		case "mac": {
			const app = path.join("release", `mac${suffix}`, "Filen.app")

			return { app, resources: path.join(app, "Contents", "Resources"), executable: path.join(app, "Contents", "MacOS", "Filen") }
		}
		case "win": {
			const app = path.join("release", `win${suffix}-unpacked`)

			return { app, resources: path.join(app, "resources"), executable: path.join(app, "Filen.exe") }
		}
		default: {
			const app = path.join("release", `linux${suffix}-unpacked`)

			return { app, resources: path.join(app, "resources"), executable: path.join(app, "Filen") }
		}
	}
}

for (const arch of archs) {
	const { app, resources, executable } = resourcesOf(arch)
	const required = [
		executable,
		path.join(resources, "app.asar"),
		path.join(resources, "web", "index.html"),
		path.join(resources, "web", "_headers")
	]

	// Electron's and Chromium's licenses, which electron-builder keeps in Contents/Resources on macOS and beside the
	// executable elsewhere; the third-party notices point there for Chromium's and Node.js's components.
	const licenses = platform === "mac" ? resources : app

	required.push(path.join(licenses, "LICENSE.electron.txt"), path.join(licenses, "LICENSES.chromium.html"))

	if (platform === "win") {
		// packElevateHelper: the per-machine installer elevates through it during silent updates.
		required.push(path.join(resources, "elevate.exe"))
	}

	for (const file of required) {
		if (!existsSync(file)) {
			failures.push(`${app}: ${file} is missing`)
		}
	}

	const addon = path.join(resources, "native", "sdk-rs.node")
	const llama = path.join(resources, "native", "llama")
	const backends = path.join(llama, "node_modules", "@node-llama-cpp")

	for (const file of [path.join(llama, "engine.js"), path.join(llama, "node-llama-cpp", "package.json")]) {
		if (!existsSync(file)) {
			failures.push(`${app}: ${file} is missing`)
		}
	}

	// Every backend's Node-API binding, built for this arch (an extension package would add libraries only).
	for (const name of existsSync(backends) ? readdirSync(backends) : []) {
		const binding = path.join(backends, name, "bins", name, "llama-addon.node")

		if (existsSync(path.dirname(binding))) {
			checkBinary(app, binding, arch, { authenticode: values.signed && platform === "win" })
		}
	}

	if (!existsSync(backends) || readdirSync(backends).length === 0) {
		failures.push(`${app}: no assistant engine backend in ${backends}`)
	}

	if (checkBinary(app, addon, arch, { authenticode: false }) && values.signed && platform === "mac") {
		failures.push(...macSignatureProblems(addon))
	}

	const rclone = path.join(resources, "rclone", platform === "win" ? "rclone.exe" : "rclone")

	if (checkBinary(app, rclone, arch, { authenticode: values.signed && platform === "win" })) {
		if (platform === "linux") {
			const sha256 = createHash("sha256").update(readFileSync(rclone)).digest("hex")

			if (rcloneDigests[arch] !== sha256) {
				failures.push(`${rclone}: sha256 ${sha256} is not the staged one (build/rclone/manifest.json)`)
			} else if (!readFileSync(path.join("dist", "main.js"), "utf8").includes(sha256)) {
				failures.push(`${rclone}: its sha256 is not baked into dist/main.js`)
			}
		}

		if (values.signed && platform === "mac") {
			failures.push(...macSignatureProblems(rclone, path.join("build", "entitlements.rclone.plist")))
		}
	}

	if (platform === "mac") {
		const fpAddon = path.join(resources, "native", "filen-fp.node")
		const macAddon = path.join(resources, "native", "filen-mac.node")
		const appex = path.join(app, "Contents", "PlugIns", APPEX_NAME)
		const appexExecutable = path.join(appex, "Contents", "MacOS", APPEX_EXECUTABLE)

		for (const file of [fpAddon, macAddon, appexExecutable]) {
			checkBinary(app, file, arch, { authenticode: false })
		}

		if (values.signed) {
			failures.push(...macSignatureProblems(app, path.join("build", "entitlements.mac.plist")))
			failures.push(...macSignatureProblems(fpAddon))
			failures.push(...macSignatureProblems(macAddon))

			if (existsSync(appex)) {
				failures.push(...macSignatureProblems(appex, path.join("build", "entitlements.fileprovider.plist")))

				if (
					!/^Identifier=io\.filen\.desktop\.FileProvider$/m.test(
						spawnSync("codesign", ["-dv", appex], { encoding: "utf8" }).stderr
					)
				) {
					failures.push(`${appex}: not signed as io.filen.desktop.FileProvider`)
				}
			}
		}
	}

	if (platform === "linux") {
		// Only release builds make the packages.
		const packages = [
			{ file: path.join("release", `Filen_linux_${arch === "x64" ? "amd64" : "arm64"}.deb`), command: "dpkg-deb", args: ["-c"] },
			{ file: path.join("release", `Filen_linux_${arch === "x64" ? "x86_64" : "aarch64"}.rpm`), command: "rpm", args: ["-qlpv"] }
		]

		for (const { file, command, args } of packages.filter(({ file }) => existsSync(file))) {
			const listing = spawnSync(command, [...args, file], { encoding: "utf8" })

			if (listing.status !== 0) {
				failures.push(`${file}: ${command} failed: ${listing.error?.message ?? listing.stderr.trim()}`)
			} else if (!listsLegacyExecutableLink(listing.stdout, path.basename(executable))) {
				failures.push(`${file}: no ${LINUX_INSTALL_DIR}/${LEGACY_EXECUTABLE} link to ${path.basename(executable)}`)
			}
		}
	}

	if (platform === "win") {
		checkBinary(app, path.join(resources, "native", "filen-drag.node"), arch, { authenticode: values.signed })
	}

	if (platform === "win") {
		const helper = path.join(resources, "native", "filen-cloud-files.exe")

		if (checkBinary(app, helper, arch, { authenticode: values.signed }) && process.platform === "win32" && arch === process.arch) {
			const failure = checkCloudFilesHelper(helper)

			if (failure !== null) {
				failures.push(`${helper}: did not answer an empty command line with its usage line (${failure})`)
			}
		}
	}

	if (platform === "win") {
		for (const file of missingVcRuntime(path.join(resources, "native"))) {
			failures.push(`${app}: ${file} is missing, which a module beside it imports`)
		}
	}

	if (platform === "win" && !existsSync(path.join(resources, "deps", "winfsp.msi"))) {
		failures.push(`${app}: deps\\winfsp.msi is missing`)
	}

	const tray = path.join(resources, "tray")

	if (!existsSync(tray) || readdirSync(tray).length === 0) {
		failures.push(`${app}: no tray assets`)
	}

	const updateYml = path.join(resources, "app-update.yml")

	if (!existsSync(updateYml)) {
		failures.push(`${app}: app-update.yml is missing`)

		continue
	}

	const text = readFileSync(updateYml, "utf8")
	const url = /^url:\s*(\S+)\s*$/m.exec(text)?.[1]

	if (!/^provider:\s*generic\s*$/m.test(text)) {
		failures.push(`${updateYml}: provider is not generic`)
	}

	if (url === undefined || normalise(url) !== normalise(feedUrl)) {
		failures.push(`${updateYml}: url is ${url ?? "missing"}, expected ${feedUrl}`)
	}

	if (!/^useMultipleRangeRequest:\s*false\s*$/m.test(text)) {
		failures.push(`${updateYml}: useMultipleRangeRequest is not false (R2 serves one range per request)`)
	}

	if (/^channel:/m.test(text)) {
		failures.push(`${updateYml}: names a channel, which renames the manifests clients poll`)
	}

	if (values.signed && platform === "win" && (publisher === undefined || !text.includes(publisher))) {
		failures.push(`${updateYml}: publisherName is not ${publisher ?? "configured (AZURE_SIGNING_* unset)"}`)
	}

	console.log(`${app}: checked`)
}

if (failures.length > 0) {
	for (const failure of failures) {
		console.error(`::error::${failure}`)
	}

	process.exit(1)
}
