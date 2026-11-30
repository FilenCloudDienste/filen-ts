import path from "node:path"

// A temp root's session directories (drag-out, open-in-app): mkdtemp of "s-" appends six characters.
export const TEMP_SESSION_PREFIX = "s-"
export const TEMP_SESSION_NAME = /^s-[A-Za-z0-9]{6}$/

// `target` is exactly root/s-XXXXXX/name: what main and the host accept as an open copy's path.
export function isTempSessionFile(root: string, target: string): boolean {
	const resolved = path.resolve(target)
	const dir = path.dirname(resolved)

	return path.dirname(dir) === path.resolve(root) && TEMP_SESSION_NAME.test(path.basename(dir)) && path.basename(resolved) !== ""
}
