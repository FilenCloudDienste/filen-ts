import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"
import { CellFlag, type SheetCommand, type SheetId } from "@filen/office/core/sheet"
import {
	ANNOTATION_DECORATORS,
	entryText,
	isMacPlatform,
	mergeStart,
	selectionContains,
	structureEditable,
	type SheetCellPointer,
	type SheetCellPointerResult,
	type SheetGridExtension,
	type SheetGridHandle,
	type SheetGridShift,
	type SheetGridState,
	type SheetShortcut
} from "@filen/office/react/sheet"
import { ContextMenuItem } from "@/components/ui/context-menu"
import { AuthorNameDialog } from "@/features/office/components/authorNameDialog"
import { ensureAuthorName, useOfficeSettings } from "@/features/office/lib/officeSettings"
import type { TrustedLinkGate } from "@/lib/trustedLinks/useTrustedLinkGate"
import { useLatestRef } from "@/lib/useLatestRef"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { AnnotationCard, type Card, type CardData } from "@/features/spreadsheet/comments/annotationCards"
import {
	annotationOf,
	followsLink,
	linkAction,
	type AnnotationKind,
	type SheetLink
} from "@/features/spreadsheet/comments/annotations.logic"
import { LinkDialog, type LinkRequest } from "@/features/spreadsheet/comments/linkDialog"
import { LinkTrustGate } from "@/features/spreadsheet/comments/linkTrustGate"
import { ShownNotes } from "@/features/spreadsheet/comments/shownNotes"

// Notes, threaded comments and hyperlinks in the sheet view: the cells' corner marks, a card while the pointer rests
// on an annotated cell (a tap, on touch), the card opened from the grid's menu or Shift+F2 to edit, the link dialog
// (Ctrl/Cmd+K) and Ctrl/Cmd+click following a link: through the shared link policy and the untrusted-domain
// confirmation, or to its place in the workbook. Notes and comments are written under the author name of the
// documents settings, asked for the first time one is needed.

// A pointer resting this long on a cell shows its card; leaving the cell (and the card) this long hides it.
const HOVER_SHOW_MS = 350
const HOVER_HIDE_MS = 250
// What an author-name question asked before the sheet mounted, or after it unmounted, gets.
const AUTHOR_CLOSED = AbortSignal.abort()

interface OpenedCard extends Card {
	// Each opening's own: a late answer closes only the card it was sent from.
	readonly id: number
	// How often it was asked for again while open.
	readonly asked: number
	// The active cell the card was opened from: the card closes once the selection leaves it. Kept open past that (its
	// text is not sent yet), the active cell since.
	readonly from: { readonly sheet: SheetId; readonly row: number; readonly col: number }
	// The deletes that took its cell, undone last first; while any stands, another cell is at its place.
	readonly gone: readonly SheetGridShift[]
}

// What a card shows, with the card (its key) it was read for.
interface CardRead {
	readonly key: string
	readonly value: CardData
}

function cardKey(card: Card): string {
	return `${card.kind}:${String(card.sheet)}:${String(card.row)}:${String(card.col)}`
}

// An opened card after rows or columns of its sheet shifted: it stays with its cell, or at its place once that is gone.
function shifted(card: OpenedCard, shift: SheetGridShift): OpenedCard {
	const at = shift.axis === "rows" ? card.row : card.col
	const moved = (to: number): OpenedCard => (shift.axis === "rows" ? { ...card, row: to } : { ...card, col: to })
	const last = card.gone[card.gone.length - 1]

	if ((shift.type === "insert") !== shift.revert) {
		if (last?.axis === shift.axis && last.at === shift.at && last.count === shift.count && last.revert !== shift.revert) {
			return { ...card, gone: card.gone.slice(0, -1) }
		}

		return at < shift.at ? card : moved(at + shift.count)
	}

	if (at < shift.at) {
		return card
	}

	return at < shift.at + shift.count ? { ...card, gone: [...card.gone, shift] } : moved(at - shift.count)
}

function openedKey(card: OpenedCard): string {
	return `opened:${String(card.id)}`
}

function cellKey(sheet: SheetId, row: number, col: number): string {
	return `${String(sheet)}:${String(row)}:${String(col)}`
}

// What `card` shows, named by `id`, read again after every change (by the card's cell: a card set again for the same
// cell reads nothing again).
function useCardRead(
	session: SheetHandle["session"],
	card: Card | null,
	id: string,
	version: number
): [CardRead | null, Dispatch<SetStateAction<CardRead | null>>] {
	const [read, setRead] = useState<CardRead | null>(null)
	const kind = card?.kind ?? null
	const sheet = card?.sheet ?? -1
	const row = card?.row ?? -1
	const col = card?.col ?? -1

	// Nothing is kept for a card that is gone: opened again, it is read as its cell is by then.
	if (read !== null && (card === null || read.key !== id)) {
		setRead(null)
	}

	useEffect(() => {
		if (kind === null) {
			return undefined
		}

		let current = true
		const point = { sheet, row, col }
		const answer: Promise<CardData> =
			kind === "note"
				? session.query("note.get", point)
				: kind === "thread"
					? session.query("thread.get", point)
					: session.query("link.get", point)

		answer.then(
			value => {
				if (current) {
					setRead({ key: id, value })
				}
			},
			() => undefined
		)

		return () => {
			current = false
		}
	}, [session, kind, id, sheet, row, col, version])

	return [read, setRead]
}

export interface SheetAnnotationsOptions {
	grid: SheetGridState
	gridRef: RefObject<SheetGridHandle | null>
	handle: SheetHandle
	canEdit: boolean
	// A text file: it holds no notes or links.
	text: boolean
	// Hears each key pressed in a card: a card's keys reach neither the grid nor the view around it.
	onCardKey?: ((event: KeyboardEvent<HTMLElement>) => void) | undefined
}

export function useSheetAnnotations({ grid, gridRef, handle, canEdit, text, onCardKey }: SheetAnnotationsOptions): SheetBodyExtension {
	const { t } = useTranslation("preview")
	const settings = useOfficeSettings()
	// The untrusted-domain confirmation, mounted once a link is in view (it reads the trusted domains).
	const linkGate = useRef<TrustedLinkGate | null>(null)
	const [linksShown, setLinksShown] = useState(false)
	const [onGate] = useState(() => (gate: TrustedLinkGate | null) => {
		linkGate.current = gate
	})
	// The card shown while the pointer rests on a cell, read-only, and the one opened from the menu or a key, editable.
	const [hovered, setHovered] = useState<Card | null>(null)
	const [opened, setOpened] = useState<OpenedCard | null>(null)
	const openedRef = useLatestRef(opened)
	const lastCard = useRef(0)
	// The opened card's typed text not sent yet and what it is written for, by field, and whether there is any.
	const drafts = useRef(new Map<string, { readonly text: string; readonly over: string | null }>())
	const [unsent, setUnsent] = useState(false)
	// The note's text last sent: leaving its card sends a text once, so a refusal is told once.
	const sentNote = useRef<string | null>(null)
	// The note a card wrote and stayed open after: what its text is written over then.
	const wroteNote = useRef<{ readonly card: number; readonly text: string } | null>(null)
	const [written, setWritten] = useState<{ readonly card: number; readonly text: string } | null>(null)
	// Counts the times a card was left: one left while a save wrote its note closes with it.
	const leaves = useRef(0)
	// Settles with the last note sent: one written meanwhile waits to know what it is written over.
	const noteSent = useRef<Promise<unknown>>(Promise.resolve())
	const [onDraft] = useState(() => (field: string, draft: string | null, over: string | null): void => {
		if (draft === null) {
			drafts.current.delete(field)
		} else {
			drafts.current.set(field, { text: draft, over })
		}

		if (drafts.current.size === 0) {
			sentNote.current = null
		}

		setUnsent(drafts.current.size > 0)
	})
	const [linkAsked, setLinkAsked] = useState<{ link: SheetLink | null; shown: string } | null>(null)
	const [asking, setAsking] = useState<((name: string | null) => void) | null>(null)
	// Aborted once the sheet unmounts: an author-name question still open is dropped, so the next one asks again.
	const authorSignal = useRef<AbortSignal>(AUTHOR_CLOSED)
	const [mac] = useState(isMacPlatform)
	const timers = useRef<{ show: number; hide: number }>({ show: 0, hide: 0 })
	// Links read ahead (on hover, for the active cell) so a Ctrl/Cmd+click opens one inside the click's activation.
	const links = useRef(new Map<string, SheetLink | null>())
	// A followed link's place on another sheet, waiting for that sheet to be on show: stops its frame listener.
	const pendingFollow = useRef<{ stop: (() => void) | null }>({ stop: null })
	const session = handle.session
	const { sheet, selection, layout } = grid
	const version = grid.state.version
	// A merge's notes and links are its first cell's, whichever of its cells is active.
	const active = mergeStart(selection.active, layout === null ? [] : grid.model.merges(layout))
	const activeKind = annotationOf(grid.active.flags)
	const rightToLeft = layout?.rightToLeft ?? false
	const shownCells = layout?.extensions?.shownNotes
	const activeShown = (() => {
		for (let k = 0; shownCells !== undefined && k + 1 < shownCells.length; k += 2)
			if (shownCells[k] === active.row && shownCells[k + 1] === active.col) return true

		return false
	})()

	if (!linksShown && (grid.active.flags & CellFlag.HYPERLINK) !== 0 && !text) {
		setLinksShown(true)
	}

	useEffect(() => {
		const controller = new AbortController()

		authorSignal.current = controller.signal

		return () => {
			controller.abort()
			authorSignal.current = AUTHOR_CLOSED
		}
	}, [])

	// The session writes notes and comments under the documents settings' author name.
	useEffect(() => {
		if (settings.authorName !== null) {
			session.configure({ author: settings.authorName })
		}
	}, [session, settings.authorName])

	const [hoveredRead] = useCardRead(session, hovered, hovered === null ? "" : cardKey(hovered), version)
	const [openedRead, setOpenedRead] = useCardRead(session, opened, opened === null ? "" : openedKey(opened), version)

	// Links read ahead are dropped with every change; the active cell's is read ahead again.
	const activeLinked = (grid.active.flags & CellFlag.HYPERLINK) !== 0 && !text
	const activeRow = active.row
	const activeCol = active.col

	useEffect(() => {
		links.current.clear()
	}, [sheet, version])

	useEffect(() => {
		const known = links.current

		if (!activeLinked) {
			return
		}

		const key = cellKey(sheet, activeRow, activeCol)

		session.query("link.get", { sheet, row: activeRow, col: activeCol }).then(
			link => {
				known.set(key, link)
			},
			() => undefined
		)
	}, [session, sheet, activeRow, activeCol, activeLinked, version])

	useEffect(() => {
		const current = timers.current
		const pending = pendingFollow.current

		return () => {
			window.clearTimeout(current.show)
			window.clearTimeout(current.hide)
			pending.stop?.()
		}
	}, [])

	// Set beside the change's snapshot, so the card is never shown at its old place in the shifted sheet.
	const cardOpen = opened !== null
	const model = grid.model

	useEffect(() => {
		if (!cardOpen) {
			return undefined
		}

		return model.onShift((of, shift) => {
			setOpened(current => (current?.sheet === of ? shifted(current, shift) : current))
		})
	}, [model, cardOpen])

	// A sheet switch closes the hover card; an opened one closes once the selection leaves the cell it was opened from,
	// or stays while it holds unsent text (hidden while its sheet is not on show).
	if (hovered !== null && hovered.sheet !== sheet) {
		setHovered(null)
	}

	if (opened !== null) {
		if (!grid.sheets.some(entry => entry.id === opened.sheet)) {
			setOpened(null)
		} else if (opened.from.sheet !== sheet || opened.from.row !== active.row || opened.from.col !== active.col) {
			setOpened(unsent ? { ...opened, from: { sheet, row: active.row, col: active.col } } : null)
		}
	}

	// What a cell shows, as its tile holds it.
	function textAt(row: number, col: number): string {
		const found = grid.model.entry(sheet, row, col)

		return found === null ? "" : entryText(found.tile, found.entry)
	}

	async function readLink(of: SheetId, row: number, col: number): Promise<SheetLink | null> {
		const key = cellKey(of, row, col)
		const known = links.current.get(key)

		if (known !== undefined) {
			return known
		}

		const link = await session.query("link.get", { sheet: of, row, col }).catch(() => null)

		links.current.set(key, link)

		return link
	}

	function flagsAt(row: number, col: number): number {
		const found = grid.model.entry(sheet, row, col)

		return found === null ? 0 : (found.tile.flags[found.entry] ?? 0)
	}

	function exec(command: SheetCommand): Promise<boolean> {
		void grid.model.intent()

		return grid.model.command(command).then(
			result => result.ok,
			() => false
		)
	}

	// Runs `run` once there is an author name (asked for the first time); resolves with its answer (true when it has
	// none), false, running nothing, when the name was not given.
	function withAuthor(run: () => Promise<boolean> | undefined): Promise<boolean> {
		return ensureAuthorName(
			() =>
				new Promise<string | null>(resolve => {
					setAsking(() => resolve)
				}),
			authorSignal.current
		).then(author => {
			if (author === null) {
				return false
			}

			session.configure({ author })

			return run() ?? true
		})
	}

	// Selects a place in the workbook, on another sheet once that sheet is on show; `arrived` runs once it is selected.
	function goToPlace(place: NonNullable<SheetLink["place"]>, arrived?: () => void): void {
		const pending = pendingFollow.current

		// A newer follow replaces one still waiting.
		pending.stop?.()
		const start = { row: place.range.startRow, col: place.range.startCol }
		const select = (): void => {
			gridRef.current?.goTo(start)

			if (place.range.endRow !== place.range.startRow || place.range.endCol !== place.range.startCol) {
				grid.model.choose({
					active: start,
					anchor: start,
					focus: { row: place.range.endRow, col: place.range.endCol },
					ranges: [place.range]
				})
			}

			arrived?.()
		}

		if (place.sheet === grid.model.getSnapshot().sheet) {
			select()

			return
		}

		grid.model.setSheet(place.sheet)

		const handleRef = gridRef.current

		if (handleRef === null) {
			return
		}

		// Once the sheet is on show (its layout read, a frame drawn), its place is selected. setSheet shows it at
		// once, so another sheet on show means the user went elsewhere first (or the sheet is gone): the follow is
		// dropped, never a late jump when the sheet is opened by hand.
		let off = (): void => undefined
		const stop = (): void => {
			off()

			if (pending.stop === stop) {
				pending.stop = null
			}
		}

		off = handleRef.onFrame(() => {
			if (grid.model.getSnapshot().sheet !== place.sheet) {
				stop()
			} else if (grid.model.layout(place.sheet) !== null) {
				stop()
				select()
			}
		})
		pending.stop = stop
	}

	// Following a link: its place in the workbook, or its address through the policy and the trust confirmation.
	function follow(link: SheetLink | null): void {
		const action = linkAction(link)

		switch (action.kind) {
			case "open": {
				const gate = linkGate.current

				// The confirmation is not there to ask: it is mounted for the next try, and nothing opens unasked.
				if (gate === null) {
					setLinksShown(true)

					return
				}

				if (!gate.intercept(action.href)) {
					window.open(action.href, "_blank", "noopener,noreferrer")
				}

				return
			}
			case "go":
				goToPlace(action.place)

				return
			case "blocked":
				toast.error(t("previewSheetLinkBlocked"))

				return
			case "nowhere":
				toast.error(t("previewSheetLinkNowhere"))

				return
			case "unknown":
				return
		}
	}

	// Brings the opened card into view and gives it the keyboard.
	function goToCard(card: OpenedCard): void {
		goToPlace({ sheet: card.sheet, range: { startRow: card.row, startCol: card.col, endRow: card.row, endCol: card.col } }, () => {
			setOpened(shown => (shown?.id === card.id ? { ...shown, asked: shown.asked + 1 } : shown))
		})
	}

	// A card in view stays as it is: the field typed in keeps the keyboard.
	function showUnsent(): void {
		const card = openedRef.current

		if (
			card !== null &&
			(card.sheet !== grid.model.getSnapshot().sheet || gridRef.current?.cellRect({ row: card.row, col: card.col }) === null)
		) {
			goToCard(card)
		}
	}

	// Opens a card over `at` (the active cell or a link's, Ctrl/Cmd+clicked). One open elsewhere with unsent text
	// stays the open one, brought into view. A card asked for again takes the keyboard.
	function open(kind: AnnotationKind, at: { readonly row: number; readonly col: number } = active): void {
		const next: Card = { kind, sheet, row: at.row, col: at.col }
		const current = openedRef.current
		const again = current !== null && cardKey(current) === cardKey(next)

		window.clearTimeout(timers.current.show)

		if (current !== null && !again && drafts.current.size > 0) {
			goToCard(current)

			return
		}

		lastCard.current++
		setHovered(null)
		setOpened({
			...next,
			id: again ? current.id : lastCard.current,
			asked: again ? current.asked + 1 : 0,
			gone: again ? current.gone : [],
			from: { sheet, row: active.row, col: active.col }
		})
	}

	// Writes a note over the one its field opened on, refused once its cell holds another (a sort or shifted cells moved
	// it); its card closes once it was written, unless its text was changed since or another card is open. `keep`: written
	// by a save while it is being typed in, so it stays open too, for what is typed next not to go into the cell.
	function saveNote(card: OpenedCard, value: string, over: string | null, keep = false): Promise<boolean> {
		sentNote.current = value

		const left = leaves.current

		const earlier = noteSent.current
		const answer = withAuthor(() =>
			earlier.then(() => {
				const replaces = wroteNote.current?.card === card.id ? wroteNote.current.text : over

				return exec({ type: "note.set", sheet: card.sheet, row: card.row, col: card.col, text: value, replaces })
			})
		).then(done => {
			if (done) {
				const [field, draft] = [...drafts.current][0] ?? []

				wroteNote.current = { card: card.id, text: value }
				setWritten(wroteNote.current)

				if (field !== undefined && draft?.text === value && keep && left === leaves.current) {
					onDraft(field, null, null)
				} else if (draft === undefined || draft.text === value) {
					setOpened(current => (current?.id === card.id ? null : current))
				}
			}

			return done
		})

		noteSent.current = answer.catch(() => undefined)

		return answer
	}

	// Closes the opened card, its text with it, when it is over a selected cell: what it shows was deleted.
	function closeSelected(kind: AnnotationKind): void {
		setOpened(current =>
			current?.kind === kind && current.sheet === sheet && selectionContains(selection, current.row, current.col) ? null : current
		)
	}

	function deleteNotes(): void {
		void exec({ type: "note.delete", sheet, ranges: selection.ranges }).then(deleted => {
			if (deleted) {
				closeSelected("note")
			}
		})
	}

	// A press on the grid or a move of the selection leaves the opened card: a changed note is written, as Excel ends
	// one, unless its cell was deleted and another one is at its place. A comment waits to be posted. `keep`: written for a
	// save, the card not left.
	function leaveNote(keep = false): Promise<unknown> {
		const [draft] = drafts.current.values()

		if (!keep) {
			leaves.current++
		}

		return opened?.kind === "note" && opened.gone.length === 0 && draft !== undefined && draft.text !== sentNote.current
			? saveNote(opened, draft.text, draft.over, keep)
			: Promise.resolve()
	}

	// Whether a card holds text not in the workbook, read as it is now: a note just written is in it.
	function holdsUnsent(): boolean {
		const wrote = wroteNote.current
		const shown = openedRef.current

		return [...drafts.current.values()].some(draft => wrote === null || wrote.card !== shown?.id || draft.text !== wrote.text)
	}

	// Replies to the thread its field opened on, or starts one; refused once the card's cell holds another. Resolves
	// whether it was written, for a new thread once the card shows it.
	function postComment(card: OpenedCard, value: string, repliesTo: string | null): Promise<boolean> {
		const point = { sheet: card.sheet, row: card.row, col: card.col }

		return withAuthor(() => exec({ type: "thread.add", ...point, text: value, repliesTo })).then(posted => {
			if (!posted || repliesTo !== null) {
				return posted
			}

			const key = openedKey(card)

			return session.query("thread.get", point).then(
				read => {
					setOpenedRead(current => (current?.key === key ? { key, value: read } : current))

					return true
				},
				() => true
			)
		})
	}

	function hide(): void {
		window.clearTimeout(timers.current.show)
		window.clearTimeout(timers.current.hide)
		timers.current.hide = window.setTimeout(() => {
			setHovered(null)
		}, HOVER_HIDE_MS)
	}

	function hoverOn(row: number, col: number): void {
		const flags = flagsAt(row, col)
		const kind = annotationOf(flags)

		window.clearTimeout(timers.current.show)

		if (kind === null || text) {
			hide()

			return
		}

		window.clearTimeout(timers.current.hide)

		// Also under a note or comment, whose card is the one shown.
		if ((flags & CellFlag.HYPERLINK) !== 0) {
			setLinksShown(true)
			void readLink(sheet, row, col)
		}

		timers.current.show = window.setTimeout(() => {
			if (openedRef.current?.sheet !== sheet) {
				setHovered({ kind, sheet, row, col })
			}
		}, HOVER_SHOW_MS)
	}

	function pointer(event: SheetCellPointer): SheetCellPointerResult {
		if (event.kind === "leave") {
			hide()

			return undefined
		}

		if (event.kind === "hover") {
			hoverOn(event.row, event.col)

			return undefined
		}

		const flags = flagsAt(event.row, event.col)

		if (!event.editing && (flags & CellFlag.HYPERLINK) !== 0 && followsLink(event, mac)) {
			setLinksShown(true)

			const known = links.current.get(cellKey(sheet, event.row, event.col))

			// Read ahead on hover: opened inside the click. Otherwise read first (a pop-up blocker may hold a web link: the
			// card then offers it).
			if (known !== undefined) {
				follow(known)
			} else {
				void readLink(sheet, event.row, event.col).then(link => {
					if (linkAction(link).kind === "open") {
						open("link", { row: event.row, col: event.col })
					} else {
						follow(link)
					}
				})
			}

			return true
		}

		// A press closes an opened card, unless it holds unsent text; a tap shows its cell's card, or closes the one shown
		// (touch has no hover).
		if (opened?.sheet === sheet) {
			if (unsent) {
				void leaveNote()
			} else {
				setOpened(null)
			}
		} else if (event.pointerType === "touch") {
			const kind = text ? null : annotationOf(flags)

			setHovered(kind === null ? null : { kind, sheet, row: event.row, col: event.col })
		}

		return false
	}

	const leaveNoteRef = useLatestRef(leaveNote)

	useEffect(() => {
		void leaveNoteRef.current()
	}, [leaveNoteRef, sheet, activeRow, activeCol])

	const pointerRef = useLatestRef(pointer)
	const [gridExtension] = useState<SheetGridExtension>(() => ({
		id: "annotations",
		decorators: ANNOTATION_DECORATORS,
		pointer: event => pointerRef.current(event)
	}))

	function askLink(): void {
		void readLink(sheet, active.row, active.col).then(link => {
			setLinkAsked({ link: link?.formula === true ? null : link, shown: grid.active.text })
		})
	}

	// An edited link keeps the cells it covers (Excel edits the whole link); a new one goes on the selection.
	function applyLink(request: LinkRequest): void {
		const edited = linkAsked?.link?.range ?? null

		void exec({
			type: "link.set",
			sheet,
			ranges: edited === null ? selection.ranges : [edited],
			target: request.target,
			...(request.text !== undefined && { text: request.text }),
			...(request.tooltip !== undefined && { tooltip: request.tooltip })
		})
	}

	function shortcut(key: SheetShortcut): boolean {
		if (text) {
			return false
		}

		if (key === "hyperlink") {
			if (canEdit) {
				askLink()
			}

			return true
		}

		if (key === "note") {
			if (activeKind === "thread") {
				open("thread")
			} else if (activeKind === "note") {
				open("note")
			} else if (canEdit) {
				void withAuthor(() => {
					open("note")
				})
			}

			return true
		}

		return false
	}

	const unhover = (): void => {
		setHovered(null)
	}
	// The opened card gives the keyboard back to the grid.
	const close = (): void => {
		gridRef.current?.focus()
		setOpened(null)
	}
	// The opened card stays while its sheet is not on show (it holds unsent text), hidden; the pointer's shows there.
	const cards: { readonly key: string; readonly card: Card; readonly read: CardRead | null; readonly opened: boolean }[] = [
		...(opened === null ? [] : [{ key: openedKey(opened), card: opened, read: openedRead, opened: true }]),
		...(hovered === null || opened?.sheet === sheet ? [] : [{ key: cardKey(hovered), card: hovered, read: hoveredRead, opened: false }])
	]

	if (text) {
		return { id: "annotations" }
	}

	const linked = activeLinked

	return {
		id: "annotations",
		unsent,
		// The last note sent may still be waiting to be written, also when nothing is left to send.
		settle: () => {
			void leaveNote(true)

			return noteSent.current.then(holdsUnsent)
		},
		showUnsent,
		grid: gridExtension,
		ribbon: canEdit
			? {
					...(activeKind === "thread" || activeKind === "note"
						? {}
						: {
								newComment: () => {
									void withAuthor(() => {
										open("thread")
									})
								}
							}),
					...(activeKind === "thread"
						? {}
						: {
								note: {
									exists: activeKind === "note",
									shown: activeShown,
									toggle: () => {
										void exec({ type: "note.show", sheet, row: active.row, col: active.col, shown: !activeShown })
									},
									remove: deleteNotes
								}
							})
				}
			: {},
		overlay: (
			<>
				<ShownNotes
					gridRef={gridRef}
					session={session}
					sheet={sheet}
					cells={shownCells}
					version={version}
					rightToLeft={rightToLeft}
				/>
				{cards.map(entry => (
					<AnnotationCard
						key={entry.key}
						card={entry.card}
						loaded={entry.read?.key === entry.key}
						shown={entry.read?.key === entry.key ? entry.read.value : null}
						written={entry.opened && written?.card === opened?.id ? (written?.text ?? null) : null}
						opened={entry.opened}
						asked={entry.opened ? (opened?.asked ?? 0) : 0}
						hidden={entry.card.sheet !== sheet}
						gridRef={gridRef}
						rightToLeft={rightToLeft}
						sheets={grid.sheets}
						authorName={settings.authorName}
						mac={mac}
						// By its own sheet: a chart sheet on show takes no edit, and a hidden card keeps its field.
						canEdit={entry.card.sheet === sheet ? canEdit : structureEditable({ ...grid, sheet: entry.card.sheet })}
						onPointerEnter={() => {
							window.clearTimeout(timers.current.hide)
						}}
						onPointerLeave={hide}
						onKey={onCardKey}
						onClose={entry.opened ? close : unhover}
						onDraft={onDraft}
						onSaveNote={(value, over) => (opened === null ? Promise.resolve(false) : saveNote(opened, value, over))}
						onPostComment={(value, repliesTo) =>
							opened === null ? Promise.resolve(false) : postComment(opened, value, repliesTo)
						}
						onFollow={follow}
						onEditLink={(card, link) => {
							setLinkAsked({ link, shown: textAt(card.row, card.col) })
						}}
						exec={exec}
					/>
				))}
			</>
		),
		menuItems: (
			<>
				{activeKind === "thread" ? (
					<ContextMenuItem
						onClick={() => {
							open("thread")
						}}
					>
						{t("previewSheetCommentShow")}
					</ContextMenuItem>
				) : null}
				{canEdit && activeKind !== "thread" && activeKind !== "note" ? (
					<>
						<ContextMenuItem
							onClick={() => {
								void withAuthor(() => {
									open("thread")
								})
							}}
						>
							{t("previewSheetCommentNew")}
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() => {
								void withAuthor(() => {
									open("note")
								})
							}}
						>
							{t("previewSheetNoteInsert")}
						</ContextMenuItem>
					</>
				) : null}
				{canEdit && activeKind === "note" ? (
					<>
						<ContextMenuItem
							onClick={() => {
								open("note")
							}}
						>
							{t("previewSheetNoteEdit")}
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() => {
								void exec({ type: "note.show", sheet, row: active.row, col: active.col, shown: !activeShown })
							}}
						>
							{activeShown ? t("previewSheetNoteHide") : t("previewSheetNoteShow")}
						</ContextMenuItem>
						<ContextMenuItem onClick={deleteNotes}>{t("previewSheetNoteDelete")}</ContextMenuItem>
					</>
				) : null}
				{canEdit && activeKind === "thread" ? (
					<ContextMenuItem
						onClick={() => {
							void session.query("thread.get", { sheet, row: active.row, col: active.col }).then(thread => {
								const root = thread?.comments[0]?.id

								if (root !== undefined) {
									void exec({ type: "thread.delete", sheet, id: root }).then(deleted => {
										if (deleted) {
											closeSelected("thread")
										}
									})
								}
							})
						}}
					>
						{t("previewSheetCommentDeleteThread")}
					</ContextMenuItem>
				) : null}
				{linked ? (
					<ContextMenuItem
						onClick={() => {
							follow(links.current.get(cellKey(sheet, active.row, active.col)) ?? null)
						}}
					>
						{t("previewSheetLinkOpen")}
					</ContextMenuItem>
				) : null}
				{canEdit ? (
					<ContextMenuItem onClick={askLink}>{linked ? t("previewSheetLinkEdit") : t("previewSheetLinkInsert")}</ContextMenuItem>
				) : null}
				{canEdit && linked ? (
					<ContextMenuItem
						onClick={() => {
							void exec({ type: "link.remove", sheet, ranges: selection.ranges })
						}}
					>
						{t("previewSheetLinkRemove")}
					</ContextMenuItem>
				) : null}
			</>
		),
		dialogs: (
			<>
				<LinkDialog
					open={linkAsked !== null}
					link={linkAsked?.link ?? null}
					shown={linkAsked?.shown ?? ""}
					sheets={grid.sheets}
					sheet={sheet}
					onClose={() => {
						setLinkAsked(null)
						// The keyboard goes back to the grid, which opened the dialog (Ctrl/Cmd+K or a card).
						gridRef.current?.focus()
					}}
					onApply={applyLink}
				/>
				<AuthorNameDialog
					open={asking !== null}
					pending={false}
					initialValue={settings.authorName}
					onOpenChange={next => {
						if (!next) {
							asking?.(null)
							setAsking(null)
						}
					}}
					onSubmit={name => {
						asking?.(name)
						setAsking(null)
					}}
				/>
				{linksShown ? <LinkTrustGate onGate={onGate} /> : null}
			</>
		),
		shortcut
	}
}
