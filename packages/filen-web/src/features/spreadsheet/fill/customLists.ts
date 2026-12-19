import { type } from "arktype"
import { create } from "zustand"
import { kvLoadOnce, kvSetJsonQuiet } from "@/lib/storage/kvBestEffort"
import { keptLists, type CustomLists } from "@/features/spreadsheet/fill/customLists.logic"

// The custom lists, kept in kv on this device (logout wipes it, so they are per account) and read the first time a
// spreadsheet opens for editing.
const KV_KEY = "spreadsheet.customLists.v1"
const schema = type("string[][]")
const NO_LISTS: CustomLists = []

interface CustomListsStore {
	lists: CustomLists
	// Whether the lists were changed this session, so a late read of the stored ones does not undo it.
	changed: boolean
}

export const useCustomLists = create<CustomListsStore>(() => ({ lists: NO_LISTS, changed: false }))

export const loadCustomLists = kvLoadOnce(
	KV_KEY,
	schema,
	stored => {
		if (!useCustomLists.getState().changed) useCustomLists.setState({ lists: keptLists(stored) })
	},
	"spreadsheet",
	"custom lists"
)

export function saveCustomLists(lists: CustomLists): void {
	const kept = keptLists(lists)

	useCustomLists.setState({ lists: kept, changed: true })
	void kvSetJsonQuiet(KV_KEY, kept, "spreadsheet", "custom lists")
}
