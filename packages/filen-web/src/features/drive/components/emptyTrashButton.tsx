import { createElement } from "react"
import { useTranslation } from "react-i18next"
import { ACTION_DEFS } from "@/features/drive/lib/actionDefs"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

export interface EmptyTrashButtonProps {
	onClick: () => void
	disabled?: boolean
	// Set only when `disabled` is caused specifically by the app being offline — surfaced as the
	// button's native title so a click-that-does-nothing has a reason attached, distinct from any
	// other future disable cause this button might grow.
	offlineTitle?: string | undefined
}

// Trash toolbar's own trigger — directoryListing.tsx only mounts this once
// isEmptyTrashTriggerVisible(variant, visibleItems.length) is true (trash variant, non-empty
// trash): the unfiltered count, as Empty trash acts on the whole trash, not the rows a filter leaves. Opens the already-wired TypedConfirmDialog (useDriveDialogHost's "emptyTrash" arm);
// this component owns no dialog state of its own.
export function EmptyTrashButton({ onClick, disabled, offlineTitle }: EmptyTrashButtonProps) {
	const { t } = useTranslation("drive")
	const { labelKey, icon } = ACTION_DEFS.emptyTrash

	return (
		// Offline, the disabled button's native title says why instead.
		<Tooltip disabled={offlineTitle !== undefined}>
			<TooltipTrigger
				render={
					<Button
						variant="destructive"
						size="sm"
						// Label sheds below sm — see uploadMenu.tsx's matching trigger for why the aria-label is the
						// same key.
						aria-label={t(labelKey)}
						disabled={disabled}
						title={offlineTitle}
						onClick={onClick}
					>
						{createElement(icon, { "aria-hidden": true })}
						<span className="hidden sm:inline">{t(labelKey)}</span>
					</Button>
				}
			/>
			{/* Only while the label is shed. */}
			<TooltipContent className="sm:hidden">{t(labelKey)}</TooltipContent>
		</Tooltip>
	)
}
