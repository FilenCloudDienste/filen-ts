import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { MoreHorizontalIcon, PlusIcon, UserCheckIcon, UserMinusIcon, UsersIcon, UserXIcon } from "lucide-react"
import type { Contact, Note, NoteParticipant } from "@filen/sdk-rs"
import { contactDisplayName, deriveBlockedUsers } from "@filen/shared"
import { isNoteOwner } from "@/features/notes/lib/sort"
import { addNoteParticipants, removeNoteParticipant, setNoteParticipantPermission } from "@/features/notes/lib/participants"
import {
	participantPermission,
	participantRows,
	type ParticipantPermission,
	type ParticipantRowModel
} from "@/features/notes/components/noteParticipantsPanel.logic"
import {
	NOTE_PARTICIPANTS_PANEL_ID,
	NOTE_PARTICIPANTS_TOGGLE_ID,
	noteParticipantsPanel
} from "@/features/notes/store/useNoteParticipantsPanel"
import { useAccountQuery } from "@/queries/account"
import { useContactsQuery } from "@/features/contacts/queries/contacts"
import { toggleParticipantBlocked } from "@/features/contacts/lib/actions"
import { ParticipantsAddView } from "@/features/contacts/components/participantsAddView"
import { DockedSidePanel, SidePanelSurface, type DockedSurfaceProps } from "@/features/shell/components/dockedSidePanel"
import { useIsSidePanelNarrow } from "@/features/shell/lib/sidePanelLayout"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { plainErrorDTO } from "@/lib/sdk/errors"
import { useIsOnline } from "@/lib/useIsOnline"
import { ConfirmDialog } from "@/components/dialogs/confirmDialog"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import { DisabledReason, EXPLAINED_DISABLED_CLASS, TooltipIconButton } from "@/components/ui/tooltipIconButton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Button } from "@/components/ui/button"
import { UserAvatar } from "@/components/userAvatar"
import { Spinner } from "@/components/ui/spinner"

const ADD_BUTTON_ID = "note-participants-add"

const PERMISSIONS: readonly ParticipantPermission[] = ["edit", "view"]

// The one participant operation in flight. A single slot, so every row's controls lock while it runs: a second
// operation started meanwhile would share it, and the first to finish would clear it under the other. `write` is a
// permission change's target, shown in its row until the write settles.
interface PendingOperation {
	userId: bigint
	write?: boolean
}

// A row's actions: the permission as a radio choice and Remove where the viewer manages the row, and Block or Unblock.
// The trigger stays focusable while disabled, so it takes focus back from its menu when a write starts and can say why
// it is disabled offline.
function ParticipantRowMenu({
	row,
	name,
	permission,
	pending,
	locked,
	onPermissionChange,
	onRemove,
	onToggleBlock
}: {
	row: ParticipantRowModel
	name: string
	permission: ParticipantPermission
	pending: boolean
	locked: boolean
	onPermissionChange: (permission: ParticipantPermission) => void
	onRemove: () => void
	onToggleBlock: () => void
}) {
	const { t } = useTranslation(["notes", "common", "contacts", "chats"])
	const isOnline = useIsOnline()
	const reasonId = useId()
	const label = t("chats:chatInfoParticipantMenu", { name })
	const offlineReason = isOnline ? undefined : t("common:offlineActionDisabled")

	return (
		<DropdownMenu>
			<Tooltip>
				<TooltipTrigger
					render={
						<DropdownMenuTrigger
							disabled={locked}
							render={
								<Button
									variant="ghost"
									size="icon-sm"
									disabled={locked}
									focusableWhenDisabled
									aria-label={label}
									aria-describedby={offlineReason === undefined ? undefined : reasonId}
									className={EXPLAINED_DISABLED_CLASS}
								>
									{pending ? <Spinner /> : <MoreHorizontalIcon />}
									<DisabledReason
										id={reasonId}
										reason={offlineReason}
									/>
								</Button>
							}
						/>
					}
				/>
				<TooltipContent>{offlineReason ?? label}</TooltipContent>
			</Tooltip>
			<DropdownMenuContent align="end">
				{row.canManage ? (
					<>
						<DropdownMenuRadioGroup
							aria-label={t("noteParticipantPermissionLabel", { name })}
							value={permission}
							disabled={locked}
							onValueChange={onPermissionChange}
						>
							{PERMISSIONS.map(value => (
								<DropdownMenuRadioItem
									key={value}
									value={value}
									closeOnClick
									title={offlineReason}
								>
									{t(value === "edit" ? "noteParticipantCanEdit" : "noteParticipantCanView")}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							variant="destructive"
							disabled={locked}
							title={offlineReason}
							onClick={onRemove}
						>
							<UserMinusIcon aria-hidden="true" />
							{t("common:participantRemoveDialogConfirm")}
						</DropdownMenuItem>
					</>
				) : null}
				<DropdownMenuItem
					disabled={locked}
					title={offlineReason}
					onClick={onToggleBlock}
				>
					{row.blocked ? <UserCheckIcon aria-hidden="true" /> : <UserXIcon aria-hidden="true" />}
					{t(row.blocked ? "contacts:contactsActionUnblock" : "contacts:contactsActionBlock")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

// Who is on the note and who may edit it: every participant with their permission (the viewer's own row first, labelled
// as theirs), and an actions menu on every row but the viewer's own: block/unblock whoever views it (mobile parity),
// permission and remove only where the owner manages the row. Leaving stays the note menu's own entry. Every write is
// offline-disabled. Remounted per note (keyed by the host), so add mode and pending state never carry over.
function NoteParticipantsSurface({ note, className, ref, onKeyDown, onClose }: { note: Note } & DockedSurfaceProps) {
	const { t } = useTranslation(["notes", "common", "contacts", "chats"])
	const isOnline = useIsOnline()
	const accountQuery = useAccountQuery()
	const currentUserId = accountQuery.data?.id
	const owner = isNoteOwner(note, currentUserId)
	// Always enabled: the rows need the blocked set up front for their block/unblock control, and the add picker reads
	// the same query key warm.
	const contactsQuery = useContactsQuery({ enabled: true })
	const [mode, setMode] = useState<"list" | "add">("list")
	const [pending, setPending] = useState<PendingOperation | null>(null)
	const [removing, setRemoving] = useState<NoteParticipant | null>(null)
	// Block confirms first, as everywhere else it is offered (it also drops the contact); unblock does not.
	const [blocking, setBlocking] = useState<NoteParticipant | null>(null)
	// Leaving add mode unmounts the control that had focus; the Add button takes it back.
	const refocusAddButton = useRef(false)

	const rows = participantRows(note, currentUserId, owner, deriveBlockedUsers(contactsQuery.data?.blocked ?? []))
	const locked = pending !== null || !isOnline
	const offlineTitle = isOnline ? undefined : t("common:offlineActionDisabled")

	function showList(): void {
		setMode("list")
		refocusAddButton.current = true
	}

	async function handlePermissionChange(participant: NoteParticipant, write: boolean): Promise<void> {
		setPending({ userId: participant.userId, write })
		const outcome = await setNoteParticipantPermission(note, participant, write)
		setPending(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
		}
	}

	async function handleRemoveConfirmed(participant: NoteParticipant): Promise<void> {
		setPending({ userId: participant.userId })
		const outcome = await removeNoteParticipant(note, participant)
		setPending(null)
		setRemoving(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
		}
	}

	async function handleToggleBlock(participant: NoteParticipant, isBlockedNow: boolean): Promise<void> {
		const toggled = toggleParticipantBlocked(participant, contactsQuery.data?.blocked, isBlockedNow)

		if (toggled === "stale") {
			toast.error(errorLabel(plainErrorDTO(t("common:participantBlockStale"))))

			return
		}

		setPending({ userId: participant.userId })
		const outcome = await toggled
		setPending(null)
		setBlocking(null)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))
		}
	}

	async function handleAdd(chosen: Contact[]): Promise<void> {
		const outcome = await addNoteParticipants(note, chosen)

		if (outcome.status === "error") {
			toast.error(errorLabel(outcome.dto))

			return
		}

		showList()
	}

	function focusListView(element: HTMLDivElement | null): void {
		if (element !== null && refocusAddButton.current) {
			refocusAddButton.current = false
			document.getElementById(ADD_BUTTON_ID)?.focus()
		}
	}

	function renderRow(row: ParticipantRowModel) {
		const { participant, isSelf, blocked } = row
		const name = contactDisplayName(participant)
		const shownName = isSelf ? t("noteParticipantSelf", { name }) : name
		// Only picks the row that shows the spinner; every row is locked while anything is pending.
		const rowPending = pending?.userId === participant.userId
		const permission = participantPermission(rowPending && pending.write !== undefined ? pending.write : participant.permissionsWrite)
		const access = participant.isOwner
			? t("common:participantOwnerBadge")
			: t(permission === "edit" ? "noteParticipantCanEdit" : "noteParticipantCanView")

		return (
			<li
				key={participant.userId.toString()}
				className="flex h-14 items-center gap-2 rounded-xl px-2 text-sm"
			>
				<UserAvatar
					src={participant.avatar}
					name={name}
				/>
				<div className="ml-1 min-w-0 flex-1">
					<p
						title={shownName}
						className="flex font-medium"
					>
						<span className="min-w-0 truncate">{shownName}</span>
						{blocked ? (
							<span className="shrink-0 font-normal whitespace-pre text-muted-foreground">
								{" "}
								· {t("chats:chatParticipantBlockedMarker")}
							</span>
						) : null}
					</p>
					<p
						title={participant.email}
						className="truncate text-xs text-muted-foreground"
					>
						<span>{access}</span> · {participant.email}
					</p>
				</div>
				{isSelf ? null : (
					<ParticipantRowMenu
						row={row}
						name={name}
						permission={permission}
						pending={rowPending}
						locked={locked}
						onPermissionChange={next => {
							if (next !== permission) {
								void handlePermissionChange(participant, next === "edit")
							}
						}}
						onRemove={() => {
							setRemoving(participant)
						}}
						onToggleBlock={() => {
							if (blocked) {
								void handleToggleBlock(participant, true)
							} else {
								setBlocking(participant)
							}
						}}
					/>
				)}
			</li>
		)
	}

	function renderListView() {
		return (
			<div
				ref={focusListView}
				className="flex min-h-0 flex-1 flex-col"
			>
				<p className="shrink-0 px-4 pb-3 text-xs text-muted-foreground">{t("noteParticipantsPanelDescription")}</p>
				<div className="mx-3 h-px shrink-0 bg-border/50" />
				<ul
					aria-labelledby={noteParticipantsPanel.titleId}
					className="flex min-h-0 flex-1 scrollbar-gutter-stable flex-col overflow-y-auto px-3 py-2"
				>
					{rows.map(renderRow)}
				</ul>
			</div>
		)
	}

	return (
		<SidePanelSurface
			controller={noteParticipantsPanel}
			itemKey={note.uuid}
			title={t("noteParticipantsPanelTitle", { number: note.participants.length })}
			headerActions={
				owner && mode === "list" ? (
					<TooltipIconButton
						id={ADD_BUTTON_ID}
						label={t("common:participantsAddAction")}
						disabled={locked}
						title={offlineTitle}
						onClick={() => {
							setMode("add")
						}}
					>
						<PlusIcon />
					</TooltipIconButton>
				) : null
			}
			className={className}
			ref={ref}
			onKeyDown={onKeyDown}
			onClose={onClose}
		>
			{mode === "list" ? (
				renderListView()
			) : (
				<ParticipantsAddView
					contactsQuery={contactsQuery}
					exclude={note.participants}
					body={t("noteParticipantsAddDialogBody")}
					onAdd={handleAdd}
					onCancel={showList}
				/>
			)}
			<ConfirmDialog
				open={removing !== null}
				pending={pending !== null}
				title={t("common:participantRemoveDialogTitle")}
				body={t("noteParticipantRemoveDialogBody", { email: removing?.email ?? "" })}
				confirmLabel={t("common:participantRemoveDialogConfirm")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={open => {
					if (!open) {
						setRemoving(null)
					}
				}}
				onConfirm={() => {
					if (removing !== null) {
						void handleRemoveConfirmed(removing)
					}
				}}
			/>
			<ConfirmDialog
				open={blocking !== null}
				pending={pending !== null}
				title={t("contacts:contactsBlockConfirmTitle")}
				body={t("contacts:contactsBlockConfirmBodySingle")}
				confirmLabel={t("contacts:contactsActionBlock")}
				cancelLabel={t("common:cancel")}
				destructive
				onOpenChange={open => {
					if (!open) {
						setBlocking(null)
					}
				}}
				onConfirm={() => {
					if (blocking !== null) {
						void handleToggleBlock(blocking, false)
					}
				}}
			/>
		</SidePanelSurface>
	)
}

// Mounted by the note editor pane for a readable, untrashed note (the menu offers Participants on no other), for
// everyone on it. From the side panel breakpoint up the panel docks beside the note; below it the panel is a sheet from
// the right.
export function NoteParticipantsHost({ note }: { note: Note }) {
	const { t } = useTranslation("notes")

	return (
		<DockedSidePanel
			controller={noteParticipantsPanel}
			itemKey={note.uuid}
			label={t("noteActionParticipants")}
			renderSurface={surface => (
				<NoteParticipantsSurface
					key={note.uuid}
					note={note}
					{...surface}
				/>
			)}
		/>
	)
}

// The note header's toggle, beside the ⋮ menu: the participant count with a people icon. Mounted where the host is.
// Opening it writes nothing, so it stays enabled offline; the writes inside are gated one by one.
export function NoteParticipantsToggle({ note }: { note: Note }) {
	const { t } = useTranslation("notes")
	const narrow = useIsSidePanelNarrow()
	const open = noteParticipantsPanel.useOpen(note.uuid, narrow)
	const label = t("noteActionParticipants")

	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						id={NOTE_PARTICIPANTS_TOGGLE_ID}
						variant="ghost"
						size="sm"
						aria-label={label}
						aria-expanded={open}
						aria-controls={open ? NOTE_PARTICIPANTS_PANEL_ID : undefined}
						className="shrink-0 gap-1 px-2 text-muted-foreground tabular-nums"
						onClick={() => {
							noteParticipantsPanel.toggle(note.uuid)
						}}
					>
						<UsersIcon data-icon="inline-start" />
						{note.participants.length}
					</Button>
				}
			/>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	)
}
