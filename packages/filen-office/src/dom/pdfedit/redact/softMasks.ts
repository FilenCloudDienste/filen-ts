import type * as Mupdf from "mupdf"
import { concatMatrix, invertMatrix, type PdfMatrix } from "../../../core/pdfedit/matrix"
import { intersectRects, rectsOverlap, transformRect, type RedactRect } from "../../../core/pdfedit/redactVerify"
import {
	contentOperations,
	parseContent,
	sectionEnd,
	spliceContent,
	writeOperation,
	type ContentEdit,
	type PdfOperand,
	type PdfOperation
} from "../../../core/pdfedit/contentStream"
import {
	cloneForm,
	copyDict,
	joinLines,
	matrixOf,
	MAX_FORM_DEPTH,
	numbers,
	pageContent,
	PATH_BUILD,
	PATH_PAINT,
	setPage,
	setPageContent,
	streamBytes,
	TEXT_SHOW,
	withEntries,
	type RewrittenContent
} from "./content"
import { startFormInitial } from "./inheritedState"
import { stripFormTexts } from "./redactedForms"

// The soft masks graphics states set, whose groups draw text and pictures as forms do. MuPDF redacts none, and leaves a
// state behind though nothing draws with it any more. So the page is made to draw each group where a state sets it, for
// MuPDF to redact it with the page, and the state is then given the redacted copy. The originals stay as they are: others
// may use them. All groups, also those whose box no mark reaches: the check after a redaction looks at what a box hides too.
// An area mark removes every shape it touches. A mask often is one rectangle or shading over all of what it masks, which
// would go with it: only the marked part of such a one is taken out.

const SELECTED = "Masked"
const FILL = new Set(["f", "F", "f*"])
const FILL_COLOR = new Set(["g", "rg", "k", "cs", "sc", "scn"])
const TILING = 1

// The states set to have their group redacted, by the names they were given for it.
export type MaskStates = ReadonlyMap<string, Mupdf.PDFObject>

function groupOf(state: Mupdf.PDFObject): Mupdf.PDFObject | null {
	const group = state.isDictionary() ? state.get("SMask", "G") : null

	return group?.isStream() === true ? group : null
}

const operandsOf = (values: readonly number[]): PdfOperand[] => values.map(value => ({ kind: "number", value }))

const isForm = (object: Mupdf.PDFObject): boolean => object.isStream() && object.get("Subtype").asName() === "Form"

const nameIn = ({ operands: [first] }: PdfOperation): string | null => (first?.kind === "name" ? first.value : null)

// Calls `visit` with the streams a page's resources bring in, each once: forms, patterns and the groups of soft masks.
function eachStream(
	resources: Mupdf.PDFObject,
	seen: Set<number>,
	visit: (stream: Mupdf.PDFObject, kind: "drawn" | "mask") => void,
	outer: number = 0
): void {
	const number = resources.asIndirect() || -outer

	if (!resources.isDictionary() || seen.has(number)) return
	if (number !== 0) seen.add(number)

	const enter = (stream: Mupdf.PDFObject, kind: "drawn" | "mask"): void => {
		if (seen.has(stream.asIndirect())) return

		seen.add(stream.asIndirect())
		visit(stream, kind)
		eachStream(stream.get("Resources"), seen, visit, stream.asIndirect())
	}

	resources.get("XObject").forEach(object => {
		if (isForm(object)) enter(object, "drawn")
	})
	resources.get("Pattern").forEach(object => {
		if (object.isStream()) enter(object, "drawn")
	})
	resources.get("ExtGState").forEach(state => {
		const group = groupOf(state)

		if (group !== null) enter(group, "mask")
	})
}

// ——— Before the redaction ———

interface Drawing {
	readonly document: Mupdf.PDFDocument
	readonly states: Map<string, Mupdf.PDFObject>
	readonly scratch: Mupdf.PDFObject[]
	// The area marks, in page space.
	readonly areas: readonly RedactRect[]
}

// Farther than a page reaches, in points.
const FAR = 20_000
const EVERYWHERE: RedactRect = [-FAR, -FAR, FAR, FAR]
// Between a mark and what is left beside it, so that it does not touch the mark.
const GAP = 0.02
// How far two parts overlap, for no seam to show between them.
const LAP = 1

interface Placed {
	readonly transform: PdfMatrix
	// Whether what is painted may let through what is below it: where two parts overlap, it would show.
	readonly sheer: boolean
	// Whether shapes are filled with a tiling. The cells of one reach over the parts of a shape, and the check looks at
	// what a clip hides, so such a shape goes whole.
	readonly tiled: boolean
}

function isSheer(state: Mupdf.PDFObject): boolean {
	if (!state.isDictionary()) return false

	const [alpha, blend] = [state.get("ca"), state.get("BM")]

	return (
		(alpha.isNumber() && alpha.asNumber() < 1) || (!blend.isNull() && blend.asName() !== "Normal") || state.get("SMask").isDictionary()
	)
}

// The parts of a rectangle outside the areas.
function partsOutside(rect: RedactRect, areas: readonly RedactRect[]): readonly RedactRect[] {
	let parts: readonly RedactRect[] = [rect]

	for (const area of areas) {
		const [x0, y0, x1, y1] = [area[0] - GAP, area[1] - GAP, area[2] + GAP, area[3] + GAP]

		parts = parts.flatMap(part => {
			if (!rectsOverlap(part, area)) return [part]

			const [left, top, right, bottom] = part
			const [from, to] = [Math.max(top, y0 - LAP), Math.min(bottom, y1 + LAP)]
			const beside: readonly RedactRect[] = [
				[left, top, right, y0],
				[left, y1, right, bottom],
				[left, from, x0, to],
				[x1, from, right, to]
			]

			return beside.filter(([a, b, c, d]) => a < c && b < d)
		})
	}

	return parts
}

// A filled rectangle, or a shading (`rect` null), without the areas; null where they do not reach it, or it is not upright.
function cutOut(
	{ operator, operands }: PdfOperation,
	rect: RedactRect | null,
	transform: PdfMatrix,
	areas: readonly RedactRect[]
): Uint8Array | null {
	const [a, b, c, d] = transform
	const inverse = (a === 0 && d === 0) || (b === 0 && c === 0) ? invertMatrix(transform) : null

	if (inverse === null) return null

	const whole = rect === null ? EVERYWHERE : intersectRects(transformRect(transform, rect), EVERYWHERE)

	if (whole === null || !areas.some(area => rectsOverlap(whole, area))) return null

	return joinLines(
		partsOutside(whole, areas).flatMap(part => {
			const [x0, y0, x1, y1] = transformRect(inverse, part)
			const path = writeOperation("re", operandsOf([x0, y0, x1 - x0, y1 - y0]))
			const paint = writeOperation(operator, operands)

			return rect === null
				? [writeOperation("q", []), path, writeOperation("W", []), writeOperation("n", []), paint, writeOperation("Q", [])]
				: [path, paint]
		})
	)
}

// `mask`: whether the content is a mask's.
function drawIn(
	drawing: Drawing,
	bytes: Uint8Array,
	resources: Mupdf.PDFObject,
	placed: Placed,
	mask: boolean,
	open: ReadonlySet<number>
): RewrittenContent {
	const { document, states, scratch } = drawing
	const areas = mask ? drawing.areas : []
	const edits: ContentEdit[] = []
	const drawn = new Map<string, Mupdf.PDFObject>()
	const set = new Map<string, Mupdf.PDFObject>()
	// Where the text object or path being built started: nothing can be drawn inside one, and no transform set.
	let inside: number | null = null
	// The path being built, where it is one rectangle and nothing follows yet.
	let rect: RedactRect | null = null
	// The first Q without a q sets a page back to its start (singleGlyphs.ts).
	const saved: Placed[] = open.size === 0 ? [placed] : []
	let { transform, sheer, tiled } = placed
	// The names given to states already drawn, by their own and the transform they were set in: another copy would be the same.
	const known = new Map<string, string>()
	let count = states.size
	const freeName = (): string => {
		let name: string

		do name = `${SELECTED}${String(count++)}`
		while (states.has(name) || !resources.get("ExtGState", name).isNull() || !resources.get("XObject", name).isNull())

		return name
	}
	// A form with the groups its own states set drawn in it.
	const within = (form: Mupdf.PDFObject, inMask: boolean, from: Omit<Placed, "transform">): Mupdf.PDFObject | null => {
		const number = form.asIndirect()

		if (open.has(number) || open.size >= MAX_FORM_DEPTH) return null

		const own = form.get("Resources")
		const content = streamBytes(form)
		const result = drawIn(
			drawing,
			content,
			own.isDictionary() ? own : resources,
			{ ...from, transform: concatMatrix(matrixOf(form.get("Matrix")), transform) },
			inMask,
			new Set([...open, number])
		)

		return result.bytes === null && result.resources === null ? null : copy(form, result.bytes ?? content, result.resources)
	}
	const copy = (form: Mupdf.PDFObject, content: Uint8Array, own: Mupdf.PDFObject | null): Mupdf.PDFObject => {
		const clone = cloneForm(document, form, content, own)

		scratch.push(clone)

		return clone
	}
	// The parts of what an operation paints, as one: painted together in a group, which is then drawn with the alpha, blend
	// mode and mask set. The group starts in the space the stream does, for a pattern to stay in place.
	const asOne = (parts: Uint8Array): Uint8Array => {
		const back = invertMatrix(placed.transform)
		const local = back === null ? null : concatMatrix(transform, back)
		const matrix = local === null ? null : invertMatrix(local)

		if (back === null || local === null || matrix === null) return parts

		const group = document.addStream(joinLines([writeOperation("cm", operandsOf(local)), parts]), {
			Type: "XObject",
			Subtype: "Form",
			BBox: transformRect(back, EVERYWHERE),
			Matrix: matrix,
			Group: { S: "Transparency" },
			Resources: resources
		})
		const name = freeName()

		scratch.push(group)
		drawn.set(name, group)

		return writeOperation("Do", [{ kind: "name", value: name }])
	}

	for (const operation of contentOperations(bytes)) {
		const { operator, start, end } = operation
		const name = operator === "gs" || operator === "Do" ? nameIn(operation) : null
		const filled = FILL.has(operator) ? rect : null

		rect = null

		if (operator === "q") saved.push({ transform, sheer, tiled })
		else if (operator === "Q") ({ transform, sheer, tiled } = saved.pop() ?? { transform, sheer, tiled })
		else if (operator === "cm") {
			const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = numbers(operation.operands)

			transform = concatMatrix([a, b, c, d, e, f], transform)
		} else if (FILL_COLOR.has(operator)) {
			const pattern = operator === "scn" ? nameIn(operation) : null

			tiled = pattern !== null && resources.get("Pattern", pattern, "PatternType").asNumber() === TILING
		} else if (operator === "sh") {
			const replacement = cutOut(operation, null, transform, areas)

			if (replacement !== null) edits.push({ start, end, replacement: sheer ? asOne(replacement) : replacement })
		} else if (operator === "BT" || PATH_BUILD.has(operator)) {
			const [x = 0, y = 0, width = 0, height = 0] = numbers(operation.operands)

			if (operator === "re" && inside === null)
				rect = [Math.min(x, x + width), Math.min(y, y + height), Math.max(x, x + width), Math.max(y, y + height)]

			inside ??= start
		} else if (operator === "ET" || PATH_PAINT.has(operator)) {
			const replacement = filled === null || tiled ? null : cutOut(operation, filled, transform, areas)

			if (inside !== null && replacement !== null)
				edits.push({ start: inside, end, replacement: sheer ? asOne(replacement) : replacement })

			inside = null
		}

		if (name === null) continue

		if (operator === "Do") {
			const form = resources.get("XObject", name)
			const clone = isForm(form) ? within(form, mask, { sheer, tiled }) : null

			if (clone === null) continue

			const other = freeName()

			drawn.set(other, clone)
			edits.push({ start, end, replacement: writeOperation("Do", [{ kind: "name", value: other }]) })
			continue
		}

		const state = resources.get("ExtGState", name)
		const group = groupOf(state)

		sheer ||= isSheer(state)

		if (group === null) continue

		const key = `${transform.join(" ")} ${name}`
		const before = known.get(key)

		if (before !== undefined) {
			edits.push({ start, end, replacement: writeOperation("gs", [{ kind: "name", value: before }]) })
			continue
		}

		let form = within(group, true, { sheer: false, tiled: false }) ?? group
		// Only now: the states set in the group have theirs.
		const other = freeName()
		const operand = [{ kind: "name", value: other }] as const
		const at = inside ?? start

		if (!isForm(form)) {
			form = copy(form, streamBytes(form), null)
			form.put("Subtype", document.newName("Form"))
		}

		known.set(key, other)
		states.set(other, state)
		set.set(other, state)
		drawn.set(other, form)
		edits.push(
			{
				start: at,
				end: at,
				replacement: joinLines(["BMC", "Do"].map(next => writeOperation(next, operand)).concat(writeOperation("EMC", [])))
			},
			{ start, end, replacement: writeOperation("gs", operand) }
		)
	}

	if (edits.length === 0) return { bytes: null, resources: null }

	const listed = withEntries(document, resources, "XObject", drawn)

	return { bytes: spliceContent(bytes, edits), resources: set.size === 0 ? listed : withEntries(document, listed, "ExtGState", set) }
}

// Has the page draw the groups of the soft masks it sets, in content redactSoftMasks takes out again. `scratch`: given the
// streams made for it (discardScratch).
export function drawSoftMasks(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFPage,
	areas: readonly RedactRect[],
	scratch: Mupdf.PDFObject[]
): MaskStates {
	const object = page.getObject()
	const resources = object.getInheritable("Resources")
	const states = new Map<string, Mupdf.PDFObject>()
	let masks = false

	eachStream(resources, new Set(), (_, kind) => {
		masks ||= kind === "mask"
	})

	if (masks) {
		const drawing: Drawing = { document, states, scratch, areas }

		setPage(
			document,
			object,
			drawIn(
				drawing,
				pageContent(object),
				resources,
				{ transform: page.getTransform(), sheer: false, tiled: false },
				false,
				new Set()
			),
			scratch
		)
	}

	return states
}

// ——— After it ———

function paints({ operator, operands }: PdfOperation): boolean {
	if (TEXT_SHOW.has(operator))
		return operands
			.flatMap(operand => (operand.kind === "array" ? operand.items : [operand]))
			.some(item => item.kind === "string" && item.bytes.length > 0)

	return operator === "sh" || operator === "BI" || (PATH_PAINT.has(operator) && operator !== "n")
}

// Gives each state a stream sets the group redacted for it, and no mask where nothing is painted with it any more. The
// stream and its resources are the page's own, made by MuPDF. Returns whether it paints anything.
function settle(
	document: Mupdf.PDFDocument,
	stream: Mupdf.PDFObject,
	resources: Mupdf.PDFObject,
	states: MaskStates,
	seen: Set<number>
): boolean {
	const bytes = stream.isStream() ? streamBytes(stream) : pageContent(stream)
	const operations = parseContent(bytes)
	const edits: ContentEdit[] = []
	// By the name of its state.
	const groups = new Map<string, Mupdf.PDFObject>()
	const used = new Set<string>()
	const saved: (string | null)[] = []
	const xobjects = resources.get("XObject")
	const markers = new Set<PdfOperation>()
	let current: string | null = null
	let painted = false
	const enter = (form: Mupdf.PDFObject): boolean => {
		const number = form.asIndirect()

		if (seen.has(number)) return true

		seen.add(number)

		return settle(document, form, form.get("Resources"), states, seen)
	}

	operations.forEach((operation, index) => {
		if (markers.has(operation)) return

		const { operator } = operation
		const name = nameIn(operation)

		if (operator === "BMC" && name !== null && states.has(name)) {
			const end = sectionEnd(operations, index)
			const section = operations.slice(index, end + 1)
			const draw = section.find(inner => inner.operator === "Do")
			const drawn = draw === undefined ? null : nameIn(draw)
			const group = drawn === null ? null : xobjects.get(drawn)

			if (draw === undefined || drawn === null || group === null || !isForm(group)) return

			// Only these: MuPDF may set a state in between that what follows needs.
			for (const marker of [operation, draw, section.at(-1)]) {
				if (marker === undefined) continue

				markers.add(marker)
				edits.push({ start: marker.start, end: marker.end })
			}

			enter(group)
			stripFormTexts(document, group, resources)
			// What it is drawn in is that of what it masks.
			startFormInitial(group, null)
			groups.set(name, group)
			xobjects.delete(drawn)

			return
		}

		if (operator === "q") saved.push(current)
		else if (operator === "Q") current = saved.pop() ?? null
		else if (operator === "gs" && name !== null) {
			if (groups.has(name)) current = name
			else if (!resources.get("ExtGState", name, "SMask").isNull()) current = null
		} else if (
			paints(operation) ||
			(operator === "Do" && name !== null && (!isForm(xobjects.get(name)) || enter(xobjects.get(name))))
		) {
			painted = true

			if (current !== null) used.add(current)
		}
	})

	for (const [name, group] of groups) {
		const state = states.get(name)

		const listed = resources.get("ExtGState", name)

		if (state === undefined || listed.isNull()) continue

		const own = copyDict(document, listed, ["SMask"])

		if (used.has(name)) {
			const mask = copyDict(document, state.get("SMask"), ["G"])

			mask.put("G", group)
			own.put("SMask", mask)
		} else own.put("SMask", document.newName("None"))

		resources.get("ExtGState").put(name, own)
	}

	if (edits.length > 0) {
		const out = spliceContent(bytes, edits)

		if (stream.isStream()) stream.writeStream(out)
		else setPageContent(document, stream, out)
	}

	return painted
}

export function redactSoftMasks(document: Mupdf.PDFDocument, page: Mupdf.PDFObject, states: MaskStates): void {
	if (states.size > 0) settle(document, page, page.get("Resources"), states, new Set())
}

// ——— For the check ———

// A shape for whose sake MuPDF draws the mask in place, so far off that no scale brings it under a mark.
const PROBE = "q 0 g 1000000000000 1000000000000 1000000000000 1000000000000 re f Q"

// Has every soft mask a page sets drawn where it is set, also one nothing is painted with, which no device would see.
// Changes the streams in place. `seen`: those of the pages before.
export function showSoftMasks(document: Mupdf.PDFDocument, page: Mupdf.PDFObject, seen: Set<number>): void {
	// `resources`: null where those the stream reads are not its own.
	const probed = (bytes: Uint8Array, resources: Mupdf.PDFObject | null): Uint8Array | null => {
		const probe = Uint8Array.from(PROBE, char => char.charCodeAt(0))
		const edits: ContentEdit[] = []

		for (const operation of contentOperations(bytes)) {
			const { operator, end } = operation

			if (operator !== "gs") continue

			const name = nameIn(operation)

			if (resources === null || name === null || groupOf(resources.get("ExtGState", name)) !== null)
				edits.push({ start: end, end, replacement: probe })
		}

		return edits.length === 0 ? null : spliceContent(bytes, edits)
	}
	const resources = page.getInheritable("Resources")

	if (!resources.isDictionary()) return

	eachStream(resources, seen, stream => {
		const own = stream.get("Resources")
		const bytes = probed(streamBytes(stream), own.isDictionary() ? own : null)

		if (bytes !== null) stream.writeStream(bytes)
	})

	const bytes = resources.get("ExtGState").isDictionary() ? probed(pageContent(page), resources) : null

	if (bytes !== null) setPageContent(document, page, bytes)
}
