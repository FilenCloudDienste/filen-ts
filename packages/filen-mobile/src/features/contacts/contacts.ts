import auth from "@/lib/auth"
import {
	contactRequestsQueryUpdate,
	BASE_QUERY_KEY as CONTACT_REQUESTS_QUERY_KEY
} from "@/features/contacts/queries/useContactRequests.query"
import { contactsQueryUpdate, contactsQueryGet, BASE_QUERY_KEY as CONTACTS_QUERY_KEY } from "@/features/contacts/queries/useContacts.query"
import queryClient from "@/queries/client"
import { createReadPatches } from "@/queries/readPatches"
import logger from "@/lib/logger"
import { toSignalOpts } from "@/lib/signals"

// Coalesces contact-list rereads: a request made while one is in flight gets one more pass after it,
// so changes that land during a read are never missed and a burst costs at most two reads.
let contactsRefresh: Promise<void> | null = null
let contactsRefreshAgain = false

type ContactList = NonNullable<ReturnType<typeof contactsQueryGet>>["contacts"]

// Removals made during a reread, whose list can predate them. The query's own patches cover its full read only.
const rereadPatches = createReadPatches<ContactList>()

async function readContactsIntoCache(): Promise<void> {
	// Nothing read yet: the first mount reads everything. Writing here would seed an empty
	// blocked list the blocked-user filters would trust.
	if (!contactsQueryGet()) {
		return
	}

	try {
		const { authedSdkClient } = await auth.getSdkClients()
		const { patched: contacts } = await rereadPatches.read([CONTACTS_QUERY_KEY], () => authedSdkClient.getContacts())

		contactsQueryUpdate({
			updater: prev => ({
				...prev,
				contacts
			})
		})
	} catch (e) {
		// Leave recovery to the query (its mount/reconnect refetch) rather than an entry that
		// vanished with no contact in its place.
		logger.warn("contacts", "contacts reread failed; invalidating instead", { error: e })

		queryClient.invalidateQueries({ queryKey: [CONTACTS_QUERY_KEY] }).catch(err => {
			logger.warn("contacts", "Failed to invalidate contacts query", { error: err })
		})
	}
}

// Stateless namespace of contact operations (requests, block/unblock, delete). No instance
// state, so a plain object rather than a class. Silent: throws on failure; UI owns error UX.
const contacts = {
	/**
	 * Accepting only adds a contact, and acceptContactRequest returns just its uuid, so the one
	 * read needed is the contacts list. Blocked contacts and outgoing requests are untouched, and
	 * the accepted incoming request is dropped locally. Bulk callers pass refreshContacts: false
	 * and call refreshContacts() once for the batch.
	 */
	async acceptRequest({ uuid, signal, refreshContacts = true }: { uuid: string; signal?: AbortSignal; refreshContacts?: boolean }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.acceptContactRequest(
			uuid,
			toSignalOpts(signal)
		)

		// Remove the accepted request from the cache immediately for instant UI feedback.
		contactRequestsQueryUpdate({
			updater: prev => ({
				...prev,
				incoming: prev.incoming.filter(r => r.uuid !== uuid)
			})
		})

		if (refreshContacts) {
			await contacts.refreshContacts()
		}
	},

	refreshContacts(): Promise<void> {
		if (contactsRefresh) {
			contactsRefreshAgain = true

			return contactsRefresh
		}

		contactsRefresh = (async () => {
			try {
				do {
					contactsRefreshAgain = false

					await readContactsIntoCache()
				} while (contactsRefreshAgain)
			} finally {
				contactsRefresh = null
			}
		})()

		return contactsRefresh
	},

	async denyRequest({ uuid, signal }: { uuid: string; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.denyContactRequest(
			uuid,
			toSignalOpts(signal)
		)

		contactRequestsQueryUpdate({
			updater: prev => ({
				...prev,
				incoming: prev.incoming.filter(r => r.uuid !== uuid)
			})
		})
	},

	async cancelRequest({ uuid, signal }: { uuid: string; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.cancelContactRequest(
			uuid,
			toSignalOpts(signal)
		)

		contactRequestsQueryUpdate({
			updater: prev => ({
				...prev,
				outgoing: prev.outgoing.filter(r => r.uuid !== uuid)
			})
		})
	},

	async block({
		userId,
		email,
		avatar,
		nickName,
		timestamp,
		signal
	}: {
		userId: bigint
		email: string
		avatar: string | undefined
		nickName: string | undefined
		timestamp: bigint
		signal?: AbortSignal
	}) {
		const { authedSdkClient } = await auth.getSdkClients()

		const blockedUuid = await authedSdkClient.blockContact(
			email,
			toSignalOpts(signal)
		)

		const withoutContact = (list: ContactList) => list.filter(c => c.email !== email)

		rereadPatches.record([CONTACTS_QUERY_KEY], withoutContact)
		contactsQueryUpdate({
			updater: prev => ({
				...prev,
				contacts: withoutContact(prev.contacts),
				blocked: [
					...prev.blocked.filter(c => c.email !== email),
					{
						uuid: blockedUuid,
						userId,
						email,
						avatar,
						nickName: nickName ?? "",
						timestamp
					}
				]
			})
		})
	},

	async delete({ uuid, signal }: { uuid: string; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.deleteContact(
			uuid,
			toSignalOpts(signal)
		)

		const withoutContact = (list: ContactList) => list.filter(c => c.uuid !== uuid)

		rereadPatches.record([CONTACTS_QUERY_KEY], withoutContact)
		contactsQueryUpdate({
			updater: prev => ({
				...prev,
				contacts: withoutContact(prev.contacts)
			})
		})
	},

	/**
	 * Unblocking restores the contact, but unblockContact returns nothing, so the contacts list is
	 * reread. The unblock is done by then: the entry leaves `blocked` first and a failed reread is
	 * not a failed unblock. Bulk callers pass refreshContacts: false, as with acceptRequest.
	 */
	async unblock({ uuid, signal, refreshContacts = true }: { uuid: string; signal?: AbortSignal; refreshContacts?: boolean }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.unblockContact(
			uuid,
			toSignalOpts(signal)
		)

		// Nothing read yet: writing would seed empty lists, see readContactsIntoCache.
		if (contactsQueryGet()) {
			contactsQueryUpdate({
				updater: prev => ({
					...prev,
					blocked: prev.blocked.filter(c => c.uuid !== uuid)
				})
			})
		}

		if (refreshContacts) {
			await contacts.refreshContacts()
		}
	},

	async sendRequest({ email, signal }: { email: string; signal?: AbortSignal }) {
		const { authedSdkClient } = await auth.getSdkClients()

		await authedSdkClient.sendContactRequest(
			email,
			toSignalOpts(signal)
		)

		try {
			const outgoing = await authedSdkClient.listOutgoingContactRequests(
				toSignalOpts(signal)
			)

			contactRequestsQueryUpdate({
				updater: prev => ({
					...prev,
					outgoing
				})
			})
		} catch (e) {
			// The request was sent: a failed reread must not report the send as failed.
			logger.warn("contacts", "outgoing requests reread failed; invalidating instead", { error: e })

			queryClient.invalidateQueries({ queryKey: [CONTACT_REQUESTS_QUERY_KEY] }).catch(err => {
				logger.warn("contacts", "Failed to invalidate contact requests query", { error: err })
			})
		}
	}
}

export default contacts
