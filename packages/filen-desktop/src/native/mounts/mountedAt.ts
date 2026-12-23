import { opendir, stat } from "node:fs/promises"
import path from "node:path"

// `stat` on a mount whose server is gone may never answer. The SDK takes one that takes 3 s as stale.
const ANSWER_TIMEOUT_MS = 4000
// What a mount whose server is gone fails with.
const STALE: ReadonlySet<string | undefined> = new Set(["ENOTCONN", "EIO", "ENXIO"])

async function answersAsMount(dir: string): Promise<boolean> {
	const [own, parent] = await Promise.all([stat(dir), stat(path.dirname(dir))])

	if (own.dev === parent.dev) {
		return false
	}

	// FUSE on Linux may still answer `stat` from its cache once its server is gone.
	try {
		await (await opendir(dir)).close()

		return true
	} catch (error) {
		return !STALE.has((error as NodeJS.ErrnoException).code)
	}
}

// Whether a working mount is at `dir` (macOS and Linux): a directory on a device of its own. Not a stale one.
export async function mountedAt(dir: string): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined

	try {
		return await Promise.race([
			answersAsMount(dir).catch(() => false),
			new Promise<boolean>(resolve => {
				timer = setTimeout(() => {
					resolve(false)
				}, ANSWER_TIMEOUT_MS)
			})
		])
	} finally {
		clearTimeout(timer)
	}
}
