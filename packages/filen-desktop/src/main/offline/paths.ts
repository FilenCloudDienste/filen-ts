import path from "node:path"

// Every user's offline store sits below this root: the roaming userData off Windows, the non-roaming local app data on
// Windows (stored copies never roam with the profile).
export function offlineRoot(options: { platform: NodeJS.Platform; userData: string; localBase: string }): string {
	return options.platform === "win32" ? path.win32.join(options.localBase, "offline") : path.posix.join(options.userData, "offline")
}
