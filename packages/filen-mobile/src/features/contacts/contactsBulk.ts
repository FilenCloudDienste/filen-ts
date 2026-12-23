import contacts from "@/features/contacts/contacts"
import { runBulk, type BulkActionParams } from "@/lib/bulkOps"

// runBulk for ops that leave the contacts reread to the caller (`refreshContacts: false`): one reread for the whole
// batch. runBulk returns at the first failure while other ops may still land; those reread for themselves.
export async function runBulkThenRefreshContacts<T>({ op, ...params }: Omit<BulkActionParams<T>, "background">): Promise<void> {
	let landed = 0
	let batchSettled = false

	await runBulk({
		...params,
		op: async item => {
			await op(item)

			landed++

			if (batchSettled) {
				await contacts.refreshContacts()
			}
		}
	})

	batchSettled = true

	if (landed > 0) {
		await contacts.refreshContacts()
	}
}
