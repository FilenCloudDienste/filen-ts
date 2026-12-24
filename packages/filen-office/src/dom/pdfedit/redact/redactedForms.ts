import type * as Mupdf from "mupdf"
import { parseContent, spliceContent, type ContentEdit, type PdfOperation } from "../../../core/pdfedit/contentStream"
import {
	changedSections,
	copyDict,
	drawingOf,
	markedSections,
	MAX_FORM_DEPTH,
	pageContent,
	PATH_PAINT,
	propertyDict,
	sectionsOf,
	sectionTexts,
	setPageContent,
	streamBytes,
	stripSectionText,
	TEXT_SHOW,
	type MarkedSection
} from "./content"
import type { RedrawnObject } from "./redactedTags"
import { stripObjectStructText, stripPageStructText, TEXT_ALTERNATIVES } from "./structure"

// The Form XObjects of a redacted page. MuPDF redacts a copy of each form a page draws, one per draw and under a name of
// its own, and leaves the text alternatives of the marked content in it. So the forms are read before the redaction and
// compared with the copies after it, matched by the order they are drawn in: marked content that no longer draws the
// same loses its alternatives, all of a form's where the draws do not line up.

// An XObject a stream draws.
interface Draw {
	readonly object: Mupdf.PDFObject
	readonly form: boolean
	// The resources of the stream drawing it: those of a form without its own.
	readonly resources: Mupdf.PDFObject
}

// Kept while MuPDF redacts, so without the form's operations: a large drawing's take many times its bytes.
interface FormContent {
	readonly sections: readonly MarkedSection[]
	readonly draws: readonly DrawnObject[]
}

export interface DrawnObject {
	readonly object: Mupdf.PDFObject
	// Null for an image, and for a form that holds nothing of interest here (its copy is not read either).
	readonly form: FormContent | null
	readonly isForm: boolean
	// What a form the structure tree refers to as a whole draws; null for any other.
	readonly drawing: string | null
}

function drawsOf(resources: Mupdf.PDFObject, operations: readonly PdfOperation[]): Draw[] {
	const draws: Draw[] = []

	for (const { operator, operands } of operations) {
		const name = operator === "Do" && operands[0]?.kind === "name" ? operands[0].value : null
		const object = name === null ? null : resources.get("XObject", name)

		if (object?.isStream() === true) draws.push({ object, form: object.get("Subtype").asName() === "Form", resources })
	}

	return draws
}

function holds(bytes: Uint8Array, operator: string): boolean {
	const codes = [...operator].map(char => char.charCodeAt(0))

	for (let at = bytes.indexOf(codes[0] ?? 0); at >= 0; at = bytes.indexOf(codes[0] ?? 0, at + 1)) {
		if (codes.every((code, index) => bytes[at + index] === code)) return true
	}

	return false
}

const resourcesOf = ({ object, resources }: Draw): Mupdf.PDFObject =>
	object.get("Resources").isDictionary() ? object.get("Resources") : resources

// `open`: the forms being read around it. `known`: those read before, by object number.
function readDraw(draw: Draw, open: ReadonlySet<number>, known: Map<number, DrawnObject>): DrawnObject {
	const { object, form: isForm } = draw
	const number = object.asIndirect()
	const before = known.get(number)

	if (before !== undefined) return before
	if (!isForm || open.has(number) || open.size >= MAX_FORM_DEPTH) return { object, isForm, form: null, drawing: null }

	const resources = resourcesOf(draw)
	const bytes = streamBytes(object)
	const whole = object.get("StructParent").isNumber()
	let form: FormContent | null = null
	let drawing: string | null = null

	if (whole || holds(bytes, "BDC") || holds(bytes, "Do") || resources.get("Pattern").isDictionary()) {
		const operations = parseContent(bytes)
		const inside = new Set([...open, number])

		form = {
			sections: sectionsOf(resources, operations),
			draws: drawsOf(resources, operations).map(child => readDraw(child, inside, known))
		}

		if (whole) drawing = drawingOf(resources, operations)
	}

	const drawn: DrawnObject = { object, isForm, form, drawing }

	// A form without resources reads differently under each stream that draws it.
	if (object.get("Resources").isDictionary()) known.set(number, drawn)

	return drawn
}

export interface PageDrawing {
	readonly sections: readonly MarkedSection[]
	// The XObjects its content draws.
	readonly draws: readonly DrawnObject[]
}

// What a page draws, read before a redaction is applied. Without its operations, like a form's.
export function pageDrawing(page: Mupdf.PDFObject): PageDrawing {
	const { operations, sections } = markedSections(page)
	const resources = page.getInheritable("Resources")
	const known = new Map<number, DrawnObject>()

	return {
		sections,
		draws: resources.isDictionary() ? drawsOf(resources, operations).map(draw => readDraw(draw, new Set(), known)) : []
	}
}

// ——— Patterns nothing paints with ———

// The names of the patterns the operations paint with, and the operations that select any other.
export function paintedPatterns(operations: readonly PdfOperation[]): {
	readonly painted: ReadonlySet<string>
	readonly unpainted: readonly PdfOperation[]
} {
	const painted = new Set<string>()
	const selections: { readonly name: string; readonly operation: PdfOperation }[] = []
	const stack: { fill: string | null; stroke: string | null }[] = []
	let fill: string | null = null
	let stroke: string | null = null
	const used = (name: string | null): void => {
		if (name !== null) painted.add(name)
	}

	for (const operation of operations) {
		const { operator, operands } = operation
		const last = operands.at(-1)

		if (operator === "q") stack.push({ fill, stroke })
		else if (operator === "Q") ({ fill, stroke } = stack.pop() ?? { fill, stroke })
		else if (operator === "scn" || operator === "SCN") {
			const name = last?.kind === "name" ? last.value : null

			if (operator === "scn") fill = name
			else stroke = name
			if (name !== null) selections.push({ name, operation })
		} else if (["cs", "sc", "g", "rg", "k"].includes(operator)) fill = null
		else if (["CS", "SC", "G", "RG", "K"].includes(operator)) stroke = null
		else if (operator === "n") continue
		else if (operator === "Do" || operator === "BI" || TEXT_SHOW.has(operator) || PATH_PAINT.has(operator)) {
			// A form starts with the colours it is drawn in.
			if (operator !== "S" && operator !== "s") used(fill)
			if (operator !== "f" && operator !== "F" && operator !== "f*") used(stroke)
		}
	}

	return { painted, unpainted: selections.filter(({ name }) => !painted.has(name)).map(({ operation }) => operation) }
}

// MuPDF redacts no pattern cell: a drawing it takes away leaves the pattern it was painted with, text and all, among the
// resources. The names of the patterns no operation paints with, and the edits that take their selection out.
function unusedPatterns(
	resources: Mupdf.PDFObject,
	operations: readonly PdfOperation[]
): { readonly names: ReadonlySet<string>; readonly edits: readonly ContentEdit[] } {
	const names = new Set<string>()

	resources.get("Pattern").forEach((_, key) => {
		if (typeof key === "string") names.add(key)
	})

	if (names.size === 0) return { names, edits: [] }

	const { painted, unpainted } = paintedPatterns(operations)

	for (const name of painted) names.delete(name)

	return { names, edits: names.size === 0 ? [] : unpainted }
}

// Resources without the patterns of the names given; a copy, since resources are often shared.
function withoutPatterns(document: Mupdf.PDFDocument, resources: Mupdf.PDFObject, names: ReadonlySet<string>): Mupdf.PDFObject {
	const copy = copyDict(document, resources)

	copy.put("Pattern", copyDict(document, resources.get("Pattern"), [...names]))

	return copy
}

export function dropUnusedPatterns(document: Mupdf.PDFDocument, page: Mupdf.PDFObject): void {
	const resources = page.getInheritable("Resources")

	if (!resources.isDictionary() || !resources.get("Pattern").isDictionary()) return

	const bytes = pageContent(page)
	const { names, edits } = unusedPatterns(resources, parseContent(bytes))

	if (names.size === 0) return
	if (edits.length > 0) setPageContent(document, page, spliceContent(bytes, edits))

	page.put("Resources", withoutPatterns(document, resources, names))
}

// ——— After the redaction ———

// Rewrites a redacted form (the page's own copy) without the text alternatives of `sections` and without the patterns
// nothing in it paints with. The dictionaries holding alternatives are copied: the form's original shares them.
function rewriteForm(
	document: Mupdf.PDFDocument,
	form: Mupdf.PDFObject,
	resources: Mupdf.PDFObject,
	operations: readonly PdfOperation[],
	sections: readonly MarkedSection[]
): void {
	const texts = sectionTexts(resources, operations, sections)
	const patterns = unusedPatterns(resources, operations)
	const edits = [...texts.edits, ...patterns.edits]

	if (edits.length > 0) form.writeStream(spliceContent(streamBytes(form), edits))
	if (texts.properties.size === 0 && patterns.names.size === 0) return

	const own = patterns.names.size > 0 ? withoutPatterns(document, resources, patterns.names) : copyDict(document, resources)

	if (texts.properties.size > 0) {
		const properties = copyDict(document, resources.get("Properties"))

		for (const name of texts.properties) {
			const dict = propertyDict(resources, { kind: "name", value: name })

			if (dict !== null) properties.put(name, copyDict(document, dict, TEXT_ALTERNATIVES))
		}

		own.put("Properties", properties)
	}

	form.put("Resources", own)
}

// Strips all text alternatives of a redacted form and the forms it draws. `outer`: the resources of what draws it.
export function stripFormTexts(document: Mupdf.PDFDocument, object: Mupdf.PDFObject, outer: Mupdf.PDFObject, depth = 0): void {
	if (depth >= MAX_FORM_DEPTH) return

	const resources = resourcesOf({ object, form: true, resources: outer })
	const content = parseContent(streamBytes(object))
	const children = drawsOf(resources, content)

	rewriteForm(document, object, resources, content, sectionsOf(resources, content))

	for (const child of children) if (child.form) stripFormTexts(document, child.object, child.resources, depth + 1)
}

// Strips what the page's forms still spell out after a redaction, given the XObjects it drew before and the operations
// of its content now. Returns what became of each of those, by object number.
function stripRedactedForms(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFObject,
	before: readonly DrawnObject[],
	operations: readonly PdfOperation[]
): Map<number, RedrawnObject> {
	const redrawn = new Map<number, RedrawnObject>()
	const note = (from: DrawnObject, to: Mupdf.PDFObject | null, changed: boolean, mcids: ReadonlySet<number> | "all"): void => {
		const number = from.object.asIndirect()
		const earlier = redrawn.get(number)

		// Drawn more than once: whatever was redacted in one of the draws.
		redrawn.set(number, {
			to: earlier?.to ?? to,
			changed: changed || earlier?.changed === true,
			mcids: mcids === "all" || earlier?.mcids === "all" ? "all" : new Set([...mcids, ...(earlier?.mcids ?? [])])
		})

		if (changed) stripObjectStructText(document, from.object)
		if (mcids === "all" || mcids.size > 0) stripPageStructText(document, from.object, mcids)
	}
	// An object that is no longer drawn where it was.
	const lost = (drawn: DrawnObject): void => {
		note(drawn, null, true, "all")
		drawn.form?.draws.forEach(lost)
	}
	const compareForm = (from: DrawnObject, to: Draw, depth: number): void => {
		// Nothing in it to strip or to follow.
		if (from.form === null) {
			note(from, to.object, true, new Set())

			return
		}

		const resources = resourcesOf(to)
		const content = parseContent(streamBytes(to.object))
		const sections = sectionsOf(resources, content)
		const changed = changedSections(from.form.sections, sections)
		const all = sections.length !== from.form.sections.length

		note(
			from,
			to.object,
			from.drawing === null || from.drawing !== drawingOf(resources, content),
			all ? "all" : new Set(changed.flatMap(({ mcid }) => (mcid === null ? [] : [mcid])))
		)

		// Before the form is rewritten: its resources may be replaced.
		const children = drawsOf(resources, content)

		rewriteForm(document, to.object, resources, content, changed)
		compare(from.form.draws, children, depth + 1)
	}
	const compare = (from: readonly DrawnObject[], to: readonly Draw[], depth: number): void => {
		if (depth >= MAX_FORM_DEPTH) return

		const forms = to.filter(draw => draw.form)
		const images = to.filter(draw => !draw.form)
		const oldForms = from.filter(drawn => drawn.isForm)
		const oldImages = from.filter(drawn => !drawn.isForm)

		if (oldForms.length === forms.length) {
			oldForms.forEach((drawn, index) => {
				const draw = forms[index]

				if (draw !== undefined) compareForm(drawn, draw, depth)
			})
		} else {
			oldForms.forEach(lost)

			// Without a counterpart before the redaction.
			for (const draw of forms) stripFormTexts(document, draw.object, draw.resources, depth)
		}

		// MuPDF drops the draw of an image a mark covers whole, and copies one it blanks a part of.
		const left = new Set(images.map(image => image.object.asIndirect()))

		oldImages.forEach((drawn, index) => {
			if (left.has(drawn.object.asIndirect())) return
			if (oldImages.length === images.length) note(drawn, images[index]?.object ?? null, true, new Set())
			else lost(drawn)
		})
	}
	const resources = page.getInheritable("Resources")

	compare(before, resources.isDictionary() ? drawsOf(resources, operations) : [], 0)

	return redrawn
}

// Strips the text alternatives of what a page draws otherwise than before its redaction (pageDrawing). Returns its own
// marked content that does, and what became of the XObjects it drew, by object number.
export function stripRedrawn(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFObject,
	before: PageDrawing
): { readonly mcids: ReadonlySet<number> | "all"; readonly redrawn: Map<number, RedrawnObject> } {
	const { operations, sections } = markedSections(page)
	const redrawn = stripRedactedForms(document, page, before.draws, operations)
	const changed = changedSections(before.sections, sections)
	const mcids =
		changed.length === sections.length && before.sections.length !== sections.length
			? "all"
			: new Set(changed.flatMap(({ mcid }) => (mcid === null ? [] : [mcid])))

	if (changed.length > 0) stripSectionText(document, page, operations, changed)
	if (mcids === "all" || mcids.size > 0) stripPageStructText(document, page, mcids)

	return { mcids, redrawn }
}
