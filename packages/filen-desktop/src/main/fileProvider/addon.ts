import path from "node:path"
import { nativeFilePath, type AddonPathContext } from "../native/addonPath.ts"
import { cloudFilesHelperPath, MIN_WINDOWS_BUILD, windowsBuild } from "./cloudFiles/paths.ts"

// The File Provider addon (native/fileProvider, built by scripts/buildFpAddon.ts). Every call settles off the JS thread.
export interface FileProviderDomain {
	identifier: string
	displayName: string
	// false while the user has the domain switched off in System Settings.
	userEnabled: boolean
	// Windows: the helper serves the root, which a register in this run succeeded for, and does not hold it (removeDomain's
	// `hold`). Present (true) only then.
	serving?: true
}

export interface FileProviderAddon {
	// Adds the domain, or updates an existing one's display name.
	addDomain(options: { identifier: string; displayName: string }): Promise<void>
	// Removes the domain and every replicated file of it but those not uploaded yet. macOS answers the path it names for
	// those, which may not exist when nothing was kept, or null; Windows tells what it kept by itself and answers nothing.
	// `hold` (Windows only, never passed on macOS): a removal the user did not ask for (a sign-out, an app lock, another
	// account's session), which leaves the root held when it fails: listed in File Explorer, its files not on disk refused
	// to every other program, its changes still uploaded.
	removeDomain(options: { identifier: string; hold?: true }): Promise<string | null | void>
	// macOS: how many items have not finished syncing, null when that is not known in time. It leaves out what macOS does
	// not list, such as a new file before its first upload.
	pendingItems?(options: { identifier: string }): Promise<number | null>
	listDomains(): Promise<FileProviderDomain[]>
	// One-shot XPC calls to the extension's auth service.
	pushAuth(options: { identifier: string; json: string }): Promise<void>
	clearAuth(options: { identifier: string }): Promise<void>
	// Present where the domain must go while the session still serves it (Windows: unregistering a root fetches what a
	// changed file still lacks), so a teardown removes it before clearing the session. Absent, it clears first.
	readonly teardownOrder?: "removeDomainFirst"
}

// What every call rejects with: the NSError's domain and code (NSFileProviderErrorDomain among them), or the addon's own
// ADDON_ERROR_DOMAIN for invalid arguments (1), no manager for the domain (2), no auth service (3), an XPC call
// unanswered within 30 s (4) or an internal failure (5).
export interface FileProviderError extends Error {
	domain: string
	code: number
}

export const ADDON_ERROR_DOMAIN = "FilenFileProvider"

export interface FileProviderAddonContext extends AddonPathContext {
	// os.release(): the Darwin version, or Windows's "10.0.<build>".
	release: string
	// The running executable, <bundle>.app/Contents/MacOS/<name>.
	execPath: string
	// Throws when the file is not a loadable addon for this process.
	load(file: string): unknown
}

// macOS 14 is Darwin 23; File Provider is not used below it.
const MIN_DARWIN_MAJOR = 23

// The extension in the app bundle's Contents/PlugIns, put there when packaging.
export const APPEX_NAME = "FilenFileProvider.appex"

// The extension inside the running bundle. An unpackaged run (Electron's own bundle) or a build without it has none.
// A macOS path, so posix on whichever host runs it.
export function bundledAppexPath(execPath: string): string {
	return path.posix.join(path.posix.dirname(path.posix.dirname(execPath)), "PlugIns", APPEX_NAME)
}

// Null unless this Mac runs File Provider, the running bundle carries the extension and the addon is there.
export function fileProviderAddonPath(ctx: FileProviderAddonContext): string | null {
	const darwinMajor = Number.parseInt(ctx.release, 10)

	if (ctx.platform !== "darwin" || !(darwinMajor >= MIN_DARWIN_MAJOR) || !ctx.exists(bundledAppexPath(ctx.execPath))) {
		return null
	}

	return nativeFilePath(ctx, "filen-fp.node")
}

// Whether this system runs Filen in Finder (macOS 14 and later, with the extension and the addon) or Filen in File
// Explorer (Windows 10 version 2004 and later); decided without loading or starting anything. A Windows install
// without the helper is supported all the same, so the page tells it is missing (cloudFilesHelperMissing) rather than
// hiding Filen in File Explorer as on an older Windows.
export function fileProviderSupported(ctx: FileProviderAddonContext): boolean {
	switch (ctx.platform) {
		case "darwin":
			return fileProviderAddonPath(ctx) !== null
		case "win32":
			return windowsBuild(ctx.release) >= MIN_WINDOWS_BUILD
		default:
			return false
	}
}

// Windows: the helper's executable is not where it ships (a damaged install, or one an antivirus took).
export function cloudFilesHelperMissing(ctx: FileProviderAddonContext): boolean {
	return ctx.platform === "win32" && cloudFilesHelperPath(ctx) === null
}

// Loads the addon on first use only; null where it is unsupported or missing. On Windows `windows` builds the Cloud
// Files addon, which starts no helper until its first call.
export function createFileProviderAddon(
	ctx: FileProviderAddonContext,
	windows: () => FileProviderAddon = () => {
		throw new Error("no Windows addon")
	}
): () => FileProviderAddon | null {
	let addon: FileProviderAddon | null | undefined

	return () => {
		if (addon === undefined) {
			if (ctx.platform === "win32") {
				addon = fileProviderSupported(ctx) ? windows() : null
			} else {
				const file = fileProviderAddonPath(ctx)

				addon = file === null ? null : (ctx.load(file) as FileProviderAddon)
			}
		}

		return addon
	}
}
