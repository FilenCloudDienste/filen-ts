import { CELL_ROTATIONS, SCHEMES, UNWRITABLE, fieldElement, labelAttributes } from "../../odp/write/forms"
import { odpWritesAction } from "../../odp/write/emit/shape"
import { odpWritesLink } from "../../odp/write/emit/text"
import { resourceFillChanges } from "../../odp/write/resources"
import { baseRunProps, bodyChanges, hexColor, paragraphAttributes, runAttributes, styleChanges } from "../../odp/write/styles"
import {
	refused,
	type Action,
	type Deck,
	type FillProps,
	type ParaProps,
	type Refused,
	type ShapeNode,
	type ShapeRef,
	type TableModel,
	type TextBody
} from "../model"
import { notesTarget } from "../notes"
import { isRefused } from "../refusal"
import { findShape, sameDigest } from "./changes"
import type { DeckOp, PastedShape } from "./ops"

// What a user's op sets that the ODP writer cannot write, judged by its own mapping before the op is applied: once in the
// model it refuses every save. Only what the op sets anew is judged: a value the body or shape already has came
// from the file and stays editable. Undo and redo restore a state the deck had and are not judged.

// The fit a layout found for a body, never written.
const FIT: ReadonlySet<string> = new Set(["fontScale", "lineSpacingReduction"])

// A shape's actions and a text link ODF has no form for.
export function odpActionsRefusal(actions: {
	readonly click?: Action | undefined
	readonly hover?: Action | undefined
}): Refused | undefined {
	const { click, hover } = actions

	if (hover !== undefined) return refused("unsupported", "a hover action")

	return click === undefined || odpWritesAction(click) ? undefined : refused("unsupported", `a ${click.kind} action`)
}

export function odpLinkRefusal(link: Action): Refused | undefined {
	return odpWritesLink(link) ? undefined : refused("unsupported", `a text link of kind ${link.kind}`)
}

function labelRefusal(pPr: ParaProps): Refused | undefined {
	if (pPr.bullet?.kind === "autoNum" && !SCHEMES.has(pPr.bullet.scheme)) return refused("unsupported", `numbering ${pPr.bullet.scheme}`)

	const attributes = labelAttributes(pPr)

	return isRefused(attributes) ? attributes : undefined
}

// Each paragraph, list label, run, link and field of `body` the writer refuses.
function* unheldText(body: TextBody): Generator<Refused> {
	for (const paragraph of body.paragraphs) {
		const own = paragraphAttributes(paragraph.pPr, undefined)
		const label = labelRefusal(paragraph.pPr)
		const base = runAttributes(baseRunProps(paragraph))

		if (isRefused(own)) yield own
		if (label !== undefined) yield label
		if (isRefused(base)) yield base

		for (const run of paragraph.runs) {
			if (run.kind === "opaque") continue

			const link = run.rPr.hlinkClick === undefined ? undefined : odpLinkRefusal(run.rPr.hlinkClick)
			const attributes = runAttributes(run.rPr)

			if (link !== undefined) yield link
			if (isRefused(attributes)) yield attributes
			if (run.kind === "fld" && fieldElement(run.type) === undefined) yield refused("unsupported", `field ${run.type}`)
			if (run.kind !== "br" && UNWRITABLE.test(run.text)) yield refused("unsupported", "a character text cannot hold")
		}
	}
}

function textRefusal(body: TextBody, current: TextBody | undefined): Refused | undefined {
	let held: Set<string | undefined> | undefined

	for (const unheld of unheldText(body)) {
		held ??= new Set(current === undefined ? [] : Array.from(unheldText(current), each => each.detail))

		if (!held.has(unheld.detail)) return unheld
	}

	return undefined
}

function areaRefusal(bodyPr: TextBody["bodyPr"], current: TextBody["bodyPr"] | undefined): Refused | undefined {
	const unheld = bodyChanges(styleChanges(), bodyPr)

	return unheld === undefined || sameDigest(bodyPr, current) ? undefined : unheld
}

function bodyRefusal(body: TextBody, current: TextBody | undefined): Refused | undefined {
	return areaRefusal(body.bodyPr, current?.bodyPr) ?? textRefusal(body, current)
}

// A cell's text area is its cell's properties (setCellProps): its body has no form for one of its own.
function cellRefusal(body: TextBody, current: TextBody | undefined): Refused | undefined {
	for (const [key, value] of Object.entries(body.bodyPr))
		if (!FIT.has(key) && !sameDigest(value, (current?.bodyPr as Record<string, unknown> | undefined)?.[key]))
			return refused("unsupported", `${key} of a table cell's text`)

	return textRefusal(body, current)
}

// A table's cell fill no save writes as it is from the model alone: a pattern or a picture, a colour or a gradient ODF
// holds only nearly.
export function odpCellFillRefusal(table: TableModel): Refused | undefined {
	return firstRefusal(table.rows, row =>
		firstRefusal(row.cells, ({ props, hMerge, vMerge }) => {
			return hMerge === true || vMerge === true ? undefined : fillRefusal(props?.fill)
		})
	)
}

function fillRefusal(fill: FillProps | "none" | undefined): Refused | undefined {
	if (fill === undefined || fill === "none") return undefined
	if (fill.kind !== "solid" && fill.kind !== "gradient") return refused("unsupported", `a ${fill.kind} cell fill`)

	const colors = fill.kind === "solid" ? [fill.color] : fill.stops.map(stop => stop.color)
	const unheld = firstRefusal(colors, color => {
		const written = hexColor(color)

		return isRefused(written) ? written : undefined
	})
	const nearly = fill.kind === "solid" ? undefined : nearlyHeld(fill)

	return unheld ?? (nearly === undefined ? undefined : refused("unsupported", `a cell fill with a ${nearly}`))
}

// What of a gradient ODF holds only nearly.
function nearlyHeld(fill: FillProps): string | undefined {
	let what: string | undefined

	resourceFillChanges(styleChanges(), fill, {
		named: () => "",
		picture: () => "",
		part: () => undefined,
		approximated: each => (what ??= each)
	})

	return what
}

// `markup`: what the shape is copied with: the markup that holds what it says, or a group's members, each with its own.
function shapeRefusal(shape: ShapeNode, markup?: PastedShape): Refused | undefined {
	if (markup?.raw !== undefined) return undefined

	const own =
		odpActionsRefusal(shape.actions ?? {}) ??
		(shape.props?.bodyPr === undefined ? undefined : areaRefusal(shape.props.bodyPr, undefined)) ??
		(shape.text === undefined ? undefined : bodyRefusal(shape.text, undefined))

	if (own !== undefined) return own

	if (shape.frame?.kind === "table") {
		const fill = odpCellFillRefusal(shape.frame.table)

		if (fill !== undefined) return fill

		for (const row of shape.frame.table.rows)
			for (const cell of row.cells) {
				const unheld = directionRefusal(cell.props?.vert) ?? cellRefusal(cell.text, undefined)

				if (unheld !== undefined) return unheld
			}
	}

	return (
		firstRefusal(shape.children ?? [], child => shapeRefusal(child)) ??
		firstRefusal(markup?.members ?? [], member => (member.shape === undefined ? undefined : shapeRefusal(member.shape, member)))
	)
}

// A cell's direction is a turn of its text (style:rotation-angle), not a shape's writing mode.
function directionRefusal(vert: string | undefined): Refused | undefined {
	return vert === undefined || CELL_ROTATIONS.has(vert) ? undefined : refused("unsupported", `vertical ${vert}`)
}

function firstRefusal<T>(items: readonly T[], judge: (item: T) => Refused | undefined): Refused | undefined {
	for (const item of items) {
		const unheld = judge(item)

		if (unheld !== undefined) return unheld
	}

	return undefined
}

export function odpOpRefusal(deck: Deck, op: DeckOp): Refused | undefined {
	const shapeOf = (target: ShapeRef | undefined): ShapeNode | undefined => {
		const node = target === undefined ? undefined : deck.nodes.get(target.slide)

		return node === undefined || target === undefined ? undefined : findShape(node.shapes, target.id)?.shape
	}
	const cellOf = (target: ShapeRef, row: number, col: number): TextBody | undefined => {
		const frame = shapeOf(target)?.frame

		return frame?.kind === "table" ? frame.table.rows[row]?.cells[col]?.text : undefined
	}

	switch (op.kind) {
		case "batch":
			return firstRefusal(op.ops, each => odpOpRefusal(deck, each))
		case "setText": {
			const cell = op.target.cell

			return cell === undefined
				? bodyRefusal(op.body, shapeOf(op.target)?.text)
				: cellRefusal(op.body, cellOf(op.target, cell.row, cell.col))
		}
		case "setCellText":
			return cellRefusal(op.body, cellOf(op.target, op.row, op.col))
		case "setNotes":
			return bodyRefusal(op.body, shapeOf(notesTarget(deck, op.slide))?.text)
		case "setProps":
			return op.props.bodyPr === undefined ? undefined : areaRefusal(op.props.bodyPr, shapeOf(op.target)?.props?.bodyPr)
		case "setCellProps":
			return directionRefusal(op.props.vert) ?? fillRefusal(op.props.fill)
		case "setAction":
			return odpActionsRefusal({ [op.trigger]: op.action })
		case "insert":
			return shapeRefusal(op.shape, op.family === "shape" ? op : undefined)
		// A shape without markup of the deck's own is written from the model.
		case "paste":
			return firstRefusal(op.shapes, each => (each.shape === undefined ? undefined : shapeRefusal(each.shape, each)))
		default:
			return undefined
	}
}
