import type { Mark, ResolvedPos } from "prosemirror-model"
import { ODF_LINK_COLOR, ODF_LINK_STYLE, openDocumentTranslation } from "../layout/geometry"
import { mergeRun } from "../styles/index"
import type { DocxEditContext } from "./context"
import { formattingMarks } from "./formatting"
import { docxSchema } from "./schema"

// The look a link of a document translated from OpenDocument has from being one: the translation gives it to the link's
// text (odt/styles.ts), and it goes with the link.

const marks = docxSchema.marks
const NO_MARKS: readonly Mark[] = []
const LINK_STYLE_ID = `T_${ODF_LINK_STYLE}`
const DEFAULT_LOOK: readonly Mark[] = [marks.color.create({ value: ODF_LINK_COLOR }), marks.underline.create({ style: "single" })]

function linkLook(context: DocxEditContext): readonly Mark[] {
	const style = context.styles.byId(LINK_STYLE_ID)

	if (style?.type !== "character") return DEFAULT_LOOK

	const props = {}

	for (const link of context.styles.chain(style)) mergeRun(props, link.run)

	return formattingMarks(props)
}

// The marks of a link's text (`marksOf`) that are the link's look, or its style; none in another document. Text of
// another character style has the look whole or not at all: part of it is formatting of its own.
export function openDocumentLinkMarks(context: DocxEditContext, marksOf: readonly Mark[]): readonly Mark[] {
	if (marks.link.isInSet(marksOf) === undefined || !openDocumentTranslation(context.model.settings)) return NO_MARKS

	const style = marks.char_style.isInSet(marksOf)
	const look = linkLook(context)
	const own = marksOf.filter(mark => mark.isInSet(look))

	if (style === undefined) return own
	if (style.attrs["styleId"] === LINK_STYLE_ID) return [...own, style]

	return own.length === look.length ? own : NO_MARKS
}

// The marks text typed at `$pos` beside a link takes where the caret's own have the link's look; undefined elsewhere.
export function marksBesideLink(context: DocxEditContext, $pos: ResolvedPos): readonly Mark[] | undefined {
	const beside = $pos.nodeBefore ?? $pos.nodeAfter
	const own = $pos.marks()

	if (beside === null || marks.link.isInSet(own) !== undefined) return undefined

	const look = openDocumentLinkMarks(context, beside.marks)
	const out = own.filter(mark => !mark.isInSet(look))

	return out.length === own.length ? undefined : out
}
