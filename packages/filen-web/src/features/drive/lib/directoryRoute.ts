import type { Dir } from "@filen/sdk-rs"

// What a My Drive route's uuid chain names, read from the directories themselves (each one's parent): the chain as it
// is, a corrected one when a link of it no longer holds, the trashed directory on the way up (itself, or one holding
// it), or nothing when the directory is gone. A deep link, a bookmark or another tab can name a chain that stopped
// existing. A chain may start below the root: a directory opened from search, Favorites or Recents starts one at itself.
export type DirectoryRouteState = { kind: "ok" } | { kind: "moved"; path: string[] } | { kind: "trashed"; dir: Dir } | { kind: "missing" }

// Deeper than any real tree: a cycle in what the server answers ends the walk instead of hanging it.
const MAX_DEPTH = 1024

export interface DirectoryLookups {
	// A directory by uuid, undefined when it does not exist; may ask the server.
	lookup: (uuid: string) => Promise<Dir | undefined>
	// The same for the directories above the chain's first, from what is already known (no request): only to give a
	// corrected chain its whole path where that is free.
	above: (uuid: string) => Promise<Dir | undefined>
}

// The server answers a directory inside a trashed one as trashed itself, `trashedFrom` naming the directory it is in:
// the one to restore is the topmost of them, the first whose `trashedFrom` is not in the trash.
async function trashedTop(dir: Dir, lookup: DirectoryLookups["lookup"]): Promise<Dir> {
	let top = dir

	for (let depth = 0; depth < MAX_DEPTH && top.trashedFrom !== undefined; depth++) {
		const holder = await lookup(top.trashedFrom)

		if (holder?.parent !== "trash") {
			break
		}

		top = holder
	}

	return top
}

// `path` is the route's chain (root excluded, the directory itself last). Its directories are asked for at once: one
// round, the same lookups the breadcrumb's names make. Above it only `above` is asked, one parent at a time.
export async function resolveDirectoryRoute(
	path: readonly string[],
	rootUuid: string,
	{ lookup, above }: DirectoryLookups
): Promise<DirectoryRouteState> {
	const last = path.length - 1

	if (last < 0) {
		return { kind: "ok" }
	}

	const dirs = await Promise.all(path.map(uuid => lookup(uuid)))
	const leaf = dirs[last]

	if (leaf === undefined) {
		return { kind: "missing" }
	}

	// The tail of the chain whose links hold: each directory's parent is the one before it.
	let start = last

	while (start > 0 && dirs[start - 1] !== undefined && dirs[start]?.parent === path[start - 1]) {
		start--
	}

	const top = dirs[start] ?? leaf

	if (top.parent === "trash") {
		return { kind: "trashed", dir: await trashedTop(top, lookup) }
	}

	// Above the tail: a trashed directory there holds it too; reaching the root gives the whole chain.
	const ancestors: string[] = []
	let parent = top.parent

	for (let depth = 0; depth < MAX_DEPTH && parent !== rootUuid; depth++) {
		if (parent === "recents" || parent === "favorites" || parent === "links") {
			return { kind: "missing" }
		}

		const dir = await above(parent)

		if (dir === undefined) {
			break
		}

		if (dir.parent === "trash") {
			return { kind: "trashed", dir: await trashedTop(dir, lookup) }
		}

		ancestors.unshift(dir.uuid)
		parent = dir.parent
	}

	if (start === 0) {
		return { kind: "ok" }
	}

	// A link broke (a stale link, a move made elsewhere): the chain the directories make, as far as it is known.
	const tail = path.slice(start)

	return { kind: "moved", path: parent === rootUuid ? [...ancestors, ...tail] : tail }
}
