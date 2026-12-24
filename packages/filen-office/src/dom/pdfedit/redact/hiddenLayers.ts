import type * as Mupdf from "mupdf"
import { MAX_FIELD_DEPTH } from "../fields"
import { deleteFormField } from "../formDesign"
import {
	nameBytes,
	parseContent,
	sectionEnd,
	spliceContent,
	writeOperation,
	type ContentEdit,
	type PdfOperand,
	type PdfOperation
} from "../../../core/pdfedit/contentStream"
import { appearanceStreams, MAX_FORM_DEPTH, pageContent, PATH_BUILD, PATH_PAINT, setPageContent, streamBytes, TEXT_SHOW } from "./content"
import { paintedPatterns } from "./redactedForms"
import { emptyRemoved } from "./removed"
import { stripObjectStructText, stripPageStructText, TEXT_ALTERNATIVES } from "./structure"

// Hidden layers (sanitize): what the document's default configuration hides is taken out of every stream, then the
// forms, images, patterns and shadings only hidden content drew with are taken out of the file. A viewer still applies
// the graphics state a hidden section sets, so a section that changes state for what follows leaves those operators
// behind; everything it paints or names goes.

export type OcVisibility = (properties: Mupdf.PDFObject) => boolean

export interface HiddenLayers {
	readonly document: Mupdf.PDFDocument
	readonly visible: OcVisibility
	// Streams already rewritten, and the resources and fonts whose streams were: hidden is a property of the document, not
	// of where a stream is used.
	readonly done: Set<number>
	// Streams that lost something they draw, in themselves or in a form they draw.
	readonly lost: Set<number>
	// The forms resource maps list, by number, with the first scope that does.
	readonly listed: Map<number, { readonly form: Mupdf.PDFObject; readonly scope: Scope }>
	// What removed content drew with.
	readonly removed: Source[]
}

// The resource dictionaries a stream's names are looked up in, innermost first: its own, then those of what draws it.
type Scope = readonly Mupdf.PDFObject[]

// A resource a stream names, and the resource map that lists it.
interface Use {
	readonly map: string
	readonly name: string
}

// Content, by the resources it names.
interface Content {
	readonly uses: readonly Use[]
	// Not all of it could be read: it may draw with anything in its scope.
	readonly unsure?: boolean
}

interface Source extends Content {
	readonly scope: Scope
}

interface PageLayers extends HiddenLayers {
	readonly page: Mupdf.PDFPage
}

// The operators a hidden section keeps, by how many operands they take, but for q, Q, the text object and text position
// operators and clip paths, which sectionState follows. Unknown operators go: their operands could be anything.
const STATE = new Map([
	...["w", "J", "j", "M", "ri", "i", "gs", "CS", "cs", "SC", "SCN", "sc", "scn", "G", "g"].map(name => [name, 1] as const),
	...["Tc", "Tw", "Tz", "TL", "Tr", "Ts"].map(name => [name, 1] as const),
	["d", 2],
	["Tf", 2],
	["d0", 2],
	["RG", 3],
	["rg", 3],
	["K", 4],
	["k", 4],
	["cm", 6],
	["d1", 6]
])
const TEXT_POSITION = new Map([
	["T*", 0],
	["Td", 2],
	["TD", 2],
	["Tm", 6]
])
const PATH = new Map([
	["h", 0],
	["W", 0],
	["W*", 0],
	["m", 2],
	["l", 2],
	["v", 4],
	["y", 4],
	["re", 4],
	["c", 6]
])
// What sets the text position without regard to the text shown before it.
const TEXT_RESET = new Set([...TEXT_POSITION.keys(), "'", '"', "BT", "ET"])
const TEXT_WIDTH = new Set(["Tf", "Tc", "Tw", "Tz"])
const DRAWING = new Set([...TEXT_SHOW, ...PATH_PAINT, "Do", "sh", "BI"])

DRAWING.delete("n")

// The operators that draw with a resource they name (their last name operand), and the map it is in.
const NAMING = new Map([
	["Do", "XObject"],
	["scn", "Pattern"],
	["SCN", "Pattern"],
	["sh", "Shading"],
	["gs", "ExtGState"],
	["Tf", "Font"]
])
const KEPT_STREAM_KEYS = new Set(["Type", "Subtype", "BBox", "Length"])

// The resource maps removeHiddenObjects decides on.
export const DRAWN_MAPS: readonly string[] = ["XObject", "Pattern", "Shading"]

export function hiddenLayers(document: Mupdf.PDFDocument, visible: OcVisibility): HiddenLayers {
	return { document, visible, done: new Set(), lost: new Set(), listed: new Map(), removed: [] }
}

function scopeOf(stream: Mupdf.PDFObject, outer: Scope): Scope {
	const resources = stream.get("Resources")

	return resources.isDictionary() ? [resources, ...outer] : outer
}

// Without what is around resources of its own: that is all the glyphs of a Type 3 font see.
function ownScope(object: Mupdf.PDFObject, outer: Scope): Scope {
	const resources = object.get("Resources")

	return resources.isDictionary() ? [resources] : outer
}

// What a name stands for: the entry of the first dictionary that lists it. MuPDF hands out a key that is not UTF-8 with
// replacement characters and finds none by it, so such a name stands for every entry that reads the same.
function resourcesNamed(scope: Scope, { map, name }: Use): Mupdf.PDFObject[] {
	const readable = !/[\udc80-\udcff]/u.test(name)
	const key = readable ? name.replaceAll("\0", "#00") : new TextDecoder().decode(nameBytes(name))

	for (const resources of scope) {
		const found: Mupdf.PDFObject[] = []

		if (readable) {
			const entry = resources.get(map, key)

			if (!entry.isNull()) found.push(entry)
		} else {
			resources.get(map).forEach((entry, other) => {
				if (other === key) found.push(entry)
			})
		}

		if (found.length > 0) return found
	}

	return []
}

function namedDicts(scope: Scope, map: string, operand: PdfOperand | undefined): Mupdf.PDFObject[] {
	return operand?.kind === "name" ? resourcesNamed(scope, { map, name: operand.value }).filter(entry => entry.isDictionary()) : []
}

function useOf({ operator, operands }: PdfOperation): Use | null {
	const map = NAMING.get(operator)
	const operand = map === undefined ? undefined : operands.findLast(({ kind }) => kind === "name")

	return map === undefined || operand?.kind !== "name" ? null : { map, name: operand.value }
}

// The resources the operations name, each once.
function usesOf(operations: readonly PdfOperation[], from = 0, to = operations.length): Use[] {
	const uses = new Map<string, Use>()

	for (let index = from; index < to; index++) {
		const operation = operations[index]
		const use = operation === undefined ? null : useOf(operation)

		if (use !== null) uses.set(`${use.map} ${use.name}`, use)
	}

	return [...uses.values()]
}

const isUnsure = (operations: readonly PdfOperation[]): boolean => operations.some(({ unsure }) => unsure === true)

function contentOf(bytes: Uint8Array): Content {
	const operations = parseContent(bytes)

	return { uses: usesOf(operations), unsure: isUnsure(operations) }
}

// The same of a stream or page MuPDF may be unable to decode: that one may draw with anything it can name.
function contentIn(object: Mupdf.PDFObject): Content {
	let bytes: Uint8Array

	try {
		bytes = object.isStream() ? streamBytes(object) : pageContent(object)
	} catch {
		return { uses: [], unsure: true }
	}

	return contentOf(bytes)
}

function isHidden(object: Mupdf.PDFObject, visible: OcVisibility): boolean {
	const oc = object.get("OC")

	return oc.isDictionary() && !visible(oc)
}

function isForm(xobject: Mupdf.PDFObject): boolean {
	return xobject.get("Subtype").asName() === "Form"
}

// ——— One hidden section ———

interface KeptOperation {
	bytes: Uint8Array
	// Only means something inside its text object.
	readonly position: boolean
}

// A hidden string whose advance may have to stand in for it.
interface HiddenShow {
	readonly kept: KeptOperation
	// Its Tj or TJ, and its operation's index.
	readonly show: Uint8Array
	readonly index: number
}

const NOTHING = new Uint8Array(0)

function joinLines(parts: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length + 1, 0))
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		out[offset + part.length] = 10
		offset += part.length + 1
	}

	return out
}

// Whether a state or path operand is of a kind those operators take; a string never is.
function isPlain(operand: PdfOperand): boolean {
	return operand.kind === "array" ? operand.items.every(isPlain) : operand.kind !== "string" && operand.kind !== "dict"
}

// Whether an operator has the operands it takes. One that lacks some, because something unknown is between them, is read
// differently by each viewer.
function isWhole({ operator, operands }: PdfOperation, counts: ReadonlyMap<string, number>): boolean {
	return operands.length >= (counts.get(operator) ?? 0) && operands.every(isPlain)
}

// The font and spacing at an operation of a stream, read on from the one before that was asked for.
interface TextState {
	next: number
	// Last set, last applied: a graphics state dictionary may set the font too.
	set: Map<string, Uint8Array>
	readonly saved: Map<string, Uint8Array>[]
	// The advances measured, by the state and the string.
	readonly advances: Map<string, number | null>
}

function readTextState(text: TextState, scope: Scope, bytes: Uint8Array, operations: readonly PdfOperation[], index: number): void {
	const set = (key: string, value: Uint8Array): void => {
		text.set.delete(key)
		text.set.set(key, value)
	}

	for (; text.next <= index; text.next++) {
		const operation = operations[text.next]

		if (operation === undefined) continue

		const { operator, operands, start, end } = operation
		const [first, second] = operands

		if (operator === "q") text.saved.push(new Map(text.set))
		else if (operator === "Q") text.set = text.saved.pop() ?? text.set
		else if (TEXT_WIDTH.has(operator)) set(operator, bytes.subarray(start, end))
		else if (operator === '"' && first !== undefined && second !== undefined) {
			set("Tw", writeOperation("Tw", [first]))
			set("Tc", writeOperation("Tc", [second]))
		} else if (operator === "gs" && first?.kind === "name") {
			if (namedDicts(scope, "ExtGState", first).some(dict => !dict.get("Font").isNull()))
				set(`gs ${first.value}`, bytes.subarray(start, end))
		}
	}
}

// How far a hidden string moves the text position, as the number a TJ array takes; null when nothing measures it.
// The string is laid out on the page in place of its content: once, twice, and once after a TJ step of one em. The sums
// of the glyph positions give the advance whatever order the glyphs are reported in.
function measureAdvance(
	{ document, page }: PageLayers,
	scope: Scope,
	bytes: Uint8Array,
	operations: readonly PdfOperation[],
	text: TextState,
	{ show, index }: HiddenShow
): number | null {
	readTextState(text, scope, bytes, operations, index)

	const state = [...text.set.values()]
	const key = new TextDecoder("latin1").decode(joinLines([...state, show]))
	const known = text.advances.get(key)

	if (known !== undefined) return known

	const object = page.getObject()
	const contents = object.get("Contents")
	const pageResources = object.get("Resources")
	const scratch = document.addStream(NOTHING, {})
	const begin = writeOperation("BT", [])
	const end = writeOperation("ET", [])
	const em = writeOperation("TJ", [{ kind: "array", items: [{ kind: "number", value: -1000 }] }])
	const layout = (...shown: Uint8Array[]): { count: number; x: number; y: number } => {
		scratch.writeStream(joinLines([...state, begin, ...shown, end]))

		const list = page.toDisplayList(false)
		const chars = list.toStructuredText("preserve-whitespace,inhibit-spaces,clip=no")
		const sum = { count: 0, x: 0, y: 0 }

		chars.walk({
			onChar: (_, origin) => {
				sum.count++
				sum.x += origin[0]
				sum.y += origin[1]
			}
		})
		chars.destroy()
		list.destroy()

		return sum
	}

	let advance: number | null = null

	object.put("Contents", scratch)
	object.put("Resources", scope[0] ?? document.newDictionary())

	try {
		const once = layout(show)
		const twice = layout(show, show)
		const moved = layout(em, show)

		const step = [moved.x - once.x, moved.y - once.y] as const
		const length = step[0] ** 2 + step[1] ** 2

		if (once.count > 0 && twice.count === 2 * once.count && moved.count === once.count && length > 0)
			advance = (-1000 * ((twice.x - 2 * once.x) * step[0] + (twice.y - 2 * once.y) * step[1])) / length
	} finally {
		if (contents.isNull()) object.delete("Contents")
		else object.put("Contents", contents)

		if (pageResources.isNull()) object.delete("Resources")
		else object.put("Resources", pageResources)

		// The hidden string is not to stay behind in an unused object.
		scratch.writeStream(NOTHING)
		document.deleteObject(scratch)
	}

	text.advances.set(key, advance)

	return advance
}

// Whether text shown from `from` on starts where the text before it ended.
function continuesText(operations: readonly PdfOperation[], from: number): boolean {
	for (let index = from; index < operations.length; index++) {
		const operator = operations[index]?.operator ?? ""

		if (TEXT_RESET.has(operator)) return false
		if (TEXT_SHOW.has(operator)) return true
	}

	return false
}

// Whether a path is open, and a text object, where the section starts and then where it ends.
interface OpenObjects {
	path: boolean
	text: boolean
}

// Takes the text alternatives out of a marked-content operator: those of its named properties in place, inline ones by the
// edit returned. Collects its MCID, whose struct element has more.
function stripTag(scope: Scope, { operator, operands, start, end }: PdfOperation, mcids: Set<number>): ContentEdit | null {
	const [tag, properties] = operands

	for (const dict of namedDicts(scope, "Properties", properties)) {
		if (dict.get("MCID").isNumber()) mcids.add(dict.get("MCID").asNumber())
		for (const key of TEXT_ALTERNATIVES) dict.delete(key)
	}

	if (tag === undefined || properties?.kind !== "dict") return null

	const mcid = properties.entries.get("MCID")

	if (mcid?.kind === "number") mcids.add(mcid.value)
	if (!TEXT_ALTERNATIVES.some(key => properties.entries.has(key))) return null

	const entries = new Map([...properties.entries].filter(([key]) => !TEXT_ALTERNATIVES.includes(key)))

	return { start, end, replacement: writeOperation(operator, [tag, { kind: "dict", entries }]) }
}

// What stays of the hidden section from operation `open` to `end` (the length of the operations when it is never
// closed): the state it sets for what follows. Usually nothing. Collects the MCIDs it held.
function sectionState(
	layers: PageLayers,
	scope: Scope,
	bytes: Uint8Array,
	operations: readonly PdfOperation[],
	open: number,
	end: number,
	objects: OpenObjects,
	text: TextState,
	mcids: Set<number>
): Uint8Array | null {
	const kept: KeptOperation[] = []
	// Where each q of the section is in `kept`, and whether it is inside a text object.
	const saves: { readonly at: number; readonly text: boolean }[] = []
	// The path being built, kept when it clips or something after the section paints it.
	let path: Uint8Array[] = []
	let clips = false
	// Where the text object the section opened is in `kept`.
	let textAt: number | null = null
	// The strings since the text position was last set.
	let shows: HiddenShow[] = []
	const keep = (part: Uint8Array, position = false): KeptOperation => {
		const operation = { bytes: part, position }

		kept.push(operation)

		return operation
	}
	const show = (part: Uint8Array, index: number): void => {
		shows.push({ kept: keep(NOTHING, true), show: part, index })
	}

	for (let index = open + 1; index < end; index++) {
		const operation = operations[index]

		if (operation === undefined) continue

		const { operator, operands } = operation
		const [first, second, third] = operands
		const raw = (): Uint8Array => bytes.subarray(operation.start, operation.end)

		if (TEXT_RESET.has(operator)) shows = []

		if (operator === "q") {
			saves.push({ at: kept.length, text: objects.text })
			keep(writeOperation("q", []))
		} else if (operator === "Q") {
			const save = saves.pop()

			// What a closed pair sets ends with it.
			if (save !== undefined && !save.text && !objects.text) kept.length = save.at
			else keep(writeOperation("Q", []))
		} else if (operator === "BT") {
			textAt = kept.length
			objects.text = true
			keep(writeOperation("BT", []), true)
		} else if (operator === "ET") {
			// The font and spacing outlive the text object, its positions do not.
			if (textAt === null) keep(writeOperation("ET", []))
			else for (const entry of kept.splice(textAt)) if (!entry.position) kept.push(entry)

			textAt = null
			objects.text = false
		} else if (operator === "TD" && first !== undefined && second?.kind === "number") {
			keep(writeOperation("TL", [{ kind: "number", value: -second.value }]))
			keep(writeOperation("Td", [first, second]), true)
		} else if (TEXT_POSITION.has(operator)) {
			if (isWhole(operation, TEXT_POSITION)) keep(raw(), true)
		} else if (operator === "Tj") {
			show(raw(), index)
		} else if (operator === "TJ") {
			if (first?.kind === "array" && first.items.every(item => item.kind === "number")) keep(raw(), true)
			else show(raw(), index)
		} else if (operator === "'" || operator === '"') {
			const string = operator === "'" ? first : third

			if (operator === '"' && first !== undefined && second !== undefined && isPlain(first) && isPlain(second)) {
				keep(writeOperation("Tw", [first]))
				keep(writeOperation("Tc", [second]))
			}

			keep(writeOperation("T*", []), true)

			if (string !== undefined) show(writeOperation("Tj", [string]), index)
		} else if (PATH.has(operator)) {
			if (isWhole(operation, PATH)) path.push(raw())

			clips ||= operator === "W" || operator === "W*"
		} else if (PATH_PAINT.has(operator)) {
			if (clips) for (const part of path) keep(part)
			if (clips || objects.path) keep(writeOperation("n", []))

			path = []
			clips = false
			objects.path = false
		} else if (STATE.has(operator)) {
			if (isWhole(operation, STATE)) keep(raw())
		} else if (operator === "BDC" || operator === "DP") {
			stripTag(scope, operation, mcids)
		}
	}

	const uses = usesOf(operations, open + 1, end)

	if (uses.length > 0) layers.removed.push({ uses, scope })

	if (path.length > 0 && end < operations.length) {
		for (const part of path) keep(part)

		objects.path = true
	}

	if (shows.length > 0 && continuesText(operations, end)) {
		for (const hidden of shows) {
			const value = measureAdvance(layers, scope, bytes, operations, text, hidden)

			if (value !== null) hidden.kept.bytes = writeOperation("TJ", [{ kind: "array", items: [{ kind: "number", value }] }])
		}
	}

	const parts = kept.map(entry => entry.bytes).filter(part => part.length > 0)

	return parts.length === 0 ? null : joinLines(parts)
}

// ——— Streams ———

// Removes the marked-content sections and XObject draws of a stream (or page) whose optional content is hidden, and
// those in the streams it draws with, in place. Returns whether its own content changed.
function removeHiddenIn(layers: PageLayers, stream: Mupdf.PDFObject, scope: Scope, depth: number): boolean {
	const { document, visible } = layers
	const bytes = stream.isStream() ? streamBytes(stream) : pageContent(stream)
	const operations = parseContent(bytes)
	const edits: ContentEdit[] = []
	const mcids = new Set<number>()
	const objects: OpenObjects = { path: false, text: false }
	const text: TextState = { next: 0, set: new Map(), saved: [], advances: new Map() }
	// The marked content open here: what a tag spells out goes with a part of what it holds.
	const tags: { readonly operation: PdfOperation; stripped: boolean }[] = []
	const lose = (): void => {
		if (stream.isStream()) layers.lost.add(stream.asIndirect())

		// Those around a stripped tag are too.
		for (let at = tags.length - 1; at >= 0; at--) {
			const tag = tags[at]

			if (tag === undefined || tag.stripped) return

			tag.stripped = true

			const edit = tag.operation.operator === "BDC" ? stripTag(scope, tag.operation, mcids) : null

			if (edit !== null) edits.push(edit)
		}
	}

	for (let index = 0; index < operations.length; index++) {
		const operation = operations[index]

		if (operation === undefined) continue

		const { operator, operands } = operation

		if (operator === "BDC" || operator === "BMC") tags.push({ operation, stripped: false })
		else if (operator === "EMC") tags.pop()

		if (operator === "BT" || operator === "ET") objects.text = operator === "BT"
		else if (PATH_BUILD.has(operator)) objects.path = true
		else if (PATH_PAINT.has(operator)) objects.path = false
		else if (operator === "BDC" && operands[0]?.kind === "name" && operands[0].value === "OC") {
			const properties = namedDicts(scope, "Properties", operands[1])

			if (properties.length === 0 || properties.some(visible)) continue

			const closed = sectionEnd(operations, index)
			const end = closed < 0 ? operations.length : closed
			const state = sectionState(layers, scope, bytes, operations, index, end, objects, text, mcids)

			tags.pop()

			if (operations.slice(index + 1, end).some(inside => DRAWING.has(inside.operator))) lose()

			edits.push({
				start: operation.start,
				end: operations[end]?.end ?? bytes.length,
				...(state === null ? {} : { replacement: state })
			})
			index = end
		} else if (operator === "Do") {
			const use = useOf(operation)
			const drawn = use === null ? [] : resourcesNamed(scope, use).filter(object => object.isStream())

			if (use !== null && drawn.length > 0 && drawn.every(object => isHidden(object, visible))) {
				edits.push({ start: operation.start, end: operation.end })
				layers.removed.push({ uses: [use], scope })
				lose()
			} else {
				for (const object of drawn) if (isForm(object) && removeHiddenStream(layers, object, scope, depth + 1)) lose()
			}
		}
	}

	if (scope[0] !== undefined && depth < MAX_FORM_DEPTH) removeHiddenInResources(layers, scope[0], scope, depth + 1)

	if (mcids.size > 0) stripPageStructText(document, stream, mcids)
	if (edits.length === 0) return false

	let out = spliceContent(bytes, edits)

	// The selection of a pattern only the hidden content painted with would keep it in the file.
	if (!isUnsure(operations) && operations.some(operation => NAMING.get(operation.operator) === "Pattern" && useOf(operation) !== null)) {
		const { unpainted } = paintedPatterns(parseContent(out))

		out = spliceContent(out, unpainted)
		layers.removed.push({ uses: usesOf(unpainted), scope })
	}

	if (stream.isStream()) stream.writeStream(out)
	else setPageContent(document, stream, out)

	return true
}

// Returns whether it lost something it draws.
function removeHiddenStream(layers: PageLayers, stream: Mupdf.PDFObject, outer: Scope, depth: number): boolean {
	const number = stream.asIndirect()

	if (depth <= MAX_FORM_DEPTH && !layers.done.has(number)) {
		layers.done.add(number)
		removeHiddenIn(layers, stream, scopeOf(stream, outer), depth)

		if (layers.lost.has(number)) stripObjectStructText(layers.document, stream)
	}

	return layers.lost.has(number)
}

// The same in every stream the resources bring in without a Do: tiling patterns, soft mask groups and Type 3 glyphs.
// Notes the forms they list.
function removeHiddenInResources(layers: PageLayers, resources: Mupdf.PDFObject, scope: Scope, depth: number): void {
	// Pages often share fonts of many glyphs, and all their resources.
	const isDone = (object: Mupdf.PDFObject): boolean => {
		const number = object.asIndirect()

		if (number === 0) return false
		if (layers.done.has(number)) return true

		layers.done.add(number)

		return false
	}

	if (isDone(resources)) return

	resources.get("XObject").forEach(xobject => {
		const number = xobject.asIndirect()

		if (!layers.listed.has(number) && xobject.isStream() && isForm(xobject)) layers.listed.set(number, { form: xobject, scope })
	})
	resources.get("Pattern").forEach(pattern => {
		if (pattern.isStream()) removeHiddenStream(layers, pattern, scope, depth)
	})
	resources.get("ExtGState").forEach(state => {
		const group = state.isDictionary() ? state.get("SMask", "G") : null

		if (group?.isStream() === true) removeHiddenStream(layers, group, scope, depth)
	})
	resources.get("Font").forEach(font => {
		if (!font.isDictionary() || font.get("Subtype").asName() !== "Type3" || isDone(font)) return

		const glyphs = ownScope(font, scope)

		font.get("CharProcs").forEach(glyph => {
			if (glyph.isStream()) removeHiddenStream(layers, glyph, glyphs, depth)
		})
	})
}

// An annotation's appearance streams, and the icons a button's are made of.
export function annotationStreams(annotation: Mupdf.PDFObject): Mupdf.PDFObject[] {
	return [...appearanceStreams(annotation), ...["I", "RI", "IX"].map(key => annotation.get("MK", key)).filter(icon => icon.isStream())]
}

// Those of every annotation, link and widget of a page.
function pageAppearances(page: Mupdf.PDFObject): Mupdf.PDFObject[] {
	const streams: Mupdf.PDFObject[] = []

	page.get("Annots").forEach(annotation => {
		if (annotation.isDictionary()) streams.push(...annotationStreams(annotation))
	})

	return streams
}

function scopeOfPage(page: Mupdf.PDFObject): Scope {
	const resources = page.getInheritable("Resources")

	return resources.isDictionary() ? [resources] : []
}

// Removes a widget, and its field with its value when it has no other.
function removeWidget(document: Mupdf.PDFDocument, page: Mupdf.PDFPage, widget: Mupdf.PDFObject): void {
	const fields: Mupdf.PDFObject[] = []

	for (let field = widget.get("Parent"); field.isDictionary() && fields.length < MAX_FIELD_DEPTH; field = field.get("Parent"))
		fields.push(field)

	stripObjectStructText(document, widget)
	deleteFormField(document, page, widget.asIndirect())

	for (const field of fields) {
		if (field.get("Kids").length > 0) break

		emptyRemoved(field)
	}
}

// Removes the page's hidden-layer content, its hidden annotations and form fields, and hidden content in its annotations'
// appearances. Returns whether the page changed.
export function removeHiddenContent(layers: HiddenLayers, page: Mupdf.PDFPage): boolean {
	const { document, visible } = layers
	const context: PageLayers = { ...layers, page }
	const object = page.getObject()
	const scope = scopeOfPage(object)
	let changed = removeHiddenIn(context, object, scope, 0)

	// A copy: deleting an annotation splices MuPDF's cached list.
	for (const annotation of [...page.getAnnotations()]) {
		if (!isHidden(annotation.getObject(), visible)) continue

		stripObjectStructText(document, annotation.getObject())
		page.deleteAnnotation(annotation)
		changed = true
	}

	for (const widget of page.getWidgets().map(entry => entry.getObject())) {
		if (!isHidden(widget, visible)) continue

		removeWidget(document, page, widget)
		changed = true
	}

	// MuPDF lists links on their own, and popups nowhere.
	const entries = object.get("Annots")

	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries.get(index)

		if (!entry.isDictionary() || !isHidden(entry, visible)) continue

		stripObjectStructText(document, entry)
		entries.delete(index)
		changed = true
	}

	for (const stream of pageAppearances(object)) removeHiddenStream(context, stream, scope, 0)

	return changed
}

// The same in the forms nothing draws: a redacted page draws its own copy of a form another page may still list. Only
// after every page, because what draws a form may have the resources it lacks.
function removeHiddenListed(layers: HiddenLayers): void {
	if (layers.listed.size === 0) return

	const page = layers.document.loadPage(0)

	// Grows as the forms' own resources list more.
	for (const { form, scope } of layers.listed.values()) removeHiddenStream({ ...layers, page }, form, scope, 1)

	page.destroy()
}

// ——— Objects only hidden content drew with ———

// The numbers of the objects the sources draw with, directly or through each other, but not through `hidden`.
function usedObjects(sources: readonly Source[], hidden: ReadonlySet<number>): Set<number> {
	const used = new Set<number>()
	const queue = [...sources]
	const contents = new Map<number, Content>()
	const seen = new Set<string>()
	// Every dictionary names were looked up in, by its address: one written inline has no number.
	const dicts = new Map<number, Mupdf.PDFObject>()
	const missing = new Map<string, Use>()
	const isNew = (key: string): boolean => {
		if (seen.has(key)) return false

		seen.add(key)

		return true
	}
	const scopeKey = (scope: Scope): string =>
		scope
			.map(resources => {
				const dict = resources.resolve()

				if (!dicts.has(dict.pointer)) dicts.set(dict.pointer, dict)

				return dict.pointer
			})
			.join(" ")
	const use = (object: Mupdf.PDFObject): boolean => {
		const number = object.asIndirect()

		if (hidden.has(number)) return false
		if (number !== 0) used.add(number)

		return true
	}
	// Returns whether the stream names any resource. A stream with resources of its own is taken to be complete, so that
	// it is followed once whatever draws it: `missing` catches one that is not.
	const followStream = (stream: Mupdf.PDFObject, outer: Scope): boolean => {
		if (!use(stream)) return false

		const number = stream.asIndirect()
		let content = contents.get(number)

		if (content === undefined) {
			content = contentIn(stream)
			contents.set(number, content)
		}
		if (content.uses.length === 0 && content.unsure !== true) return false

		const scope = content.unsure === true ? scopeOf(stream, outer) : ownScope(stream, outer)

		if (isNew(`${String(number)} in ${scopeKey(scope)}`)) queue.push({ ...content, scope })

		return true
	}
	const followFont = (font: Mupdf.PDFObject, outer: Scope): void => {
		if (!font.isDictionary() || font.get("Subtype").asName() !== "Type3") return

		const scope = ownScope(font, outer)
		const key = `font ${String(font.resolve().pointer)}`

		if (seen.has(key) || !isNew(`${key} in ${scopeKey(scope)}`)) return

		let names = false

		font.get("CharProcs").forEach(glyph => {
			if (glyph.isStream() && followStream(glyph, scope)) names = true
		})

		// The same under any page.
		if (!names) seen.add(key)
	}
	const followState = (state: Mupdf.PDFObject, scope: Scope): void => {
		if (!state.isDictionary()) return

		const group = state.get("SMask", "G")

		if (group.isStream()) followStream(group, scope)

		followFont(state.get("Font", 0), scope)
	}
	const follow = (map: string, object: Mupdf.PDFObject, scope: Scope): void => {
		if (map === "XObject" && object.isStream()) {
			if (isForm(object)) followStream(object, scope)
			else if (use(object)) for (const mask of ["SMask", "Mask"]) use(object.get(mask))
		} else if (map === "Pattern" && object.isStream()) followStream(object, scope)
		else if (map === "Pattern" && object.isDictionary() && use(object)) use(object.get("Shading"))
		else if (map === "Shading") use(object)
		else if (map === "ExtGState") followState(object, scope)
		else if (map === "Font") followFont(object, scope)
	}

	while (queue.length > 0) {
		for (let source = queue.pop(); source !== undefined; source = queue.pop()) {
			const { uses, unsure, scope } = source

			scopeKey(scope)

			if (unsure === true) {
				for (const resources of scope) {
					for (const map of new Set(NAMING.values())) {
						resources.get(map).forEach(object => {
							follow(map, object, scope)
						})
					}
				}
			}

			for (const named of uses) {
				const objects = resourcesNamed(scope, named)

				if (objects.length === 0) missing.set(`${named.map} ${named.name}`, named)

				for (const object of objects) follow(named.map, object, scope)
			}
		}

		// MuPDF looks a name its stream's own resources lack up in those around it. Which those are is not followed: what
		// any dictionary lists under the name may be meant.
		for (const [key, named] of missing) {
			for (const [address, dict] of dicts) {
				if (!isNew(`${key} from ${String(address)}`)) continue

				for (const object of resourcesNamed([dict], named)) follow(named.map, object, [dict])
			}
		}
	}

	return used
}

// The numbers of the forms, pictures, patterns and glyphs a page draws, its annotations' appearances included.
export function drawnBy(page: Mupdf.PDFObject): Set<number> {
	const scope = scopeOfPage(page)
	const appearances = pageAppearances(page)
	const drawn = usedObjects(
		[{ ...contentIn(page), scope }, ...appearances.map(stream => ({ ...contentIn(stream), scope: scopeOf(stream, scope) }))],
		new Set()
	)

	for (const stream of appearances) drawn.add(stream.asIndirect())

	return drawn
}

// Empties an object nothing shows: whatever still refers to it (a structure tree's object reference, an annotation's
// appearance) then carries nothing.
function emptyObject(document: Mupdf.PDFDocument, object: Mupdf.PDFObject): void {
	if (!object.isStream()) {
		emptyRemoved(object)

		return
	}

	stripObjectStructText(document, object)
	stripPageStructText(document, object, "all")
	emptyStream(object)
}

// Leaves a stream drawing nothing.
export function emptyStream(object: Mupdf.PDFObject): void {
	const keys: string[] = []

	object.writeStream(NOTHING)
	object.forEach((_, key) => {
		if (typeof key === "string" && !KEPT_STREAM_KEYS.has(key)) keys.push(key)
	})

	for (const key of keys) object.delete(key)
}

// After every page: cleans the forms nothing draws, and empties the objects that are hidden themselves or that only
// removed content drew with. Returns whether an entry of the resource maps in DRAWN_MAPS has to go: those, and, where
// hidden content drew with any, what nothing draws with.
export function removeHiddenObjects(layers: HiddenLayers): (entry: Mupdf.PDFObject) => boolean {
	removeHiddenListed(layers)

	const { document, visible, removed } = layers
	const gone = new Set<number>()
	const hidden: Source[] = [...removed]

	for (let number = 1; number < document.countObjects(); number++) {
		const stream = document.newIndirect(number)

		if (!stream.isStream() || !isHidden(stream, visible)) continue

		gone.add(number)

		if (isForm(stream)) hidden.push({ uses: usesOf(parseContent(streamBytes(stream))), scope: scopeOf(stream, []) })
	}

	const unseen = usedObjects(hidden, new Set())
	let shown: ReadonlySet<number> | null = null

	if (gone.size > 0 || unseen.size > 0) {
		const sources: Source[] = []
		const drawn = new Set<number>()

		for (let index = 0; index < document.countPages(); index++) {
			const page = document.findPage(index)
			const scope = scopeOfPage(page)

			sources.push({ ...contentOf(pageContent(page)), scope })

			for (const stream of pageAppearances(page)) {
				const number = stream.asIndirect()

				// Many fields can share one.
				if (gone.has(number) || (drawn.has(number) && stream.get("Resources").isDictionary())) continue

				drawn.add(number)
				sources.push({ ...contentOf(streamBytes(stream)), scope: scopeOf(stream, scope) })
			}
		}

		for (const number of usedObjects(sources, gone)) drawn.add(number)
		for (const number of unseen) if (!drawn.has(number)) gone.add(number)

		shown = drawn
	}

	for (const number of gone) emptyObject(document, document.newIndirect(number))

	return entry => {
		const number = entry.asIndirect()

		// An entry written inline is no stream: at most a gradient.
		return number !== 0 && (gone.has(number) || (shown !== null && !shown.has(number)))
	}
}
