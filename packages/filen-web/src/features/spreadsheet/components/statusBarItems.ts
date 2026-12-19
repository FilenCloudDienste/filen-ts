import { type } from "arktype"
import { create } from "zustand"
import { kvLoadOnce, kvSetJsonQuiet } from "@/lib/storage/kvBestEffort"
import { DEFAULT_STATUS_ITEMS, STATUS_ITEMS, type StatusItem } from "@/features/spreadsheet/components/sheetStatusBar.logic"

// The summary items the status bar shows (Excel's "Customize Status Bar"), kept in kv on this device and read the
// first time a status bar shows.
const KV_KEY = "spreadsheet.statusBarItems.v1"
const schema = type("string[]")

interface StatusItemsStore {
	items: readonly StatusItem[]
	// Whether the items were changed this session, so a late read of the stored ones does not undo it.
	changed: boolean
}

export const useStatusItems = create<StatusItemsStore>(() => ({ items: DEFAULT_STATUS_ITEMS, changed: false }))

// The known items of a stored list, in STATUS_ITEMS order.
export function keptStatusItems(stored: readonly string[]): StatusItem[] {
	return STATUS_ITEMS.filter(item => stored.includes(item))
}

export const loadStatusItems = kvLoadOnce(
	KV_KEY,
	schema,
	stored => {
		if (!useStatusItems.getState().changed) {
			useStatusItems.setState({ items: keptStatusItems(stored) })
		}
	},
	"spreadsheet",
	"status bar items"
)

export function toggleStatusItem(item: StatusItem, shown: boolean): void {
	const current = useStatusItems.getState().items
	const items = keptStatusItems(shown ? [...current, item] : current.filter(entry => entry !== item))

	useStatusItems.setState({ items, changed: true })
	void kvSetJsonQuiet(KV_KEY, items, "spreadsheet", "status bar items")
}
