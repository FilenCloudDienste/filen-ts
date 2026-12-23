import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Arch, LinuxPackager, type Configuration, type WindowsConfiguration } from "electron-builder"
import { appexSource, installAppex, signMac } from "./scripts/fileProviderAppex.ts"
import { legacyLinkFpmMapping, stageLegacyExecutableLink } from "./scripts/legacyExecutable.ts"
import { signRclone } from "./scripts/signRclone.ts"
import { missingVcRuntime } from "./scripts/stageVcRuntime.ts"
import { DESKTOP_TEST_BUILD_ENV, DESKTOP_VARIANT_ENV, desktopIdentity, desktopVariant, testVersion } from "./src/shared/desktopVariant.ts"

// The identity installed 3.x clients observe (appId, productName, artifact names, install locations, Linux package
// name) is frozen: changing any of it stops the fleet from upgrading in place. The feed URL of 4.x builds is
// releases.filen.io. The 3.x CDN feed is maintained by hand outside CI, and a 4.x build installed through it polls
// releases.filen.io from then on.
//
// FILEN_DESKTOP_VARIANT=test builds the unsigned test build instead (src/shared/desktopVariant.ts): its own identity
// throughout, no update feed, no File Provider extension or Cloud Files helper, ad-hoc signed on macOS, and the
// version <version>-test.<FILEN_DESKTOP_TEST_BUILD>. Unset, every value below is the release's.

const packageDir = path.dirname(fileURLToPath(import.meta.url))
const archs: ("x64" | "arm64")[] = ["x64", "arm64"]
const publisher = "Filen Cloud Dienste UG (haftungsbeschränkt)"
const variant = desktopVariant(process.env[DESKTOP_VARIANT_ENV])
const identity = desktopIdentity(variant)
const test = variant === "test"

/**
 * Electron 45's own LSMinimumSystemVersion. electron-updater compares the feed's minimumSystemVersion to os.release(),
 * i.e. the Darwin version (macOS 13 = Darwin 22), and electron-builder never writes it, so scripts/dist.ts injects it
 * into latest-mac.yml. Keep both in step when Electron raises its floor.
 */
export const macMinimum = { macos: "13.0", darwin: "22.0.0" } as const

const webDist = path.resolve(packageDir, process.env["FILEN_DESKTOP_WEB_DIST"] ?? "../filen-web/dist")

// A missing extraResources source is skipped silently, which would ship an app with nothing to serve.
if (!existsSync(path.join(webDist, "index.html"))) {
	throw new Error(`No web build at ${webDist}; build @filen/web or set FILEN_DESKTOP_WEB_DIST`)
}

// Only the non-secret account identifiers live in env so that local builds stay unsigned; the Azure credentials
// (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET) are read by the signer itself.
const azureEndpoint = process.env["AZURE_SIGNING_ENDPOINT"]
const azureAccount = process.env["AZURE_SIGNING_ACCOUNT"]
const azureProfile = process.env["AZURE_SIGNING_PROFILE"]
const azureSignOptions: WindowsConfiguration["azureSignOptions"] =
	azureEndpoint && azureAccount && azureProfile
		? {
				publisherName: publisher,
				endpoint: azureEndpoint,
				codeSigningAccountName: azureAccount,
				certificateProfileName: azureProfile,
				timestampRfc3161: "http://timestamp.acs.microsoft.com",
				timestampDigest: "SHA256",
				fileDigest: "SHA256"
			}
		: null

// The test build's app metadata: the package name (the NSIS uninstaller's app data and the installer cache's directory),
// the .desktop name (Electron's app_id / WM_CLASS) and the version.
function testMetadata(): Configuration["extraMetadata"] {
	const { version } = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as { version: string }

	return {
		name: identity.packageName,
		desktopName: identity.desktopName,
		version: testVersion(version, process.env[DESKTOP_TEST_BUILD_ENV])
	}
}

const config: Configuration = {
	appId: identity.appId,
	productName: identity.productName,
	artifactName: `${identity.artifactPrefix}_\${os}_\${arch}.\${ext}`,
	...(test ? { extraMetadata: testMetadata() } : {}),
	directories: {
		output: "release",
		buildResources: "build"
	},
	// Runtime dependencies are empty: esbuild bundles main and preload into dist.
	files: ["dist/**/*", "!dist/**/*.map", "package.json"],
	// The sync addon, the assistant's engine (llama/: its bundle and node-llama-cpp's prebuilt backends) and rclone sit
	// beside the asar, not unpacked from it: the native host loads the addon, the assistant's utility process runs from
	// its directory and rclone is run by path. scripts/stageNapi.ts, scripts/stageLlama.ts and scripts/stageRclone.ts
	// stage them per arch.
	extraResources: [
		{ from: webDist, to: "web" },
		{ from: "build/tray", to: "tray" },
		// A stale Cloud Files helper staged by an earlier release build never ships in the test build.
		test
			? { from: "build/native/${os}-${arch}", to: "native", filter: ["**/*", "!filen-cloud-files.exe", "!filen-cloud-files.exe.*"] }
			: { from: "build/native/${os}-${arch}", to: "native" },
		{ from: "build/rclone/${os}-${arch}", to: "rclone" }
	],
	// A missing extraResources source is skipped silently; an app without its addon cannot sync, one without rclone
	// cannot mount or serve, a Windows one without WinFsp's installer cannot mount, a macOS one without the File
	// Provider addon and extension cannot offer Filen in Finder, one without filen-mac.node cannot quarantine downloads,
	// a Windows one without filen-drag.node cannot drag items out to Explorer, one without filen-cloud-files.exe cannot
	// offer Filen in File Explorer, one without the Visual C++ runtime beside those modules loads none of them where no
	// other program installed it, and one without the assistant's engine runs the assistant on the page's own (WebGPU)
	// engine only.
	beforePack: context => {
		const os = context.packager.platform.buildConfigurationKey
		const staged = `${os}-${Arch[context.arch]}`
		const required = [
			{ file: path.join(packageDir, "build", "native", staged, "sdk-rs.node"), stage: "scripts/stageNapi.ts" },
			{ file: path.join(packageDir, "build", "native", staged, "llama", "engine.js"), stage: "scripts/stageLlama.ts" },
			{
				file: path.join(packageDir, "build", "native", staged, "llama", "node-llama-cpp", "package.json"),
				stage: "scripts/stageLlama.ts"
			},
			{
				file: path.join(packageDir, "build", "rclone", staged, os === "win" ? "rclone.exe" : "rclone"),
				stage: "scripts/stageRclone.ts"
			}
		]

		if (os === "win") {
			required.push({ file: path.join(packageDir, "build", "deps", "win", "winfsp.msi"), stage: "scripts/stageRclone.ts" })
			required.push({ file: path.join(packageDir, "build", "native", staged, "filen-drag.node"), stage: "scripts/buildDragAddon.ts" })
			if (identity.fileProvider) {
				required.push({
					file: path.join(packageDir, "build", "native", staged, "filen-cloud-files.exe"),
					stage: "scripts/buildCloudFiles.ts"
				})
			}

			for (const file of missingVcRuntime(path.join(packageDir, "build", "native", staged))) {
				required.push({ file, stage: "scripts/stageVcRuntime.ts" })
			}
		}

		if (context.packager instanceof LinuxPackager && identity.legacyData) {
			stageLegacyExecutableLink(context.packager.executableName)
		}

		if (os === "mac") {
			required.push({ file: path.join(packageDir, "build", "native", staged, "filen-fp.node"), stage: "scripts/buildFpAddon.ts" })
			required.push({ file: path.join(packageDir, "build", "native", staged, "filen-mac.node"), stage: "scripts/buildMacAddon.ts" })

			if (identity.fileProvider) {
				appexSource()
			}
		}

		for (const { file, stage } of required) {
			if (!existsSync(file)) {
				throw new Error(`No ${file}; run ${stage}`)
			}
		}
	},
	afterPack: async context => {
		if (identity.fileProvider) {
			installAppex(context)
		}

		await signRclone(context)
	},
	asar: true,
	npmRebuild: false,
	nodeGypRebuild: false,
	// No channel, and none derived from a prerelease version: a channel renames the feed manifests the installed
	// clients poll. R2 serves one range per request, so differential downloads ask for one range at a time.
	// The test build has no feed: no app-update.yml, no update manifests.
	publish: identity.updates
		? [{ provider: "generic", url: "https://releases.filen.io/desktop/latest/", useMultipleRangeRequest: false }]
		: null,
	detectUpdateChannel: false,
	electronFuses: {
		runAsNode: false,
		enableNodeOptionsEnvironmentVariable: false,
		enableNodeCliInspectArguments: false,
		// One-way: disabling it later corrupts the cookie store.
		enableCookieEncryption: true,
		// Enforced on macOS and Windows only; Electron has no Linux implementation.
		enableEmbeddedAsarIntegrityValidation: true,
		onlyLoadAppFromAsar: true,
		// Nothing is loaded from file:// (the app has its own scheme), so it gets no more than a browser gives it.
		grantFileProtocolExtraPrivileges: false,
		// Flipping fuses breaks the bundle's ad-hoc signature; re-sign so unsigned local builds still launch on Apple
		// silicon. Real signing runs afterwards and replaces it.
		resetAdHocDarwinSignature: true
	},
	mac: {
		target: [
			{ target: "dmg", arch: archs },
			{ target: "zip", arch: archs }
		],
		category: "public.app-category.productivity",
		// An Icon Composer bundle; building it needs Xcode 26's actool.
		icon: "build/icons/mac/icon.icon",
		darkModeSupport: true,
		minimumSystemVersion: macMinimum.macos,
		hardenedRuntime: true,
		gatekeeperAssess: false,
		// The app group is the main executable's only; the helpers and addons get the inherited set.
		entitlements: "build/entitlements.mac.plist",
		entitlementsInherit: "build/entitlements.mac.inherit.plist",
		// scripts/signRclone.ts signs rclone with its own entitlements before this signing runs.
		signIgnore: ["/Contents/Resources/rclone/rclone$"],
		// Signs the File Provider extension, then the app (scripts/fileProviderAppex.ts).
		sign: signMac,
		// Signing identity comes from CSC_LINK / CSC_KEY_PASSWORD (Developer ID, Team 7YTW5D2K7P, which the
		// installed apps' designated requirement pins); notarization from APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD /
		// APPLE_TEAM_ID or an App Store Connect API key, and is skipped without them.
		notarize: true,
		// The test build: ad-hoc signed, which Apple silicon needs to launch it. Without the hardened runtime, as library
		// validation refuses ad-hoc signed frameworks, and without the app group, which belongs to the release's team.
		...(test
			? {
					identity: "-",
					// An ad-hoc signature has no certificate to timestamp.
					timestamp: "none",
					hardenedRuntime: false,
					notarize: false,
					entitlements: "build/entitlements.mac.inherit.plist"
				}
			: {})
	},
	dmg: {
		sign: false
	},
	win: {
		target: [
			{ target: "nsis", arch: archs },
			{ target: "zip", arch: archs }
		],
		icon: "build/icons/win/icon.ico",
		azureSignOptions,
		// WinFsp's installer for the network drive; the NSIS installer and the app run it. It keeps its own publisher's
		// signature (only .exe and signExts files are signed).
		extraResources: [{ from: "build/deps/win", to: "deps" }],
		// The sync addon and the assistant engine's backends (llama.cpp's DLLs) are code the app loads, so they are signed
		// like the executables (rclone.exe and the Cloud Files helper, filen-cloud-files.exe, among them). ".dll" also
		// signs the Visual C++ runtime beside them, as it does Electron's DLLs; a negative pattern could not exempt it, as
		// a positive match wins.
		signExts: [".node", ".dll"],
		// The default, kept explicit: app-update.yml then names azureSignOptions.publisherName, and electron-updater
		// installs only an update signed by that publisher.
		verifyUpdateCodeSignature: true
	},
	nsis: {
		oneClick: false,
		perMachine: true,
		selectPerMachineByDefault: true,
		allowElevation: true,
		packElevateHelper: true,
		allowToChangeInstallationDirectory: false,
		runAfterFinish: true,
		createDesktopShortcut: true,
		createStartMenuShortcut: true,
		deleteAppDataOnUninstall: true,
		// The test build ships no Cloud Files helper, so its uninstaller has none of the helper's clean-up, which would
		// end the release's helpers and unregister its roots.
		include: identity.fileProvider ? "build/installer.nsh" : "build/installerBase.nsh",
		// latest.yml lists this universal installer first, for pre-6.8 electron-updater clients, which take files[0].
		// The per-architecture installers (scripts/distWinArch.ts, a second pass) come next; 6.8+ clients pick them by
		// process.arch, so an x64 build running under emulation on Windows on Arm stays x64. A client that updated
		// before diffs its first per-architecture update against the cached universal installer's blockmap; a fresh
		// install from Filen_win.exe has none to match and falls back to a full download once.
		artifactName: `${identity.artifactPrefix}_win.\${ext}`
	},
	linux: {
		target: [
			{ target: "deb", arch: archs },
			{ target: "rpm", arch: archs },
			{ target: "AppImage", arch: archs },
			{ target: "zip", arch: archs }
		],
		executableName: identity.linuxExecutable,
		icon: "build/icons/png",
		// The .desktop file follows package.json desktopName so it matches Electron's app_id / WM_CLASS.
		syncDesktopName: true,
		maintainer: publisher,
		vendor: publisher,
		category: "Utility",
		synopsis: "Filen Desktop Client",
		description: "Filen Desktop Client"
	},
	// electron-builder derives the package name from package.json name only when it is unscoped.
	// fuse3 mounts the network drive; recommended rather than required, so the app installs without it. The deb keeps
	// electron-builder's default recommendation. Both packages also install 3.x's executable name as a link
	// (scripts/legacyExecutable.ts); the mapping stays last in fpm, which takes it as a source, not an option.
	// The test build installs no 3.x link, which the release's package owns.
	deb: {
		packageName: identity.linuxPackage,
		recommends: ["libappindicator3-1", "fuse3"],
		fpm: identity.legacyData ? [legacyLinkFpmMapping] : []
	},
	rpm: {
		packageName: identity.linuxPackage,
		fpm: ["--rpm-tag", "Recommends: fuse3", ...(identity.legacyData ? [legacyLinkFpmMapping] : [])]
	},
	toolsets: {
		appimage: "1.0.3"
	}
}

export default config
