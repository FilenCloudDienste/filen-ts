import type { JsClient } from "@filen/sdk-rs"

// Whether a pair's cloud directory is gone: deleted, or in the trash (getDirOptional still resolves a trashed
// directory). null when the check itself failed (offline, aborted), which says nothing about the directory.
export async function remoteRootGone(client: Pick<JsClient, "getDirOptional">, remoteRoot: string): Promise<boolean | null> {
	try {
		const dir = await client.getDirOptional(remoteRoot)

		return dir === undefined || dir.parent.tag === "Trash"
	} catch {
		return null
	}
}
