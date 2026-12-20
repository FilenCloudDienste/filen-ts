import { useState, useSyncExternalStore } from "react"
import type { SheetCommand, SheetId, SheetPasteSpecial, SheetRange } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import type { DocxPainterState } from "@/features/preview/components/docxEditor.logic"

// Excel's and Calc's Format Painter (Clone Formatting) for cells: a click picks up the selection's cell formats, the
// next selection let go takes them (Paste Special's formats, repeated over a larger selection) and the painter goes
// off; a double click keeps it on until clicked again or Esc. The picked-up cells show the copy's moving border, as
// Excel shows it; a copy, an edit, undo, redo or Esc that ends that border ends the painter as it goes.

const FORMATS: SheetPasteSpecial = { paste: "formats", operation: "none", skipBlanks: false, transpose: false }

// What the painter reads from and writes to: the grid's selection, the session's copy and the copy's border.
export interface SheetPainterHost {
	// The sheet shown and its selection's last range; null when there is nothing to pick up or paint.
	selection(): { readonly sheet: SheetId; readonly range: SheetRange; readonly ranges: number } | null
	// True while a cell's entry is open: a press then points (a formula's reference) or commits, and paints nothing.
	entryOpen(): boolean
	// The session's copy of the cells, held there without its text (a paint names it by its clip id alone); null when
	// it was refused.
	copy(sheet: SheetId, range: SheetRange): Promise<number | null>
	showClip(clip: number, sheet: SheetId, range: SheetRange): void
	// The id of the copy whose border shows, undefined when none does.
	shownClip(): number | undefined
	hideClip(): void
	// Calls `listener` whenever the border shows another copy or none; returns the detach.
	onClip(listener: () => void): () => void
	run(command: SheetCommand): void
}

interface Held {
	readonly clip: number
	readonly sticky: boolean
}

export class SheetFormatPainter {
	private held: Held | null = null
	private mode: DocxPainterState = "off"
	// Bumped by every copy and cancel: a copy answered after a newer one, or after a cancel, is dropped.
	private generation = 0
	private readonly listeners = new Set<() => void>()
	private readonly host: SheetPainterHost
	// The border's changes are heard only while someone shows the painter's state; paint() checks the border itself.
	private unclip: (() => void) | null = null

	constructor(host: SheetPainterHost) {
		this.host = host
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener)
		this.unclip ??= this.host.onClip(this.clipChanged)

		return () => {
			this.listeners.delete(listener)

			if (this.listeners.size === 0 && this.unclip !== null) {
				this.unclip()
				this.unclip = null
			}
		}
	}

	// The border gone, or round another copy: the painter is off.
	private clipChanged = (): void => {
		if (this.held !== null && this.host.shownClip() !== this.held.clip) this.set(null)
	}

	getSnapshot = (): DocxPainterState => this.mode

	private set(held: Held | null): void {
		this.held = held
		this.mode = held === null ? "off" : held.sticky ? "sticky" : "once"

		for (const listener of this.listeners) listener()
	}

	// The painter on: the selection's formats picked up. "tooLarge" when the session refused the copy.
	async copy(sticky: boolean): Promise<"done" | "tooLarge"> {
		const selected = this.host.selection()

		if (selected === null) return "done"

		const generation = ++this.generation
		const clip = await this.host.copy(selected.sheet, selected.range)

		if (generation !== this.generation) return "done"

		if (clip === null) {
			this.set(null)

			return "tooLarge"
		}

		this.set({ clip, sticky })
		this.host.showClip(clip, selected.sheet, selected.range)

		return "done"
	}

	// The painter off, and its border gone.
	cancel(): void {
		this.generation++

		const held = this.held

		if (held === null) return

		this.set(null)

		if (this.host.shownClip() === held.clip) this.host.hideClip()
	}

	// A selection let go: painted with the formats held. False when the painter is off (or its copy ended), or an
	// entry is open.
	paint(): boolean {
		const held = this.held

		if (held === null || this.host.entryOpen()) return false

		if (this.host.shownClip() !== held.clip) {
			this.set(null)

			return false
		}

		const selected = this.host.selection()

		if (selected === null) return false

		const { sheet, range } = selected
		const area = selected.ranges === 1 && (range.endRow > range.startRow || range.endCol > range.startCol) ? { target: range } : {}

		this.host.run({
			type: "clipboard.paste",
			sheet,
			at: { row: range.startRow, col: range.startCol },
			clip: held.clip,
			...area,
			special: FORMATS
		})

		if (!held.sticky) this.cancel()

		return true
	}
}

// The grid's key, before its own handling: Esc ends the painter first, and is taken as the grid's own Esc is, so the
// view around the grid (a dialog) does not hear it. True when taken.
export function painterEscape(
	painter: SheetFormatPainter,
	event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "preventDefault" | "stopPropagation">
): boolean {
	if (event.key !== "Escape" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || painter.getSnapshot() === "off") {
		return false
	}

	event.preventDefault()
	event.stopPropagation()
	painter.cancel()

	return true
}

function hostOf(model: SheetGridModel): SheetPainterHost {
	return {
		selection: () => {
			const { sheet, selection } = model.getSnapshot()
			const range = selection.ranges[selection.ranges.length - 1]

			return range === undefined || model.cellless() ? null : { sheet, range, ranges: selection.ranges.length }
		},
		entryOpen: () => model.getSnapshot().editing !== null,
		copy: (sheet, range) =>
			model.session.query("copy", { sheet, range, cut: false, text: false }).then(
				answer => ("refused" in answer ? null : answer.clip),
				() => null
			),
		showClip: (clip, sheet, range) => {
			model.setClip({ id: clip, sheet, range, cut: false })
		},
		shownClip: () => model.clipMark()?.id,
		hideClip: () => {
			model.cancelClip()
		},
		onClip: listener => model.onClip(listener),
		run: command => {
			void model.intent()
			void model.command(command)
		}
	}
}

// The grid's Format Painter, one for the view's model.
export function useSheetFormatPainter(model: SheetGridModel): SheetFormatPainter {
	const [painter] = useState(() => new SheetFormatPainter(hostOf(model)))

	return painter
}

// The painter's state ("off", "once", "sticky"), for the ribbon's button.
export function usePainterState(painter: SheetFormatPainter): DocxPainterState {
	return useSyncExternalStore(painter.subscribe, painter.getSnapshot, painter.getSnapshot)
}
