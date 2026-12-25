import { useEffect, useRef, useState, type RefObject } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import {
	SHEET_SPELLING_BATCH,
	SheetSpellingCheck,
	SheetSpellingIgnores,
	type SheetRange,
	type SheetSpellingIssue,
	type SheetSpellingSource
} from "@filen/office/core/sheet"
import {
	selectionContains,
	singleCell,
	type SheetGridHandle,
	type SheetGridSnapshot,
	type SheetGridState,
	type SheetShortcut
} from "@filen/office/react/sheet"
import { useOfficeSettings } from "@/features/office/lib/officeSettings"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import { SheetSpellingDialog, type SpellingAction } from "@/features/spreadsheet/spelling/spellingDialog"
import { defaultSpellingLanguage, documentSpellingChecker } from "@/features/spellcheck/lib/spellcheck"
import { languageName } from "@/lib/i18n/languageNames"
import { log } from "@/lib/log"

// Review ▸ Spelling (F7), as Excel's: the sheet's text checked from the active cell on, once round the sheet (or only
// the selection of more than one cell), with the documents' spellchecker and proofing settings. Ignore all holds while
// the file is open.

export interface SheetSpellingHookOptions {
	grid: SheetGridState
	gridRef: RefObject<SheetGridHandle | null>
	canEdit: boolean
}

interface Running {
	readonly check: SheetSpellingCheck
	// Null while the next word is looked for.
	readonly issue: SheetSpellingIssue | null
}

export function useSheetSpelling({ grid, gridRef, canEdit }: SheetSpellingHookOptions): SheetBodyExtension {
	const { t, i18n } = useTranslation("preview")
	const settings = useOfficeSettings()
	const { model } = grid
	const [ignored] = useState(() => new SheetSpellingIgnores())
	const [running, setRunning] = useState<Running | null>(null)
	// The check under way: a step of one closed or replaced since answers nothing.
	const live = useRef<SheetSpellingCheck | null>(null)
	const open = running !== null

	// The spellchecker's workers stay while a check is open.
	useEffect(() => (open ? documentSpellingChecker.open?.() : undefined), [open])

	// Closing the file ends a check under way.
	useEffect(
		() => () => {
			live.current?.stop()
			live.current = null
		},
		[]
	)

	// The ranges checked: the selection of more than one cell (a merge is one), else the whole sheet.
	const selected = ({ selection, layout }: SheetGridSnapshot): readonly SheetRange[] | undefined =>
		singleCell(selection, layout === null ? [] : model.merges(layout)) ? undefined : selection.ranges

	const show = (issue: SheetSpellingIssue): void => {
		const snapshot = model.getSnapshot()
		const { selection } = snapshot
		const cell = { row: issue.row, col: issue.col }

		// Checking a selection keeps it: the active cell moves inside it.
		if (selected(snapshot) !== undefined && selectionContains(selection, issue.row, issue.col)) {
			model.select({ ...selection, active: cell })
			gridRef.current?.reveal(cell)
		} else {
			gridRef.current?.goTo(cell)
		}
	}

	const step = (check: SheetSpellingCheck, next: Promise<SheetSpellingIssue | null>): void => {
		setRunning({ check, issue: null })
		next.then(
			issue => {
				if (live.current !== check) return

				if (issue === null) {
					live.current = null
					setRunning(null)
					toast.success(t("previewSheetSpellingDone"))
					gridRef.current?.focus()

					return
				}

				setRunning({ check, issue })
				show(issue)
			},
			(error: unknown) => {
				log.warn("spreadsheet", "spelling check failed", { error })

				if (live.current !== check) return

				live.current = null
				setRunning(null)
				toast.error(t("previewSheetSpellingFailed"))
			}
		)
	}

	const begin = (): void => {
		if (!settings.spellCheck) {
			toast.info(t("previewSheetSpellingOff"))

			return
		}

		const language = settings.proofingLanguage ?? defaultSpellingLanguage()
		const dictionary = documentSpellingChecker.dictionaryFor(language)

		if (dictionary === undefined) {
			toast.error(t("previewSheetSpellingNoDictionary", { language: languageName(language, i18n.language) }))

			return
		}

		const snapshot = model.getSnapshot()
		const { sheet, selection } = snapshot
		const within = selected(snapshot)
		const source: SheetSpellingSource = {
			cells: (from, start) =>
				model.session.query("spelling.cells", { sheet, ...(within && { within }), from, start, limit: SHEET_SPELLING_BATCH }),
			change: async change => {
				await model.intent()
				await model.command({ type: "spelling.change", sheet, ...change })

				// The cell as it is now (a refusal left it as it was).
				const after = await model.session.query("spelling.cells", { sheet, from: change, start: "at", limit: 1 })

				return after.cells[0] === change.row && after.cells[1] === change.col ? (after.texts[0] ?? null) : null
			}
		}
		const check = new SheetSpellingCheck(documentSpellingChecker, source, {
			dictionary,
			ignored,
			origin: { row: selection.active.row, col: selection.active.col },
			ignoreUppercase: settings.ignoreUppercase,
			ignoreWordsWithNumbers: settings.ignoreWordsWithNumbers,
			ignoreAddresses: settings.ignoreAddresses,
			flagRepeated: settings.flagRepeatedWords
		})

		live.current = check
		step(check, check.next())
	}

	// An entry being typed is entered first, as Excel's Spelling does.
	const start = (): void => {
		if (running !== null) return

		void model.commitEditing(null).then(done => {
			if (done) begin()
		})
	}

	const act = (action: SpellingAction, replacement: string): void => {
		const check = running?.check

		if (check === undefined || running?.issue === null) return

		step(
			check,
			action === "ignore"
				? check.ignore()
				: action === "ignoreAll"
					? check.ignoreAll()
					: action === "add"
						? check.add()
						: check.change(replacement, action === "changeAll")
		)
	}

	const close = (): void => {
		live.current?.stop()
		live.current = null
		setRunning(null)
		gridRef.current?.focus()
	}

	const offered = canEdit && settings.settled

	return {
		id: "spelling",
		dialogs: (
			<SheetSpellingDialog
				open={open}
				check={running?.check ?? null}
				issue={running?.issue ?? null}
				onAction={act}
				onClose={close}
			/>
		),
		shortcut: (shortcut: SheetShortcut) => {
			if (shortcut !== "spelling" || !offered) return false

			start()

			return true
		},
		...(offered && { ribbon: { spelling: start } })
	}
}
