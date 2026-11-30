import { useState } from "react"
import { useTranslation } from "react-i18next"
import type { DesktopSyncPair } from "@filen/shared/desktop"
import { Button } from "@/components/ui/button"
import { openReplaceRemoteRoot } from "@/features/sync/lib/syncStore"
import { RemovePairDialog } from "@/features/sync/components/removePairDialog"
import { DesktopCallout } from "@/features/desktop/components/desktopCallout"

// A pair whose cloud directory was deleted or moved to the trash. It resumes by itself once the directory is restored;
// until then it can be removed, or moved to another cloud directory with the same local directory, mode and name.
export function RootDeletedCallout({ pair }: { pair: Pick<DesktopSyncPair, "id" | "name" | "localRoot" | "mode"> }) {
	const { t } = useTranslation("sync")
	const [removing, setRemoving] = useState(false)

	return (
		<>
			<DesktopCallout
				tone="warning"
				action={
					<>
						<Button
							variant="outline"
							size="xs"
							onClick={() => {
								setRemoving(true)
							}}
						>
							{t("detailRootDeletedRemove")}
						</Button>
						<Button
							variant="outline"
							size="xs"
							onClick={() => {
								openReplaceRemoteRoot({ pairId: pair.id, localPath: pair.localRoot, mode: pair.mode, name: pair.name })
							}}
						>
							{t("detailRootDeletedChoose")}
						</Button>
					</>
				}
			>
				{t("detailRootDeleted")}
			</DesktopCallout>
			{removing ? (
				<RemovePairDialog
					pairId={pair.id}
					name={pair.name}
					onClose={() => {
						setRemoving(false)
					}}
				/>
			) : null}
		</>
	)
}
