import { Fragment, Slice, type Node, type ResolvedPos } from "prosemirror-model"
import { AllSelection, TextSelection, type EditorState, type Selection, type Transaction } from "prosemirror-state"
import { ReplaceStep, canJoin } from "prosemirror-transform"
import { withCaretRunProperties, type MathRun } from "../../math"
import type { Action, Bullet, Effect, FillProps, LineProps, Paragraph, ParaProps, RunProps, TextBody } from "../../model"
import type { LevelCarry } from "../../output"
import { effectsInSchemaOrder } from "../../render/markup"
import { NO_ORIGIN, RUN_MARK, presentationTextSchema, runPropsOf } from "../../text/schema"
import { sameDigest } from "../changes"
import { RUN_KEPT } from "../levelStyle"
import { presentationHref, xmlSafeText } from "../xmlText"
import { LEVEL_STEP } from "./outlineText"

// Text commands over the editing schema (core/presentation/text/schema.ts): what the keyboard and the ribbon do to
// the body being edited, as ProseMirror transactions on the page's editor state. The same commands format a whole
// shape that is selected but not being edited: a state over its body with everything selected (stateOver).
//
// Run properties are a:rPr as written; what a run shows is its own rPr over its paragraph's level defaults (the
// inheritance chain, resolved by the worker and handed over in the TextSeed): `TextDefaults` gives those, so a
// toggle knows whether bold is on where the run says nothing.

export interface TextDefaults {
	// The paragraph properties of `level` along the chain (bullets, alignment, indents), defRPr included.
	paragraph(level: number): ParaProps
	// By level, the list-style formatting the body carries on its text (a layout's or master's placeholder,
	// TextSeed.levels).
	readonly carried?: readonly (LevelCarry | undefined)[]
}

export const NO_DEFAULTS: TextDefaults = { paragraph: () => ({}) }

// A run property change: a value sets it, null removes it (the run inherits again).
export type RunPatch = { readonly [K in keyof RunProps]?: RunProps[K] | null }
export type ParaPatch = { readonly [K in keyof ParaProps]?: ParaProps[K] | null }

export type TextCommand = (state: EditorState, dispatch?: (tr: Transaction) => void) => boolean

function patched<T extends object>(props: T, patch: { readonly [K in keyof T]?: T[K] | null }): T {
	const out: Record<string, unknown> = { ...(props as Record<string, unknown>) }

	for (const [key, value] of Object.entries(patch)) {
		if (value === null) delete out[key]
		else if (value !== undefined) out[key] = value
	}

	return out as T
}

export function levelOf(paragraph: Node): number {
	return Math.max(0, Math.min(8, ((paragraph.attrs["pPr"] as ParaProps | undefined)?.lvl ?? 0) | 0))
}

// What a paragraph shows: its own pPr over its level's defaults (defRPr property by property).
export function effectiveParaProps(paragraph: Node, defaults: TextDefaults): ParaProps {
	const level = defaults.paragraph(levelOf(paragraph))
	const own = paragraph.attrs["pPr"] as ParaProps

	return own.defRPr === undefined || level.defRPr === undefined
		? { ...level, ...own }
		: { ...level, ...own, defRPr: { ...level.defRPr, ...own.defRPr } }
}

// What a run shows: its rPr over its paragraph's defRPr over its level's.
export function effectiveRunProps(rPr: RunProps, paragraph: Node, defaults: TextDefaults): RunProps {
	return { ...defaults.paragraph(levelOf(paragraph)).defRPr, ...(paragraph.attrs["pPr"] as ParaProps).defRPr, ...rPr }
}

// The word around an empty selection, or undefined at a word's edge or outside one: PowerPoint formats the word the
// caret is in. A word is a run of letters, digits, underscores and apostrophes (each with the marks after it), split
// further where the engine's word segmenter separates two words (Chinese, Japanese, Thai: scripts written without
// spaces).
function wordAround($pos: ResolvedPos): { readonly from: number; readonly to: number } | undefined {
	const parent = $pos.parent

	if (!parent.isTextblock) return undefined

	const text = parent.textBetween(0, parent.content.size, undefined, "￼")
	const offset = $pos.parentOffset
	const start = wordRunStart(text, offset)
	const end = wordRunEnd(text, offset)

	if (start === offset || end === offset) return undefined

	let from = start
	let to = end

	for (const split of wordSplits(text, start, end)) {
		if (split === offset) return undefined

		if (split < offset) {
			from = split
		} else {
			to = split

			break
		}
	}

	return { from: $pos.start() + from, to: $pos.start() + to }
}

// The word at a position, as a double click selects it: at a word's edge the word it touches, between two words the
// segmenter separates the one after it, or with `before` the one before it. Empty outside a word.
export function wordAt($pos: ResolvedPos, before = false): { readonly from: number; readonly to: number } {
	const parent = $pos.parent

	if (!parent.isTextblock) return { from: $pos.pos, to: $pos.pos }

	const text = parent.textBetween(0, parent.content.size, undefined, "￼")
	let offset = $pos.parentOffset
	let base = offset

	// Inside a word character (between a base and its mark): from its start.
	while (base > 0 && (isMark(text, base) || isLowSurrogate(text.charCodeAt(base)))) base = codePointBefore(text, base)

	if (base < offset && wordCharEnd(text, base) > offset) {
		offset = base
		before = false
	}

	const start = wordRunStart(text, offset)
	const end = wordRunEnd(text, offset)
	const splits = wordSplits(text, start, end)
	const from = splits.findLast(split => (before ? split < offset : split <= offset)) ?? start
	const to = splits.find(split => (before ? split >= offset : split > offset)) ?? end

	return { from: $pos.start() + from, to: $pos.start() + to }
}

// The paragraph the selection starts in: a whole body's (selectAllIn) first.
function startParagraph(state: EditorState): Node {
	const { $from } = state.selection

	return $from.depth === 0 ? state.doc.child(0) : $from.parent
}

// The local rPr at a caret: the stored marks, else the run before it, else the paragraph mark's.
export function caretRunProps(state: EditorState): RunProps {
	const marks = state.storedMarks ?? state.selection.$from.marks()

	return runPropsOf(marks, startParagraph(state).attrs["endRPr"] as RunProps | null)
}

// The local rPr of a run or field of `paragraph`, the nodes whose format shows; undefined for any other (a line
// break's is not seen).
export function localRunProps(node: Node, paragraph: Node): RunProps | undefined {
	if (node.isText) return runPropsOf(node.marks, paragraph.attrs["endRPr"] as RunProps | null)

	return node.type.name === "field" ? (node.attrs["rPr"] as RunProps) : undefined
}

// Every run in [from, to) mapped through `map` (given its local and shown props, and what any local props would show
// there); atoms' rPr too. Paragraph marks of
// paragraphs whose end lies inside the range (or that are empty and touched) follow.
function mapRuns(tr: Transaction, from: number, to: number, defaults: TextDefaults, map: RunMap): void {
	const doc = tr.doc
	const edits: { readonly from: number; readonly to: number; readonly rPr: RunProps }[] = []
	const atoms: { readonly pos: number; readonly node: Node; readonly rPr: RunProps }[] = []
	const marks: { readonly pos: number; readonly node: Node; readonly endRPr: RunProps }[] = []

	doc.nodesBetween(from, to, (node, pos, parent) => {
		if (node.type.name === "paragraph") {
			const end = pos + node.nodeSize - 1

			if ((end <= to && end >= from) || node.content.size === 0) {
				const endRPr = (node.attrs["endRPr"] as RunProps | null) ?? {}

				marks.push({
					pos,
					node,
					endRPr: map(endRPr, effectiveRunProps(endRPr, node, defaults), props => effectiveRunProps(props, node, defaults))
				})
			}

			return true
		}

		if (parent === null) return true

		if (node.isText) {
			const local = runPropsOf(node.marks, parent.attrs["endRPr"] as RunProps | null)

			edits.push({
				from: Math.max(from, pos),
				to: Math.min(to, pos + node.nodeSize),
				rPr: map(local, effectiveRunProps(local, parent, defaults), props => effectiveRunProps(props, parent, defaults))
			})
		} else if (node.type.name === "br" || node.type.name === "field") {
			const local = node.attrs["rPr"] as RunProps

			atoms.push({
				pos,
				node,
				rPr: map(local, effectiveRunProps(local, parent, defaults), props => effectiveRunProps(props, parent, defaults))
			})
		}

		return false
	})

	for (const edit of edits) if (edit.from < edit.to) tr.addMark(edit.from, edit.to, RUN_MARK.create({ rPr: edit.rPr }))
	for (const atom of atoms) tr.setNodeMarkup(atom.pos, undefined, { ...atom.node.attrs, rPr: atom.rPr })
	for (const mark of marks) tr.setNodeMarkup(mark.pos, undefined, { ...tr.doc.nodeAt(mark.pos)?.attrs, endRPr: mark.endRPr })
}

// Maps the run properties of the selection (the word around a caret; else what is typed next).
type RunMap = (local: RunProps, shown: RunProps, showing: (local: RunProps) => RunProps) => RunProps

export function mapRunProps(defaults: TextDefaults, map: RunMap): TextCommand {
	return (state, dispatch) => {
		const selection = state.selection
		let { from, to } = selection

		if (selection.empty) {
			const word = wordAround(selection.$from)

			if (word === undefined) {
				if (dispatch !== undefined) {
					const $from = selection.$from
					const local = caretRunProps(state)
					const next = map(local, effectiveRunProps(local, $from.parent, defaults), props =>
						effectiveRunProps(props, $from.parent, defaults)
					)
					const tr = state.tr.setStoredMarks([RUN_MARK.create({ rPr: next })])

					// An empty paragraph's mark is what it shows (and what PowerPoint saves for it).
					if ($from.parent.content.size === 0)
						tr.setNodeMarkup($from.before(), undefined, { ...$from.parent.attrs, endRPr: next })

					dispatch(tr)
				}

				return true
			}

			from = word.from
			to = word.to
		}

		if (dispatch !== undefined) dispatchRuns(state, dispatch, from, to, defaults, map)

		return true
	}
}

// mapRuns over [from, to), the selection kept.
function dispatchRuns(
	state: EditorState,
	dispatch: (tr: Transaction) => void,
	from: number,
	to: number,
	defaults: TextDefaults,
	map: RunMap
): void {
	const tr = state.tr

	mapRuns(tr, from, to, defaults, map)
	dispatch(tr.setSelection(state.selection.map(tr.doc, tr.mapping)))
}

export function setRunProps(patch: RunPatch, defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return mapRunProps(defaults, local => patched(local, patch))
}

const TEXT_BLACK: FillProps = { kind: "solid", color: { kind: "scheme", slot: "tx1" } }

// The text outline (a:ln on a:rPr): `line`'s fields over each run's shown outline, the rest of it kept; "none" takes
// it off. An outline without a fill (none shown before) takes the run's text fill, else Text 1, so a weight or dash
// picked alone draws.
export function patchRunLine(line: LineProps | "none", defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return mapRunProps(defaults, (local, shown) => {
		if (line === "none") return { ...local, ln: "none" }

		const base: LineProps = shown.ln === undefined || shown.ln === "none" ? {} : shown.ln
		// A preset dash and a custom one are one choice (CT_LineProperties): either given replaces both.
		const { dash: _dash, custDash: _custDash, ...undashed } = base
		const merged: LineProps = { ...(line.dash !== undefined || line.custDash !== undefined ? undashed : base), ...line }
		const fill =
			merged.fill !== undefined && merged.fill !== "none"
				? merged.fill
				: shown.fill !== undefined && shown.fill !== "none"
					? shown.fill
					: TEXT_BLACK

		return { ...local, ln: { ...merged, fill } }
	})
}

// The text effects (a:effectLst on a:rPr): each run's shown effects of `kinds` replaced by `effects` (none: taken
// off), the others kept. Effects a reader does not model are not carried into the written list.
export function patchRunEffects(
	kinds: readonly Effect["kind"][],
	effects: readonly Effect[],
	defaults: TextDefaults = NO_DEFAULTS
): TextCommand {
	return mapRunProps(defaults, (local, shown) => ({
		...local,
		effects: {
			effects: effectsInSchemaOrder([...(shown.effects?.effects ?? []).filter(effect => !kinds.includes(effect.kind)), ...effects])
		}
	}))
}

// A WordArt style (or Clear WordArt: `style` undefined): the text fill, outline and effects set together. Clearing
// gives the run back its inherited fill, and writes no outline and no effects only where the inherited style would
// still show some.
export function setRunWordArt(
	style: { readonly fill: FillProps; readonly ln: LineProps | "none"; readonly effects: readonly Effect[] } | undefined,
	defaults: TextDefaults = NO_DEFAULTS
): TextCommand {
	return mapRunProps(defaults, (local, _shown, showing) => {
		if (style !== undefined) return { ...local, fill: style.fill, ln: style.ln, effects: { effects: style.effects } }

		const { fill: _fill, ln: _ln, effects: _effects, ...rest } = local
		const inherited = showing(rest)

		return {
			...rest,
			...(inherited.ln === undefined || inherited.ln === "none" ? {} : { ln: "none" as const }),
			...((inherited.effects?.effects.length ?? 0) === 0 ? {} : { effects: { effects: [] } })
		}
	})
}

// The shown run properties over the selection (or at the caret): each property's value where every run agrees,
// undefined where they differ.
export function selectionRunProps(state: EditorState, defaults: TextDefaults): Partial<RunProps> {
	const selection = state.selection

	if (selection.empty) {
		const local = caretRunProps(state)

		return effectiveRunProps(local, selection.$from.parent, defaults)
	}

	let agreed: Record<string, unknown> | undefined
	const differs = new Set<string>()

	state.doc.nodesBetween(selection.from, selection.to, (node, _pos, parent) => {
		if (parent === null) return true

		const local = localRunProps(node, parent)

		if (local === undefined) return true

		const shown = effectiveRunProps(local, parent, defaults) as Record<string, unknown>

		if (agreed === undefined) {
			agreed = { ...shown }

			return false
		}

		for (const key of new Set([...Object.keys(agreed), ...Object.keys(shown)])) {
			if (!differs.has(key) && JSON.stringify(agreed[key]) !== JSON.stringify(shown[key])) differs.add(key)
		}

		return false
	})

	if (agreed === undefined) return effectiveRunProps(caretRunProps(state), startParagraph(state), defaults)

	for (const key of differs) delete agreed[key]

	return agreed as Partial<RunProps>
}

// Bold, italic: on everywhere when any run of the selection shows it off (PowerPoint's toggle), else off.
export function toggleRunFlag(flag: "b" | "i", defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return (state, dispatch) => {
		const on = selectionRunProps(state, defaults)[flag] === true

		return mapRunProps(defaults, local => ({ ...local, [flag]: !on }))(state, dispatch)
	}
}

export function toggleUnderline(defaults: TextDefaults = NO_DEFAULTS, kind: NonNullable<RunProps["u"]> = "sng"): TextCommand {
	return (state, dispatch) => {
		const shown = selectionRunProps(state, defaults).u
		const on = shown !== undefined && shown !== "none"

		return mapRunProps(defaults, local => ({ ...local, u: on && shown === kind ? "none" : kind }))(state, dispatch)
	}
}

export function toggleStrike(defaults: TextDefaults = NO_DEFAULTS, kind: "sngStrike" | "dblStrike" = "sngStrike"): TextCommand {
	return (state, dispatch) => {
		const shown = selectionRunProps(state, defaults).strike

		return mapRunProps(defaults, local => ({ ...local, strike: shown === kind ? "noStrike" : kind }))(state, dispatch)
	}
}

// Superscript (30%) and subscript (−25%), PowerPoint's offsets; again removes it.
export function toggleBaseline(kind: "super" | "sub", defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	const value = kind === "super" ? 30_000 : -25_000

	return (state, dispatch) => {
		const shown = selectionRunProps(state, defaults).baseline

		return mapRunProps(defaults, local => {
			const { baseline: _old, ...rest } = local

			return shown === value ? rest : { ...rest, baseline: value }
		})(state, dispatch)
	}
}

// PowerPoint's font size list (points): Increase and Decrease Font Size step through it.
export const FONT_SIZES: readonly number[] = [
	8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 44, 48, 54, 60, 66, 72, 80, 88, 96
]

const LARGEST_SIZE = FONT_SIZES.at(-1) as number
const DEFAULT_SIZE = 1800

// A size one step up or down the list from `points` (past its ends: by 10 points, at least 1).
export function steppedSize(points: number, direction: 1 | -1): number {
	if (direction === 1) {
		const next = FONT_SIZES.find(size => size > points + 1e-9)

		return next ?? Math.min(4000, Math.floor(points / 10) * 10 + 10)
	}

	if (points > LARGEST_SIZE + 1e-9) return Math.max(LARGEST_SIZE, Math.ceil(points / 10) * 10 - 10)

	const previous = [...FONT_SIZES].reverse().find(size => size < points - 1e-9)

	return previous ?? Math.max(1, Math.ceil(points / 10) * 10 - 10)
}

export function stepFontSize(direction: 1 | -1, defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return mapRunProps(defaults, (local, shown) => ({
		...local,
		sz: Math.round(steppedSize((shown.sz ?? DEFAULT_SIZE) / 100, direction) * 100)
	}))
}

// Clear All Formatting: runs keep only their language, proofing and links (RUN_KEPT). What is typed next at a caret in
// no word keeps no link, so typing after a link can leave it.
export function clearFormatting(defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return (state, dispatch) => {
		const { empty, $from } = state.selection
		const bare = empty && wordAround($from) === undefined

		return mapRunProps(defaults, local => {
			const kept = Object.fromEntries(Object.entries(local).filter(([key]) => RUN_KEPT.has(key as keyof RunProps))) as RunProps

			return bare ? patched(kept, { hlinkClick: null, hlinkMouseOver: null }) : kept
		})(state, dispatch)
	}
}

// What a run, line break or field links to.
function linkOf(node: Node | null | undefined): Action | undefined {
	const rPr = (node?.isText === true ? node.marks.find(mark => mark.type === RUN_MARK)?.attrs["rPr"] : node?.attrs["rPr"]) as
		| RunProps
		| null
		| undefined

	return rPr?.hlinkClick
}

// The same link, whichever of the two its runs are drawn in: the theme's link colour or their own (Action.color).
function sameLink(a: Action | undefined, b: Action): boolean {
	return a !== undefined && sameDigest({ ...a, color: undefined }, { ...b, color: undefined })
}

// The extent of `link` around a caret: the adjacent runs of the paragraph with the same link, whatever else they are
// formatted as; undefined when neither side of the caret has it.
function linkAround($pos: ResolvedPos, link: Action): { readonly from: number; readonly to: number } | undefined {
	const paragraph = $pos.parent
	const holds = (index: number): boolean => index >= 0 && index < paragraph.childCount && sameLink(linkOf(paragraph.child(index)), link)
	const at = $pos.index()
	// The run the caret is in or before, else the one that ends at it.
	const inside = holds(at) ? at : $pos.textOffset === 0 && holds(at - 1) ? at - 1 : -1

	if (inside < 0) return undefined

	let first = inside
	let last = inside

	while (holds(first - 1)) first--
	while (holds(last + 1)) last++

	return { from: $pos.posAtIndex(first), to: $pos.posAtIndex(last + 1) }
}

// A link on the selected text (the whole link a caret is in, as caretRunProps shows it; else the word around it): a URL
// (http, https or mailto; stored as the save proof's classifier reads it, presentationHref) or a slide; undefined
// removes it. At a caret in neither, the link is inserted, reading `text` (a URL without one: its address). A run whose
// link is drawn in its own colour keeps that.
export function setHyperlink(link: Action | undefined, defaults: TextDefaults = NO_DEFAULTS, text?: string): TextCommand {
	const action = link === undefined ? undefined : linkable(link)

	if (action === null) return () => false

	const map: RunMap = local => {
		const { hlinkClick: old, ...rest } = local

		if (action === undefined) return rest

		return { ...rest, hlinkClick: old?.color === undefined ? action : { ...action, color: old.color } }
	}

	return (state, dispatch) => {
		const { empty, $from } = state.selection

		if (empty) {
			const current = caretRunProps(state).hlinkClick
			const range = current === undefined ? undefined : linkAround($from, current)

			if (range !== undefined) {
				if (dispatch !== undefined) dispatchRuns(state, dispatch, range.from, range.to, defaults, map)

				return true
			}

			if (wordAround($from) === undefined) {
				if (action !== undefined) return insertLink(action, text ?? (action.kind === "url" ? action.href : ""))(state, dispatch)
				// A link only the next typing has goes from there.
				if (current === undefined) return false
			}
		}

		return mapRunProps(defaults, map)(state, dispatch)
	}
}

// `link` at the caret, reading `text`, in the caret's formatting; what is typed after it is no part of it.
function insertLink(link: Action, text: string): TextCommand {
	return (state, dispatch) => {
		if (text === "") return false

		if (dispatch !== undefined) {
			const { hlinkClick: _old, ...rPr } = caretRunProps(state)
			const linked = presentationTextSchema.text(text, [RUN_MARK.create({ rPr: { ...rPr, hlinkClick: link } })])

			dispatch(
				state.tr
					.replaceSelectionWith(linked, false)
					.setStoredMarks([RUN_MARK.create({ rPr })])
					.scrollIntoView()
			)
		}

		return true
	}
}

const MAX_HREF = 2048

// The link as the deck stores it, or null when it may not carry it.
function linkable(action: Action): Action | null {
	if (action.kind === "url") {
		const href = presentationHref(action.href)

		return href === undefined || href.length > MAX_HREF ? null : { kind: "url", href }
	}

	return action.kind === "slide" || action.kind === "internal" ? action : null
}

// Paragraphs touching the selection.
function selectedParagraphs(state: EditorState): { readonly pos: number; readonly node: Node }[] {
	const out: { pos: number; node: Node }[] = []
	const { from, to } = state.selection

	state.doc.nodesBetween(from, to, (node, pos) => {
		if (node.type.name !== "paragraph") return true

		out.push({ pos, node })

		return false
	})

	return out
}

export function mapParaProps(defaults: TextDefaults, map: (local: ParaProps, shown: ParaProps) => ParaProps): TextCommand {
	return (state, dispatch) => {
		const paragraphs = selectedParagraphs(state)

		if (paragraphs.length === 0) return false

		if (dispatch !== undefined) {
			const tr = state.tr

			for (const { pos, node } of paragraphs) {
				const local = node.attrs["pPr"] as ParaProps

				tr.setNodeMarkup(pos, undefined, { ...node.attrs, pPr: map(local, effectiveParaProps(node, defaults)) })
			}

			dispatch(tr)
		}

		return true
	}
}

type TabStop = NonNullable<ParaProps["tabs"]>[number]

// Tab stops set and cleared on each paragraph's own list, leaving its other stops: several paragraphs' lists differ.
export interface TabStopEdit {
	readonly set: readonly TabStop[]
	// Positions (EMU) of stops removed.
	readonly clear: readonly number[]
}

// a:tabLst holds at most 32 stops (CT_TextTabStopList).
const MAX_TAB_STOPS = 32

// `tabs` with `edit` applied, in position order (the first 32: a:tabLst's limit).
export function editedTabStops(tabs: readonly TabStop[], edit: TabStopEdit): TabStop[] {
	const gone = new Set([...edit.clear, ...edit.set.map(tab => tab.pos)])

	return [...tabs.filter(tab => !gone.has(tab.pos)), ...edit.set].sort((a, b) => a.pos - b.pos).slice(0, MAX_TAB_STOPS)
}

// `tabs` edits each paragraph's shown stops (its own a:tabLst, else its level's) into a list of its own.
export function setParaProps(patch: ParaPatch, defaults: TextDefaults = NO_DEFAULTS, tabs?: TabStopEdit): TextCommand {
	return mapParaProps(defaults, (local, shown) => {
		const next = patched(local, patch)

		return tabs === undefined ? next : { ...next, tabs: editedTabStops(shown.tabs ?? [], tabs) }
	})
}

// The shown paragraph properties of each paragraph touching the selection.
export function selectionParagraphs(state: EditorState, defaults: TextDefaults): ParaProps[] {
	return selectedParagraphs(state).map(({ node }) => effectiveParaProps(node, defaults))
}

// The shown paragraph properties of the selection, each where every paragraph agrees.
export function selectionParaProps(state: EditorState, defaults: TextDefaults): Partial<ParaProps> {
	let agreed: Record<string, unknown> | undefined

	for (const { node } of selectedParagraphs(state)) {
		const shown = effectiveParaProps(node, defaults) as Record<string, unknown>

		if (agreed === undefined) {
			agreed = { ...shown }
			continue
		}

		for (const key of Object.keys(agreed)) if (JSON.stringify(agreed[key]) !== JSON.stringify(shown[key])) delete agreed[key]
	}

	return (agreed ?? {}) as Partial<ParaProps>
}

// PowerPoint's hanging indent for a bullet added to text with none (0.375 inch, EMU).
const BULLET_INDENT = 342_900

export const DEFAULT_BULLET: Bullet = { kind: "char", char: "•" }
export const DEFAULT_NUMBERING: Bullet = { kind: "autoNum", scheme: "arabicPeriod" }

export type ListKind = "bullets" | "numbering"

// The kind of list `bullet` makes, whatever its character, picture or numbering scheme; undefined where it makes none.
function listKindOf(bullet: Bullet | undefined): ListKind | undefined {
	if (bullet === undefined || bullet.kind === "none") return undefined

	return bullet.kind === "autoNum" ? "numbering" : "bullets"
}

// The kind of list every selected paragraph shows (its button is pressed and turns it off), their bullets alike or
// not; undefined where they differ in it or show none.
export function selectionList(state: EditorState, defaults: TextDefaults): ListKind | undefined {
	const [first, ...rest] = selectedParagraphs(state).map(({ node }) => listKindOf(effectiveParaProps(node, defaults).bullet))

	return rest.every(kind => kind === first) ? first : undefined
}

// `bullet` on the selected paragraphs, as a pick from the ribbon's menus sets it. A paragraph without an indent of its
// own gets PowerPoint's hanging indent; one already numbered in the picked scheme keeps the number it starts at.
export function pickBullet(bullet: Bullet, defaults: TextDefaults = NO_DEFAULTS, font?: string): TextCommand {
	return mapParaProps(defaults, (local, effective) => {
		const { bullet: _old, buFont: _font, ...rest } = local
		const shown = effective.bullet
		const same = shown?.kind === "autoNum" && bullet.kind === "autoNum" && shown.scheme === bullet.scheme
		const next: ParaProps = { ...rest, bullet: same ? shown : bullet, ...(font === undefined ? {} : { buFont: { typeface: font } }) }

		if ((effective.marL ?? 0) === 0 && (effective.indent ?? 0) === 0) return { ...next, marL: BULLET_INDENT, indent: -BULLET_INDENT }

		return next
	})
}

// Bullets or numbering toggled on the selected paragraphs, as the ribbon's buttons do: off where every one shows a
// bullet of that kind already (or for `undefined`), else `bullet` picked.
export function setBullet(bullet: Bullet | undefined, defaults: TextDefaults = NO_DEFAULTS, font?: string): TextCommand {
	return (state, dispatch) => {
		if (bullet !== undefined && selectionList(state, defaults) !== listKindOf(bullet))
			return pickBullet(bullet, defaults, font)(state, dispatch)

		return mapParaProps(defaults, (local, effective) => {
			const { bullet: _old, buFont: _font, ...rest } = local

			// The hanging indent the bullet hung in goes with it (PowerPoint writes marL="0" indent="0" with buNone).
			return { ...rest, bullet: { kind: "none" }, ...((effective.indent ?? 0) < 0 ? { marL: 0, indent: 0 } : {}) }
		})(state, dispatch)
	}
}

// `props` moved from a level whose list-style formatting it carries as `from` to one carrying `to`: what it holds of
// `from` unchanged goes, and `to` fills what it does not set itself. `props` itself when nothing changes.
function carriedOver<T extends object>(props: T, from: Partial<T> | undefined, to: Partial<T> | undefined): T {
	const out: Record<string, unknown> = { ...(props as Record<string, unknown>) }
	let changed = false

	if (from !== undefined)
		for (const [key, value] of Object.entries(from)) {
			if (!sameDigest(out[key], value)) continue

			delete out[key]
			changed = true
		}

	if (to !== undefined)
		for (const [key, value] of Object.entries(to)) {
			if (value === undefined || out[key] !== undefined) continue

			out[key] = value
			changed = true
		}

	return changed ? (out as T) : props
}

// The characters in [from, to) of `tr`'s document moved from level `was` to `now`: their carried level formatting
// traded (on the text and fields the seed put it on).
function carryRange(tr: Transaction, from: number, to: number, was: number, now: number, defaults: TextDefaults): void {
	const before = defaults.carried?.[was]?.rPr
	const after = defaults.carried?.[now]?.rPr

	if (was === now || from >= to || (before === undefined && after === undefined)) return

	const marks: { readonly from: number; readonly to: number; readonly rPr: RunProps }[] = []
	const fields: { readonly pos: number; readonly node: Node; readonly rPr: RunProps }[] = []

	tr.doc.nodesBetween(from, to, (node, pos, parent) => {
		if (node.type.name === "paragraph") return true

		if (node.isText) {
			const local = runPropsOf(node.marks, (parent?.attrs["endRPr"] as RunProps | null | undefined) ?? null)
			const next = carriedOver(local, before, after)

			if (next !== local) marks.push({ from: Math.max(from, pos), to: Math.min(to, pos + node.nodeSize), rPr: next })
		} else if (node.type.name === "field") {
			const local = node.attrs["rPr"] as RunProps
			const next = carriedOver(local, before, after)

			if (next !== local) fields.push({ pos, node, rPr: next })
		}

		return false
	})

	for (const mark of marks) tr.addMark(mark.from, mark.to, RUN_MARK.create({ rPr: mark.rPr }))
	for (const field of fields) tr.setNodeMarkup(field.pos, undefined, { ...field.node.attrs, rPr: field.rPr })
}

// `tr` with the characters its replacements moved into a paragraph of another level (a join, a deletion or a paste
// across paragraphs: the rest of the paragraph the replaced range ended in) trading their carried level formatting.
export function carryMovedRuns(tr: Transaction, defaults: TextDefaults): Transaction {
	if (defaults.carried === undefined || !tr.docChanged) return tr

	const moved: { readonly from: number; readonly to: number; readonly was: number; readonly now: number }[] = []
	const count = tr.steps.length

	for (let index = 0; index < count; index++) {
		const step = tr.steps[index]

		if (!(step instanceof ReplaceStep)) continue

		const to = step.to
		const $to = (tr.docs[index] as Node).resolve(to)

		if ($to.depth !== 1 || $to.parentOffset === $to.parent.content.size) continue

		const mapping = tr.mapping.slice(index, count)
		const from = mapping.map(to, 1)
		const end = mapping.map($to.end(), -1)
		const $now = tr.doc.resolve(from)

		if ($now.depth !== 1 || end <= from || end > $now.end()) continue

		const was = levelOf($to.parent)
		const now = levelOf($now.parent)

		if (was !== now) moved.push({ from, to: end, was, now })
	}

	for (const range of moved) carryRange(tr, range.from, range.to, range.was, range.now, defaults)

	return tr
}

// Increase or decrease the list level (Tab and Shift+Tab at a paragraph's start; the ribbon's buttons). Formatting a
// paragraph carries from its level's list style (TextDefaults.carried) is the new level's instead.
export function changeLevel(direction: 1 | -1, defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return (state, dispatch) => {
		const paragraphs = selectedParagraphs(state)

		if (paragraphs.length === 0 || paragraphs.every(({ node }) => levelOf(node) === (direction === 1 ? 8 : 0))) return false

		if (dispatch !== undefined) {
			const tr = state.tr

			for (const { pos, node } of paragraphs) {
				const local = node.attrs["pPr"] as ParaProps
				const current = levelOf(node)
				const level = Math.max(0, Math.min(8, current + direction))

				// Already at the limit: neither the level nor its own indents move.
				if (level === current) continue

				const from = defaults.carried?.[current]?.pPr
				const traded = carriedOver(local, from, defaults.carried?.[level]?.pPr)
				const next: ParaProps = { ...traded, lvl: level }
				// Own indents move with the level; inherited and carried ones come from the level's style.
				const own = local.marL !== undefined && !sameDigest(local.marL, from?.marL)
				const pPr = own
					? { ...next, marL: Math.max(0, (local.marL ?? 0) + direction * LEVEL_STEP) }
					: level === 0
						? (({ lvl: _lvl, ...rest }) => rest)(next)
						: next

				tr.setNodeMarkup(pos, undefined, { ...node.attrs, pPr })
				carryRange(tr, pos + 1, pos + node.nodeSize - 1, current, level, defaults)
			}

			dispatch(tr)
		}

		return true
	}
}

// Enter: a new paragraph with the same properties; the new one names no source paragraph.
export const splitParagraph: TextCommand = (state, dispatch) => {
	const { $from, $to } = state.selection

	if (!$from.parent.isTextblock || $from.depth !== 1 || $to.depth !== 1) return false

	if (dispatch !== undefined) {
		const tr = state.tr

		if (!state.selection.empty) tr.deleteSelection()

		const $pos = tr.selection.$from
		const marks = state.storedMarks ?? $pos.marks()
		const paragraph = $pos.parent

		tr.split($pos.pos, 1, [{ type: paragraph.type, attrs: { ...paragraph.attrs, origin: NO_ORIGIN } }])
		tr.setStoredMarks(marks.length === 0 ? null : marks)
		dispatch(tr.scrollIntoView())
	}

	return true
}

// Shift+Enter: a line break (a:br) in the paragraph, with the caret's run properties.
export const insertLineBreak: TextCommand = (state, dispatch) => {
	if (dispatch !== undefined) {
		const rPr = caretRunProps(state)
		const marks = state.storedMarks ?? state.selection.$from.marks()

		dispatch(
			state.tr
				.replaceSelectionWith(presentationTextSchema.nodes.br.create({ rPr }), false)
				.setStoredMarks(marks.length === 0 ? null : marks)
				.scrollIntoView()
		)
	}

	return true
}

// Insert ▸ Slide Number or Date & Time in an open body: a field (a:fld: "slidenum", "datetime1"…) in place of the
// selection, with the caret's run properties; `text` is what it shows until the layout reads it again. `lang`: the
// field run's language (a:rPr@lang), which picks how a date format reads.
export function insertField(type: string, id: string, text: string, lang?: string): TextCommand {
	return (state, dispatch) => {
		if (dispatch !== undefined) {
			const caret = caretRunProps(state)
			const rPr = lang === undefined ? caret : { ...caret, lang }
			const marks = state.storedMarks ?? state.selection.$from.marks()

			dispatch(
				state.tr
					.replaceSelectionWith(presentationTextSchema.nodes.field.create({ type, id, text, rPr }), false)
					.setStoredMarks(marks.length === 0 ? null : marks)
					.scrollIntoView()
			)
		}

		return true
	}
}

interface EquationRange {
	readonly from: number
	readonly to: number
	readonly node: Node
}

// The equation an edit replaces: the one selected whole (a node selection, or a text selection over it and nothing
// else), or a caret in a paragraph that holds one equation and nothing else (an equation box clicked into).
function equationRange(state: EditorState): EquationRange | undefined {
	const math = presentationTextSchema.nodes.math
	const { from, to, empty, $from } = state.selection

	if (empty) {
		const parent = $from.parent
		const only = parent.childCount === 1 ? parent.firstChild : null

		if (only?.type !== math) return undefined

		const start = $from.start()

		return { from: start, to: start + only.nodeSize, node: only }
	}

	const node = state.doc.nodeAt(from)

	return node?.type === math && from + node.nodeSize === to ? { from, to, node } : undefined
}

// The equation an Insert ▸ Equation edits (equationRange), else undefined: a new one goes in.
export function selectedEquation(state: EditorState): MathRun | undefined {
	const range = equationRange(state)

	if (range === undefined) return undefined

	const attrs = range.node.attrs

	return { kind: "math", omml: String(attrs["omml"]), text: String(attrs["text"]), rPr: attrs["rPr"] as RunProps }
}

// An equation at the caret, in place of what is selected; the equation selectedEquation names is replaced (edited). A
// new one takes the caret's run properties.
export function insertEquation(equation: MathRun): TextCommand {
	return (state, dispatch) => {
		if (dispatch !== undefined) {
			const marks = state.storedMarks ?? state.selection.$from.marks()
			const range = equationRange(state)
			const run = range === undefined ? withCaretRunProperties(equation, caretRunProps(state)) : equation
			const node = presentationTextSchema.nodes.math.create({ omml: run.omml, text: run.text, rPr: run.rPr })
			const tr = range === undefined ? state.tr.replaceSelectionWith(node, false) : state.tr.replaceWith(range.from, range.to, node)

			// The caret after the edited equation, as after an inserted one.
			if (range !== undefined) tr.setSelection(TextSelection.create(tr.doc, range.from + node.nodeSize))

			dispatch(tr.setStoredMarks(marks.length === 0 ? null : marks).scrollIntoView())
		}

		return true
	}
}

// Tab: a level down at a paragraph's start or over several paragraphs (PowerPoint), else a tab character.
export function tabKey(direction: 1 | -1, defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return (state, dispatch) => {
		const { $from, $to, empty } = state.selection
		const atStart = empty && $from.parentOffset === 0
		const across = $from.parent !== $to.parent

		if (direction === -1 || atStart || across) return changeLevel(direction, defaults)(state, dispatch) || direction === 1

		dispatch?.(state.tr.insertText("\t").scrollIntoView())

		return true
	}
}

// Backspace at a paragraph's start: joined to the one before (an indented paragraph goes up a level first, as in
// PowerPoint's lists).
export function backspaceAtStart(defaults: TextDefaults = NO_DEFAULTS): TextCommand {
	return (state, dispatch) => {
		const { $from, empty } = state.selection

		if (!empty || $from.parentOffset !== 0 || $from.depth !== 1) return false
		if (levelOf($from.parent) > 0) return changeLevel(-1, defaults)(state, dispatch)

		const before = $from.before()

		if ($from.index(0) === 0 || !canJoin(state.doc, before)) return true

		dispatch?.(state.tr.join(before).scrollIntoView())

		return true
	}
}

export const deleteAtEnd: TextCommand = (state, dispatch) => {
	const { $from, empty } = state.selection

	if (!empty || $from.parentOffset !== $from.parent.content.size || $from.depth !== 1) return false

	const after = $from.after()

	if ($from.index(0) >= state.doc.childCount - 1 || !canJoin(state.doc, after)) return true

	dispatch?.(state.tr.join(after).scrollIntoView())

	return true
}

// A selection between the text's ends, inside its paragraphs: what replaces it keeps the first one's properties.
export const selectAllText: TextCommand = (state, dispatch) => {
	const { doc } = state

	dispatch?.(state.tr.setSelection(TextSelection.between(TextSelection.atStart(doc).$from, TextSelection.atEnd(doc).$to)))

	return true
}

// Alt+Shift+Up/Down: the paragraphs the selection touches swap places with the one before or after them, in one
// step, the selection moving with them; false at the body's edge.
export function moveParagraphs(direction: 1 | -1): TextCommand {
	return (state, dispatch) => {
		const { doc, selection } = state
		const { $from, $to } = selection
		const first = $from.index(0)
		const last = Math.min(doc.childCount - 1, $to.depth === 0 && $to.index(0) > first ? $to.index(0) - 1 : $to.index(0))
		const other = direction === -1 ? first - 1 : last + 1

		if (other < 0 || other >= doc.childCount || last < first) return false

		if (dispatch !== undefined) {
			let start = 0

			for (let index = 0; index < first; index++) start += doc.child(index).nodeSize

			let end = start

			for (let index = first; index <= last; index++) end += doc.child(index).nodeSize

			const moved = doc.child(other)
			const size = moved.nodeSize
			const tr =
				direction === -1
					? state.tr.delete(start - size, start).insert(end - size, moved)
					: state.tr.delete(end, end + size).insert(start, moved)
			const shift = direction === -1 ? -size : size

			tr.setSelection(TextSelection.create(tr.doc, selection.anchor + shift, selection.head + shift))
			dispatch(tr.scrollIntoView())
		}

		return true
	}
}

// A state over a whole body with everything selected: formatting a selected shape that is not being edited. Never a
// caret, not even over a body without text: a command that inserts at a caret (setHyperlink) puts nothing in one.
export function selectAllIn(state: EditorState): EditorState {
	return state.apply(state.tr.setSelection(new AllSelection(state.doc)))
}

// Pasted content, sanitized to <p>/<pre> blocks of text, <br>, tabs and b/i/u/s (react/docx/edit/clipboard.ts
// safeClipboardHtml), read as paragraphs whose runs take the caret's run properties with those flags on top.
export interface PastedElement {
	readonly nodeName: string
	readonly nodeType: number
	readonly textContent: string | null
	readonly childNodes: ArrayLike<PastedElement>
	hasAttribute?(name: string): boolean
}

const PASTE_FLAGS: Readonly<Record<string, RunPatch>> = {
	B: { b: true },
	STRONG: { b: true },
	I: { i: true },
	EM: { i: true },
	U: { u: "sng" },
	S: { strike: "sngStrike" }
}

// The lines pasted in place of `over`, as paragraphs with the properties of the one it starts in, as Enter gives them;
// the last of several, which any text after `over` joins, has the properties of that text's paragraph. Null: none.
function pastedLines(lines: readonly (readonly Node[])[], over: Selection | null): Slice {
	if (lines.length === 0) return Slice.empty

	const last = lines.length - 1
	const joined = over !== null && last > 0 && over.$to.parentOffset < over.$to.parent.content.size
	const paragraphs = lines.map((content, index) => {
		const from = joined && index === last ? over.$to.parent : over?.$from.parent

		return presentationTextSchema.nodes.paragraph.create(from === undefined ? null : { ...from.attrs, origin: NO_ORIGIN }, content)
	})

	// One pasted line joins the paragraph it lands in; more split it.
	return new Slice(Fragment.from(paragraphs), 1, 1)
}

// `over`: the selection the content replaces (pastedLines).
export function pastedSlice(body: PastedElement, base: RunProps, over: Selection | null): Slice {
	const schema = presentationTextSchema
	const lines: Node[][] = []

	const inline = (element: PastedElement, rPr: RunProps, out: Node[]): void => {
		for (let index = 0; index < element.childNodes.length; index++) {
			const child = element.childNodes[index] as PastedElement

			if (child.nodeType === 3) {
				pastedText((child.textContent ?? "").replace(/[\r\n]+/gu, " "), rPr, out)
			} else if (child.nodeName === "BR") {
				out.push(schema.nodes.br.create({ rPr }))
			} else if (child.nodeName === "SPAN" && child.hasAttribute?.("data-fo-tab") === true) {
				out.push(schema.text("\t", [RUN_MARK.create({ rPr })]))
			} else {
				const flag = PASTE_FLAGS[child.nodeName]

				inline(child, flag === undefined ? rPr : patched(rPr, flag), out)
			}
		}
	}

	for (let index = 0; index < body.childNodes.length; index++) {
		const block = body.childNodes[index] as PastedElement
		const content: Node[] = []

		inline(block, base, content)
		lines.push(content)
	}

	return pastedLines(lines, over)
}

// Pasted text as inline nodes: U+000B (the line break PowerPoint and Word put on the clipboard) as a:br, and what XML
// cannot carry taken out (xmlSafeText), so a paste never holds text the worker refuses.
function pastedText(text: string, rPr: RunProps, out: Node[]): void {
	const schema = presentationTextSchema
	const pieces = text.split("\u000b")

	pieces.forEach((piece, index) => {
		if (index > 0) out.push(schema.nodes.br.create({ rPr }))

		const safe = xmlSafeText(piece)

		if (safe.length > 0) out.push(schema.text(safe, [RUN_MARK.create({ rPr })]))
	})
}

// Plain text pasted in place of `over`: lines become paragraphs, with the caret's run properties.
export function plainTextSlice(text: string, base: RunProps, over: Selection | null): Slice {
	const lines = text.replace(/\r\n?/gu, "\n").split("\n")

	return pastedLines(
		lines.map(line => {
			const content: Node[] = []

			pastedText(line, base, content)

			return content
		}),
		over
	)
}

// Plain text as a body of its own (speaker notes drafted for a slide): one paragraph per line, no paragraph or run
// properties, so the body's master styles it; what XML cannot carry taken out.
export function plainTextBody(text: string): TextBody {
	const paragraphs: Paragraph[] = text
		.replace(/\r\n?/gu, "\n")
		.split("\n")
		.map(line => {
			const safe = xmlSafeText(line)

			return { pPr: {}, runs: safe.length === 0 ? [] : [{ kind: "r", text: safe, rPr: {} }] }
		})

	return { bodyPr: {}, paragraphs }
}

// One word character's base, a whole code point (sticky: tested at lastIndex), and a mark. A mark (Thai vowels and
// tones, combining accents) belongs to a word only after a word base: one after a symbol (an emoji's variation
// selector, a keycap) is not a word character, so a word never starts or ends inside a grapheme cluster.
const WORD_BASE = /[\p{L}\p{N}_'’]/uy
const MARK = /\p{M}/uy

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff
}

// The start of the code point ending at `at` (> 0).
function codePointBefore(text: string, at: number): number {
	return at >= 2 && isLowSurrogate(text.charCodeAt(at - 1)) && isHighSurrogate(text.charCodeAt(at - 2)) ? at - 2 : at - 1
}

function isMark(text: string, at: number): boolean {
	MARK.lastIndex = at

	return MARK.test(text)
}

// The end of the word character (a word base with the marks after it) starting at `at`, or `at` where none does.
function wordCharEnd(text: string, at: number): number {
	WORD_BASE.lastIndex = at

	if (!WORD_BASE.test(text)) return at

	let end = WORD_BASE.lastIndex

	while (isMark(text, end)) end = MARK.lastIndex

	return end
}

// The start of the word character ending at `at`, or `at` where none does.
function wordCharStart(text: string, at: number): number {
	if (at === 0) return at

	let base = codePointBefore(text, at)

	while (base > 0 && isMark(text, base)) base = codePointBefore(text, base)

	return wordCharEnd(text, base) === at ? base : at
}

// The bounds of the run of word characters around `at`.
function wordRunStart(text: string, at: number): number {
	for (let previous = wordCharStart(text, at); previous !== at; previous = wordCharStart(text, at)) at = previous

	return at
}

function wordRunEnd(text: string, at: number): number {
	for (let next = wordCharEnd(text, at); next !== at; next = wordCharEnd(text, at)) at = next

	return at
}

// null: the engine has no Intl.Segmenter (a run of word characters is then one word).
let words: Intl.Segmenter | null | undefined

function wordSegmenter(): Intl.Segmenter | null {
	if (words === undefined) {
		const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter

		words = Segmenter === undefined ? null : new Segmenter(undefined, { granularity: "word" })
	}

	return words
}

// The offsets inside the word run [from, to) where the segmenter puts two words side by side (UAX #29 with the
// engine's dictionaries for scripts without spaces). Only word-like neighbours split the run, so an apostrophe or an
// underscore the segmenter leaves apart still belongs to the word as before.
function wordSplits(text: string, from: number, to: number): number[] {
	const segmenter = wordSegmenter()
	const splits: number[] = []

	if (segmenter === null) return splits

	let previousWordLike = false

	for (const segment of segmenter.segment(text.slice(from, to))) {
		const wordLike = segment.isWordLike === true

		if (segment.index > 0 && previousWordLike && wordLike) splits.push(from + segment.index)

		previousWordLike = wordLike
	}

	return splits
}

// null: the engine has no Intl.Segmenter (steps then go by code point).
let graphemes: Intl.Segmenter | null | undefined

function graphemeSegmenter(): Intl.Segmenter | null {
	if (graphemes === undefined) {
		const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter

		graphemes = Segmenter === undefined ? null : new Segmenter(undefined, { granularity: "grapheme" })
	}

	return graphemes
}

// The offset one user-perceived character (an extended grapheme cluster, UAX #29: a letter with its marks, a flag, an
// emoji ZWJ sequence) from `offset` in `text`.
function characterStep(text: string, offset: number, direction: 1 | -1): number {
	const segmenter = graphemeSegmenter()

	if (segmenter !== null) {
		const segment = segmenter.segment(text).containing(direction === 1 ? offset : offset - 1)

		if (segment !== undefined) return direction === 1 ? segment.index + segment.segment.length : segment.index
	}

	const next = offset + direction
	const code = text.charCodeAt(direction === 1 ? next : offset - 1)

	// One step over a pair: forward past its low half, backward from after it.
	if (direction === 1 && next < text.length && isLowSurrogate(code)) return next + 1
	if (direction === -1 && offset - 2 >= 0 && isLowSurrogate(code)) return offset - 2

	return next
}

// The position one character (a grapheme cluster whole, an atom whole) or one word from `pos` in `direction`, across
// paragraph ends.
function stepFrom(doc: Node, pos: number, direction: 1 | -1, unit: "char" | "word"): number {
	const $pos = doc.resolve(pos)
	const paragraph = $pos.parent
	const start = $pos.start()
	const offset = $pos.parentOffset

	if (direction === -1 && offset === 0) return $pos.index(0) === 0 ? pos : pos - 2
	if (direction === 1 && offset === paragraph.content.size) return $pos.index(0) >= doc.childCount - 1 ? pos : pos + 2

	const text = paragraph.textBetween(0, paragraph.content.size, undefined, "￼")

	if (unit === "char") return start + characterStep(text, offset, direction)

	let at = offset

	if (direction === 1) {
		while (at < text.length && wordCharEnd(text, at) === at) at++

		const end = wordRunEnd(text, at)

		return start + (wordSplits(text, wordRunStart(text, at), end).find(split => split > at) ?? end)
	}

	while (at > 0 && wordCharStart(text, at) === at) at--

	const from = wordRunStart(text, at)

	return start + (wordSplits(text, from, wordRunEnd(text, at)).findLast(split => split < at) ?? from)
}

// Left and Right (Alt or Ctrl: by word), Shift extending: moves made on the document's logical positions, so a key
// held down never races the sink's own selection.
export function horizontalMove(direction: 1 | -1, unit: "char" | "word", extend: boolean): TextCommand {
	return (state, dispatch) => {
		const selection = state.selection
		let anchor = selection.anchor
		let head: number

		if (!extend && !selection.empty && unit === "char") {
			head = direction === 1 ? selection.to : selection.from
		} else {
			head = stepFrom(state.doc, selection.head, direction, unit)
		}

		if (!extend) anchor = head

		dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, anchor, head)).scrollIntoView())

		return true
	}
}
