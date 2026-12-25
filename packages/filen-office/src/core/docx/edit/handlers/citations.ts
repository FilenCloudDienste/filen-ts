import type { EditorState } from "prosemirror-state"
import {
	addSource,
	BIBLIOGRAPHY_FIELD_CODE,
	canAddSources,
	citationCode,
	documentSources,
	findSource,
	removeSource,
	sourceTag,
	type DocxSource
} from "../../fields/bibliography"
import { parseFieldCode } from "../../fields/code"
import {
	insertableMergeField,
	mergeFieldCode,
	mergeFieldResult,
	mergeRecipients,
	parseRecipients,
	setMergeRecipients,
	setMergeRecord
} from "../../fields/merge"
import type { DocxModel, Story } from "../../model/index"
import type { PagedEditor } from "../../paged/editor"
import { AttrChanges } from "../attrs"
import type { DocxNewSource } from "../commands/fields"
import type { DocumentCommandContext, FeatureHandlers } from "../registry"
import { docxSchema } from "../schema"
import type { DocxEditorSession } from "../session"
import { insertField, updated } from "./fields"

// Citations and mail merge: Insert Citation (a CITATION field to a source of the document's list, or to one
// created then), Insert Bibliography (a BIBLIOGRAPHY field), Insert Merge Field (a MERGEFIELD), Select Recipients
// and Preview Results (every merge field of the document showing a record of the list, or the field names).

const nodes = docxSchema.nodes

function writable(context: DocumentCommandContext): boolean {
	return !context.editor.body.session.readOnly && !context.session.readOnly
}

function inParagraph(state: EditorState): boolean {
	const { $from, $to } = state.selection

	return $from.parent.type === nodes.paragraph && $to.parent.type === nodes.paragraph
}

const insertable = (context: DocumentCommandContext): boolean => writable(context) && inParagraph(context.session.state)

async function insertCitation(
	editor: PagedEditor,
	input: { readonly tag?: string; readonly source?: DocxNewSource; readonly pages?: string | undefined }
): Promise<boolean> {
	const session = editor.session
	const context = session.context
	const sources = await documentSources(context)

	if (editor.session !== session || session.readOnly || !inParagraph(session.state)) return false

	const code = (tag: string): string => citationCode(tag, input.pages === undefined ? {} : { pages: input.pages })

	if (input.source === undefined) {
		const found = input.tag === undefined ? undefined : findSource(sources.list, input.tag)

		return found !== undefined && (await insertField(editor, code(found.tag), { sources }))
	}

	if (!canAddSources(context)) return false

	const source: DocxSource = { ...input.source, tag: sourceTag(input.source, sources.list) }

	if (!addSource(context, source)) return false

	// A source no citation was inserted to is not kept.
	if (await insertField(editor, code(source.tag), { sources: { apa: sources.apa, list: [...sources.list, source] } })) return true

	removeSource(context, source.tag)

	return false
}

async function insertBibliography(editor: PagedEditor): Promise<boolean> {
	const session = editor.session
	const sources = await documentSources(session.context)

	return editor.session === session && (await insertField(editor, BIBLIOGRAPHY_FIELD_CODE, { sources }))
}

// The stories of the source, text boxes too, holding merge fields (their sessions made for a preview), by document.
const mergeStoriesOf = new WeakMap<DocxModel, readonly number[]>()

function mergeStories(model: DocxModel): readonly number[] {
	let found = mergeStoriesOf.get(model)

	if (found !== undefined) return found

	// Each part's stories by their first item: they do not overlap, but for a text box, within the story holding it.
	const byPart = new Map<number, Story[]>()

	for (const story of model.stories) {
		if (story.item < 0 || model.parts[story.part] === undefined) continue

		let list = byPart.get(story.part)

		if (list === undefined) {
			list = []
			byPart.set(story.part, list)
		}

		list.push(story)
	}

	const marked = new Set<number>()

	for (const [index, stories] of byPart) {
		const part = model.parts[index]

		if (part === undefined) continue

		stories.sort((a, b) => a.item - b.item)

		for (let field = 0; field < part.fields.count; field++) {
			const begin = part.fields.begin[field] ?? -1
			// The last story starting at or before `begin`.
			let low = 0
			let high = stories.length - 1
			let at = -1

			while (low <= high) {
				const middle = (low + high) >> 1

				if ((stories[middle]?.item ?? Infinity) <= begin) {
					at = middle
					low = middle + 1
				} else high = middle - 1
			}

			let story = stories[at]

			// After a text box that ended: in the story holding it, or further out.
			while (story !== undefined && begin >= part.end(story.item)) story = model.stories[story.parent]

			if (story === undefined || marked.has(story.index)) continue
			if (part.fieldType(field) === "MERGEFIELD") marked.add(story.index)
		}
	}

	found = model.stories.filter(story => marked.has(story.index)).map(story => story.index)
	mergeStoriesOf.set(model, found)

	return found
}

// Every merge field of `session`'s document given what it shows now, deleted ones too: no edit of the document
// (not tracked, no undo step, a document unchanged since saved stays so: a save writes merge fields with their
// names).
function refreshMergeFields(session: DocxEditorSession): void {
	if (session.readOnly) return

	const changes = new AttrChanges()

	session.state.doc.descendants((node, pos) => {
		if (node.type !== nodes.field) return !node.isLeaf
		if (node.attrs["type"] !== "MERGEFIELD") return false

		const instruction = node.attrs["instruction"] as string
		const result = mergeFieldResult(parseFieldCode(instruction), instruction, session.context)

		if (result !== undefined && result !== node.attrs["result"]) changes.set(node, pos, updated(session, node, result, undefined))

		return false
	})

	if (changes.empty) return

	const tr = session.state.tr

	changes.step(tr)
	session.dispatchDisplay(tr)
}

// Every story's merge fields: those of the stories entered, and of the source's stories holding any.
function refreshAll(editor: PagedEditor): void {
	const sessions = new Set(editor.sessions)

	for (const index of mergeStories(editor.body.session.context.model)) {
		const session = editor.storySession(index)

		if (session !== undefined) sessions.add(session)
	}

	for (const session of sessions) refreshMergeFields(session)
}

export const CITATION_HANDLERS: FeatureHandlers = {
	document: {
		"citation.insert": {
			enabled: insertable,
			run: (context, command) => insertCitation(context.editor, command)
		},
		"bibliography.insert": {
			enabled: insertable,
			run: context => insertBibliography(context.editor)
		},
		"merge.insertField": {
			enabled: insertable,
			run: (context, command) =>
				insertableMergeField(command.name, mergeRecipients(context.context)) &&
				insertField(context.editor, mergeFieldCode(command.name))
		},
		"merge.recipients": {
			enabled: writable,
			run: (context, command) => {
				if (command.text === "") setMergeRecipients(context.context, undefined)
				else {
					const recipients = parseRecipients(command.text)

					if (recipients === undefined) return false

					setMergeRecipients(context.context, recipients)
				}

				refreshAll(context.editor)

				return true
			}
		},
		"merge.preview": {
			enabled: context => writable(context) && mergeRecipients(context.context) !== undefined,
			run: (context, command) => {
				if (!setMergeRecord(context.context, command.record)) return false

				refreshAll(context.editor)

				return true
			}
		}
	}
}
