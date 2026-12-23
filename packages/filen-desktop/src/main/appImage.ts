import { realpathSync } from "node:fs"
import path from "node:path"

function realDirectory(dir: string): string {
	try {
		return realpathSync(dir)
	} catch {
		// Another AppImage's mount, gone since.
		return dir
	}
}

// Linux: the AppImage this process runs from, or null. The runtime sets APPIMAGE (the image) and APPDIR (where it mounted
// or extracted it) together, and every program started from an AppImage inherits both, so they are this app's only when
// its executable is inside APPDIR.
export function runningAppImage(env: NodeJS.ProcessEnv, execPath: string): string | null {
	const image = env["APPIMAGE"] ?? ""
	const mount = env["APPDIR"] ?? ""

	if (image === "") {
		return null
	}

	return mount === "" || execPath.startsWith(path.join(realDirectory(mount), path.sep)) ? image : null
}
