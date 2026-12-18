import type { Node } from "prosemirror-model"
import type { DocxStyleDefinition, DocxStyleKind } from "./commands/styles"
import type { DocxEditContext } from "./context"

// Style definitions the editor created or changed, held as the body's `styleChanges` doc attribute (so they undo
// with the body, in the order of edits across stories): by style id, what each defines now. The save writes them
// into the styles part (write/styles.ts stylesPart); layout uses them through the editor's planned styles.

export interface DocxStyleChange {
	readonly kind: DocxStyleKind
	// A style the file does not define: the save adds it.
	readonly created: boolean
	// Every change made to the style, the later ones over the earlier (a created style's holds its name).
	readonly definition: DocxStyleDefinition
}

export type DocxStyleChanges = Readonly<Record<string, DocxStyleChange>>

export const NO_STYLE_CHANGES: DocxStyleChanges = Object.freeze({})

export function docStyleChanges(doc: Node): DocxStyleChanges {
	const value: unknown = doc.attrs["styleChanges"]

	return typeof value === "object" && value !== null ? (value as DocxStyleChanges) : NO_STYLE_CHANGES
}

// `later` over `earlier`, property by property (an undefined property leaves the earlier one).
export function mergeDefinitions(earlier: DocxStyleDefinition, later: DocxStyleDefinition): DocxStyleDefinition {
	const out: Record<string, unknown> = { ...earlier }

	for (const [key, value] of Object.entries(later)) if (value !== undefined) out[key] = value

	return Object.freeze(out) as DocxStyleDefinition
}

// The changes with `id` changed by `definition` (merged over an earlier change of it).
export function withStyleChange(
	changes: DocxStyleChanges,
	id: string,
	kind: DocxStyleKind,
	created: boolean,
	definition: DocxStyleDefinition
): DocxStyleChanges {
	const earlier = changes[id]
	const change: DocxStyleChange = Object.freeze({
		kind: earlier?.kind ?? kind,
		created: earlier?.created ?? created,
		definition: earlier === undefined ? Object.freeze({ ...definition }) : mergeDefinitions(earlier.definition, definition)
	})

	return Object.freeze({ ...changes, [id]: change })
}

// Whether a style id is taken: by a style the document defines or one an edit added (a built-in style commands
// use, a style created and undone since: its id is never handed out again, so a redo gets it back unchanged).
export function styleIdTaken(context: DocxEditContext, id: string): boolean {
	return (
		context.styles.byId(id) !== undefined ||
		context.resolver.styles.byId(id) !== undefined ||
		context.newStyles.has(id) ||
		context.createdStyleIds.has(id.toLowerCase())
	)
}

// Word makes a new style's id from its name, letters and digits only (ST_String, compared case-insensitively by
// some producers), made unique with a number.
export function newStyleId(context: DocxEditContext, name: string): string {
	const base = name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 200) || "Style"
	let id = base

	for (let n = 1; styleIdTaken(context, id); n++) id = `${base}${String(n)}`

	context.createdStyleIds.add(id.toLowerCase())

	return id
}

// Adds to `out` the built-in styles commands added (`added`, id -> name) that `changes` need whether or not content
// uses them: those changed, and those a changed style is based on or followed by, through the changes of those.
export function styleChangeReferences(changes: DocxStyleChanges, added: ReadonlyMap<string, string>, out: Map<string, string>): void {
	const pending = Object.keys(changes)
	const seen = new Set(pending)

	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		const name = added.get(id)

		if (name !== undefined) out.set(id, name)

		const definition = changes[id]?.definition

		for (const reference of [definition?.basedOn, definition?.next]) {
			if (typeof reference !== "string" || seen.has(reference) || !added.has(reference)) continue

			seen.add(reference)
			pending.push(reference)
		}
	}
}
