import path from "node:path"
import { type AddonPathContext, nativeFilePath } from "../../native/addonPath.ts"
import { appPathProblem, type CloudFilesExplorerCommands, commandLabelProblem, iconPathProblem } from "./protocol.ts"

// The helper's floor (filen-cloud-files' MIN_BUILD): Windows 10 version 2004.
export const MIN_WINDOWS_BUILD = 19041

export const CLOUD_FILES_EXE = "filen-cloud-files.exe"

// The build number of os.release() on Windows ("10.0.22631"); 0 when it has none.
export function windowsBuild(release: string): number {
	const build = Number.parseInt(release.split(".")[2] ?? "", 10)

	return Number.isFinite(build) ? build : 0
}

// The helper: shipped beside the asar when packaged, else the staged copy; in development FILEN_DESKTOP_CLOUD_FILES
// (a path to an exe) takes precedence. A Windows path, as only Windows runs it; null when there is none.
export function cloudFilesHelperPath(ctx: AddonPathContext): string | null {
	const override = ctx.env["FILEN_DESKTOP_CLOUD_FILES"]

	if (!ctx.packaged && override !== undefined && override.length > 0) {
		return ctx.exists(override) ? path.win32.resolve(override) : null
	}

	return nativeFilePath(ctx, CLOUD_FILES_EXE, path.win32)
}

// The name File Explorer shows for the root.
export const CLOUD_FILES_DISPLAY_NAME = "Filen"

// The file and the index of the icon File Explorer shows for the root.
export interface CloudFilesIcon {
	path: string
	index: number
}

// The root's icon: a packaged app's executable, whose first icon is the app's (electron-builder embeds
// build/icons/win/icon.ico in it, 16 to 256 pixels; the only .ico the resources hold is the tray's, 32 pixels at most),
// and in development that .ico in the source tree, as the executable is Electron's. null, so the helper shows its
// default, when the file is not there or is not a path the helper takes; `log` is told why. Never throws.
export function cloudFilesIcon(
	ctx: { packaged: boolean; execPath: string; appPath: string; exists(file: string): boolean },
	log: (message: string) => void
): CloudFilesIcon | null {
	const file = ctx.packaged ? ctx.execPath : path.win32.join(ctx.appPath, "build", "icons", "win", "icon.ico")
	const problem = iconPathProblem(file)

	if (problem !== null) {
		log(`cloud-files: no icon for the root (${problem}): ${file}`)

		return null
	}

	let exists: boolean

	try {
		exists = ctx.exists(file)
	} catch {
		exists = false
	}

	if (!exists) {
		log(`cloud-files: no icon for the root (not there): ${file}`)

		return null
	}

	return { path: file, index: 0 }
}

// The labels of File Explorer's context menu commands, in the UI's language.
export interface CloudFilesCommandLabels {
	menu: string
	share: string
	web: string
	versions: string
}

// The context menu commands a register names: a packaged app's own executable, which File Explorer starts with the
// action and the item's path (a GUI program, so no console shows). null in development, where the executable is
// Electron's and would need the app's path too, and when the executable is not a path the helper takes; `log` is told
// why. A label the helper would refuse is left out, so it shows its English one, and logged: a translation never fails
// the register.
export function cloudFilesCommands(
	ctx: { packaged: boolean; execPath: string },
	labels: CloudFilesCommandLabels,
	log: (message: string) => void
): CloudFilesExplorerCommands | null {
	if (!ctx.packaged) {
		return null
	}

	const problem = appPathProblem(ctx.execPath)

	if (problem !== null) {
		log(`cloud-files: no File Explorer commands (${problem}): ${ctx.execPath}`)

		return null
	}

	const commands: CloudFilesExplorerCommands = { appPath: ctx.execPath }

	for (const key of ["menu", "share", "web", "versions"] as const) {
		const labelProblem = commandLabelProblem(labels[key])

		if (labelProblem === null) {
			commands[key] = labels[key]
		} else {
			log(`cloud-files: the ${key} command's label left out (${labelProblem})`)
		}
	}

	return commands
}

export interface CloudFilesDirs {
	// The sync root: `%USERPROFILE%\Filen` (`Filen Dev` for a development run).
	root: string
	// Non-roaming app data, `%LOCALAPPDATA%\@filen\desktop`: what neither a sync pair nor the network drive may be in.
	localBase: string
	// `<localBase>\cloud-files`, holding the state directory and every user's data directory.
	base: string
	// The helper's state directory (its lock and its index of roots, roots.json); the helper creates it.
	state: string
	// A user's data directory (sealed session, cache); only the helper creates it.
	data(userId: string): string
}

// Every directory Filen in File Explorer uses. Never under the roaming userData: the cache and session stay on this
// machine.
export function cloudFilesDirs(options: {
	home: string
	localAppData: string | undefined
	// appIdentity's: the root's name and the userData name (`@filen/desktop`).
	name: string
	userData: string
}): CloudFilesDirs {
	const win = path.win32
	const local =
		options.localAppData !== undefined && options.localAppData.length > 0
			? options.localAppData
			: win.join(options.home, "AppData", "Local")
	const localBase = win.join(local, ...options.userData.split("/"))
	const base = win.join(localBase, "cloud-files")

	return {
		root: win.join(options.home, options.name),
		localBase,
		base,
		state: win.join(base, "state"),
		data: userId => win.join(base, userId)
	}
}
