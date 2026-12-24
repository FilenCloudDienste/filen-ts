import { signOutOverlayShown } from "@/features/shell/lib/signOutOverlay"
import { holdSignOutWrites, signOutWritesHeld } from "@/lib/signOutPending"

// Another tab signed out. This tab's own handover of the session to the service worker may still be on its way, so a
// sign-out is posted after it (in order), which wipes it again; then the tab reloads (boot lands on /login), which does
// not wait for the wipe: it is posted first. A running transfer cannot be kept by staying.
// `byBoot`: a boot redid the wipes of a sign-out it took for cut short. This tab may be the one still running it, and
// a reload would cut its lock releases and search cache purge; it reloads itself at the end. The booted tab is about to
// sign in, so that wipe leaves the service worker taking session handovers.
export function onLogoutBroadcast({
	byBoot = false,
	wipe,
	allowUnload,
	reload
}: {
	byBoot?: boolean | undefined
	wipe: (options: { refuse: boolean }) => Promise<void>
	allowUnload: () => void
	reload: () => void
}): void {
	if (byBoot && signOutOverlayShown()) {
		return
	}

	holdSignOutWrites()
	void wipe({ refuse: !byBoot })
	allowUnload()
	reload()
}

// Another tab signed in: a signed-out tab reloads and adopts its session. So does one held by a sign-out that never
// told it to reload: it still runs the signed-out account and saves nothing, so no leave-page prompt may keep it.
export async function onLoginBroadcast({
	hasClient,
	allowUnload,
	reload
}: {
	hasClient: () => Promise<boolean>
	allowUnload: () => void
	reload: () => void
}): Promise<void> {
	if (signOutWritesHeld()) {
		allowUnload()
		reload()

		return
	}

	if (!(await hasClient().catch(() => false))) {
		reload()
	}
}
