import { type } from "arktype"
import { create } from "zustand"
import { kvGetJson, kvSetJson } from "@/lib/storage/adapter"
import { log } from "@/lib/log"
import { keptLists, mergeLists, sameLists, type CustomLists } from "@/features/spreadsheet/fill/customLists.logic"

// The custom lists, kept in one kv row on this device (logout wipes it, so they are per account) that every tab reads
// and writes: read as a spreadsheet opens for editing and as the dialog opens, and again before every write.
const KV_KEY = "spreadsheet.customLists.v1"
const LOCK = "filen-web-spreadsheet-custom-lists"
const schema = type("string[][]")
const NO_LISTS: CustomLists = []

interface CustomListsStore {
	lists: CustomLists
}

export const useCustomLists = create<CustomListsStore>(() => ({ lists: NO_LISTS }))

// What the row held when this tab last read or wrote it. The store's lists differ from it by the edits not stored yet.
let stored: CustomLists = NO_LISTS

function show(lists: CustomLists): void {
	if (!sameLists(lists, useCustomLists.getState().lists)) useCustomLists.setState({ lists })
}

// Takes over what the row holds and writes back only this tab's own edits, if it has any.
async function sync(): Promise<void> {
	try {
		const row = keptLists((await kvGetJson(KV_KEY, schema)) ?? NO_LISTS)
		const lists = keptLists(mergeLists(row, stored, useCustomLists.getState().lists))

		stored = row
		show(lists)

		if (!sameLists(lists, row)) {
			await kvSetJson(KV_KEY, lists)
			stored = lists
		}
	} catch (error) {
		// The edits stay for the session; the next sync tries to store them again.
		log.warn("spreadsheet", "failed to sync the custom lists", error)
	}
}

// Under one Web Lock, so no other tab's write lands between the read and the write.
export function loadCustomLists(): Promise<void> {
	return typeof navigator.locks === "undefined" ? sync() : navigator.locks.request(LOCK, sync)
}

// `lists` as edited from `start`, the lists the edit began with.
export function saveCustomLists(start: CustomLists, lists: CustomLists): void {
	if (sameLists(start, lists)) return

	show(keptLists(mergeLists(useCustomLists.getState().lists, start, lists)))
	void loadCustomLists()
}
