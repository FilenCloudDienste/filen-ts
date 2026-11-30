import type { JsClient } from "@filen/sdk-rs"

// Whether a pair's cloud directory is gone: deleted, or in the trash (getDirOptional still resolves a trashed
// directory). null when the check itself failed (offline, aborted), which says nothing about the directory. The
// account root always exists and is never asked for, as the SDK never reads it as a directory either.
export async function remoteRootGone(client: Pick<JsClient, "getDirOptional" | "root">, remoteRoot: string): Promise<boolean | null> {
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
