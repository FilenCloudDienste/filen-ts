import type { SheetCommand, SheetId } from "../../sheet/protocol"
import type { SheetChangeSink, SheetEditStep } from "../../sheet/registry"
import { XmlEditor, decodeUtf8, type XmlDocument } from "../../xml/index"
import type { XlsxDocument } from "../edit/document"
import type { SheetStore } from "../model/store"
import { validAnchor, type DrawingAnchor } from "./anchor"
import { anchorsOf, writePlacement } from "./edit"
import { anchorBox, axisPositions, boxAnchor, type AnchorBox } from "./geometry"
import type { DrawingPartRecord } from "./read"
import { DRAWING_TYPE, drawingStore, type DrawingStore } from "./store"
import { DrawingWrites } from "./writes"

// Objects between two cells that do not size with them (editAs "oneCell" and "absolute", ECMA-376 Part 1 §20.5.3.1):
// their anchor says their size through the rows and columns they cover, so an edit that changes how high or wide those
// are writes the anchor again, for the box the object had (an absolute one's place too). The edits of a history group have
// them written once, as the group commits.

// EMU a box may differ by for rounding alone.
const ROUNDING = 4

interface Kept {
	// The drawing the boxes were read from, and how many objects it had.
	readonly drawing: XmlDocument
	readonly count: number
	// The boxes of the objects that keep their size, by key.
	readonly boxes: ReadonlyMap<number, AnchorBox>
	// What the sheet's sizes come from beside its store's rows.
	readonly sources: readonly unknown[]
}

type KeptAnchor = Extract<DrawingAnchor, { mode: "twoCell" }>

// Office 2010's copy of a form control, placed as the control itself is (its VML shape and its entry in the sheet).
const CONTROL_COPY = /<[\w.-]*:?compatExt\b[^>]*\bspid\s*=/

const keptAnchors = new WeakMap<XmlDocument, ReadonlyMap<number, KeptAnchor>>()

// The anchors of a drawing's objects that keep their size, by key.
function anchorsKept(drawing: DrawingPartRecord | null): ReadonlyMap<number, KeptAnchor> {
	if (drawing === null) return new Map()

	let kept = keptAnchors.get(drawing.document)

	if (kept === undefined) {
		const found = new Map<number, KeptAnchor>()

		for (const { key, node, anchor } of drawing.objects)
			if (anchor?.mode === "twoCell" && anchor.editAs !== "twoCell" && !CONTROL_COPY.test(decodeUtf8(drawing.document.raw(node))))
				found.set(key, anchor)

		kept = found
		keptAnchors.set(drawing.document, kept)
	}

	return kept
}

// What a sheet's row and column sizes come from beside its store's rows: all the same, none of these changed.
function sourcesOf(document: XlsxDocument, sheet: SheetId): readonly unknown[] {
	const model = document.model(sheet)

	return [model?.cols, model?.rowRuns, model?.format]
}

function versionOf(document: XlsxDocument, sheet: SheetId): number | undefined {
	return (document.model(sheet)?.store as SheetStore | undefined)?.version
}

function same(a: readonly unknown[], b: readonly unknown[]): boolean {
	return a.every((value, k) => value === b[k])
}

function differs(a: number, b: number): boolean {
	return Math.abs(a - b) > ROUNDING
}

// Writes the anchors of a sheet's objects whose box changed: the bytes of the drawing as it now is, 0 when none did.
function restore(document: XlsxDocument, store: DrawingStore, sheet: SheetId, kept: Kept, writes: DrawingWrites): number {
	const drawing = store.drawing(sheet)

	if (drawing === null || drawing.objects.length !== kept.count) return 0

	const layout = document.axisLayouts(sheet)
	const rows = axisPositions(layout.rows)
	const cols = axisPositions(layout.cols)
	const editor = new XmlEditor(drawing.document)
	const anchors = anchorsKept(drawing)
	let changed = false

	for (const [key, was] of kept.boxes) {
		const object = drawing.objects[key]
		const anchor = anchors.get(key)

		if (object === undefined || anchor === undefined) continue

		const now = anchorBox(anchor, rows, cols)
		const placed = anchor.editAs === "absolute" ? was : now
		// An object that had no height or width (every row under it hidden) has none to keep.
		const box = { x: placed.x, y: placed.y, cx: was.cx === 0 ? now.cx : was.cx, cy: was.cy === 0 ? now.cy : was.cy }

		if (!differs(box.x, now.x) && !differs(box.y, now.y) && !differs(box.cx, now.cx) && !differs(box.cy, now.cy)) continue

		const next = boxAnchor(anchor, box, rows, cols) as KeptAnchor
		const written = anchor.editAs === "absolute" ? next : { ...next, from: anchor.from }

		if (!validAnchor(written)) continue

		for (const node of anchorsOf(drawing.document, object))
			if (drawing.document.localName(node) === "twoCellAnchor")
				changed = writePlacement(drawing.document, editor, node, written) || changed
	}

	if (!changed) return 0

	const bytes = editor.serialize()

	writes.setPart(drawing.part, DRAWING_TYPE, bytes)

	return bytes.length
}

// The commands that name, add, copy or remove a drawing's objects.
const OBJECT_COMMANDS = /^(?:drawing|chart|formControl|slicer|timeline|pivot|table)\.|^sheet\.duplicate$/

export type SizedStep = (step: SheetEditStep, layouts: ReadonlySet<SheetId>) => SheetEditStep

export class KeptSizes {
	private readonly document: XlsxDocument
	private readonly store: DrawingStore
	// The boxes on each sheet that has any, until its layout changes.
	private readonly boxes = new Map<SheetId, Kept>()
	// Sheets whose sizes a history group changed: their anchors are written once, for the boxes from before it.
	private readonly waiting = new Map<SheetId, Kept>()
	// Sheets whose anchors were written since the group opened.
	private readonly placed = new Set<SheetId>()
	private written = 0

	constructor(document: XlsxDocument) {
		this.document = document
		this.store = drawingStore(document.workbook)
	}

	// Bytes of the drawings written since last asked: they count in no step's own, so they refuse no edit.
	takeWritten(): number {
		const { written } = this

		this.written = 0

		return written
	}

	private boxesOn(sheet: SheetId): Kept | null {
		const drawing = this.store.drawing(sheet)
		const anchors = anchorsKept(drawing)

		if (drawing === null || anchors.size === 0) return null

		const sources = sourcesOf(this.document, sheet)
		const held = this.boxes.get(sheet)

		if (held?.drawing === drawing.document && same(held.sources, sources)) return held

		const layout = this.document.axisLayouts(
			sheet,
			[...anchors.values()].reduce((last, anchor) => Math.max(last, anchor.to.row), 0)
		)
		const rows = axisPositions(layout.rows)
		const cols = axisPositions(layout.cols)
		const boxes = new Map<number, AnchorBox>()

		for (const [key, anchor] of anchors) boxes.set(key, anchorBox(anchor, rows, cols))

		const kept: Kept = { drawing: drawing.document, count: drawing.objects.length, boxes, sources }

		this.boxes.set(sheet, kept)

		return kept
	}

	// Called before an edit: what adds the anchors it asks for to its step (`layouts`: the sheets whose layout it changed),
	// null when no object keeps its size. While `grouped` they wait for place(). A drawing that does not read is left alone.
	async before(command: SheetCommand, grouped: boolean): Promise<SizedStep | null> {
		const { document, store } = this

		if ("sheet" in command && document.entry(command.sheet)?.kind === "worksheet")
			await store.load(document, command.sheet).catch(() => undefined)

		const sheets: { sheet: SheetId; kept: Kept; version: number | undefined; sources: readonly unknown[] }[] = []

		for (const { id } of document.workbook.sheets) {
			if (!store.loaded(id) || !document.isReady(id)) continue

			const kept = this.waiting.get(id) ?? this.boxesOn(id)

			if (kept !== null) sheets.push({ sheet: id, kept, version: versionOf(document, id), sources: sourcesOf(document, id) })
		}

		if (sheets.length === 0) return null

		const type: string = command.type

		return (step, layouts) => {
			const changed: [SheetId, Kept][] = []

			for (const { sheet, kept, version, sources } of sheets) {
				if (!layouts.has(sheet) || !document.isReady(sheet)) continue

				this.boxes.delete(sheet)

				// Cells shifted alone move objects past rows and columns of other sizes; else an anchor changed without a size
				// is the edit's own.
				if (type !== "cells.shift" && version === versionOf(document, sheet) && same(sources, sourcesOf(document, sheet))) continue

				changed.push([sheet, kept])
			}

			if (grouped) {
				for (const [sheet, kept] of changed) this.waiting.set(sheet, kept)

				return step
			}

			const writes = this.write(changed)

			if (writes === null) return step

			return {
				bytes: step.bytes,
				undo: async changes => {
					writes.undo()
					await step.undo(changes)
				},
				redo: async changes => {
					await step.redo(changes)
					writes.redo()
				}
			}
		}
	}

	private write(sheets: Iterable<[SheetId, Kept]>): DrawingWrites | null {
		const writes = new DrawingWrites(this.document.workbook)
		let written = 0

		for (const [sheet, kept] of sheets)
			if (this.document.isReady(sheet)) written += restore(this.document, this.store, sheet, kept, writes)

		this.written += written

		return written === 0 ? null : writes
	}

	// The step of the anchors that waited, null for none: ahead of a `command` that works on objects, or (no command) as
	// the group commits or is saved, which reports every sheet it wrote them on.
	place(command: SheetCommand | null, changes: SheetChangeSink): SheetEditStep | null {
		if (command !== null && !OBJECT_COMMANDS.test(command.type)) return null

		const sheets = [...this.waiting.keys()]
		const writes = this.write(this.waiting)

		this.waiting.clear()

		if (writes !== null) for (const sheet of sheets) this.placed.add(sheet)

		for (const sheet of this.placed) changes.layout(sheet)

		if (command === null) this.placed.clear()
		if (writes === null) return null

		const report = (sink: SheetChangeSink): void => {
			for (const sheet of sheets) sink.layout(sheet)
		}

		return { ...writes.step(report), bytes: 0 }
	}

	// Steps are undone or redone: the boxes are read again. `group`: the open group's own, all of them.
	forget(group: boolean): void {
		this.boxes.clear()

		if (!group) return

		this.waiting.clear()
		this.placed.clear()
	}
}
