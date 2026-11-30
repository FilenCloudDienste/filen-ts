import { useEffect } from "react"
import { useAutoRestartPending } from "@/features/transfers/lib/autoRestart"
import { useHasActivePageTransfers } from "@/features/transfers/store/useTransfersStore"
import { holdUnload } from "@/lib/unloadGuard"

// Closing or reloading the tab stops every running upload, download and drive job (copy, compress,
// extract; the SDK runs in this tab's worker), so the browser's leave-page prompt is armed while any is
// active. The desktop app's native transfers run outside the page and do not count, except while the page must send their restart after an outage. Mounted at the root, since a
// transfer can outlive the route that started it. Renders nothing.
// It also holds during an outage while page transfers wait for their restart, which needs their in-page source. On
// desktop this keeps the hidden window from the tray idle-destroy and makes quit ask. The browser gets the same
// leave-page prompt, since closing loses the restart there too.
export function TransfersUnloadGuard() {
	const active = useHasActivePageTransfers()
	const restartPending = useAutoRestartPending()
	const hold = active || restartPending

	useEffect(() => (hold ? holdUnload() : undefined), [hold])

	return null
}
