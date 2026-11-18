import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
	bundledAppexPath,
	cloudFilesHelperMissing,
	createFileProviderAddon,
	type FileProviderAddon,
	fileProviderAddonPath,
	type FileProviderAddonContext,
	fileProviderSupported
} from "../main/fileProvider/addon.ts"
import {
	cloudFilesCommands,
	cloudFilesDirs,
	cloudFilesHelperPath,
	cloudFilesIcon,
	windowsBuild
} from "../main/fileProvider/cloudFiles/paths.ts"

function context(overrides: Partial<FileProviderAddonContext> = {}): FileProviderAddonContext {
	return {
		packaged: false,
		resourcesPath: "/App/Contents/Resources",
		appPath: "/repo/packages/filen-desktop",
		platform: "darwin",
		arch: "arm64",
		release: "23.0.0",
		execPath: "/Applications/Filen.app/Contents/MacOS/Filen",
		env: {},
		exists: () => true,
		load: () => ({}),
		...overrides
	}
}

describe("fileProviderAddonPath", () => {
	it("uses the shipped addon when packaged, else the staged copy", () => {
		expect(fileProviderAddonPath(context({ packaged: true }))).toBe(path.join("/App/Contents/Resources", "native", "filen-fp.node"))
		expect(fileProviderAddonPath(context({ arch: "x64", release: "25.1.0" }))).toBe(
			path.join("/repo/packages/filen-desktop", "build", "native", "mac-x64", "filen-fp.node")
		)
		expect(fileProviderAddonPath(context({ exists: () => false }))).toBeNull()
		expect(fileProviderAddonPath(context({ packaged: true, exists: () => false }))).toBeNull()
	})

	it("is null when the running bundle has no extension, as in an unpackaged run", () => {
		const appex = "/Applications/Filen.app/Contents/PlugIns/FilenFileProvider.appex"
		const dev = "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"

		expect(bundledAppexPath("/Applications/Filen.app/Contents/MacOS/Filen")).toBe(appex)
		expect(fileProviderAddonPath(context({ exists: file => file !== appex, packaged: true }))).toBeNull()
		expect(fileProviderAddonPath(context({ execPath: dev, exists: file => !file.endsWith(".appex") }))).toBeNull()
		expect(fileProviderAddonPath(context({ execPath: dev, exists: file => file !== bundledAppexPath(dev) }))).toBeNull()
	})

	it("is null below macOS 14 and off macOS", () => {
		expect(fileProviderAddonPath(context({ release: "22.6.0" }))).toBeNull()
		expect(fileProviderAddonPath(context({ release: "" }))).toBeNull()
		expect(fileProviderAddonPath(context({ platform: "linux", release: "6.8.0" }))).toBeNull()
		expect(fileProviderAddonPath(context({ platform: "win32", release: "10.0.26100" }))).toBeNull()
	})
})

describe("createFileProviderAddon", () => {
	it("loads the addon once, on first use", () => {
		const addon = {}
		const load = vi.fn(() => addon)
		const get = createFileProviderAddon(context({ load }))

		expect(load).not.toHaveBeenCalled()
		expect(get()).toBe(addon)
		expect(get()).toBe(addon)
		expect(load).toHaveBeenCalledTimes(1)
		expect(load).toHaveBeenCalledWith(path.join("/repo/packages/filen-desktop", "build", "native", "mac-arm64", "filen-fp.node"))
	})

	it("never loads where File Provider is unsupported or the extension is missing", () => {
		const load = vi.fn()
		const get = createFileProviderAddon(context({ release: "22.6.0", load }))

		expect(createFileProviderAddon(context({ load, exists: file => !file.endsWith(".appex") }))()).toBeNull()
		expect(get()).toBeNull()
		expect(get()).toBeNull()
		expect(load).not.toHaveBeenCalled()
	})

	it("never builds the Cloud Files addon on macOS", () => {
		const addon = {}
		const windows = vi.fn(() => ({}) as FileProviderAddon)
		const get = createFileProviderAddon(context({ load: () => addon }), windows)

		expect(get()).toBe(addon)
		expect(windows).not.toHaveBeenCalled()
	})

	it("retries after a failed load", () => {
		const addon = {}
		const load = vi
			.fn<(file: string) => unknown>()
			.mockImplementationOnce(() => {
				throw new Error("dlopen failed")
			})
			.mockReturnValue(addon)
		const get = createFileProviderAddon(context({ load }))

		expect(() => get()).toThrow("dlopen failed")
		expect(get()).toBe(addon)
	})
})

function windowsContext(overrides: Partial<FileProviderAddonContext> = {}): FileProviderAddonContext {
	return context({
		platform: "win32",
		arch: "x64",
		release: "10.0.19041",
		resourcesPath: "C:\\Program Files\\Filen\\resources",
		appPath: "C:\\repo\\packages\\filen-desktop",
		execPath: "C:\\Program Files\\Filen\\Filen.exe",
		...overrides
	})
}

describe("fileProviderSupported", () => {
	it("is the addon's presence on macOS", () => {
		expect(fileProviderSupported(context())).toBe(true)
		expect(fileProviderSupported(context({ release: "22.6.0" }))).toBe(false)
		expect(fileProviderSupported(context({ platform: "linux", release: "6.8.0" }))).toBe(false)
	})

	it("needs Windows 10 version 2004 on Windows, with the helper there or not, which the page tells", () => {
		expect(fileProviderSupported(windowsContext())).toBe(true)
		expect(fileProviderSupported(windowsContext({ release: "10.0.26100" }))).toBe(true)
		expect(fileProviderSupported(windowsContext({ release: "10.0.19040" }))).toBe(false)
		expect(fileProviderSupported(windowsContext({ release: "10.0" }))).toBe(false)
		expect(fileProviderSupported(windowsContext({ exists: () => false }))).toBe(true)
		expect(cloudFilesHelperMissing(windowsContext({ exists: () => false }))).toBe(true)
		expect(cloudFilesHelperMissing(windowsContext())).toBe(false)
		expect(cloudFilesHelperMissing(context())).toBe(false)
	})
})

describe("cloudFilesHelperPath", () => {
	// Windows paths whatever the host: the helper runs only there.
	it("uses the shipped helper when packaged, else the staged copy", () => {
		expect(cloudFilesHelperPath(windowsContext({ packaged: true }))).toBe(
			"C:\\Program Files\\Filen\\resources\\native\\filen-cloud-files.exe"
		)
		expect(cloudFilesHelperPath(windowsContext({ arch: "arm64" }))).toBe(
			"C:\\repo\\packages\\filen-desktop\\build\\native\\win-arm64\\filen-cloud-files.exe"
		)
		expect(cloudFilesHelperPath(windowsContext({ exists: () => false }))).toBeNull()
	})

	it("takes FILEN_DESKTOP_CLOUD_FILES only when unpackaged", () => {
		const env = { FILEN_DESKTOP_CLOUD_FILES: "D:/dev/./helper.exe" }

		expect(cloudFilesHelperPath(windowsContext({ env }))).toBe("D:\\dev\\helper.exe")
		expect(cloudFilesHelperPath(windowsContext({ env, exists: file => file !== "D:/dev/./helper.exe" }))).toBeNull()
		expect(cloudFilesHelperPath(windowsContext({ env, packaged: true }))).toBe(
			"C:\\Program Files\\Filen\\resources\\native\\filen-cloud-files.exe"
		)
	})

	it("reads the build of os.release()", () => {
		expect(windowsBuild("10.0.22631")).toBe(22631)
		expect(windowsBuild("6.8.0-45-generic")).toBe(0)
		expect(windowsBuild("")).toBe(0)
	})
})

describe("cloudFilesDirs", () => {
	it("puts the root in the home directory and the data in the non-roaming app data", () => {
		const dirs = cloudFilesDirs({
			home: "C:\\Users\\u",
			localAppData: "C:\\Users\\u\\AppData\\Local",
			name: "Filen",
			userData: "@filen/desktop"
		})

		expect(dirs.root).toBe("C:\\Users\\u\\Filen")
		expect(dirs.localBase).toBe("C:\\Users\\u\\AppData\\Local\\@filen\\desktop")
		expect(dirs.state).toBe("C:\\Users\\u\\AppData\\Local\\@filen\\desktop\\cloud-files\\state")
		expect(dirs.data("42")).toBe("C:\\Users\\u\\AppData\\Local\\@filen\\desktop\\cloud-files\\42")
	})

	it("keeps a development run apart and falls back without LOCALAPPDATA", () => {
		const dirs = cloudFilesDirs({ home: "C:\\Users\\u", localAppData: undefined, name: "Filen Dev", userData: "@filen/desktop-dev" })

		expect(dirs.root).toBe("C:\\Users\\u\\Filen Dev")
		expect(dirs.state).toBe("C:\\Users\\u\\AppData\\Local\\@filen\\desktop-dev\\cloud-files\\state")
	})
})

describe("createFileProviderAddon on Windows", () => {
	it("builds the Cloud Files addon once, on first use, and never loads a module", () => {
		const addon = {} as FileProviderAddon
		const windows = vi.fn(() => addon)
		const load = vi.fn()
		const get = createFileProviderAddon(windowsContext({ load }), windows)

		expect(windows).not.toHaveBeenCalled()
		expect(get()).toBe(addon)
		expect(get()).toBe(addon)
		expect(windows).toHaveBeenCalledTimes(1)
		expect(load).not.toHaveBeenCalled()
	})

	it("is null below build 19041, and built without the helper, whose start then fails as missing", () => {
		const windows = vi.fn(() => ({}) as FileProviderAddon)

		expect(createFileProviderAddon(windowsContext({ release: "10.0.18363" }), windows)()).toBeNull()
		expect(windows).not.toHaveBeenCalled()
		expect(createFileProviderAddon(windowsContext({ exists: () => false }), windows)()).not.toBeNull()
		expect(windows).toHaveBeenCalledTimes(1)
	})
})

describe("cloudFilesIcon", () => {
	function icon(overrides: { packaged?: boolean; execPath?: string; appPath?: string; exists?: (file: string) => boolean }) {
		const logged: string[] = []
		const chosen = cloudFilesIcon(
			{
				packaged: true,
				execPath: "C:\\Program Files\\Filen\\Filen.exe",
				appPath: "C:\\repo\\packages\\filen-desktop",
				exists: () => true,
				...overrides
			},
			message => logged.push(message)
		)

		return { chosen, logged }
	}

	it("takes the packaged app's executable, and the source tree's .ico in development", () => {
		expect(icon({})).toEqual({ chosen: { path: "C:\\Program Files\\Filen\\Filen.exe", index: 0 }, logged: [] })
		expect(icon({ packaged: false, execPath: "C:\\repo\\node_modules\\electron\\dist\\electron.exe" })).toEqual({
			chosen: { path: "C:\\repo\\packages\\filen-desktop\\build\\icons\\win\\icon.ico", index: 0 },
			logged: []
		})
	})

	it("names none, with one line saying why, for a file the helper would refuse or that is not there", () => {
		for (const execPath of [
			"\\\\server\\share\\Filen.exe",
			"C:\\Program Files\\100%\\Filen.exe",
			"C:\\Program Files\\Filen, Inc\\Filen.exe",
			"Filen.exe",
			"C:\\Program Files\\Filen\\Filen",
			`C:\\${"a".repeat(1100)}\\Filen.exe`
		]) {
			const { chosen, logged } = icon({ execPath })

			expect(chosen, execPath).toBeNull()
			expect(logged, execPath).toHaveLength(1)
			expect(logged[0], execPath).toMatch(/^cloud-files: no icon for the root \(.+\): /)
		}

		const missing = icon({ packaged: false, exists: () => false })

		expect(missing.chosen).toBeNull()
		expect(missing.logged).toEqual([
			"cloud-files: no icon for the root (not there): C:\\repo\\packages\\filen-desktop\\build\\icons\\win\\icon.ico"
		])

		const throwing = icon({
			exists: () => {
				throw new Error("EACCES")
			}
		})

		expect(throwing.chosen).toBeNull()
		expect(throwing.logged).toHaveLength(1)
	})
})

describe("cloudFilesCommands", () => {
	const LABELS = { menu: "Filen", share: "Share / create public link", web: "View on filen.io", versions: "Version history" }
	const EXE = "C:\\Program Files\\Filen\\Filen.exe"

	function commands(packaged: boolean, execPath: string, labels: Partial<typeof LABELS> = {}) {
		const logged: string[] = []
		const chosen = cloudFilesCommands({ packaged, execPath }, { ...LABELS, ...labels }, message => logged.push(message))

		return { chosen, logged }
	}

	it("starts a packaged app's executable with every label", () => {
		expect(commands(true, EXE)).toEqual({ chosen: { appPath: EXE, ...LABELS }, logged: [] })
	})

	it("names none in development, where the executable is Electron's", () => {
		expect(commands(false, "C:\\repo\\node_modules\\electron\\dist\\electron.exe")).toEqual({ chosen: null, logged: [] })
	})

	it("names none, with one line saying why, for an executable the helper would refuse", () => {
		for (const execPath of [
			"\\\\server\\share\\Filen.exe",
			"C:\\100%\\Filen.exe",
			'C:\\Fi"len\\Filen.exe',
			"C:\\Filen\\..\\Filen.exe"
		]) {
			const { chosen, logged } = commands(true, execPath)

			expect(chosen, execPath).toBeNull()
			expect(logged, execPath).toHaveLength(1)
			expect(logged[0], execPath).toMatch(/^cloud-files: no File Explorer commands \(.+\): /)
		}
	})

	it("leaves out a label the helper would refuse, so it shows its own, and says which without the text", () => {
		const { chosen, logged } = commands(true, EXE, { share: "100% teilen", versions: "" })

		expect(chosen).toEqual({ appPath: EXE, menu: "Filen", web: "View on filen.io" })
		expect(logged).toEqual([
			"cloud-files: the share command's label left out (a %)",
			"cloud-files: the versions command's label left out (not 1 to 255 UTF-16 units)"
		])
	})
})
