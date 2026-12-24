import { toast } from "sonner"
import { desktopBridge } from "@/lib/desktop"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { errorDtoOf } from "@/features/transfers/lib/nativeTransfers.logic"

// Shows or opens a download the desktop app saved (transferRow.logic.ts's offersNativeReveal), a local path, so offline
// too; a failure (the file moved or was deleted) says why.
export function revealNative(action: "reveal" | "open", id: string): void {
	const transfers = desktopBridge()?.transfers

	if (transfers === undefined) {
		return
	}

	void (action === "reveal" ? transfers.reveal(id) : transfers.open(id)).then(result => {
		if (!result.ok) {
			toast.error(errorLabel(errorDtoOf(result.error)))
		}
	})
}
