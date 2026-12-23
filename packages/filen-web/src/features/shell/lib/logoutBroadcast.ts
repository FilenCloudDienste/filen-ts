import { holdSignOutWrites } from "@/lib/signOutPending"

// Another tab signed out. This tab's own handover of the session to the service worker may still be on its way, so a
// sign-out is posted after it (in order), which wipes it again; then the tab reloads (boot lands on /login), which does
// not wait for the wipe: it is posted first. A running transfer cannot be kept by staying.
export function onLogoutBroadcast({
	wipe,
	allowUnload,
	reload
}: {
	wipe: () => Promise<void>
	allowUnload: () => void
	reload: () => void
}): void {
	holdSignOutWrites()
	void wipe()
	allowUnload()
	reload()
}
