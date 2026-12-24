import { isNotFoundError } from "@/lib/storage/opfs"
import { isOpfsApiAvailable } from "@/lib/storage/capability"
import { asErrorDTO } from "@/lib/sdk/errors"
import { log } from "@/lib/log"

// The SDK's own names in the OPFS root (filen-sdk-rs, cache/tabs/storage.rs), in the exact spelling it writes: an
// account's search cache, a database of every name in its drive, and the marks of purges still to be carried out.
const CACHE_ENTRY = /^\.filen-sdk-cache-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\.purge-[0-9a-f]{32})?$/

// The lock a tab owns an account's cache under; every other lock of that cache starts with it and a colon.
function ownerLock(account: string): string {
	return `filen-sdk-cache:${account}`
}

// Removes the search caches a sign-out left in OPFS. Its purge is bounded in time and needs a live client, and the SDK
// carries out what it left only when a tab opens a cache again, which a browser left signed out never does. For a page
// without a session, or before another account's is saved. An account whose cache a tab still uses is skipped, as in the
// SDK's own sweep of other accounts: a tab that shares it keeps files the owner lock alone doesn't guard. Best effort:
// what stays is met by the next boot after a sign-out. Never rejects.
export async function sweepSearchCaches(): Promise<void> {
	try {
		if (!isOpfsApiAvailable() || !("locks" in navigator)) {
			return
		}

		const root = await navigator.storage.getDirectory()
		const pools = new Map<string, string[]>()

		for await (const name of root.keys()) {
			const entry = CACHE_ENTRY.exec(name)

			if (entry !== null) {
				const [, account = ""] = entry

				pools.set(account, [...(pools.get(account) ?? []), name])
			}
		}

		for (const [account, names] of pools) {
			await navigator.locks.request(ownerLock(account), { ifAvailable: true }, async lock => {
				if (lock !== null && !(await isShared(account))) {
					await removeEntries(root, names)
				}
			})
		}
	} catch (e) {
		log.warn("search-cache", "sweep failed", asErrorDTO(e))
	}
}

async function isShared(account: string): Promise<boolean> {
	const { held = [] } = await navigator.locks.query()

	return held.some(lock => lock.name?.startsWith(`${ownerLock(account)}:`) === true)
}

// The pool before its marks (its name is the shorter prefix of theirs), so one that can't be removed keeps them.
async function removeEntries(root: FileSystemDirectoryHandle, names: readonly string[]): Promise<void> {
	for (const name of names.toSorted()) {
		try {
			await root.removeEntry(name, { recursive: true })
		} catch (e) {
			if (!isNotFoundError(e)) {
				log.warn("search-cache", "sweep: remove failed", asErrorDTO(e))

				return
			}
		}
	}
}
