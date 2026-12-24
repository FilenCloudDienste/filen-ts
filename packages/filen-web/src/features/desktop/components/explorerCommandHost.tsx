import { useEffect, useState } from "react"
import { toast } from "sonner"
import type { DesktopExplorerCommand } from "@filen/shared/desktop"
import { desktopBridge } from "@/lib/desktop"
import { i18n } from "@/lib/i18n"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { ItemDialog } from "@/features/drive/components/itemDialogs"
import { useDesktopLock } from "@/features/desktop/lib/lock"
import { resolveExplorerCommand, type ExplorerCommandOutcome } from "@/features/desktop/lib/explorerCommands.logic"
import { eventItemLookupDeps } from "@/features/settings/hooks/useEventItemActions"

type Opened = Extract<ExplorerCommandOutcome, { type: "open" }>

function dialogKey({ kind, item }: Opened): string {
	return `${kind}:${item.data.uuid}`
}

// Windows: File Explorer's "Share / create public link" and "Version history" on an item in the Filen directory open
// that item's link or version dialog here, as the drive listing's do (the link dialog creates a link only on the
// user's click). The latest command waits while the app is locked or its lock state is not known yet; a newer one
// replaces it. The app's modal does not hold File Explorer back, so a command can also come while a dialog is open: one
// for another item gets a dialog of its own, one for the same item keeps the dialog and what runs in it. Mounted by
// appShell only with the desktop bridge.
export function ExplorerCommandHost() {
	const [opened, setOpened] = useState<Opened | null>(null)

	useEffect(() => {
		const bridge = desktopBridge()

		if (bridge?.platform !== "win32" || bridge.fileProvider.onExplorerCommand === undefined) {
			return
		}

		let held: DesktopExplorerCommand | null = null
		// Only the latest lookup opens its dialog.
		let sequence = 0

		const run = (): void => {
			const { status, signingOut } = useDesktopLock.getState()

			if (held === null || status === null || status.locked || signingOut) {
				return
			}

			const command = held
			const mine = ++sequence

			held = null

			void resolveExplorerCommand(command, eventItemLookupDeps).then(outcome => {
				if (mine !== sequence) {
					return
				}

				switch (outcome.type) {
					case "open":
						setOpened(outcome)
						break

					case "gone":
						toast.error(i18n.t("desktop:explorerItemGone"))
						break

					case "error":
						toast.error(errorLabel(outcome.error))
						break
				}
			})
		}

		const unsubscribeLock = useDesktopLock.subscribe(run)
		const unsubscribeCommands = bridge.fileProvider.onExplorerCommand(command => {
			held = command
			run()
		})

		return () => {
			unsubscribeLock()
			unsubscribeCommands()
		}
	}, [])

	return opened === null ? null : (
		<ItemDialog
			key={dialogKey(opened)}
			kind={opened.kind}
			items={[opened.item]}
			variant="drive"
			onClose={() => {
				// A write still running in a dialog since replaced closes that one, not the one now open.
				setOpened(current => (current !== null && dialogKey(current) === dialogKey(opened) ? null : current))
			}}
		/>
	)
}
