import type { Node } from "prosemirror-model"
import { Transform } from "prosemirror-transform"
import { MERGE_FIELD_NAME, MERGE_TEXT_MAX } from "../edit/commands/fields"
import type { DocxEditContext } from "../edit/context"
import { docxSchema } from "../edit/schema"
import { caseFormat, fieldTokens, parseFieldCode, type FieldCode } from "./code"
import { untrackedFieldResult, type FieldUpdate } from "./result"

// Mail merge (ECMA-376 Part 1 §17.16.5.35 MERGEFIELD): a field shows «Name» until a recipient list is attached
// and a record previewed, then that record's value with its \b text before and \f text after (when the value
// is not empty) and its \* case switches. The list (a delimited text file's rows, its first row the field names)
// is held for the editing session only: Word keeps the data source outside the document too, and a save writes
// merge fields with their names, never a previewed record's values.

export interface MergeRecipients {
	// Field names as merge fields name them (Word's: spaces as underscores).
	readonly fields: readonly string[]
	readonly records: readonly (readonly string[])[]
}

interface MergeState {
	readonly recipients: MergeRecipients
	// The record previewed; -1 shows the field names.
	record: number
}

export const MAX_MERGE_FIELDS = 255
export const MAX_MERGE_RECORDS = 100_000
const MAX_MERGE_VALUE = 32_767

const states = new WeakMap<DocxEditContext, MergeState>()
// Every list attached during the session, kept after it is detached or replaced: an undo or a paste brings back a
// field as it was, a record's value in its result, whatever the list or preview is then.
const attached = new WeakMap<DocxEditContext, MergeRecipients[]>()

export function mergeRecipients(context: DocxEditContext): MergeRecipients | undefined {
	return states.get(context)?.recipients
}

// The record previewed, -1 while field names show.
export function mergeRecord(context: DocxEditContext): number {
	return states.get(context)?.record ?? -1
}

export function setMergeRecipients(context: DocxEditContext, recipients: MergeRecipients | undefined): void {
	if (recipients === undefined) {
		states.delete(context)

		return
	}

	states.set(context, { recipients, record: -1 })

	const lists = attached.get(context)

	if (lists === undefined) attached.set(context, [recipients])
	else if (!lists.some(list => sameRecipients(list, recipients))) lists.push(recipients)
}

function sameRows(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((value, k) => value === b[k])
}

// Whether two lists hold the same fields and records (a list attached again is kept once).
function sameRecipients(a: MergeRecipients, b: MergeRecipients): boolean {
	return (
		a.records.length === b.records.length &&
		sameRows(a.fields, b.fields) &&
		a.records.every((row, k) => {
			const other = b.records[k]

			return other !== undefined && sameRows(row, other)
		})
	)
}

// Previews `record` (-1: the field names); false when the list has no such record.
export function setMergeRecord(context: DocxEditContext, record: number): boolean {
	const state = states.get(context)

	if (record === -1) {
		if (state !== undefined) state.record = -1

		return true
	}

	if (state === undefined || !Number.isInteger(record) || record < 0 || record >= state.recipients.records.length) return false

	state.record = record

	return true
}

// A field name as a merge field matches it: Word turns spaces into underscores; case does not matter.
export function mergeFieldKey(name: string): string {
	return name.trim().replace(/\s+/gu, "_").toLowerCase()
}

// Word's merge field name for a column heading.
export function mergeFieldName(heading: string): string {
	return heading.trim().replace(/\s+/gu, "_")
}

// Whether Insert Merge Field takes `name`: a name as Word's own (MERGE_FIELD_NAME), or a field of the recipient
// list (whatever its heading holds: the code quotes it).
export function insertableMergeField(name: string, recipients: MergeRecipients | undefined): boolean {
	if (MERGE_FIELD_NAME.test(name)) return true
	if (recipients === undefined || name.trim() === "") return false

	const key = mergeFieldKey(name)

	return recipients.fields.some(field => mergeFieldKey(field) === key)
}

// A MERGEFIELD's code for `name`.
export function mergeFieldCode(name: string): string {
	const field = mergeFieldName(name)

	return ` MERGEFIELD ${/^[^\s"\\]+$/.test(field) ? field : `"${field.replace(/["\\]/g, "\\$&")}"`} `
}

// The \b and \f texts of a MERGEFIELD (its own switches, parsed here: they take text that may hold spaces).
function around(instruction: string): { before: string; after: string } {
	const tokens = fieldTokens(instruction)
	let before = ""
	let after = ""

	for (let k = 1; k < tokens.length; k++) {
		const token = tokens[k]
		const next = tokens[k + 1]

		if (token?.switch !== true || next === undefined || next.switch) continue

		const name = token.value.toLowerCase()

		if (name === "b") before = next.value
		else if (name === "f") after = next.value
		else continue

		k++
	}

	return { before, after }
}

// What a MERGEFIELD named `name` shows while no record is previewed.
function mergeFieldNameText(name: string): string {
	return `«${name.trim()}»`
}

// The name text of a MERGEFIELD with `instruction`; undefined without a name.
function nameTextOf(instruction: string): string | undefined {
	const name = parseFieldCode(instruction).args[0]

	return name === undefined || name.trim() === "" ? undefined : mergeFieldNameText(name)
}

// Whether `text` is what a MERGEFIELD with `instruction` shows for a record of one of `lists`.
function recordText(text: string, instruction: string, lists: readonly MergeRecipients[]): boolean {
	if (text === "") return false

	const code = parseFieldCode(instruction)
	const name = code.args[0]

	if (name === undefined || name.trim() === "") return false

	const key = mergeFieldKey(name)
	const { before, after } = around(instruction)

	return lists.some(list => {
		const column = list.fields.findIndex(field => mergeFieldKey(field) === key)

		return (
			column >= 0 &&
			list.records.some(row => {
				const value = row[column] ?? ""

				return value !== "" && `${before}${caseFormat(value, code)}${after}` === text
			})
		)
	})
}

// What a save writes as the result of a MERGEFIELD `node` showing a record (previewed now, or a record's value of
// a list attached during the session): its name text (undefined otherwise, or for another field: its result as
// it is).
export function mergeSavedResult(node: Node, context: DocxEditContext): string | undefined {
	if (node.attrs["type"] !== "MERGEFIELD") return undefined

	const lists = attached.get(context)

	if (lists === undefined) return undefined

	const instruction = node.attrs["instruction"] as string
	const text = nameTextOf(instruction)
	const result = node.attrs["result"] as string

	return text === undefined || text === result || (mergeRecord(context) < 0 && !recordText(result, instruction, lists)) ? undefined : text
}

// `doc` as a save writes it once a recipient list was attached during the session: its merge fields (deleted ones
// too) showing a record (previewed now, or a record's value of any list attached since, an undo or a paste brings
// back a field as it was) with their names, as they show with none previewed; a tracked update's result before it
// that is a record's value written as the field's name; the same node otherwise.
export function mergeSavedDoc(doc: Node, context: DocxEditContext): Node {
	const lists = attached.get(context)

	if (lists === undefined) return doc

	const shown = mergeRecord(context) >= 0
	let tr: Transform | undefined

	doc.descendants((node, pos) => {
		if (node.type !== docxSchema.nodes.field) return !node.isLeaf
		if (node.attrs["type"] !== "MERGEFIELD") return false

		const instruction = node.attrs["instruction"] as string
		const text = nameTextOf(instruction)

		if (text === undefined) return false

		const result = node.attrs["result"] as string
		const attrs: Record<string, unknown> =
			text !== result && (shown || recordText(result, instruction, lists)) ? untrackedFieldResult(node, text) : {}
		const update = (attrs["update"] ?? node.attrs["update"]) as FieldUpdate | null | undefined

		if (update !== null && update !== undefined) {
			const code = update.code?.before ?? instruction
			const named = nameTextOf(code)

			if (named !== undefined && update.result !== named && recordText(update.result, code, lists))
				attrs["update"] = Object.freeze({ ...update, result: named })
		}

		const keys = Object.keys(attrs)

		if (keys.length > 0) {
			tr ??= new Transform(doc)

			for (const key of keys) tr.setNodeAttribute(pos, key, attrs[key])
		}

		return false
	})

	return tr?.doc ?? doc
}

// The result of a MERGEFIELD with `code` (its name its first argument).
export function mergeFieldResult(code: FieldCode, instruction: string, context: DocxEditContext): string | undefined {
	const name = code.args[0]

	if (name === undefined || name.trim() === "") return undefined

	const state = states.get(context)
	const row = state === undefined || state.record < 0 ? undefined : state.recipients.records[state.record]

	if (state === undefined || row === undefined) return mergeFieldNameText(name)

	const key = mergeFieldKey(name)
	const column = state.recipients.fields.findIndex(field => mergeFieldKey(field) === key)
	const value = column < 0 ? "" : (row[column] ?? "")

	if (value === "") return ""

	const { before, after } = around(instruction)

	return `${before}${caseFormat(value, code)}${after}`
}

// A delimited text file's rows (RFC 4180 quoting; the delimiter the first line uses most of comma, semicolon and
// tab), its first row the field names; undefined without a name or past the limits.
export function parseRecipients(text: string): MergeRecipients | undefined {
	if (text.length > MERGE_TEXT_MAX) return undefined

	const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
	const newline = source.search(/\r?\n/u)
	const firstLine = newline < 0 ? source : source.slice(0, newline)
	const delimiter = [",", ";", "\t"].reduce((best, candidate) =>
		firstLine.split(candidate).length > firstLine.split(best).length ? candidate : best
	)
	const rows: string[][] = []
	let row: string[] = []
	let value = ""
	let quoted = false
	// Whether the row has anything, an empty quoted value included (a blank line is no record).
	let filled = false
	let k = 0

	const endRow = (): boolean => {
		row.push(value)
		value = ""

		if (filled) rows.push(row)

		row = []
		filled = false

		return rows.length <= MAX_MERGE_RECORDS + 1
	}

	while (k < source.length) {
		const char = source[k] ?? ""

		if (quoted) {
			if (char === '"') {
				if (source[k + 1] === '"') {
					value += '"'
					k += 2

					continue
				}

				quoted = false
			} else value += char

			k++

			continue
		}

		if (char !== "\n" && char !== "\r") filled = true

		if (char === '"' && value === "") quoted = true
		else if (char === delimiter) {
			row.push(value)
			value = ""

			if (row.length > MAX_MERGE_FIELDS) return undefined
		} else if (char === "\n" || char === "\r") {
			if (char === "\r" && source[k + 1] === "\n") k++
			if (!endRow()) return undefined
		} else value += char

		if (value.length > MAX_MERGE_VALUE) return undefined

		k++
	}

	if (filled) {
		if (!endRow()) return undefined
	}

	const header = rows.shift()

	if (header === undefined) return undefined

	const fields = header.map(mergeFieldName)

	if (fields.length > MAX_MERGE_FIELDS || fields.every(field => field === "")) return undefined

	return { fields, records: rows.map(record => fields.map((_field, column) => record[column] ?? "")) }
}
