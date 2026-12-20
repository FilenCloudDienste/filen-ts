// What a build is: the release, or the unsigned test build that installs and runs beside it. Chosen when building, from
// FILEN_DESKTOP_VARIANT (unset or "release", or "test"), by electron-builder.ts, scripts/dist.ts and main's bundle
// (scripts/bundles.ts bakes it in), so an installed app never reads it from its environment.

export const DESKTOP_VARIANT_ENV = "FILEN_DESKTOP_VARIANT"
// The test build's number (the CI run's), its version's prerelease suffix: <version>-test.<number>.
export const DESKTOP_TEST_BUILD_ENV = "FILEN_DESKTOP_TEST_BUILD"

export type DesktopVariant = "release" | "test"

// Throws on anything else, so a typo never builds the release by accident.
export function desktopVariant(value: string | undefined): DesktopVariant {
	if (value === undefined || value === "" || value === "release") {
		return "release"
	}

	if (value === "test") {
		return "test"
	}

	throw new Error(`${DESKTOP_VARIANT_ENV}: unknown variant "${value}", expected release or test`)
}

export interface DesktopIdentity {
	// electron-builder's appId: the macOS bundle id, the Windows AppUserModelId and the NSIS installer's GUID.
	appId: string
	// The app's name: the bundle, install directory and shortcuts, and the name safeStorage keys its macOS keychain and
	// Linux keyring entry by ("<name> Safe Storage").
	productName: string
	// package.json name in the app. The NSIS uninstaller deletes %APPDATA%\<name>, and the installer and electron-updater
	// keep their caches under %LOCALAPPDATA%\<name>-updater.
	packageName: string
	// The userData directory under appData; the single-instance lock is held per userData directory.
	userData: string
	// The artifact names' prefix: <prefix>_<os>_<arch>.<ext>.
	artifactPrefix: string
	// Linux: the executable and the deb and rpm package name.
	linuxExecutable: string
	linuxPackage: string
	// Linux: the .desktop file, which Electron takes app_id / WM_CLASS from, and the XDG autostart entry's name.
	desktopName: string
	// An update feed and the updater.
	updates: boolean
	// Filen in Finder (the File Provider extension and its app group) and Filen in File Explorer (the Cloud Files
	// helper). Their extension bundle id, app group, provider name and credential names are fixed in the extension and
	// the helper, so a second identity cannot register them without touching the first one's.
	fileProvider: boolean
	// The 3.x client's data (its userData, which the release shares, its logs beside it) and its Linux executable path.
	legacyData: boolean
}

// The release's identity is the one installed 3.x and 4.x clients hold: changing any of it stops them from upgrading in
// place.
const RELEASE: DesktopIdentity = {
	appId: "io.filen.desktop",
	productName: "Filen",
	packageName: "@filen/desktop",
	userData: "@filen/desktop",
	artifactPrefix: "Filen",
	linuxExecutable: "Filen",
	linuxPackage: "Filen",
	desktopName: "Filen.desktop",
	updates: true,
	fileProvider: true,
	legacyData: true
}

// Shares nothing with the release: neither its data, keychain entries, lock, packages nor install location.
const TEST: DesktopIdentity = {
	appId: "io.filen.desktop.test",
	productName: "Filen Test",
	packageName: "@filen/desktop-test",
	userData: "@filen/desktop-test",
	artifactPrefix: "FilenTest",
	linuxExecutable: "filen-test",
	linuxPackage: "filen-test",
	desktopName: "filen-test.desktop",
	updates: false,
	fileProvider: false,
	legacyData: false
}

export function desktopIdentity(variant: DesktopVariant): DesktopIdentity {
	return variant === "test" ? TEST : RELEASE
}

// The test build's version: the package's with a prerelease suffix, numbered when the build is.
export function testVersion(version: string, build: string | undefined): string {
	if (build === undefined || build === "") {
		return `${version}-test`
	}

	if (!/^[1-9]\d{0,9}$/.test(build)) {
		throw new Error(`${DESKTOP_TEST_BUILD_ENV}: "${build}" is not a build number`)
	}

	return `${version}-test.${build}`
}
