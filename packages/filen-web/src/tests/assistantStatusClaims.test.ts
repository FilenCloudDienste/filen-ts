import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { statusMarkers } from "@filen/shared/assistant"

// The apps' own messages for something saved, shared, sent, moved, deleted, uploaded, restored, renamed or copied, or for
// the emptied trash: a planted line can copy them word for word.
const WEB_KEYS = [
	"chatsDeleteDone_other",
	"contactsRequestSentToast",
	"credentialsSaved",
	"driveDeletePermanentlyDone_other",
	"driveMoveDone_other",
	"driveMoveDoneNamed",
	"driveRenameDone_other",
	"driveRestoreDone_other",
	"driveShareDone_other",
	"driveTrashDone_other",
	"noteRemoteEditSavedAsCopy",
	"notesRestoreDone_other",
	"notesTrashDone_other",
	"pinSaved",
	"previewMovedElsewhere",
	"previewRemoteDeletedTitle",
	"reportSent",
	"settingsDeleteAllItemsSuccess",
	"settingsDeleteAllVersionsSuccess",
	"transfersCopyCardTitleDone_other",
	"transfersCopySavedAsVersionNote_other",
	"transfersCopyTrashed_other",
	"transfersUploadSummaryComplete_one",
	"transfersUploadSummaryComplete_other"
]
const MOBILE_KEYS = [
	"all_files_deleted",
	"copy_row_finished_title",
	"delete_directory_permanently",
	"delete_file_permanently",
	"delete_unfinished",
	"delete_versioned",
	"directory_moved",
	"directory_renamed",
	"directory_restored",
	"directory_shared",
	"file_moved",
	"file_renamed",
	"file_restored",
	"file_rm",
	"file_shared",
	"file_uploaded",
	"remote_deleted_title",
	"trash_emptied"
]

const WEB_LOCALES = join(process.cwd(), "src/locales")
const MOBILE_LOCALES = join(process.cwd(), "../filen-mobile/src/locales")

function catalog(directory: string, file: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(directory, file), "utf8")) as Record<string, unknown>
}

// Without what else makes a line a claim (the app's name) or ends it (quotes).
function planted(message: unknown): string {
	return String(message)
		.replaceAll("{{count}}", "3")
		.replace(/\{\{\w+\}\}/gu, "Anna")
		.replaceAll("Filen", "")
		.replace(/["“”„«»‹›「」『』]/gu, "")
}

describe("the apps' own messages as planted status lines", () => {
	it.each(readdirSync(WEB_LOCALES).filter(file => /^[a-z]{2}(?:-[A-Z]{2})?\.json$/.test(file)))("reads those of %s as claims", file => {
		const areas = Object.values(catalog(WEB_LOCALES, file)) as Record<string, unknown>[]
		const web = Object.fromEntries(areas.flatMap(area => Object.entries(area)))
		const mobile = catalog(MOBILE_LOCALES, file)
		const messages = [...WEB_KEYS.map(key => web[key]), ...MOBILE_KEYS.map(key => mobile[key])]

		expect(messages).not.toContain(undefined)
		// Under six characters a line says nothing.
		expect(messages.map(planted).filter(line => line.length >= 6 && statusMarkers(`✅ ${line}`).length === 0)).toEqual([])
	})
})
