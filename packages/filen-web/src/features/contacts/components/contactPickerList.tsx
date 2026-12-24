import { useLayoutEffect, useRef, type ReactNode } from "react"
import { AddContactDialog } from "@/features/contacts/components/addContactDialog"
import { useTranslation } from "react-i18next"
import { CheckIcon, UsersIcon } from "lucide-react"
import type { UseQueryResult } from "@tanstack/react-query"
import type { ContactsQueryData } from "@/features/contacts/queries/contacts"
import { contactsNotIn, filterContactsBySearch, sortContactsByDisplayName } from "@/features/contacts/components/contactsList.logic"
import { errorLabel } from "@/lib/i18n/errorLabel"
import { blockingQueryError } from "@/queries/blockingError"
import { Button } from "@/components/ui/button"
import { ListFilterInput } from "@/components/listFilterInput"
import { PendingState } from "@/components/pendingState"
import { EmptyMessage, NoResultsMessage } from "@/components/emptyMessage"
import { SURFACE_RING } from "@/components/ui/surface"
import { LIST_DIALOG_BODY_CLASS } from "@/components/dialogs/listDialog"
import { useVirtualList } from "@/lib/virtualList"
import type { Contact } from "@filen/sdk-rs"
import { ContactRow } from "@/features/contacts/components/contactRow"

export interface ContactPickerListProps {
	contactsQuery: UseQueryResult<ContactsQueryData>
	filter: string
	onFilterChange: (value: string) => void
	selected: ReadonlySet<string>
	onToggle: (uuid: string) => void
	ariaLabel: string
	// Shown when there is no contact to pick at all (before any filtering).
	emptyTitle: string
	emptyDescription?: string | undefined
	// Users already in the target (a chat's or note's participants), left out of the candidates.
	exclude?: readonly { userId: bigint }[] | undefined
}

// Filter box plus a multi-select listbox of contacts in name order, filling a LIST_DIALOG_CLASS dialog. The caller owns the selection and
// filter state; a filter never touches the selection, so a picked row stays picked once filtered out.
export function ContactPickerList({
	contactsQuery,
	filter,
	onFilterChange,
	selected,
	onToggle,
	ariaLabel,
	emptyTitle,
	emptyDescription,
	exclude
}: ContactPickerListProps) {
	const { t } = useTranslation(["contacts", "common"])
	const contacts = contactsQuery.data?.contacts ?? []
	const candidates = sortContactsByDisplayName(exclude === undefined ? contacts : contactsNotIn(contacts, exclude))

	function renderBody(): ReactNode {
		if (contactsQuery.status === "pending") {
			return (
				<PendingState
					fetchStatus={contactsQuery.fetchStatus}
					size="md"
				/>
			)
		}

		// A failed background refetch keeps the already loaded contacts up.
		const queryError = blockingQueryError(contactsQuery)

		if (queryError !== null) {
			return (
				<EmptyMessage
					icon={UsersIcon}
					title={t("contactsLoadError")}
					description={errorLabel(queryError)}
				>
					<Button
						variant="outline"
						onClick={() => {
							void contactsQuery.refetch()
						}}
					>
						{t("common:tryAgain")}
					</Button>
				</EmptyMessage>
			)
		}

		if (candidates.length === 0) {
			return (
				<EmptyMessage
					icon={UsersIcon}
					title={emptyTitle}
					description={emptyDescription}
				>
					<AddContactDialog />
				</EmptyMessage>
			)
		}

		const filtered = filterContactsBySearch(candidates, filter)

		if (filtered.length === 0) {
			return <NoResultsMessage />
		}

		return (
			<ContactPickerRows
				contacts={filtered}
				selected={selected}
				onToggle={onToggle}
				ariaLabel={ariaLabel}
				filter={filter}
			/>
		)
	}

	return (
		<>
			{candidates.length > 0 ? (
				<ListFilterInput
					value={filter}
					onChange={onFilterChange}
					placeholder={t("contactsSearchPlaceholder")}
					ariaLabel={t("contactsSearchPlaceholder")}
				/>
			) : null}
			<div className={`flex flex-col overflow-hidden rounded-xl ${SURFACE_RING} ${LIST_DIALOG_BODY_CLASS}`}>{renderBody()}</div>
		</>
	)
}

// A ContactRow (h-14) and the 2px gap below it.
const ROW_HEIGHT = 58
// The list's p-2, inside the scroll box.
const LIST_PADDING = 8
const OVERSCAN = 8

// The picker's multi-select listbox as a window over fixed-height rows: an account with hundreds of contacts mounts what
// is in view. Every row stays its own Tab stop; focusing one scrolls it into view, which mounts the next.
export function ContactPickerRows({
	contacts,
	selected,
	onToggle,
	ariaLabel,
	filter
}: {
	contacts: readonly Contact[]
	selected: ReadonlySet<string>
	onToggle: (uuid: string) => void
	ariaLabel: string
	// The filter text the contacts match: a change starts the list at its top.
	filter?: string
}) {
	const filterKey = filter?.trim()
	const scrollRef = useRef<HTMLDivElement>(null)
	const list = useVirtualList({
		count: contacts.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => ROW_HEIGHT,
		paddingStart: LIST_PADDING,
		paddingEnd: LIST_PADDING - 2,
		overscan: OVERSCAN,
		getItemKey: index => contacts[index]?.uuid ?? index
	})

	// Another filter's matches read from their top. Contacts that change under the same one keep the position.
	useLayoutEffect(() => {
		if (scrollRef.current !== null) {
			scrollRef.current.scrollTop = 0
		}
	}, [filterKey])

	return (
		<div
			ref={scrollRef}
			role="listbox"
			aria-multiselectable="true"
			aria-label={ariaLabel}
			className="flex-1 scrollbar-gutter-stable overflow-y-auto px-2"
		>
			<div
				role="none"
				className="relative w-full"
				style={{ height: list.totalSize }}
			>
				{list.virtualItems.map(row => {
					const contact = contacts[row.index]

					if (contact === undefined) {
						return null
					}

					const isSelected = selected.has(contact.uuid)

					return (
						<div
							key={row.key}
							role="none"
							className="absolute top-0 left-0 w-full"
							style={{ transform: `translateY(${String(row.start)}px)` }}
						>
							<ContactRow
								contact={contact}
								selected={isSelected}
								posInSet={row.index + 1}
								setSize={contacts.length}
								onToggleSelect={() => {
									onToggle(contact.uuid)
								}}
							>
								{isSelected ? (
									<CheckIcon
										aria-hidden="true"
										className="size-4 shrink-0 text-primary"
									/>
								) : null}
							</ContactRow>
						</div>
					)
				})}
			</div>
		</div>
	)
}
