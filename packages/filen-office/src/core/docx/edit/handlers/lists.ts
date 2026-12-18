import type { Node } from "prosemirror-model"
import type { EditorState, Transaction } from "prosemirror-state"
import { AttrChanges } from "../attrs"
import type { ListCommand } from "../commands/lists"
import { selectedParagraphs, type FormatResolver, type NewList } from "../formats"
import { definedKind, libraryKind, listLevel, multilevelLibrary, LIST_LEVELS, type ListKind, type ListLevelChoice } from "../listLibrary"
import { pictureRefusal, settleMedia } from "../../objects/edit"
import type { FeatureHandlers, StoryCommandContext } from "../registry"
import { docxSchema } from "../schema"
import type { DocxEditorSession } from "../session"

// Library formats and formats of the user's own, Restart at 1 / Set Numbering Value and Continue Numbering. A list changes from the item the
// selection starts in to the end of the story: the paragraphs of the list there take the new w:num, as Word
// moves the rest of a list it restarts. Continue Numbering is offered where a list starts again (its first item).

const nodes = docxSchema.nodes

type Cmd<T extends ListCommand["type"]> = Extract<ListCommand, { readonly type: T }>

interface ListAt {
	readonly node: Node
	readonly pos: number
	readonly numId: number
	readonly ilvl: number
}

// The numbered list item the selection starts in.
function numberedItem(context: StoryCommandContext): ListAt | undefined {
	const $from = context.state.selection.$from
	const node = $from.parent

	if (node.type !== nodes.paragraph) return undefined

	const list = context.session.formats.listOf(node)

	return list?.kind === "numbered" ? { node, pos: $from.before(), numId: list.numId, ilvl: list.ilvl } : undefined
}

// The paragraphs of the story from `from` on, with the list each is in.
function eachParagraph(state: EditorState, from: number, visit: (node: Node, pos: number) => void): void {
	state.doc.nodesBetween(from, state.doc.content.size, (node, pos) => {
		if (node.type === nodes.paragraph) {
			if (pos >= from) visit(node, pos)

			return false
		}

		return !node.isInline && node.type !== nodes.locked_block
	})
}

// Every paragraph of list `numId` from `from` on joins list `target` at its level.
function moveList(session: DocxEditorSession, state: EditorState, from: number, numId: number, target: number): Transaction | null {
	const changes = new AttrChanges()

	eachParagraph(state, from, (node, pos) => {
		const list = session.formats.listOf(node)

		if (list?.numId === numId) changes.set(node, pos, { numId: target, ilvl: list.ilvl })
	})

	if (changes.empty) return null

	const tr = state.tr

	changes.step(tr)

	return tr
}

// The first number of level `ilvl` of list `numId`, as its definition gives it.
function levelStart(context: StoryCommandContext, numId: number, ilvl: number): number {
	if (numId > 0) return context.context.numbering?.level(numId, ilvl)?.level.start ?? 1

	const lists = context.session.formats.newLists
	const list = lists.get(numId)

	if (list === undefined) return 1
	const own = list.levels?.find(choice => choice.level === ilvl)

	if (own !== undefined) return own.id === "defined" ? own.definition.start : 1
	if (list.basedOn !== null && list.basedOn > 0) return context.context.numbering?.level(list.basedOn, ilvl)?.level.start ?? 1

	return listLevel((list.basedOn === null ? undefined : lists.get(list.basedOn)) ?? list, ilvl).start
}

// A list made from list `numId`: an instance of the same definition (it counts on with the lists on it, as
// Word's restarted and reformatted lists do), with its own level formats and restart.
function derivedList(
	session: DocxEditorSession,
	numId: number,
	change: Required<Pick<NewList, "levels">> | Required<Pick<NewList, "start">>
): NewList {
	if (numId > 0) {
		const kind = session.context.numbering?.level(numId, 0)?.level.format === "bullet" ? "bullet" : "numbered"

		return { kind, basedOn: numId, ...change }
	}

	const own = session.formats.newLists.get(numId) ?? { kind: "numbered", basedOn: null }

	return { ...own, basedOn: own.basedOn ?? numId, ...change }
}

function restart(context: StoryCommandContext, command: Cmd<"list.restart">): Transaction | null {
	const item = numberedItem(context)

	if (item === undefined) return null

	const session = context.session
	const start = { level: item.ilvl, value: command.value ?? levelStart(context, item.numId, item.ilvl) }

	return moveList(session, context.state, item.pos, item.numId, session.createList(derivedList(session, item.numId, { start })))
}

// The paragraphs before `end` (a position in `parent`, whose content starts at `start`), last first, until
// `visit` returns true.
function paragraphsBefore(parent: Node, start: number, end: number, visit: (node: Node) => boolean): boolean {
	let pos = start + parent.content.size

	for (let index = parent.childCount - 1; index >= 0; index--) {
		const child = parent.child(index)

		pos -= child.nodeSize

		if (pos >= end) continue

		if (child.type === nodes.paragraph) {
			if (visit(child)) return true
		} else if (!child.isInline && !child.isLeaf && child.type !== nodes.locked_block) {
			if (paragraphsBefore(child, pos + 1, end, visit)) return true
		}
	}

	return false
}

// The list Continue Numbering joins the item to: the nearest numbered list before it, walking back past plain
// paragraphs and bulleted lists. Undefined at an item within a list (a paragraph of its own list comes first), or
// with no numbered list before.
function walkToContinue(formats: FormatResolver, doc: Node, item: ListAt): number | undefined {
	let previous: number | undefined

	paragraphsBefore(doc, 0, item.pos, node => {
		const list = formats.listOf(node)

		if (list?.numId === item.numId) return true
		if (list?.kind !== "numbered") return false

		previous = list.numId

		return true
	})

	return previous
}

interface ContinueMemo {
	readonly doc: Node
	readonly pos: number
	readonly numId: number
	readonly generation: number
	readonly previous: number | undefined
}

// The last answer per story: the enabled check asks on every snapshot, and the walk back can cross the whole
// story. It holds while nothing before the item changed (typing in the item, moving within it).
const continueMemos = new WeakMap<FormatResolver, ContinueMemo>()

function listToContinue(context: StoryCommandContext, item: ListAt): number | undefined {
	const formats = context.session.formats
	const doc = context.state.doc
	const memo = continueMemos.get(formats)

	if (memo !== undefined && memo.pos === item.pos && memo.numId === item.numId && memo.generation === formats.generation) {
		const changed = memo.doc === doc ? null : memo.doc.content.findDiffStart(doc.content)

		if (changed === null || changed >= item.pos) {
			if (memo.doc !== doc) continueMemos.set(formats, { ...memo, doc })

			return memo.previous
		}
	}

	const previous = walkToContinue(formats, doc, item)

	continueMemos.set(formats, { doc, pos: item.pos, numId: item.numId, generation: formats.generation, previous })

	return previous
}

function continued(context: StoryCommandContext): Transaction | null {
	const item = numberedItem(context)
	const previous = item === undefined ? undefined : listToContinue(context, item)

	return item === undefined || previous === undefined ? null : moveList(context.session, context.state, item.pos, item.numId, previous)
}

// The outline level a paragraph's style gives (a heading's), as a multilevel list's level.
function outlineLevel(session: DocxEditorSession, node: Node): number | undefined {
	const level = session.formats.paragraph(node).props.outlineLevel

	return level !== undefined && level >= 0 && level < LIST_LEVELS ? level : undefined
}

// A list format to apply: one level's (a library format or a one-level definition, `choice` at the level it is
// applied at) or a whole definition (a multilevel format: `fresh` the list of its own the paragraphs take).
interface ListFormat {
	readonly kind: ListKind
	readonly multilevel: boolean
	readonly choice: (level: number) => ListLevelChoice
	readonly fresh: (level: number) => NewList
}

function libraryFormat(command: Cmd<"list.library">): ListFormat {
	const id = command.format
	const kind = libraryKind(id)
	const choice = (level: number): ListLevelChoice => ({ id, level })

	return { kind, multilevel: multilevelLibrary(id), choice, fresh: level => ({ kind, basedOn: null, library: choice(level) }) }
}

function definedFormat(command: Cmd<"list.define">): ListFormat | undefined {
	const first = command.levels[0]

	if (first === undefined) return undefined

	const kind = definedKind(first)

	if (command.levels.length === LIST_LEVELS) {
		const defined = command.levels
		const choice = (level: number): ListLevelChoice => ({ id: "defined", level, definition: defined[level] ?? first })

		return { kind, multilevel: true, choice, fresh: () => ({ kind, basedOn: null, defined }) }
	}

	const choice = (level: number): ListLevelChoice => ({ id: "defined", level, definition: first })

	return { kind, multilevel: false, choice, fresh: level => ({ kind, basedOn: null, library: choice(level) }) }
}

function applyFormat(context: StoryCommandContext, format: ListFormat): Transaction | null {
	const { session, state } = context
	const paragraphs = selectedParagraphs(state)

	if (paragraphs.length === 0) return null

	const multilevel = format.multilevel
	const lists = paragraphs.map(at => session.formats.listOf(at.node))
	// A one-level format defines the level the selection starts at.
	const choice = format.choice(lists[0]?.ilvl ?? 0)
	// A multilevel format, or paragraphs in no list, take a definition of the format's own.
	let fresh: number | undefined
	const freshList = (): number => (fresh ??= session.createList(format.fresh(choice.level)))
	// A list the selection is in takes the format throughout, as Word formats a whole list: a multilevel format
	// as its definition, a one-level format at its level only (the list's other levels are kept).
	const targets = new Map<number, number>()
	const target = (numId: number): number => {
		let to = targets.get(numId)

		if (to === undefined) {
			const own = numId < 0 ? session.formats.newLists.get(numId) : undefined
			const levels = [...(own?.levels ?? []).filter(level => level.level !== choice.level), choice]

			to = multilevel ? freshList() : session.createList(derivedList(session, numId, { levels }))
			targets.set(numId, to)
		}

		return to
	}
	const joined = lists.find(list => list !== undefined)
	const changes = new AttrChanges()

	paragraphs.forEach((at, index) => {
		const list = lists[index]

		if (list !== undefined) {
			changes.set(at.node, at.pos, { numId: target(list.numId), ilvl: list.ilvl })
		} else {
			const ilvl = multilevel ? (outlineLevel(session, at.node) ?? 0) : 0

			// Paragraphs in no list join the list the selection formats (a one-level format), as Word adds them to it.
			const numId = multilevel || joined === undefined ? freshList() : target(joined.numId)

			changes.set(at.node, at.pos, { numId, ilvl, ...session.listParagraph(at.node) })
		}
	})

	if (targets.size > 0) {
		eachParagraph(state, 0, (node, pos) => {
			const list = session.formats.listOf(node)
			const to = list === undefined ? undefined : targets.get(list.numId)

			if (list !== undefined && to !== undefined) changes.set(node, pos, { numId: to, ilvl: list.ilvl })
		})
	}

	const tr = state.tr

	changes.step(tr)

	return tr
}

function inParagraph(context: StoryCommandContext): boolean {
	return context.state.selection.$from.parent.type === nodes.paragraph
}

export const LIST_HANDLERS: FeatureHandlers = {
	story: {
		"list.library": { enabled: inParagraph, run: (context, command) => applyFormat(context, libraryFormat(command)) },
		"list.define": {
			enabled: inParagraph,
			run: (context, command) => {
				const pictures = command.levels.flatMap(level => (level.picture === undefined ? [] : [level.picture]))

				// Used or not, the pictures are no longer on their way in: the next save may release what nothing uses.
				if (pictures.length > 0) settleMedia(context.context, pictures)
				// A document saved as ODT or RTF takes none: those saves write no picture bullet.
				if (pictures.length > 0 && context.context.format !== undefined) return null
				if (pictures.some(picture => pictureRefusal(context.context, picture, undefined) !== undefined)) return null

				const format = definedFormat(command)

				return format === undefined ? null : applyFormat(context, format)
			}
		},
		"list.restart": { enabled: context => numberedItem(context) !== undefined, run: restart },
		"list.continue": {
			enabled: context => {
				const item = numberedItem(context)

				return item !== undefined && listToContinue(context, item) !== undefined
			},
			run: context => continued(context)
		}
	}
}
