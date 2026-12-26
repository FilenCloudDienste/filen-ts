import { Fragment } from "prosemirror-model"
import { Selection, TextSelection } from "prosemirror-state"
import type { DocxEditContext } from "../edit/context"
import { addsHeaderParts, headerPartHeld } from "../edit/formatSupport"
import { builtInStyleId } from "../edit/formats"
import { markInternal } from "../edit/invariants/index"
import { docxSchema } from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import type { HeaderFooterSet, Section } from "../model/index"
import type { PagedEditor } from "../paged/editor"
import { wantReviewIndex } from "../review/index"
import { cloneStory, copySessions, edited, type StoryTemplate } from "./clone"
import { keptNew, placedAtoms, renewedKeeping } from "./storyCopy"
import { hasStyleDefinition } from "../write/styles"
import { spacerGap } from "../../odt/emptyRegion"
import { inheritHeaders, NO_HEADERS } from "../model/document"
import { resolveSection } from "../styles/index"
import {
	bodySectionsOf,
	caretSection,
	continues,
	docSectionChanges,
	editableSection,
	editSections,
	evenAndOddHeaders,
	pageOfCaret,
	registerSectionStory,
	sectionDocument,
	sectionProps,
	setEvenAndOddHeaders,
	setTitlePage,
	type DocxHeaderKind,
	type DocxHeaderType,
	type BodySections,
	type HeaderReferenceEdits,
	type SectionState
} from "./sections"

// Headers and footers: which one a page shows (its section's, of the type the page takes: the first page of a
// section with w:titlePg, an even page where the document has different even and odd ones, else the default),
// entering it, making one where a section shows none, linking a section's to the previous section's (it has
// none of its own) or unlinking it (its own, a copy of what it showed, as Word copies it), and removing one.

const nodes = docxSchema.nodes

// Where the header or footer being edited is shown, for the "Header — Close" chip and its toggles.
export interface DocxHeaderContext {
	readonly kind: DocxHeaderKind
	// The section of the page the caret is on (0-based), of `sections`.
	readonly section: number
	readonly sections: number
	readonly type: DocxHeaderType
	// The section's first page shows its own header and footer (w:titlePg).
	readonly differentFirst: boolean
	// Even pages show their own (document-wide w:evenAndOddHeaders).
	readonly differentOddEven: boolean
	// The section has none of its own of this type: it shows the previous section's ("Same as Previous").
	readonly linkedToPrevious: boolean
	// The first section links to nothing.
	readonly canLink: boolean
}

// The paged editor of each document's context, as the document commands see it (the snapshot's story context
// reads the pages through it).
const EDITORS = new WeakMap<DocxEditContext, PagedEditor>()

export function bindEditor(context: DocxEditContext, editor: PagedEditor): void {
	if (EDITORS.get(context) === editor) return

	EDITORS.set(context, editor)

	// A snapshot made before the editor was known is made again with what it shows.
	const kind = editor.session.story.story.kind

	if (kind === "header" || kind === "footer") editor.session.invalidate()
}

export function boundEditor(context: DocxEditContext): PagedEditor | undefined {
	return EDITORS.get(context)
}

function setOf(section: Section | SectionState, kind: DocxHeaderKind, effective: boolean): HeaderFooterSet {
	if (kind === "header") return effective ? section.effectiveHeaders : section.headers

	return effective ? section.effectiveFooters : section.footers
}

const LINKED_STATES = new WeakMap<readonly SectionState[], readonly SectionState[]>()

// The body's sections with the header and footer references they have of their own. An OpenDocument text states each
// section's whole: one showing the header the section before shows is linked to it all the same, and a section on the page
// before it (an ODF text:section, the text after one) has that page's.
function sectionsOf(editor: PagedEditor): BodySections {
	const sections = bodySectionsOf(editor)
	const { session, part, states } = sections

	if (session.context.format !== "odt") return sections

	let linked = LINKED_STATES.get(states)

	if (linked === undefined) {
		let headers = NO_HEADERS
		let footers = NO_HEADERS

		linked = states.map(state => {
			const shared = continues(session.context, part, state)
			const own = (set: HeaderFooterSet, before: HeaderFooterSet): HeaderFooterSet => {
				const at = (type: DocxHeaderType): number => (shared || set[type] === before[type] ? -1 : set[type])

				return { default: at("default"), first: at("first"), even: at("even") }
			}
			const ownHeaders = own(state.headers, headers)
			const ownFooters = own(state.footers, footers)

			headers = inheritHeaders(ownHeaders, headers)
			footers = inheritHeaders(ownFooters, footers)

			return { ...state, headers: ownHeaders, footers: ownFooters, effectiveHeaders: headers, effectiveFooters: footers }
		})
		LINKED_STATES.set(states, linked)
	}

	return { ...sections, states: linked }
}

// The section whose page section `index` is on: itself, but for an OpenDocument text's on the page of the one before it.
function pageSection({ session, part, states }: BodySections, index: number): number {
	let page = index

	if (session.context.format === "odt") while (continues(session.context, part, states[page])) page--

	return page
}

// Section `index` and those on its page.
function samePage(sections: BodySections, index: number): number[] {
	const page = pageSection(sections, index)

	return sections.states.map(state => state.index).filter(k => pageSection(sections, k) === page)
}

// Gives sections `own` their reference of `type` (`story` of a section's: null for none of its own). In an OpenDocument
// text the sections after each that are linked to it go on showing what it shows.
function setReferences(
	editor: PagedEditor,
	kind: DocxHeaderKind,
	type: DocxHeaderType,
	own: ReadonlySet<number>,
	story: (section: number) => number | null
): boolean {
	const { states } = sectionsOf(editor)
	const stated = bodySectionsOf(editor).states
	const changed = new Map<number, number | null>()
	let following = false

	for (const state of states) {
		if (own.has(state.index)) {
			changed.set(state.index, story(state.index))
			following = true
		} else if (setOf(state, kind, false)[type] >= 0) following = false
		else if (following && setOf(stated[state.index] as SectionState, kind, false)[type] >= 0) changed.set(state.index, null)
	}

	return editSections(
		editor,
		[...changed.keys()],
		(state, edit) => ({ ...edit, ...withReference(edit, kind, type, changed.get(state.index) ?? null) }),
		false
	)
}

// Whether section `section` (as layout lays it out) shows a different first page.
function titlePageOf(editor: PagedEditor, section: Section): boolean {
	const body = editor.body.session
	const document = sectionDocument(section) ?? body.story.part.document

	return section.sectPr >= 0 && body.context.store.section(document, section.sectPr).titlePage === true
}

// The type of header and footer page `page` shows, and its section (as layout laid it out); undefined for a page
// left blank before a section, which shows none.
export function shownType(editor: PagedEditor, page: number): { readonly section: number; readonly type: DocxHeaderType } | undefined {
	const list = editor.pageInfo(page)
	const sections = editor.edits.model.sections
	const section = list === undefined ? undefined : sections[list.section]

	if (list === undefined || section === undefined) return undefined

	// A page a layout under way has not reached again: its section's first when the page before is another's.
	const opens =
		editor.layout.anchors[page]?.opens ?? (page === 0 || editor.pageInfo(page - 1)?.section !== list.section ? "first" : "next")

	if (opens === "blank") return undefined

	if (opens === "first" && titlePageOf(editor, section)) return { section: list.section, type: "first" }
	if (evenAndOddHeaders(editor.body.session.context, editor.body.session.state.doc) && list.number % 2 === 0)
		return { section: list.section, type: "even" }

	return { section: list.section, type: "default" }
}

// The page the caret is on: the active story's (a header shows on many: the one it was entered on).
function caretPage(editor: PagedEditor): number {
	return pageOfCaret(editor) ?? 0
}

// The header or footer context of the story being edited, or null when it is neither.
export function headerContext(editor: PagedEditor): DocxHeaderContext | null {
	const kind = editor.session.story.story.kind

	// The pages resting (another surface shows the document), none is placed on them.
	if ((kind !== "header" && kind !== "footer") || editor.suspended) return null

	const shown = shownType(editor, caretPage(editor))
	const sections = editor.edits.model.sections
	const section = shown === undefined ? undefined : sections[shown.section]

	if (shown === undefined || section === undefined) return null

	const body = sectionsOf(editor)
	const own = pageSection(body, shown.section)

	return {
		kind,
		section: shown.section,
		sections: sections.length,
		type: shown.type,
		differentFirst: titlePageOf(editor, section),
		differentOddEven: evenAndOddHeaders(editor.body.session.context, editor.body.session.state.doc),
		linkedToPrevious: own > 0 && setOf(body.states[own] ?? section, kind, false)[shown.type] < 0,
		canLink: own > 0
	}
}

// ---- commands -------------------------------------------------------------------------------------------------

// Headers and footers are edited where they are shown: not in Mobile view, nor while the pages rest (their
// caret's page would be read from pages laid out before the edits since).
function writable(editor: PagedEditor): boolean {
	return !editor.body.session.readOnly && editor.pageCount > 0 && editor.headersShown && !editor.suspended
}

// Whether the caret's page has a header (footer) to edit, or one can be made for it.
export function canEditHeader(editor: PagedEditor, kind: DocxHeaderKind): boolean {
	return writable(editor) && (showsStory(editor, kind) || (addsHeaderParts(editor.body.session.context) && takesStory(editor, kind)))
}

// Whether the section a new header (footer) of the caret's page goes to can be given one.
function takesStory(editor: PagedEditor, kind: DocxHeaderKind): boolean {
	const shown = shownType(editor, caretPage(editor))

	if (shown === undefined) return false

	const { states } = sectionsOf(editor)

	return holdsReference(states, holderOf(states, kind, shown))
}

// The first section of the run showing the header or footer of a page together: the one that has it, or would.
function holderOf(
	states: readonly SectionState[],
	kind: DocxHeaderKind,
	shown: { readonly section: number; readonly type: DocxHeaderType }
): number {
	let first = shown.section

	while (first > 0 && setOf(states[first] as SectionState, kind, false)[shown.type] < 0) first--

	return first
}

// Whether section `index` can be given another header or footer (its break is not in a locked block).
function holdsReference(states: readonly SectionState[], index: number): boolean {
	const state = states[index]

	return state !== undefined && editableSection(state)
}

// Whether the caret's page shows a header (footer).
function showsStory(editor: PagedEditor, kind: DocxHeaderKind): boolean {
	const shown = shownType(editor, caretPage(editor))
	const section = shown === undefined ? undefined : editor.edits.model.sections[shown.section]

	return shown !== undefined && section !== undefined && editable(editor, setOf(section, kind, true)[shown.type])
}

// Whether header or footer `story` (negative: none) is one to edit: the document's format keeps what is typed in it.
function editable(editor: PagedEditor, story: number): boolean {
	const { stories, parts } = editor.edits.model

	return story >= 0 && headerPartHeld(editor.body.session.context, parts[stories[story]?.part ?? -1])
}

type AddStory = (kind: DocxHeaderKind, id?: string, template?: StoryTemplate) => DocxEditorSession | undefined

// A new header or footer story, outside the undo history (the section edit referring to it is what undoes):
// a copy of story `copy` (the one an unlinked section showed; undefined where one cannot be made whole: nothing is
// dropped), else one empty paragraph of the Header or Footer style (added for section `section` when the document
// lacks it: its tabs are that section's). Undefined where the document's format adds none.
export function newStory(editor: PagedEditor, kind: DocxHeaderKind, section: number, copy?: number): number | undefined {
	if (!addsHeaderParts(editor.body.session.context)) return undefined

	const copied = copy === undefined ? undefined : copyOf(editor, copy)

	if (copy !== undefined && copied === undefined) return undefined

	const add: AddStory = editor.addStory.bind(editor)
	const session = add(kind, undefined, copied?.template)

	if (session === undefined) return undefined

	const context = session.context

	// Made whole from the template, the story holds the copy; else its content is set here.
	if (copied === undefined || copied.content !== undefined) {
		const blocks = copied?.content === undefined ? emptyBlocks(editor, kind, section, context) : copied.content(session)

		// Nothing refers to the story: it is left out of the save.
		if (blocks === undefined) return undefined

		const tr = session.state.tr.replaceWith(0, session.state.doc.content.size, blocks)

		if (!session.dispatch(markInternal(tr).setMeta("addToHistory", false))) return undefined
		// Tracked changes laid over the copy are counted (an internal step passes no transformer).
		if (copied?.content !== undefined) wantReviewIndex(session)
	}

	const { stories, parts } = editor.edits.model
	const original = copy === undefined ? undefined : stories[copy]
	const made = context.newStories.get(session.story.story)

	if (original !== undefined && made !== undefined)
		context.newStories.set(session.story.story, {
			...made,
			copied: original.item < 0 ? context.newStories.get(original)?.copied : parts[original.part]?.name
		})

	registerSectionStory(context, session.story.story)

	return session.story.story.index
}

// One empty paragraph of the Header or Footer style.
function emptyBlocks(editor: PagedEditor, kind: DocxHeaderKind, section: number, context: DocxEditContext): Fragment {
	const style = context.styles.byName(kind, "paragraph")?.id ?? (hasStyleDefinition(kind) ? builtInStyleId(context, kind) : null)

	// The first section to add the style sets its tabs, as in Word.
	if (style !== null && context.newStyles.has(style) && !context.newStyleWidths.has(style)) {
		const width = textWidth(editor, section)

		if (width !== undefined) context.newStyleWidths.set(style, width)
	}

	return Fragment.from(nodes.paragraph.create({ styleId: style }))
}

// The twips of text body section `index` holds across: its page less the side margins and a gutter at a side.
function textWidth(editor: PagedEditor, index: number): number | undefined {
	const state = bodySectionsOf(editor).states[index]

	if (state === undefined) return undefined

	const session = editor.body.session
	const { pageWidth, margins } = resolveSection(sectionProps(session.context, session.story.part, state))
	const gutter = session.context.model.settings.gutterAtTop ? 0 : Math.max(0, margins.gutter)
	const width = Math.round(pageWidth - margins.left - margins.right - gutter)

	return width > 0 ? width : undefined
}

// What a copy of a header or footer is made of: the part it is built from (undefined: it starts empty) and, where
// that part does not hold it whole, the content laid over it (undefined where something of it cannot be kept).
interface HeaderCopy {
	readonly template: StoryTemplate | undefined
	readonly content?: (copy: DocxEditorSession) => Fragment | undefined
}

// A copy of story `story` as it is now (its session's document, when it has one, with the text boxes in it as their
// sessions have them), or undefined where it cannot be made whole.
function copyOf(editor: PagedEditor, story: number): HeaderCopy | undefined {
	const target = editor.edits.model.stories[story]
	const part = target === undefined ? undefined : editor.edits.model.parts[target.part]

	if (target === undefined || part === undefined || (target.kind !== "header" && target.kind !== "footer")) return undefined

	const context = editor.body.session.context
	const { session, textboxes } = copySessions(editor, story)
	const whole = target.item < 0 ? undefined : cloneStory(context, part, target.item, session, textboxes)

	if (whole !== undefined) return { template: whole }
	// Its source, which the copy is made from, holds its text boxes as they were.
	if (textboxes.some(edited)) return undefined

	const live = session ?? editor.storySession(story)

	if (live === undefined) return undefined

	// Made in the editor, or holding what only a save can place (a new picture, list or link): its source as opened,
	// if any, with the content as it is now laid over it.
	const template = target.item < 0 ? undefined : cloneStory(context, part, target.item, undefined)

	return {
		template,
		content: copy =>
			renewedKeeping(
				live,
				context,
				copy.story.part.index,
				template === undefined ? atom => keptNew(atom, context) : placedAtoms(live, copy.story.doc, context, true)
			)
	}
}

function references(
	kind: DocxHeaderKind,
	type: DocxHeaderType,
	story: number | null
): { headers?: HeaderReferenceEdits; footers?: HeaderReferenceEdits } {
	return kind === "header" ? { headers: { [type]: story } } : { footers: { [type]: story } }
}

function withReference(
	edit: { headers?: HeaderReferenceEdits; footers?: HeaderReferenceEdits },
	kind: DocxHeaderKind,
	type: DocxHeaderType,
	story: number | null
): { headers?: HeaderReferenceEdits; footers?: HeaderReferenceEdits } {
	const key = kind === "header" ? "headers" : "footers"

	return { [key]: { ...edit[key], ...references(kind, type, story)[key] } }
}

// Enters the header (or footer) of the caret's page, making one where its section shows none: the reference
// goes to the first section of the run of sections showing none of the type, so all of them show it (they are
// linked), as Word does.
export function editHeader(editor: PagedEditor, kind: DocxHeaderKind, page: number = caretPage(editor)): boolean {
	if (!writable(editor)) return false

	const shown = shownType(editor, page)

	if (shown === undefined) return false

	const sections = sectionsOf(editor)
	const { states } = sections
	const state = states[shown.section]

	if (state === undefined) return false

	const effective = setOf(state, kind, true)[shown.type]

	if (editable(editor, effective)) return enter(editor, effective, page)
	// One of a format that adds none.
	if (effective >= 0 && !addsHeaderParts(sections.session.context)) return false

	const first = holderOf(states, kind, shown)

	// (Nothing would refer to it.)
	if (!holdsReference(states, first)) return false

	const story = newStory(editor, kind, first)

	if (story === undefined) return false

	return setReferences(editor, kind, shown.type, new Set([first]), () => story) && enter(editor, story, page)
}

function enter(editor: PagedEditor, story: number, page: number): boolean {
	if (!editor.enterStory(story, page)) return false

	const session = editor.session
	const { doc } = session.state
	const { story: entered, part } = session.story
	const first = doc.firstChild
	// An ODF footer's text starts after the paragraph that stands for the space above it.
	const spaced =
		session.context.format === "odt" &&
		entered.kind === "footer" &&
		doc.childCount > 1 &&
		first?.content.size === 0 &&
		spacerGap(part.document, part.document.firstChildElement(part.document.documentElement())) > 0
	const start = spaced ? Selection.near(doc.resolve(first.nodeSize), 1) : TextSelection.atStart(doc)

	return session.dispatch(session.state.tr.setSelection(start).scrollIntoView())
}

// Whether the header or footer being edited can be linked to (or unlinked from) the previous section's.
export function canLink(editor: PagedEditor): boolean {
	const kind = editor.session.story.story.kind

	if ((kind !== "header" && kind !== "footer") || !writable(editor)) return false

	const shown = shownType(editor, caretPage(editor))
	const sections = sectionsOf(editor)
	const section = shown === undefined ? 0 : pageSection(sections, shown.section)

	return section > 0 && holdsReference(sections.states, section)
}

// Link to previous, toggled for the header or footer being edited: a section with its own loses it and shows
// the previous section's; one showing the previous section's gets its own, a copy of it with everything it
// holds (stories/clone.ts).
export function toggleLink(editor: PagedEditor): boolean {
	if (!canLink(editor)) return false

	const kind = editor.session.story.story.kind as DocxHeaderKind
	const page = caretPage(editor)
	const shown = shownType(editor, page)
	const sections = sectionsOf(editor)
	const section = shown === undefined ? -1 : pageSection(sections, shown.section)
	const state = sections.states[section]

	if (shown === undefined || state === undefined) return false

	const own = setOf(state, kind, false)[shown.type]

	if (own >= 0) {
		const linked = setReferences(editor, kind, shown.type, new Set([section]), () => null)
		const now = sectionsOf(editor).states[section]
		const showing = now === undefined ? -1 : setOf(now, kind, true)[shown.type]

		if (!linked) return false
		if (editable(editor, showing)) return enter(editor, showing, page)

		editor.exitStory()

		return true
	}

	const previous = setOf(state, kind, true)[shown.type]
	const story = newStory(editor, kind, section, previous >= 0 ? previous : undefined)

	if (story === undefined) return false

	return setReferences(editor, kind, shown.type, new Set([section]), () => story) && enter(editor, story, page)
}

// Whether the caret's page shows a header (footer) to remove, from one of the sections that have it at least.
export function canRemove(editor: PagedEditor, kind: DocxHeaderKind): boolean {
	if (!writable(editor) || !showsStory(editor, kind)) return false

	const shown = shownType(editor, caretPage(editor))
	const sections = sectionsOf(editor)
	const { states } = sections
	const state = shown === undefined ? undefined : states[shown.section]

	if (shown === undefined || state === undefined) return false

	// An OpenDocument text's section names the one its pages show itself: one that cannot be changed goes on showing it.
	if (editor.body.session.context.format === "odt") {
		const page = bodySectionsOf(editor).states[pageSection(sections, shown.section)]

		if (page !== undefined && setOf(page, kind, false)[shown.type] >= 0 && !editableSection(page)) return false
	}

	const story = setOf(state, kind, true)[shown.type]

	return states.some(candidate => setOf(candidate, kind, false)[shown.type] === story && editableSection(candidate))
}

// Removes the header (footer) the caret's page shows: every section referring to it loses the reference, so the
// sections linked to it lose it too. Where a section would then show the previous section's instead, it gets
// an empty one of its own: the page shows none, as Word's Remove Header leaves an unlinked section (Microsoft
// support, "Delete a header or footer from a single page").
export function removeHeader(editor: PagedEditor, kind: DocxHeaderKind): boolean {
	if (!canRemove(editor, kind)) return false

	const page = caretPage(editor)
	const shown = shownType(editor, page)
	const { states } = sectionsOf(editor)
	const state = shown === undefined ? undefined : states[shown.section]

	if (shown === undefined || state === undefined) return false

	const story = setOf(state, kind, true)[shown.type]
	const holders = new Set(
		states.filter(candidate => setOf(candidate, kind, false)[shown.type] === story).map(candidate => candidate.index)
	)
	// Those that would show a header of the previous sections' without their reference.
	const covered = new Set<number>()
	let showing = -1

	for (const candidate of states) {
		const own = setOf(candidate, kind, false)[shown.type]

		if (!holders.has(candidate.index)) {
			if (own >= 0) showing = editable(editor, own) ? own : -1
		} else if (showing >= 0) {
			covered.add(candidate.index)
		}
	}

	const empty = covered.size === 0 ? undefined : newStory(editor, kind, Math.min(...covered))

	if (covered.size > 0 && empty === undefined) return false

	const leaving = editor.session.story.story.index === story

	if (!setReferences(editor, kind, shown.type, holders, index => (covered.has(index) ? (empty ?? null) : null))) return false
	if (leaving) editor.exitStory()

	return true
}

// After a switch that changes which header and footer a page shows: the one the page edited on shows now is
// entered (made where it has none, as Word shows it ready to type in), the body where none can be made.
function reenter(editor: PagedEditor, kind: DocxHeaderKind | undefined, page: number, done: boolean): boolean {
	if (done && kind !== undefined && !editHeader(editor, kind, page)) editor.exitStory()

	return done
}

function editedKind(editor: PagedEditor): DocxHeaderKind | undefined {
	const kind = editor.session.story.story.kind

	return kind === "header" || kind === "footer" ? kind : undefined
}

// Whether the caret's page can be given a different first page: its section's break is not in a locked block.
export function canToggleTitlePage(editor: PagedEditor): boolean {
	const sections = sectionsOf(editor)

	return writable(editor) && holdsReference(sections.states, pageSection(sections, caretSection(editor)))
}

export function toggleTitlePage(editor: PagedEditor): boolean {
	if (!canToggleTitlePage(editor)) return false

	const page = caretPage(editor)
	const shown = shownType(editor, page)
	const sections = sectionsOf(editor)
	const { part, states } = sections
	const state = shown === undefined ? undefined : states[shown.section]
	const current = state !== undefined && sectionProps(editor.body.session.context, part, state).titlePage === true

	return reenter(editor, editedKind(editor), page, setTitlePage(editor, !current, samePage(sections, caretSection(editor))))
}

export function toggleEvenAndOdd(editor: PagedEditor): boolean {
	const body = editor.body.session
	const page = caretPage(editor)
	const on = !(docSectionChanges(body.state.doc).evenAndOddHeaders ?? body.context.model.settings.evenAndOddHeaders)

	return reenter(editor, editedKind(editor), page, setEvenAndOddHeaders(editor, on))
}
