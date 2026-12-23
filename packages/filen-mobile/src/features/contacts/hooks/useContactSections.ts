import { useTranslation } from "react-i18next"
import useContactsQuery from "@/features/contacts/queries/useContacts.query"
import useContactRequestsQuery from "@/features/contacts/queries/useContactRequests.query"
import { type ContactListItemWithHeader } from "@/features/contacts/store/useContacts.store"
import { type SelectOptions } from "@/features/contacts/contactsSelect"
import { buildContactSections, filterContactSections } from "@/features/contacts/utils"

export function useContactSections({ searchQuery, selectOptions }: { searchQuery: string; selectOptions: SelectOptions | null }): {
	items: ContactListItemWithHeader[]
	loading: boolean
	// Nothing to show because a read failed, not because there is nothing.
	loadFailed: boolean
	contactsQuery: ReturnType<typeof useContactsQuery>
	contactRequestsQuery: ReturnType<typeof useContactRequestsQuery>
} {
	const { t } = useTranslation()
	const contactsQuery = useContactsQuery()
	const contactRequestsQuery = useContactRequestsQuery()

	// The picker lists no requests.
	const requestsPending = !selectOptions && contactRequestsQuery.status === "pending"

	const itemsSorted =
		// See useBlockedUsers (#103): read data, not the last fetch's verdict. Requests that failed to load
		// don't hide the contacts, nor does reading them again: a refetch without data goes back to "pending".
		!contactsQuery.data || (requestsPending && !contactRequestsQuery.isFetched)
			? []
			: buildContactSections({
					data: {
						contacts: contactsQuery.data.contacts,
						blocked: contactsQuery.data.blocked,
						incoming: contactRequestsQuery.data?.incoming ?? [],
						outgoing: contactRequestsQuery.data?.outgoing ?? []
					},
					headerTitles: {
						requests: t("contacts_requests"),
						pending: t("contacts_pending"),
						contacts: t("contact_contacts"),
						blocked: t("contact_blocked")
					},
					selectOptions
				})

	const items = filterContactSections({
		items: itemsSorted,
		searchQuery
	})

	return {
		items,
		loading: contactsQuery.status === "pending" || (requestsPending && itemsSorted.length === 0),
		loadFailed: contactsQuery.isLoadingError || (contactRequestsQuery.isLoadingError && !selectOptions && itemsSorted.length === 0),
		contactsQuery,
		contactRequestsQuery
	}
}

export default useContactSections
