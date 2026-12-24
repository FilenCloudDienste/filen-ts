// Notes whose remote-edit dialog is open in some tab, or whose shown editor may have missed a version saved
// elsewhere (dropHolds.ts): the push loop must not send the local edits over a version the user is still
// deciding about, or was not asked about yet. The dialog or the editor can be in a follower tab while the
// leader pushes, so the hold is a shared Web Lock per note: every tab sees it (LockManager.query), and it is
// released with the tab that took it, so a tab closed mid-dialog never stalls the note's sync.
const LOCK_PREFIX = "filen-web-notes-remote-edit:"

// Why this tab holds a note: a question about it is open, or a socket drop is. Held until neither is left.
export type NoteHoldReason = "question" | "drop"

const holds = new Map<string, { reasons: Set<NoteHoldReason>; release: () => void }>()

export function holdNoteForRemoteEdit(uuid: string, reason: NoteHoldReason = "question"): void {
	const hold = holds.get(uuid)

	if (hold !== undefined) {
		hold.reasons.add(reason)

		return
	}

	const { promise: held, resolve: release } = Promise.withResolvers<undefined>()

	holds.set(uuid, {
		reasons: new Set([reason]),
		release: () => {
			release(undefined)
		}
	})

	// Shared: several tabs may show the same note's dialog.
	void navigator.locks.request(`${LOCK_PREFIX}${uuid}`, { mode: "shared" }, () => held)
}

export function releaseNoteHold(uuid: string, reason: NoteHoldReason = "question"): void {
	const hold = holds.get(uuid)

	if (hold?.reasons.delete(reason) !== true || hold.reasons.size > 0) {
		return
	}

	hold.release()
	holds.delete(uuid)
}

export function releaseNoteHoldsFor(reason: NoteHoldReason): void {
	for (const uuid of [...holds.keys()]) {
		releaseNoteHold(uuid, reason)
	}
}

export function releaseAllNoteHolds(): void {
	for (const { release } of holds.values()) {
		release()
	}

	holds.clear()
}

// This tab's holds first: a lock just requested may not be listed by the query yet. Only the shared holds: an
// exclusive request is a wait for their release (whenNoteHoldReleased), never a hold.
export async function heldNotes(): Promise<Set<string>> {
	const held = new Set(holds.keys())
	const snapshot = await navigator.locks.query()

	for (const lock of [...(snapshot.held ?? []), ...(snapshot.pending ?? [])]) {
		if (lock.mode === "shared" && lock.name?.startsWith(LOCK_PREFIX) === true) {
			held.add(lock.name.slice(LOCK_PREFIX.length))
		}
	}

	return held
}

// Resolves true once no tab holds the note any more (an exclusive request is granted only after every shared
// hold is gone, a closed tab's included), false when `signal` withdraws the wait first.
export async function whenNoteHoldReleased(uuid: string, signal: AbortSignal): Promise<boolean> {
	try {
		await navigator.locks.request(`${LOCK_PREFIX}${uuid}`, { signal }, () => undefined)

		return true
	} catch {
		return false
	}
}
