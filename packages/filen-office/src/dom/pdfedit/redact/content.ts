import type * as Mupdf from "mupdf"
import { concatMatrix, type PdfMatrix } from "../../../core/pdfedit/matrix"
import {
	parseContent,
	spliceContent,
	writeOperation,
	type ContentEdit,
	type PdfOperand,
	type PdfOperation
} from "../../../core/pdfedit/contentStream"
import { intersectRects, rectsOverlap, transformRect, type RedactRect } from "../../../core/pdfedit/redactVerify"
import { TEXT_ALTERNATIVES } from "./structure"

// Content-stream passes MuPDF's redaction does not do: shadings painted under an area mark, and the text alternatives of
// marked content whose drawing a redaction changed (redactedForms.ts: in the forms a page draws). Streams are rewritten
// by splicing (contentStream.ts in core): what a pass does not change is copied byte for byte.

export const MAX_FORM_DEPTH = 12
export const PATH_PAINT = new Set(["n", "f", "F", "f*", "B", "B*", "b", "b*", "S", "s"])
export const PATH_BUILD = new Set(["m", "l", "c", "v", "y", "h", "re"])
export const TEXT_SHOW = new Set(["Tj", "'", '"', "TJ"])
const IDENTITY: PdfMatrix = [1, 0, 0, 1, 0, 0]

export function streamBytes(stream: Mupdf.PDFObject): Uint8Array {
	const buffer = stream.readStream()

	try {
		return buffer.asUint8Array().slice()
	} finally {
		buffer.destroy()
	}
}

// A page's content, its streams joined.
export function pageContent(page: Mupdf.PDFObject): Uint8Array {
	const contents = page.get("Contents")

	if (contents.isStream()) return streamBytes(contents)
	if (!contents.isArray()) return new Uint8Array(0)

	const parts: Uint8Array[] = []

	contents.forEach(part => {
		if (part.isStream()) parts.push(streamBytes(part), Uint8Array.of(10))
	})

	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

export function setPageContent(document: Mupdf.PDFDocument, page: Mupdf.PDFObject, bytes: Uint8Array): void {
	page.put("Contents", document.addStream(bytes, {}))
}

export function numbers(operands: readonly PdfOperand[]): number[] {
	return operands.map(operand => (operand.kind === "number" ? operand.value : Number.NaN))
}

export function matrixOf(object: Mupdf.PDFObject): PdfMatrix {
	if (!object.isArray() || object.length !== 6) return IDENTITY

	const values = [0, 1, 2, 3, 4, 5].map(index => object.get(index).asNumber())

	return [values[0] ?? 1, values[1] ?? 0, values[2] ?? 0, values[3] ?? 1, values[4] ?? 0, values[5] ?? 0]
}

export function rectOf(object: Mupdf.PDFObject): RedactRect | null {
	if (!object.isArray() || object.length !== 4) return null

	const [a = 0, b = 0, c = 0, d = 0] = [0, 1, 2, 3].map(index => object.get(index).asNumber())

	return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]
}

// A shallow copy of a dictionary, without the keys given.
export function copyDict(document: Mupdf.PDFDocument, source: Mupdf.PDFObject, without: readonly string[] = []): Mupdf.PDFObject {
	const copy = document.newDictionary()

	source.forEach((value, key) => {
		if (typeof key === "string" && !without.includes(key)) copy.put(key, value)
	})

	return copy
}

// A form XObject with new content: a fresh object, so other users of the original keep it unchanged.
export function cloneForm(
	document: Mupdf.PDFDocument,
	form: Mupdf.PDFObject,
	bytes: Uint8Array,
	resources: Mupdf.PDFObject | null
): Mupdf.PDFObject {
	const dict = copyDict(document, form, ["Length", "Filter", "DecodeParms"])

	if (resources !== null) dict.put("Resources", resources)

	return document.addStream(bytes, dict)
}

// Resources with some names of a map pointing elsewhere; a copy, since resources are often shared.
export function withEntries(
	document: Mupdf.PDFDocument,
	resources: Mupdf.PDFObject,
	map: string,
	entries: ReadonlyMap<string, Mupdf.PDFObject>
): Mupdf.PDFObject {
	const copy = copyDict(document, resources)
	const listed = copyDict(document, resources.get(map))

	for (const [name, entry] of entries) listed.put(name, entry)

	copy.put(map, listed)

	return copy
}

// Lines of a content stream, joined.
export function joinLines(parts: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length + 1, 0))
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		out[offset + part.length] = 10
		offset += part.length + 1
	}

	return out
}

// A stream rewritten for a redaction.
export interface RewrittenContent {
	// New content, or null when nothing changed.
	readonly bytes: Uint8Array | null
	// New resources (forms replaced), or null when unchanged.
	readonly resources: Mupdf.PDFObject | null
}

// Removes every `sh` whose clip region touches an area mark: MuPDF's redaction keeps shadings, which for meshes can
// draw anything. The clip is tracked as a bounding box (path clips; text clips are ignored, which only widens it), so
// a shading that might reach a mark goes.
function removeShadingsIn(
	document: Mupdf.PDFDocument,
	bytes: Uint8Array,
	resources: Mupdf.PDFObject,
	start: PdfMatrix,
	startClip: RedactRect | null,
	areas: readonly RedactRect[],
	depth: number
): RewrittenContent {
	const operations = parseContent(bytes)
	const edits: ContentEdit[] = []
	const replaced = new Map<string, Mupdf.PDFObject>()
	const stack: { ctm: PdfMatrix; clip: RedactRect | null }[] = []
	let ctm = start
	let clip = startClip
	let path: RedactRect | null = null
	let pendingClip = false
	const touches = (region: RedactRect | null): boolean => region === null || areas.some(area => rectsOverlap(region, area))
	const extend = (x: number, y: number): void => {
		path = path === null ? [x, y, x, y] : [Math.min(path[0], x), Math.min(path[1], y), Math.max(path[2], x), Math.max(path[3], y)]
	}

	for (const operation of operations) {
		const { operator, operands } = operation

		if (operator === "q") {
			stack.push({ ctm, clip })
		} else if (operator === "Q") {
			const saved = stack.pop()

			if (saved !== undefined) ({ ctm, clip } = saved)
		} else if (operator === "cm") {
			const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = numbers(operands)

			if ([a, b, c, d, e, f].every(Number.isFinite)) ctm = concatMatrix([a, b, c, d, e, f], ctm)
		} else if (PATH_BUILD.has(operator)) {
			const values = numbers(operands)

			if (operator === "re") {
				const [x = 0, y = 0, width = 0, height = 0] = values

				extend(x, y)
				extend(x + width, y + height)
			} else {
				for (let index = 0; index + 1 < values.length; index += 2) extend(values[index] ?? 0, values[index + 1] ?? 0)
			}
		} else if (operator === "W" || operator === "W*") {
			pendingClip = true
		} else if (PATH_PAINT.has(operator)) {
			if (pendingClip && path !== null) {
				const box = transformRect(ctm, path)

				clip = clip === null ? box : (intersectRects(clip, box) ?? [box[0], box[1], box[0], box[1]])
			}

			path = null
			pendingClip = false
		} else if (operator === "sh") {
			if (touches(clip)) edits.push({ start: operation.start, end: operation.end })
		} else if (operator === "Do" && depth < MAX_FORM_DEPTH) {
			const name = operands[0]?.kind === "name" ? operands[0].value : null
			const form = name === null ? null : resources.get("XObject", name)

			if (name === null || form === null || !form.isStream() || form.get("Subtype").asName() !== "Form") continue

			const formCtm = concatMatrix(matrixOf(form.get("Matrix")), ctm)
			const bbox = rectOf(form.get("BBox"))
			const formClip =
				bbox === null ? clip : clip === null ? transformRect(formCtm, bbox) : intersectRects(clip, transformRect(formCtm, bbox))

			if (formClip !== null && !touches(formClip)) continue

			const formResources = form.get("Resources").isDictionary() ? form.get("Resources") : resources
			const result = removeShadingsIn(document, streamBytes(form), formResources, formCtm, formClip, areas, depth + 1)

			if (result.bytes !== null || result.resources !== null) {
				replaced.set(name, cloneForm(document, form, result.bytes ?? streamBytes(form), result.resources))
			}
		}
	}

	return {
		bytes: edits.length === 0 ? null : spliceContent(bytes, edits),
		resources: replaced.size === 0 ? null : withEntries(document, resources, "XObject", replaced)
	}
}

// `scratch`: given the page's content where that is to last no longer than until MuPDF redacts it.
export function setPage(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFObject,
	{ bytes, resources }: RewrittenContent,
	scratch?: Mupdf.PDFObject[]
): void {
	if (bytes !== null) {
		setPageContent(document, page, bytes)
		scratch?.push(page.get("Contents"))
	}
	if (resources !== null) page.put("Resources", resources)
}

// Empties and deletes the content and forms made for MuPDF to redact, once it has: it redacts copies, and these hold what
// it took out of them.
export function discardScratch(document: Mupdf.PDFDocument, scratch: readonly Mupdf.PDFObject[]): void {
	for (const stream of scratch) {
		stream.writeStream(new Uint8Array(0))
		document.deleteObject(stream)
	}
}

// Removes the page's shadings that may touch an area mark (page space). Returns whether the page changed.
export function removeShadings(document: Mupdf.PDFDocument, page: Mupdf.PDFPage, areas: readonly RedactRect[]): boolean {
	if (areas.length === 0) return false

	const object = page.getObject()
	const resources = object.getInheritable("Resources")

	if (!resources.isDictionary()) return false

	const result = removeShadingsIn(document, pageContent(object), resources, page.getTransform(), null, areas, 0)

	setPage(document, object, result)

	return result.bytes !== null || result.resources !== null
}

// ——— Marked content and its text alternatives ———

export interface MarkedSection {
	// Index of its BDC/BMC operation.
	readonly open: number
	readonly mcid: number | null
	// What the section draws: shown strings, painted paths, images and forms (forms by their own signature).
	readonly signature: string
}

function hexOf(bytes: Uint8Array): string {
	let out = ""

	for (const byte of bytes) out += byte.toString(16).padStart(2, "0")

	return out
}

export function propertyDict(resources: Mupdf.PDFObject, operand: PdfOperand | undefined): Mupdf.PDFObject | null {
	if (operand?.kind !== "name") return null

	const dict = resources.get("Properties", operand.value)

	return dict.isDictionary() ? dict : null
}

function mcidOf(resources: Mupdf.PDFObject, operation: PdfOperation): number | null {
	if (operation.operator !== "BDC") return null

	const operand = operation.operands[1]

	if (operand?.kind === "dict") {
		const mcid = operand.entries.get("MCID")

		return mcid?.kind === "number" ? mcid.value : null
	}

	const dict = propertyDict(resources, operand)
	const mcid = dict?.get("MCID")

	return mcid !== undefined && mcid.isNumber() ? mcid.asNumber() : null
}

// What a stream draws, in order, as a comparable string.
function drawSignature(resources: Mupdf.PDFObject, operation: PdfOperation, depth: number, seen: Set<number>): string {
	const { operator, operands } = operation

	if (TEXT_SHOW.has(operator)) {
		// The codes alone: how they are split into strings draws nothing.
		let out = ""

		for (const operand of operands) {
			if (operand.kind === "string") out += hexOf(operand.bytes)
			if (operand.kind === "array") for (const item of operand.items) if (item.kind === "string") out += hexOf(item.bytes)
		}

		return out
	}
	if (PATH_PAINT.has(operator) && operator !== "n") return "P"
	if (operator === "sh") return "S"
	if (operator === "BI") return "B"
	if (operator !== "Do") return ""

	const name = operands[0]?.kind === "name" ? operands[0].value : ""
	const xobject = resources.get("XObject", name)

	if (!xobject.isStream()) return "X"
	if (xobject.get("Subtype").asName() !== "Form") return `I${String(xobject.asIndirect())};`

	const number = xobject.asIndirect()

	if (depth >= MAX_FORM_DEPTH || seen.has(number)) return "F"

	seen.add(number)

	const formResources = xobject.get("Resources").isDictionary() ? xobject.get("Resources") : resources
	const inner = parseContent(streamBytes(xobject))
		.map(child => drawSignature(formResources, child, depth + 1, seen))
		.join("")

	seen.delete(number)

	return `F(${inner})`
}

// What a stream's operations draw, as a comparable string.
export function drawingOf(resources: Mupdf.PDFObject, operations: readonly PdfOperation[]): string {
	return operations.map(operation => drawSignature(resources, operation, 0, new Set())).join("")
}

// The marked-content sections of a stream's operations, in order, with what each draws.
export function sectionsOf(resources: Mupdf.PDFObject, operations: readonly PdfOperation[]): MarkedSection[] {
	const sections: MarkedSection[] = []
	const open: { index: number; mcid: number | null; signature: string }[] = []

	operations.forEach((operation, index) => {
		if (operation.operator === "BDC" || operation.operator === "BMC") {
			open.push({ index, mcid: mcidOf(resources, operation), signature: "" })

			return
		}
		if (operation.operator === "EMC") {
			const closed = open.pop()

			if (closed !== undefined) sections.push({ open: closed.index, mcid: closed.mcid, signature: closed.signature })

			return
		}

		// Outside every section nothing reads it: a form's stream is not parsed for nothing.
		if (open.length === 0) return

		const part = drawSignature(resources, operation, 0, new Set())

		if (part.length > 0) for (const section of open) section.signature += part
	})

	for (const unclosed of open) sections.push({ open: unclosed.index, mcid: unclosed.mcid, signature: unclosed.signature })

	return sections.sort((left, right) => left.open - right.open)
}

// The marked-content sections of a page's own content (redactedForms.ts looks into the forms it draws).
export function markedSections(page: Mupdf.PDFObject): { readonly operations: PdfOperation[]; readonly sections: MarkedSection[] } {
	const resources = page.getInheritable("Resources")
	const operations = parseContent(pageContent(page))

	return { operations, sections: resources.isDictionary() ? sectionsOf(resources, operations) : [] }
}

// The sections whose drawing changed between two snapshots of one page; all of them when the sections no longer
// line up one to one (the safe answer).
export function changedSections(before: readonly MarkedSection[], after: readonly MarkedSection[]): MarkedSection[] {
	if (before.length !== after.length) return [...after]

	return after.filter((section, index) => {
		const old = before[index]

		return old === undefined || old.signature !== section.signature || old.mcid !== section.mcid
	})
}

// The marked content of a set of sections, by what holds its text alternatives.
export interface SectionTexts {
	// The operations that carry them inline, rewritten without.
	readonly edits: ContentEdit[]
	// The names of the Properties resources that carry them.
	readonly properties: ReadonlySet<string>
}

export function sectionTexts(
	resources: Mupdf.PDFObject,
	operations: readonly PdfOperation[],
	sections: readonly MarkedSection[]
): SectionTexts {
	const edits: ContentEdit[] = []
	const named = new Set<string>()

	for (const section of sections) {
		const operation = operations[section.open]

		if (operation?.operator !== "BDC") continue

		const [tag, properties] = operation.operands

		if (properties?.kind === "dict" && TEXT_ALTERNATIVES.some(key => properties.entries.has(key)) && tag !== undefined) {
			const entries = new Map([...properties.entries].filter(([key]) => !TEXT_ALTERNATIVES.includes(key)))

			edits.push({ start: operation.start, end: operation.end, replacement: writeOperation("BDC", [tag, { kind: "dict", entries }]) })
		} else if (properties?.kind === "name" && resources.isDictionary()) {
			const dict = propertyDict(resources, properties)

			if (dict !== null && TEXT_ALTERNATIVES.some(key => !dict.get(key).isNull())) named.add(properties.value)
		}
	}

	return { edits, properties: named }
}

// Removes the text alternatives of the given sections from their marked-content properties (inline in the stream,
// or in the page's Properties resources). Returns whether the page changed.
export function stripSectionText(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFObject,
	operations: readonly PdfOperation[],
	sections: readonly MarkedSection[]
): boolean {
	const resources = page.getInheritable("Resources")
	const { edits, properties } = sectionTexts(resources, operations, sections)

	for (const name of properties) for (const key of TEXT_ALTERNATIVES) resources.get("Properties", name).delete(key)

	if (edits.length > 0) setPageContent(document, page, spliceContent(pageContent(page), edits))

	return properties.size > 0 || edits.length > 0
}

// An annotation's appearance streams: each of /N, /D and /R, or each state of one.
export function appearanceStreams(annotation: Mupdf.PDFObject): Mupdf.PDFObject[] {
	const streams: Mupdf.PDFObject[] = []

	annotation.get("AP").forEach(appearance => {
		if (appearance.isStream()) streams.push(appearance)
		else if (appearance.isDictionary()) {
			appearance.forEach(state => {
				if (state.isStream()) streams.push(state)
			})
		}
	})

	return streams
}

// Removes thumbnails and the alternate and OPI versions of the page's images and forms (or, with `remove` false,
// only reports them). Returns whether there were any.
export function removeAlternates(page: Mupdf.PDFObject, remove = true): boolean {
	let found = false
	const seen = new Set<number>()
	const drop = (object: Mupdf.PDFObject, key: string): void => {
		if (object.get(key).isNull()) return

		found = true

		if (remove) object.delete(key)
	}
	const visit = (resources: Mupdf.PDFObject, depth: number): void => {
		if (!resources.isDictionary() || depth > MAX_FORM_DEPTH) return

		for (const group of ["XObject", "Pattern"]) {
			resources.get(group).forEach(object => {
				const number = object.asIndirect()

				if (number !== 0 && seen.has(number)) return
				if (number !== 0) seen.add(number)

				drop(object, "Alternates")
				drop(object, "OPI")
				visit(object.get("Resources"), depth + 1)
			})
		}
	}

	drop(page, "Thumb")
	visit(page.getInheritable("Resources"), 0)

	return found
}
