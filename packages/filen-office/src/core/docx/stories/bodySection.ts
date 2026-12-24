import type { Node } from "prosemirror-model"
import type { DocxEditContext } from "../edit/context"
import { storySessionOf } from "../forms/sessions"
import type { StoryPart } from "../model/index"
import type { ResolvedSectionProps, SectionProps } from "../props/index"
import { resolveSection } from "../styles/resolve"
import { bodySections, sectionIndexAt, sectionProps, sectionStates } from "./sections"

// The properties, as edited, of the section holding position `pos` of the body `doc`.
export function sectionPropsAt(context: DocxEditContext, part: StoryPart, doc: Node, pos: number): SectionProps {
	return bodySectionProps(context, part, doc, sectionIndexAt(doc, part, pos))
}

// The properties, as edited, of section `index` of the body `doc` (as layout counts them: PageDisplayList.section),
// its last one's for undefined or an index it does not have.
export function bodySectionProps(context: DocxEditContext, part: StoryPart, doc: Node, index: number | undefined): SectionProps {
	const sections = bodySections(doc, part)
	const end = sections[index ?? -1] ?? sections[sections.length - 1]

	return end === undefined ? {} : sectionProps(context, part, end)
}

// The width of a section's text (twips): of its columns, taken as equal, or `across` them all, as headers and footers
// lie.
export function textColumnWidth(props: ResolvedSectionProps, across = false): number {
	const { margins, pageWidth } = props
	const columns = across ? 1 : Math.max(1, props.columns.count)

	return (pageWidth - margins.left - margins.right - margins.gutter - props.columns.space * (columns - 1)) / columns
}

// The width of the text (twips) at position `pos` of `doc`, a state's of any story, on the page as edited. A story
// other than the body takes the section the body's caret is in; a header or footer that one does not show, the first
// that shows it.
export function textWidthAt(context: DocxEditContext, doc: Node, pos: number): number {
	const model = context.model
	const story = doc.attrs["story"] as number
	const session = model.body === undefined ? undefined : storySessionOf(context, model.body.index)

	if (session === undefined) return textColumnWidth(resolveSection({}))

	const part = session.story.part

	// As layout lays the page out: Word's defaults, the file's size held to Word's limits.
	if (story === model.body?.index) return textColumnWidth(resolveSection(sectionPropsAt(context, part, doc, pos)))

	const { doc: body, selection } = session.state
	const states = sectionStates(model.sections, body, part)
	const shows = (index: number): boolean => {
		const state = states[index]

		return (
			state !== undefined &&
			[state.effectiveHeaders, state.effectiveFooters].some(({ default: usual, first, even }) => [usual, first, even].includes(story))
		)
	}
	const caret = sectionIndexAt(body, part, selection.head)
	const showing = shows(caret) ? caret : states.findIndex((_, index) => shows(index))

	return textColumnWidth(resolveSection(bodySectionProps(context, part, body, showing < 0 ? caret : showing)), showing >= 0)
}
