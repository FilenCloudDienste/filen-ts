import type { DocxModel } from "../model/document"
import { parseBackgroundColor } from "../props/parse"
import { PropsReader } from "../props/reader"
import type { ColorProps } from "../props/types"
import type { PropertyResolver } from "../styles/resolve"
import type { LayoutEdits } from "./edits"

// The page colour (w:background of the main document, ECMA-376 Part 1 §17.2.1): the same on every page, drawn under
// everything the page holds. A colour of "auto" is no colour (the paper's).

const SOURCE = new WeakMap<DocxModel, ColorProps | null>()

// The source's w:background colour, read once per model.
export function sourcePageColor(model: DocxModel): ColorProps | undefined {
	let color = SOURCE.get(model)

	if (color === undefined) {
		const part = model.body === undefined ? undefined : model.parts[model.body.part]

		color =
			part === undefined || model.background < 0
				? null
				: (parseBackgroundColor(PropsReader.for(part.document), model.background) ?? null)
		SOURCE.set(model, color)
	}

	return color ?? undefined
}

// The page colour as six hex digits, "" for none: the edited one where an edit set it (null: removed), else the
// source's resolved through the theme.
export function documentPageColor(model: DocxModel, resolver: PropertyResolver, edits?: LayoutEdits): string {
	const edited = edits?.pageColor

	if (edited !== undefined) return edited ?? ""

	return resolver.color(sourcePageColor(model)) ?? ""
}
