import { useState, type ReactElement, type SyntheticEvent } from "react"
import { useTranslation } from "react-i18next"
import { PlusIcon } from "lucide-react"
import { OUTSIDE_OVERLAYS, useAction } from "@/lib/keymap/useAction"
import { isEmptySpaceTarget } from "@/features/drive/lib/clickAway.logic"
import { type DriveItem } from "@/features/drive/lib/item"
import { type NewOfficeKind } from "@/features/drive/lib/createOfficeFile"
import { useUploadMenuActions } from "@/features/drive/hooks/useUploadMenuActions"
import { NewDirectoryDialog } from "@/features/drive/components/newDirectory"
import { DestinationEntries, type DestinationActions } from "@/features/drive/components/destinationMenu"
import { CONTEXT_TREE_MENU_FAMILY, DROPDOWN_TREE_MENU_FAMILY } from "@/features/drive/components/directoryTreeSubmenu"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import type { DrivePasteAction } from "@/features/drive/hooks/useDriveClipboard"

export interface NewMenuProps {
	// The directory created and uploaded items land in — the current listing's own uuid (null at My Drive's root).
	parentUuid: string | null
	// True outside a writable location (canWriteVariant — the "drive" variant, or an owned nested
	// sharedOut directory) or while the listing hasn't loaded yet — disabled rather than hidden, so the
	// toolbar's layout stays stable across variant switches.
	disabled?: boolean
	// Opens the full-screen preview overlay on a frozen single-item snapshot — directoryListing.tsx's
	// own useDriveDialogHost().openPreview, threaded in so the newly created text file opens its
	// editor immediately (mobile parity: useDriveUpload.ts's createTextFile does the same once its own
	// upload settles).
	openPreview: (items: DriveItem[], index: number) => void
	// True only when `disabled` is caused specifically by the app being offline — surfaced as the
	// trigger's native title.
	offline?: boolean
	// True when this listing would actually hide a dot-prefixed name (the preference AND
	// hiddenFilterAppliesTo) — computed once by the listing, since it already holds both halves.
	hiddenNotice?: boolean
	// Pastes the drive clipboard into the directory this menu writes into, or clears it (useDriveClipboard).
	paste?: DrivePasteAction | undefined
	// False for a second copy of the menu on the same screen, so one keypress opens one New directory dialog.
	// Defaults to true.
	shortcut?: boolean
}

// The listing's paste: its mod+v pastes into the same directory, and its menus alone offer Clear.
function pasteEntries(paste: DrivePasteAction | undefined) {
	return paste === undefined
		? {}
		: {
				paste: { enabled: paste.enabled, run: paste.run, shortcut: true },
				clear: { enabled: paste.clearable, run: paste.clear }
			}
}

// One blank office file's key: its name dialog, as the New menu's entry opens it.
function useNewOfficeShortcut(id: string, kind: NewOfficeKind, enabled: boolean, newOffice: (kind: NewOfficeKind) => void): void {
	useAction(
		id,
		() => {
			newOffice(kind)
		},
		{ ...OUTSIDE_OVERLAYS, enabled },
		[newOffice]
	)
}

// The toolbar's one entry point for creating and uploading into the directory on screen.
export function NewMenu({
	parentUuid,
	disabled: disabledProp,
	openPreview,
	offline: offlineProp,
	hiddenNotice: hiddenNoticeProp,
	paste,
	shortcut
}: NewMenuProps) {
	// Not destructuring defaults, which the React Compiler cannot lower.
	const disabled = disabledProp ?? false
	const offline = offlineProp ?? false
	const hiddenNotice = hiddenNoticeProp ?? false
	const { t } = useTranslation(["drive", "common"])
	const disabledReason = offline && disabled ? t("common:offlineActionDisabled") : undefined
	const upload = useUploadMenuActions({ parentUuid, disabled, openPreview, hiddenNotice })
	const [newDirectoryOpen, setNewDirectoryOpen] = useState(false)
	const actions: DestinationActions = {
		...upload,
		newDirectory: () => {
			setNewDirectoryOpen(true)
		}
	}

	// Off while the menu is disabled (offline, a listing still loading, a location that takes no writes), so the palette
	// leaves them out too, and under an open dialog or menu. A copy without the shortcut attaches no listener at all.
	useAction(
		"drive.newDirectory",
		() => {
			setNewDirectoryOpen(true)
		},
		{ ...OUTSIDE_OVERLAYS, enabled: !disabled && shortcut !== false },
		[disabled]
	)

	// The pickers open from inside the keydown, the user gesture a file input's click needs.
	useAction(
		"drive.upload",
		() => {
			upload.pickFiles()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: !disabled && shortcut !== false },
		[disabled, upload.pickFiles]
	)

	useAction(
		"drive.uploadDirectory",
		() => {
			upload.pickDirectory()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: !disabled && shortcut !== false },
		[disabled, upload.pickDirectory]
	)

	useAction(
		"drive.newTextFile",
		() => {
			upload.newTextFile()
		},
		{ ...OUTSIDE_OVERLAYS, enabled: !disabled && shortcut !== false },
		[disabled, upload.newTextFile]
	)

	useNewOfficeShortcut("drive.newDocx", "docx", !disabled && shortcut !== false, upload.newOffice)
	useNewOfficeShortcut("drive.newXlsx", "xlsx", !disabled && shortcut !== false, upload.newOffice)
	useNewOfficeShortcut("drive.newPptx", "pptx", !disabled && shortcut !== false, upload.newOffice)
	useNewOfficeShortcut("drive.newOdt", "odt", !disabled && shortcut !== false, upload.newOffice)
	useNewOfficeShortcut("drive.newOds", "ods", !disabled && shortcut !== false, upload.newOffice)
	useNewOfficeShortcut("drive.newOdp", "odp", !disabled && shortcut !== false, upload.newOffice)

	return (
		<>
			{upload.host}
			<NewDirectoryDialog
				open={newDirectoryOpen}
				onOpenChange={setNewDirectoryOpen}
				parentUuid={parentUuid}
				hiddenNotice={hiddenNotice}
			/>
			<DropdownMenu>
				{/* Disabled, the button's native title says why instead. */}
				<Tooltip disabled={disabledReason !== undefined}>
					<TooltipTrigger
						render={
							<DropdownMenuTrigger
								disabled={disabled}
								render={
									<Button
										size="sm"
										// Label sheds below sm so this cluster stops pushing the breadcrumb — and itself — past
										// the card edge; the aria-label is the same key, so the accessible name is unchanged at
										// every width.
										aria-label={t("driveNewMenuTrigger")}
										disabled={disabled}
										title={disabledReason}
									>
										<PlusIcon />
										<span className="hidden sm:inline">{t("driveNewMenuTrigger")}</span>
									</Button>
								}
							/>
						}
					/>
					{/* Only while the label is shed. */}
					<TooltipContent className="sm:hidden">{t("driveNewMenuTrigger")}</TooltipContent>
				</Tooltip>
				<DropdownMenuContent align="end">
					<DestinationEntries
						family={DROPDOWN_TREE_MENU_FAMILY}
						actions={actions}
						{...pasteEntries(paste)}
					/>
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	)
}

export interface UploadContextMenuProps {
	// The listing's own destination host (useDirectoryDestination), pointed at the directory on screen.
	actions: DestinationActions
	disabled?: boolean
	paste?: DrivePasteAction | undefined
	// The listing surface whose empty space opens the menu. Merged onto as the trigger rather than
	// wrapped, so the listbox keeps its own element, ref, focus and scroll container.
	render: ReactElement
	// Fires as the menu opens, however it was opened (pointer, Menu key, long press).
	onOpen: () => void
}

// The toolbar's upload menu, opened by right-clicking a listing's empty space. Disabled exactly where
// the toolbar trigger is, which leaves the browser's own menu in place there. Items and controls inside
// the surface are passed over: a row's own ContextMenu stops the event before it gets here, and
// anything else (an empty state's buttons, a portalled popup bubbling through the React tree) is
// declined via preventBaseUIHandler.
export function UploadContextMenu({ actions, disabled: disabledProp, paste, render, onOpen }: UploadContextMenuProps) {
	// Not a destructuring default, which the React Compiler cannot lower.
	const disabled = disabledProp ?? false

	function isEmptySpace(event: SyntheticEvent<HTMLDivElement>, clientX: number, clientY: number): boolean {
		const bounds = event.currentTarget.getBoundingClientRect()

		return isEmptySpaceTarget(event.target, event.currentTarget, clientX - bounds.left, clientY - bounds.top)
	}

	return (
		<ContextMenu
			disabled={disabled}
			onOpenChange={open => {
				if (open) {
					onOpen()
				}
			}}
		>
			<ContextMenuTrigger
				render={render}
				onContextMenu={event => {
					if (isEmptySpace(event, event.clientX, event.clientY)) {
						return
					}

					event.preventBaseUIHandler()

					// Keeps the event from Base UI's document-level listener, which would still cancel the
					// browser's own menu over a control here. Portalled targets are left alone: their
					// own menu's listener must still see them.
					if (event.target instanceof Node && event.currentTarget.contains(event.target)) {
						event.stopPropagation()
					}
				}}
				onTouchStart={event => {
					const touch = event.touches[0]

					if (!touch || !isEmptySpace(event, touch.clientX, touch.clientY)) {
						event.preventBaseUIHandler()
					}
				}}
			/>
			<ContextMenuContent>
				<DestinationEntries
					family={CONTEXT_TREE_MENU_FAMILY}
					actions={actions}
					{...pasteEntries(paste)}
				/>
			</ContextMenuContent>
		</ContextMenu>
	)
}
