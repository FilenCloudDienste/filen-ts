import { type } from "arktype"
import { kvGetJson, kvSetJson } from "@/lib/storage/adapter"
import { asErrorDTO } from "@/lib/sdk/errors"
import { log } from "@/lib/log"
import { signOutWritesHeld } from "@/lib/signOutPending"

// Whose data this device holds: the user id of the last session saved or resumed here, as decimal digits. It outlives
// a session that ended without a sign-out (an unreadable desktop vault, a session the SDK rejects), which leaves the
// account's rows behind; a sign-out's kv wipe takes it along. Absent, the owner is unknown.
const OWNER_KV_KEY = "sdk.sessionOwner.v1"
const ownerSchema = type("string")

// boot.ts has the wipes and imports session.ts, so they cannot be imported there.
let wipeAccountData: (() => Promise<void>) | null = null

export function setAccountDataWipe(wipe: () => Promise<void>): void {
	wipeAccountData = wipe
}

async function readOwner(): Promise<string | null> {
	try {
		return await kvGetJson(OWNER_KV_KEY, ownerSchema)
	} catch (e) {
		log.warn("session", "reading the data's owner failed", asErrorDTO(e))

		return null
	}
}

// False also when the row can't be read. Never rejects.
export async function hasSessionOwner(): Promise<boolean> {
	return (await readOwner()) !== null
}

// Before a session is saved: what another account left here goes. The same account, or an unknown owner, keeps
// everything (unsent edits and messages included). Never rejects: a wipe that fails must not block the sign-in.
export async function wipeOtherAccountData(userId: bigint): Promise<void> {
	const owner = await readOwner()

	if (wipeAccountData === null || owner === null || owner === String(userId)) {
		return
	}

	log.info("session", "signing in as another account; wiping the previous one's data")

	try {
		await wipeAccountData()
	} catch (e) {
		log.error("session", "wiping the previous account's data failed", asErrorDTO(e))
	}
}

// `resumed`: another tab's sign-out may have wiped the rows since the saved session was read, and the owner must not
// come back behind it. Asked after the read, right before the write. A sign-in always records. Never rejects.
export async function recordSessionOwner(userId: bigint, { resumed = false }: { resumed?: boolean } = {}): Promise<void> {
	const owner = String(userId)

	if ((await readOwner()) === owner || (resumed && signOutWritesHeld())) {
		return
	}

	try {
		await kvSetJson(OWNER_KV_KEY, owner)
	} catch (e) {
		log.warn("session", "recording the data's owner failed", asErrorDTO(e))
	}
}
