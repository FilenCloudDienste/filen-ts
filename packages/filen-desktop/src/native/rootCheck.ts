import type { Dir, JsClient } from "@filen/sdk-rs"

export type RootClient = Pick<JsClient, "getDirOptional" | "root">

// Whether a pair's cloud directory is gone: deleted, or in the trash (getDirOptional still resolves a trashed
// directory). null when the check itself failed (offline, aborted), which says nothing about the directory. The
// account root always exists and is never asked for, as the SDK never reads it as a directory either.
export async function remoteRootGone(client: RootClient, remoteRoot: string): Promise<boolean | null> {
	try {
		if (remoteRoot.toLowerCase() === client.root().uuid.toLowerCase()) {
			return false
		}

		const dir = await client.getDirOptional(remoteRoot)

		return dir === undefined || dir.parent.tag === "Trash"
	} catch {
		return null
	}
}

// The engine's bound on a remote root's ancestry (MAX_REMOTE_ANCESTRY_DEPTH).
export const REMOTE_ANCESTRY_MAX = 64

export type RemoteRootRefusal = "remoteRootMissing" | "remoteRootInUse" | "remoteRootNested" | "remoteRootContains"

// `uuid` and its ancestors up to the account root, read from the server as the engine's add does: ends at the account
// root, at a parent that is no directory, at a loop or at the engine's depth. null when `uuid` is gone.
async function ancestry(client: RootClient, uuid: string, accountRoot: string, first?: Dir): Promise<string[] | null> {
	const chain = [uuid]
	let current = uuid
	let dir = first

	while (current !== accountRoot && chain.length < REMOTE_ANCESTRY_MAX) {
		dir ??= await client.getDirOptional(current)

		if (dir === undefined) {
			return current === uuid ? null : chain
		}

		if (dir.parent.tag !== "Uuid") {
			break
		}

		const parent = dir.parent.inner[0].toLowerCase()

		if (chain.includes(parent)) {
			break
		}

		chain.push(parent)
		current = parent
		dir = undefined
	}

	return chain
}

// What the engine's add would refuse a pair on `candidate` for, with `others` the remote roots of the pairs it would
// keep: a directory that is gone or in the trash, or one another pair's directory is, holds or sits in. Asked before
// anything is removed, as the engine cannot check a new root without adding it. Throws when the server cannot say.
export async function remoteRootRefusal(
	client: RootClient,
	candidate: string,
	others: readonly string[]
): Promise<RemoteRootRefusal | null> {
	const accountRoot = client.root().uuid.toLowerCase()
	const root = candidate.toLowerCase()
	const roots = others.map(other => other.toLowerCase())
	let dir: Dir | undefined

	if (root !== accountRoot) {
		dir = await client.getDirOptional(root)

		if (dir === undefined || dir.parent.tag === "Trash") {
			return "remoteRootMissing"
		}
	}

	if (roots.includes(root)) {
		return "remoteRootInUse"
	}

	if (roots.length === 0) {
		return null
	}

	const chain = (await ancestry(client, root, accountRoot, dir)) ?? [root]

	for (const other of roots) {
		if (chain.includes(other)) {
			return "remoteRootNested"
		}

		// A root gone from the server relates to nothing, as the engine reads it.
		if ((await ancestry(client, other, accountRoot))?.includes(root) === true) {
			return "remoteRootContains"
		}
	}

	return null
}
