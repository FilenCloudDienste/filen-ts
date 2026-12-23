// Set when a sign-out starts its wipes and cleared only by the boot that has redone them, so a sign-out
// cut short (the tab closed during a long thumbnail wipe, a crash) still completes on the next start
// instead of leaving decrypted data, or a still-valid session, behind. localStorage, unlike the kv store,
// survives the wipe it guards and is readable before storage opens.
const SIGN_OUT_PENDING_KEY = "filen.signOutPending"

export function readSignOutPending(): boolean {
	try {
		return localStorage.getItem(SIGN_OUT_PENDING_KEY) === "1"
	} catch {
		return false
	}
}

export function writeSignOutPending(pending: boolean): void {
	try {
		if (pending) {
			localStorage.setItem(SIGN_OUT_PENDING_KEY, "1")
		} else {
			localStorage.removeItem(SIGN_OUT_PENDING_KEY)
		}
	} catch {
		// Storage blocked: the sign-out itself still runs; only the resume of a torn one is lost.
	}
}

// Another tab starting a sign-out (the flag set there). Returns the unsubscribe fn.
export function onSignOutPending(listener: () => void): () => void {
	const onStorage = (event: StorageEvent): void => {
		if (event.key === SIGN_OUT_PENDING_KEY && event.newValue === "1") {
			listener()
		}
	}

	window.addEventListener("storage", onStorage)

	return () => {
		window.removeEventListener("storage", onStorage)
	}
}

// Opt-in write gate for account data that must not land after a sign-out's wipe. The wipes run in the tab signing out
// while the others keep working, and the flag is cleared before those are told to reload: a check of the flag alone
// misses a page whose first write comes after that. So a page that saw a sign-out once writes nothing until it
// reloads. What is written on purpose during a wipe (the session, the rows it keeps) is not gated.
let writesHeld = false
const heldListeners = new Set<() => void>()

export function holdSignOutWrites(): void {
	if (writesHeld) {
		return
	}

	writesHeld = true

	for (const listener of heldListeners) {
		listener()
	}
}

// Whether a gated write must be dropped; asked at each write. Reading the flag here covers a missed event. Never
// asked at module load: a boot that finishes a torn sign-out clears the flag without a reload.
export function signOutWritesHeld(): boolean {
	if (!writesHeld && readSignOutPending()) {
		holdSignOutWrites()
	}

	return writesHeld
}

// For writers that can't ask, a worker having no localStorage. Called at most once. Returns the unsubscribe fn.
export function onSignOutWritesHeld(listener: () => void): () => void {
	heldListeners.add(listener)

	return () => {
		heldListeners.delete(listener)
	}
}

// Workers and node have no window.
if (typeof window !== "undefined") {
	onSignOutPending(holdSignOutWrites)
}
