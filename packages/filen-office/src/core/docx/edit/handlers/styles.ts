import type { Node } from "prosemirror-model"
import { closeHistory } from "prosemirror-history"
import type { Transaction } from "prosemirror-state"
import { canonicalStyleName, type DocxStyles, type StyleDef } from "../../styles/styles"
import { hasStyleDefinition } from "../../write/styles"
import type { DocxStyleDefinition, DocxStyleKind, DocxStyleLineSpacing } from "../commands/styles"
import type { DocxEditContext } from "../context"
import { AttrChanges } from "../attrs"
import { caretMarks, changeMarks, runPieces, selectedParagraphs, withMark, wordAround } from "../formats"
import { markInternal } from "../invariants/index"
import { formattingRestricted, styleLocked } from "../protection"
import type { DocumentCommandContext, FeatureHandlers, StoryCommandContext } from "../registry"
import { docxSchema } from "../schema"
import { docStyleChanges, newStyleId, withStyleChange } from "../styleChanges"
import { writable } from "./formatting"

// The document's own styles: style.apply puts any paragraph or character style on the selection (a story
// command); style.create and style.modify change definitions, held on the body (document commands, so they undo
// with the body whatever story is being edited).

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// The styles the document resolves with: the file's, with those edits created or changed (the editor's planned
// definitions, PagedEditor.syncDefinitions).
export function documentStyles(context: DocxEditContext): DocxStyles {
	return context.resolver.styles
}

function paragraphStyleTransaction(context: StoryCommandContext, style: StyleDef, styles: DocxStyles): Transaction | null {
	const paragraphs = selectedParagraphs(context.state)

	if (paragraphs.length === 0) return null

	// The default paragraph style is no w:pStyle.
	const styleId = style === styles.defaultOf("paragraph") ? null : style.id
	const changes = new AttrChanges()

	for (const at of paragraphs) changes.set(at.node, at.pos, { styleId })

	const tr = context.state.tr

	changes.step(tr)

	return tr.docChanged ? tr : null
}

// A character style on the selection, the word a caret is in (as Word formats it), or what is typed next; the
// default character style takes the character style off.
function characterStyleTransaction(context: StoryCommandContext, style: StyleDef, styles: DocxStyles): Transaction | null {
	const state = context.state
	const mark = style === styles.defaultOf("character") ? undefined : marks.char_style.create({ styleId: style.id })
	const word = wordAround(state)

	if (state.selection.empty && word === undefined) {
		if (state.selection.$from.parent.type !== nodes.paragraph) return null

		return state.tr.setStoredMarks(withMark(caretMarks(state, context.session.formats), marks.char_style, mark))
	}

	const pieces = runPieces(state, word === undefined ? undefined : [word])

	if (pieces.length === 0) return null

	const tr = state.tr

	changeMarks(tr, pieces, marks.char_style, () => mark)

	return tr.docChanged ? tr : null
}

// Part of one paragraph selected (not all its text): a linked paragraph style applies as its character style there,
// as Word applies it.
function partOfParagraph(context: StoryCommandContext): boolean {
	const { $from, $to, empty } = context.state.selection

	if (empty || $from.parent !== $to.parent || $from.parent.type !== nodes.paragraph) return false

	return $from.parentOffset > 0 || $to.parentOffset < $from.parent.content.size
}

function applyStyle(context: StoryCommandContext, styleId: string): Transaction | null {
	const styles = documentStyles(context.context)
	const style = styles.byId(styleId)

	if (style === undefined || (style.type !== "paragraph" && style.type !== "character")) return null

	const linked = style.type === "paragraph" ? styles.linked(style) : undefined
	const applied = linked?.type === "character" && partOfParagraph(context) ? linked : style

	if (
		formattingRestricted(context.context) &&
		styleLocked(context.context, applied.id, applied.type === "character" ? "character" : "paragraph")
	)
		return null

	return applied.type === "paragraph"
		? paragraphStyleTransaction(context, applied, styles)
		: characterStyleTransaction(context, applied, styles)
}

// ---- definitions ------------------------------------------------------------------------------------------

function definitionsWritable(context: DocumentCommandContext): boolean {
	return !context.editor.body.session.readOnly && !formattingRestricted(context.context)
}

// A name no other style has, nor a built-in style Word knows (a latent style, or one the writer defines).
export function nameFree(context: DocxEditContext, name: string, self: string | undefined): boolean {
	const styles = documentStyles(context)
	const key = canonicalStyleName(name)
	const holder = styles.byName(key)

	if (holder !== undefined) return holder.id === self
	if (hasStyleDefinition(key) || styles.latent.exceptions.has(key) || context.styles.latent.exceptions.has(key)) return false

	for (const added of context.newStyles.values()) if (canonicalStyleName(added) === key) return false

	return true
}

// Whether `basedOn` and `next` of a definition for style `self` (undefined: a new one) of `kind` name styles that
// can hold them: of the same type and no cycle (a style based on itself, through others).
function referencesValid(styles: DocxStyles, definition: DocxStyleDefinition, kind: DocxStyleKind, self: string | undefined): boolean {
	const basedOn = definition.basedOn

	if (basedOn !== undefined && basedOn !== null) {
		const parent = styles.byId(basedOn)

		if (parent === undefined || parent.type !== kind || parent.id === self) return false

		if (self !== undefined) for (const ancestor of styles.chain(parent)) if (ancestor.id === self) return false
	}

	const next = definition.next

	if (next !== undefined && next !== null) {
		if (kind !== "paragraph") return false

		const target = styles.byId(next)

		if (target === undefined || target.type !== "paragraph") return false
	}

	return true
}

// Properties only a paragraph style holds (a character style's are dropped by the writer and resolver).
const PARAGRAPH_ONLY: ReadonlySet<string> = new Set(["next", "align", "spaceBefore", "spaceAfter", "lineSpacing"])

function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false

	const x = a as DocxStyleLineSpacing
	const y = b as DocxStyleLineSpacing

	return x.rule === y.rule && x.value === y.value
}

// Whether `style` already has `value` as its name, base or next style.
function heldBy(style: StyleDef, key: string, value: unknown): boolean {
	switch (key) {
		case "name":
			return value === style.name
		case "basedOn":
			return (value ?? undefined) === style.basedOn
		case "next":
			return (value ?? undefined) === style.next
		default:
			return false
	}
}

// What of `definition` a style of `kind` holds and changes: not what the style already has (`style`, and `recorded`,
// what edits defined for it), nor what its kind cannot hold.
function effectiveDefinition(
	definition: DocxStyleDefinition,
	kind: DocxStyleKind,
	style: StyleDef | undefined,
	recorded: DocxStyleDefinition | undefined
): DocxStyleDefinition {
	const out: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(definition)) {
		if (value === undefined || (kind !== "paragraph" && PARAGRAPH_ONLY.has(key))) continue

		if (
			style !== undefined &&
			(heldBy(style, key, value) || (recorded !== undefined && key in recorded && sameValue(Reflect.get(recorded, key), value)))
		)
			continue

		out[key] = value
	}

	return out as DocxStyleDefinition
}

// Commits new definitions on the body (an internal transaction: definitions are no tracked change), the story
// being edited told; an undo step of its own. The transaction committed, or undefined.
function commitChanges(
	context: DocumentCommandContext,
	build: (doc: Node) => ReturnType<typeof docStyleChanges> | undefined
): Transaction | undefined {
	const editor = context.editor
	const body = editor.body.session
	const changes = build(body.state.doc)

	if (changes === undefined) return undefined

	const tr = closeHistory(markInternal(body.state.tr.setDocAttribute("styleChanges", changes)))

	if (!body.dispatch(tr)) return undefined
	if (editor.session !== body) editor.session.invalidate()

	return tr
}

function createStyle(
	context: DocumentCommandContext,
	command: { readonly kind: DocxStyleKind; readonly name: string; readonly definition: DocxStyleDefinition }
): boolean {
	const edit = context.context
	const styles = documentStyles(edit)
	const { kind, name } = command

	if (!nameFree(edit, name, undefined)) return false

	// Based on the default style of its type unless it says otherwise.
	const fallback = styles.defaultOf(kind)?.id ?? null
	const definition: DocxStyleDefinition = {
		...effectiveDefinition(command.definition, kind, undefined, undefined),
		name,
		basedOn: command.definition.basedOn === undefined ? fallback : command.definition.basedOn
	}

	if (!referencesValid(styles, definition, kind, undefined)) return false

	const id = newStyleId(edit, name)
	const committed = commitChanges(context, doc => withStyleChange(docStyleChanges(doc), id, kind, true, definition))

	if (committed === undefined) return false

	// What the new style was made from takes it (Word's New Style from formatting): in the body, in the same undo
	// step as the definition; in another story, as a step of that story.
	const editor = context.editor
	const apply = { type: "style.apply", styleId: id } as const

	if (editor.session === editor.body.session) editor.session.execute(apply, committed)
	else editor.execute(apply)

	return true
}

// Whether style `id` keeps its definition whatever an edit says: an RTF file's own styles, which its body states
// whole at every use (the style sheet entry only names them), so the RTF writer adds new styles but changes none
// of the file's.
export function definitionKept(context: DocxEditContext, id: string): boolean {
	return context.format === "rtf" && context.styles.byId(id) !== undefined
}

function modifyStyle(
	context: DocumentCommandContext,
	command: { readonly styleId: string; readonly definition: DocxStyleDefinition }
): boolean {
	const edit = context.context
	const styles = documentStyles(edit)
	const style = styles.byId(command.styleId)

	if (style === undefined || (style.type !== "paragraph" && style.type !== "character")) return false
	if (definitionKept(edit, style.id)) return false

	const kind = style.type
	const change = docStyleChanges(context.editor.body.session.state.doc)[style.id]
	const definition = effectiveDefinition(command.definition, kind, style, change?.definition)

	// Nothing that changes the style: no edit.
	if (Object.keys(definition).length === 0) return false

	if (definition.name !== undefined) {
		// A built-in style keeps its name (Word gives it an alias instead).
		if (change?.created !== true && !style.custom) return false
		if (!nameFree(edit, definition.name, style.id)) return false
	}

	if (!referencesValid(styles, definition, kind, style.id)) return false

	return commitChanges(context, doc => withStyleChange(docStyleChanges(doc), style.id, kind, false, definition)) !== undefined
}

export const STYLE_HANDLERS: FeatureHandlers = {
	story: {
		"style.apply": {
			enabled: writable,
			run: (context, command) => applyStyle(context, command.styleId)
		}
	},
	document: {
		"style.create": {
			enabled: definitionsWritable,
			run: (context, command) => createStyle(context, command)
		},
		"style.modify": {
			enabled: definitionsWritable,
			run: (context, command) => modifyStyle(context, command)
		}
	}
}
