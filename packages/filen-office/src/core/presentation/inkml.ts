import type { XmlDocument } from "../xml/index"

// The strokes of an ink part (W3C InkML 1.0, the markup PowerPoint, Word and OneNote keep behind a p:contentPart):
// each trace's X and Y channels decoded (explicit values and first and second differences, §3.2.1) with its brush.
// Points stay in the ink's own coordinates; strokesInBox maps their bounds onto the content part's box (the box
// PowerPoint writes is the bounds of the traces' points, its fallback picture that box grown by half the pen width).

export interface InkBrush {
	// EMU.
	readonly width: number
	// Six hex digits.
	readonly color: string
	// 0..1.
	readonly opacity: number
	readonly highlighter: boolean
}

export interface InkTrace {
	// x, y pairs in the ink's coordinates.
	readonly points: Float64Array
	readonly brush: InkBrush
}

export interface InkDrawing {
	readonly traces: readonly InkTrace[]
	// Points of all traces.
	readonly points: number
	readonly minX: number
	readonly minY: number
	readonly maxX: number
	readonly maxY: number
}

// A trace placed in a box: x, y pairs in EMU from the box's top-left corner.
export interface PlacedInkTrace {
	readonly points: Float64Array
	readonly brush: InkBrush
}

// The default brush of Windows ink: black, 53 HIMETRIC wide.
const DEFAULT_BRUSH: InkBrush = { width: 19_080, color: "000000", opacity: 1, highlighter: false }

const EMU_PER_UNIT: Readonly<Record<string, number>> = {
	cm: 360_000,
	mm: 36_000,
	in: 914_400,
	pt: 12_700,
	himetric: 360,
	// CSS pixels (1/96 in).
	px: 9_525,
	dev: 9_525
}

// Structure walked below the root (definitions, trace groups): deeper markup is not read.
const MAX_DEPTH = 32

// Children of a trace format searched for the X and Y channels (each trace's decoder holds state for the channels up
// to them): a format naming either past its first this many is read as the default X, Y pair.
const MAX_CHANNELS = 64

interface Format {
	readonly x: number
	readonly y: number
}

const DEFAULT_FORMAT: Format = { x: 0, y: 1 }

function idOf(document: XmlDocument, node: number): string | undefined {
	return document.attribute(node, "xml:id") ?? document.attribute(node, "id")
}

function refOf(document: XmlDocument, node: number, name: string): string | undefined {
	const value = document.attribute(node, name)

	if (value === undefined) return undefined

	return value.startsWith("#") ? value.slice(1) : value
}

// Every element of `root`'s subtree with an id, by id (definitions are referenced, never nested by position alone).
function collectIds(document: XmlDocument, node: number, depth: number, out: Map<string, number>): void {
	if (depth > MAX_DEPTH) return

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "annotationXML" || local === "trace") continue

		const id = idOf(document, child)

		if (id !== undefined && !out.has(id)) out.set(id, child)

		collectIds(document, child, depth + 1, out)
	}
}

function childNamed(document: XmlDocument, node: number, local: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) return child

	return -1
}

function formatOf(document: XmlDocument, traceFormat: number): Format {
	let x = -1
	let y = -1
	let index = 0
	let visited = 0

	// Regular channels in order; intermittent ones (inkml:intermittentChannels) follow them and are never X or Y here.
	for (
		let channel = document.firstChildElement(traceFormat);
		channel >= 0 && visited++ < MAX_CHANNELS;
		channel = document.nextSiblingElement(channel)
	) {
		if (document.localName(channel) !== "channel") continue

		const name = document.attribute(channel, "name")

		if (name === "X") x = index
		else if (name === "Y") y = index

		index++
	}

	return x < 0 || y < 0 ? DEFAULT_FORMAT : { x, y }
}

// The trace format of a context: its own, its ink source's, or one either references; undefined when it names none.
function contextFormat(document: XmlDocument, context: number, ids: ReadonlyMap<string, number>): Format | undefined {
	const direct = childNamed(document, context, "traceFormat")

	if (direct >= 0) return formatOf(document, direct)

	const formatRef = refOf(document, context, "traceFormatRef")
	const referenced = formatRef === undefined ? undefined : ids.get(formatRef)

	if (referenced !== undefined && document.localName(referenced) === "traceFormat") return formatOf(document, referenced)

	const inline = childNamed(document, context, "inkSource")
	const sourceRef = inline >= 0 ? undefined : refOf(document, context, "inkSourceRef")
	const source = inline >= 0 ? inline : sourceRef === undefined ? -1 : (ids.get(sourceRef) ?? -1)

	if (source < 0) return undefined

	const format = childNamed(document, source, "traceFormat")

	return format < 0 ? undefined : formatOf(document, format)
}

function measure(value: string | undefined, units: string | undefined): number | undefined {
	if (value === undefined) return undefined

	const number = Number.parseFloat(value)

	if (!Number.isFinite(number) || number < 0) return undefined

	return number * (EMU_PER_UNIT[(units ?? "himetric").toLowerCase()] ?? EMU_PER_UNIT["himetric"] ?? 360)
}

const HEX = /^#?([0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/u

function brushOf(document: XmlDocument, brush: number): InkBrush {
	let width: number | undefined
	let height: number | undefined
	let color = DEFAULT_BRUSH.color
	let opacity = 1
	let highlighter = false

	for (let property = document.firstChildElement(brush); property >= 0; property = document.nextSiblingElement(property)) {
		if (document.localName(property) !== "brushProperty") continue

		const value = document.attribute(property, "value")

		switch (document.attribute(property, "name")) {
			case "width":
				width = measure(value, document.attribute(property, "units"))
				break
			case "height":
				height = measure(value, document.attribute(property, "units"))
				break
			case "color": {
				const match = HEX.exec(value ?? "")?.[1]

				// #AARRGGBB carries an alpha the transparency property states again: the colour is its last six digits.
				if (match !== undefined) color = match.slice(-6).toUpperCase()
				break
			}
			case "transparency": {
				const transparency = Number.parseFloat(value ?? "")

				if (Number.isFinite(transparency)) opacity = Math.max(0, Math.min(1, (255 - transparency) / 255))
				break
			}
			case "rasterOp":
				highlighter = value === "maskPen"
				break
		}
	}

	return { width: width ?? height ?? DEFAULT_BRUSH.width, color, opacity, highlighter }
}

const DIGIT_0 = 48
const DIGIT_9 = 57

function isDigit(code: number): boolean {
	return code >= DIGIT_0 && code <= DIGIT_9
}

function isSpace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13
}

// Channel state while a trace is decoded: per channel its difference order (0 explicit, 1 first, 2 second), value
// and last difference.
class TraceDecoder {
	private readonly order: Uint8Array
	private readonly value: Float64Array
	private readonly velocity: Float64Array

	constructor(channels: number) {
		this.order = new Uint8Array(channels)
		this.value = new Float64Array(channels)
		this.velocity = new Float64Array(channels)
	}

	// One channel value: `literal` NaN for "*" or "?" (the value its difference order carries on unchanged).
	apply(channel: number, literal: number): void {
		const old = this.value[channel] ?? 0
		const velocity = this.velocity[channel] ?? 0
		let next: number

		if (Number.isNaN(literal)) next = (this.order[channel] ?? 0) === 0 ? old : old + velocity
		else if (this.order[channel] === 1) next = old + literal
		else if (this.order[channel] === 2) next = old + velocity + literal
		else next = literal

		this.velocity[channel] = next - old
		this.value[channel] = next
	}

	setOrder(channel: number, order: number): void {
		this.order[channel] = order
	}

	read(channel: number): number {
		return this.value[channel] ?? 0
	}
}

// The X, Y pairs of a trace's text; `room` the points still allowed. Undefined when the trace has more points than
// `room`.
function decodeTrace(text: string, format: Format, room: number): Float64Array | undefined {
	const channels = Math.max(format.x, format.y) + 1
	const decoder = new TraceDecoder(channels)
	let points = new Float64Array(64)
	let count = 0
	let channel = 0
	let index = 0
	const length = text.length

	const finishPoint = (): boolean => {
		if (channel >= channels) {
			if (count + 2 > points.length) {
				const grown = new Float64Array(points.length * 2)

				grown.set(points)
				points = grown
			}

			points[count++] = decoder.read(format.x)
			points[count++] = decoder.read(format.y)
		}

		channel = 0

		return count / 2 <= room
	}

	while (index < length) {
		const code = text.charCodeAt(index)

		if (isSpace(code)) {
			index++
			continue
		}

		if (code === 44) {
			// ","
			if (!finishPoint()) return undefined

			index++
			continue
		}

		if (code === 33 || code === 39 || code === 34) {
			// "!", "'", '"': the difference order of this channel from here on.
			if (channel < channels) decoder.setOrder(channel, code === 33 ? 0 : code === 39 ? 1 : 2)

			index++
			continue
		}

		let literal: number

		if (code === 42 || code === 63) {
			// "*", "?"
			literal = Number.NaN
			index++
		} else if (code === 84 || code === 70) {
			// "T", "F"
			literal = code === 84 ? 1 : 0
			index++
		} else if (code === 35) {
			// "#" hexadecimal
			let end = index + 1

			while (end < length && /[0-9A-Fa-f]/u.test(text.charAt(end))) end++

			literal = end === index + 1 ? 0 : Number.parseInt(text.slice(index + 1, end), 16)
			index = end
		} else if (code === 45 || code === 43 || code === 46 || isDigit(code)) {
			let end = index

			if (code === 45 || code === 43) end++

			let dot = false
			let digits = false

			while (end < length) {
				const at = text.charCodeAt(end)

				if (isDigit(at)) digits = true
				else if (at === 46 && !dot) dot = true
				else break

				end++
			}

			// An exponent only when digits follow it ("1e3"); "E" is no channel value of its own.
			if (digits && end < length && (text.charCodeAt(end) === 101 || text.charCodeAt(end) === 69)) {
				let exponent = end + 1

				if (exponent < length && (text.charCodeAt(exponent) === 45 || text.charCodeAt(exponent) === 43)) exponent++

				if (exponent < length && isDigit(text.charCodeAt(exponent))) {
					while (exponent < length && isDigit(text.charCodeAt(exponent))) exponent++

					end = exponent
				}
			}

			if (!digits) {
				// A lone sign or dot: not a value.
				index = end
				continue
			}

			literal = Number.parseFloat(text.slice(index, end))
			index = end
		} else {
			// Anything else is not trace data: skipped.
			index++
			continue
		}

		if (channel < channels) decoder.apply(channel, literal)

		channel++
	}

	if (!finishPoint()) return undefined

	return points.slice(0, count)
}

interface Scope {
	readonly format: Format
	readonly brush: InkBrush
}

// The strokes of an InkML document, or undefined when it holds none, more than `limit` points or more than
// `traceLimit` traces, empty ones included (its fallback picture is drawn instead).
export function parseInkml(document: XmlDocument, limit: number, traceLimit: number): InkDrawing | undefined {
	const root = document.documentElement()

	if (root < 0 || document.localName(root) !== "ink") return undefined

	const ids = new Map<string, number>()
	const definitions = childNamed(document, root, "definitions")

	if (definitions >= 0) collectIds(document, definitions, 0, ids)

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "context" || local === "brush") {
			const id = idOf(document, child)

			if (id !== undefined && !ids.has(id)) ids.set(id, child)
		}
	}

	const formats = new Map<number, Format>()
	const brushes = new Map<number, InkBrush>()
	const formatFor = (context: number): Format => {
		let format = formats.get(context)

		if (format === undefined) {
			format = contextFormat(document, context, ids) ?? DEFAULT_FORMAT
			formats.set(context, format)
		}

		return format
	}
	const brushFor = (node: number): InkBrush => {
		let brush = brushes.get(node)

		if (brush === undefined) {
			brush = brushOf(document, node)
			brushes.set(node, brush)
		}

		return brush
	}
	// A context's own brush (inline or referenced), when it has one.
	const contextBrush = (context: number): InkBrush | undefined => {
		const inline = childNamed(document, context, "brush")

		if (inline >= 0) return brushFor(inline)

		const ref = refOf(document, context, "brushRef")
		const node = ref === undefined ? undefined : ids.get(ref)

		return node === undefined ? undefined : brushFor(node)
	}
	const scoped = (node: number, outer: Scope): Scope => {
		const contextRef = refOf(document, node, "contextRef")
		const context = contextRef === undefined ? undefined : ids.get(contextRef)
		const brushRef = refOf(document, node, "brushRef")
		const brushNode = brushRef === undefined ? undefined : ids.get(brushRef)
		const format = context === undefined ? outer.format : formatFor(context)
		const brush =
			brushNode !== undefined ? brushFor(brushNode) : context === undefined ? outer.brush : (contextBrush(context) ?? outer.brush)

		return { format, brush }
	}

	const traces: InkTrace[] = []
	let points = 0
	let seen = 0
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity
	let over = false

	const walk = (node: number, scope: Scope, depth: number): void => {
		if (depth > MAX_DEPTH) return

		for (let child = document.firstChildElement(node); child >= 0 && !over; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "traceGroup") walk(child, scoped(child, scope), depth + 1)
			else if (local === "context" && node === root) {
				// A context element in the stream sets the current context of the traces after it (§3.1.2): the context it
				// references, overridden by its own trace format, ink source and brush.
				const base = scoped(child, scope)

				scope = { format: contextFormat(document, child, ids) ?? base.format, brush: contextBrush(child) ?? base.brush }
			} else if (local === "trace") {
				if (++seen > traceLimit) {
					over = true

					return
				}

				const own = scoped(child, scope)
				const decoded = decodeTrace(document.textContent(child), own.format, limit - points)

				if (decoded === undefined) {
					over = true

					return
				}

				if (decoded.length === 0) continue

				points += decoded.length / 2

				for (let index = 0; index < decoded.length; index += 2) {
					const x = decoded[index] ?? 0
					const y = decoded[index + 1] ?? 0

					if (x < minX) minX = x
					if (x > maxX) maxX = x
					if (y < minY) minY = y
					if (y > maxY) maxY = y
				}

				traces.push({ points: decoded, brush: own.brush })
			}
		}
	}

	walk(root, { format: DEFAULT_FORMAT, brush: DEFAULT_BRUSH }, 0)

	if (over || traces.length === 0) return undefined

	return { traces, points, minX, minY, maxX, maxY }
}

// The traces placed in a box of `cx` by `cy` EMU: their bounds stretched to it on each axis. An axis the points do
// not extend along takes the other axis's scale and sits centred.
export function strokesInBox(drawing: InkDrawing, cx: number, cy: number): PlacedInkTrace[] {
	const spanX = drawing.maxX - drawing.minX
	const spanY = drawing.maxY - drawing.minY
	let sx = spanX > 0 ? cx / spanX : 0
	let sy = spanY > 0 ? cy / spanY : 0

	if (spanX <= 0) sx = sy
	if (spanY <= 0) sy = sx

	const ox = spanX > 0 ? 0 : cx / 2
	const oy = spanY > 0 ? 0 : cy / 2

	return drawing.traces.map(trace => {
		const points = new Float64Array(trace.points.length)

		for (let index = 0; index < points.length; index += 2) {
			points[index] = ox + ((trace.points[index] ?? 0) - drawing.minX) * sx
			points[index + 1] = oy + ((trace.points[index + 1] ?? 0) - drawing.minY) * sy
		}

		return { points, brush: trace.brush }
	})
}
