import { D, type DrawingReader } from "../reader"
import { plainParagraph, readTextBody, type TextDefaults } from "../text"
import type { TextParagraph } from "../displayList"
import { ChartBuilder, PX_PER_PT, estimateHeight, estimateWidth, isWideChar, labelBody, type Rect } from "./builder"
import { fitTitle } from "./chartTitle"
import { cachedText } from "./data"
import { dateSlot, type DateScale } from "./dateAxis"
import { formatNumber } from "./format"
import type { Axis, AxisSide, BuiltInUnit, TickMark } from "./model"
import { mutedText } from "./palette"
import { scaleFraction, scaleMinorTicks, scaleTicks, type Scale } from "./scale"
import { paragraphsHeight, paragraphsWidth } from "./titleText"

// An axis prepared for drawing: its scale or categories, labels and, once laid out, its pixel span.
export interface AxisState {
	readonly axis: Axis
	horizontal: boolean
	// Value axes.
	scale: Scale | undefined
	format: string
	// Category axes: point count and whether points sit in bands (bars) or on the band edges.
	count: number
	between: boolean
	categories: string[]
	// Date axes laid out by date: the slots' scale, and the slot of each label in `categories` (count is the slots).
	dates: DateScale | undefined
	dateTicks: readonly number[] | undefined
	text: TextDefaults
	rotation: number
	// The labels' rotation is not written (c:txPr a:bodyPr@rot): crowded category labels may wrap or turn.
	autoRotate: boolean
	// Crowded category labels broken into lines this wide (px) at word boundaries; 0 when they are not.
	wrap: number
	// Pixel span along the axis direction (from = minimum, after orientation).
	from: number
	to: number
	// The cross position (px on the other direction) where the axis line runs.
	line: number
	// The axis it crosses, whose crossing point places its line; undefined runs it along the plot's bottom or left.
	crossed: AxisState | undefined
	// The most room (px) a title or display unit label not running along the axis takes beside it.
	titleRoom: number
	// The top left corner (px) its title's own c:layout gives, once turned.
	titleAt: { readonly x: number; readonly y: number } | undefined
	used: boolean
	// A category axis with a data table (c:dTable) under the plot: the table's height (px), shown in place of the
	// tick labels; 0 when none.
	table: number
}

export function axisState(axis: Axis, text: TextDefaults, rotation: number, autoRotate: boolean = false): AxisState {
	return {
		axis,
		horizontal: axis.side === "b" || axis.side === "t",
		scale: undefined,
		format: "General",
		count: 0,
		between: true,
		categories: [],
		dates: undefined,
		dateTicks: undefined,
		text,
		rotation,
		autoRotate,
		wrap: 0,
		from: 0,
		to: 0,
		line: 0,
		crossed: undefined,
		titleRoom: Infinity,
		titleAt: undefined,
		used: false,
		table: 0
	}
}

// The sides of the plot an axis faces: `line` where its line points outward (tick marks, labels next to it), `labels`
// where its tick labels and title go. They follow from the crossing, as some writers give every axis one c:axPos
// (openpyxl's is "l"); c:axPos decides only for a crossing at a value, which can be anywhere in the plot. Low and high
// labels go to that end of the crossed axis, whichever way it runs.
export function axisSides(state: AxisState): { line: AxisSide; labels: AxisSide } {
	const axis = state.axis
	const near: AxisSide = state.horizontal ? "b" : "l"
	const far: AxisSide = state.horizontal ? "t" : "r"
	const reversed = state.crossed?.axis.reversed === true
	let line: AxisSide = near

	if (state.crossed !== undefined) {
		if (axis.crosses === "autoZero" && axis.crossesAt !== undefined) line = axis.side === far ? far : near
		else line = (axis.crosses === "max") !== reversed ? far : near
	}

	// A data table stands under the plot in place of the labels.
	if (state.table > 0) return { line, labels: "b" }
	if (axis.labelPosition === "low") return { line, labels: reversed ? far : near }
	if (axis.labelPosition === "high") return { line, labels: reversed ? near : far }

	return { line, labels: line }
}

export function setSpan(state: AxisState, inner: Rect): void {
	const reversed = state.axis.reversed

	if (state.horizontal) {
		state.from = reversed ? inner.x + inner.w : inner.x
		state.to = reversed ? inner.x : inner.x + inner.w
	} else {
		state.from = reversed ? inner.y : inner.y + inner.h
		state.to = reversed ? inner.y + inner.h : inner.y
	}
}

export function valuePosition(state: AxisState, value: number): number {
	const scale = state.scale

	if (scale === undefined) return state.from

	return state.from + (state.to - state.from) * scaleFraction(scale, value)
}

// Centre of category `index` (0-based).
export function categoryPosition(state: AxisState, index: number): number {
	const count = Math.max(1, state.count)

	if (state.between) return state.from + ((index + 0.5) * (state.to - state.from)) / count
	if (count === 1) return (state.from + state.to) / 2

	return state.from + (index * (state.to - state.from)) / (count - 1)
}

// Signed width of one category band.
export function categoryBand(state: AxisState): number {
	const count = Math.max(1, state.count)

	return (state.to - state.from) / (state.between || count === 1 ? count : count - 1)
}

// The category (slot) a label of a category axis sits at.
function labelSlot(state: AxisState, index: number): number {
	return state.dateTicks?.[index] ?? index
}

// Slots between neighbouring labels: one on a category axis, the narrowest major step on a date axis.
function slotsPerLabel(state: AxisState): number {
	const ticks = state.dateTicks

	if (ticks === undefined) return 1
	if (ticks.length < 2) return Math.max(1, state.count)

	let narrowest = Infinity

	for (let k = 1; k < ticks.length; k++) narrowest = Math.min(narrowest, (ticks[k] ?? 0) - (ticks[k - 1] ?? 0))

	return Math.max(1, narrowest)
}

// Pixel positions of a category axis's ticks and gridlines: band edges (or centres when points sit on the edges),
// every n-th below 2px apart; on a date axis, at its major steps unless `everySlot`.
function categoryTicks(state: AxisState, everySlot: boolean = false): number[] {
	const positions: number[] = []
	const band = categoryBand(state)
	const ticks = everySlot ? undefined : state.dateTicks

	if (ticks !== undefined) {
		for (const slot of ticks) positions.push(state.between ? state.from + slot * band : categoryPosition(state, slot))

		if (state.between) positions.push(state.to)

		return positions
	}

	// Below 2px per category, ticks would merge into a bar: every n-th is kept.
	const step = Math.max(1, Math.ceil(2 / Math.max(1e-6, Math.abs(band))))

	if (state.between) for (let k = 0; k <= state.count; k += step) positions.push(state.from + k * band)
	else for (let k = 0; k < state.count; k += step) positions.push(categoryPosition(state, k))

	return positions
}

// Pixel positions of an axis's major ticks and gridlines.
function majorPositions(state: AxisState): number[] {
	return state.scale === undefined ? categoryTicks(state) : scaleTicks(state.scale).map(tick => valuePosition(state, tick))
}

// Pixel positions of an axis's minor ticks and gridlines, without those on a major one when `majors` are drawn too
// (none closer than 2px apart). A category axis marks each category (on a date axis each base unit) between its
// labels; a value axis steps by its minor unit.
function minorPositions(state: AxisState, majors: readonly number[] | undefined): number[] {
	let positions: number[]

	if (state.scale === undefined) positions = categoryTicks(state, true)
	else {
		const values = scaleMinorTicks(state.scale, state.axis.minor)

		positions = values.map(value => valuePosition(state, value))

		const span = Math.abs(state.to - state.from)

		if (positions.length > 0 && span / (positions.length + 1) < 2) return []
	}

	if (majors === undefined || majors.length === 0) return positions

	const taken = new Set<number>()

	for (const position of majors) taken.add(Math.round(position * 2))

	return positions.filter(position => !taken.has(Math.round(position * 2)))
}

// Position along an axis for a value or a category number (scatter x on a category axis).
export function axisPosition(state: AxisState, value: number): number {
	return state.scale === undefined ? categoryPosition(state, value) : valuePosition(state, value)
}

// The value where a perpendicular axis crosses this value axis, clamped into the scale.
export function crossingValue(state: AxisState, crossing: Axis): number {
	const scale = state.scale

	if (scale === undefined) return 0

	let value: number

	if (crossing.crosses === "min") value = scale.min
	else if (crossing.crosses === "max") value = scale.max
	else if (crossing.crossesAt !== undefined) value = crossing.crossesAt
	else value = scale.logBase > 1 ? scale.min : 0

	return Math.min(scale.max, Math.max(scale.min, value))
}

// Pixel coordinate where `axis` (crossing `cross`) draws its line.
export function crossingPosition(cross: AxisState, axis: Axis): number {
	if (cross.scale !== undefined) return valuePosition(cross, crossingValue(cross, axis))
	if (axis.crosses === "max") return cross.to
	if (axis.crossesAt !== undefined && axis.crosses !== "min") {
		// On a date axis c:crossesAt is a date.
		const slot = cross.dates === undefined ? axis.crossesAt - 1 : dateSlot(cross.dates, axis.crossesAt)

		if (Number.isFinite(slot)) {
			// Between tick marks, the axis runs along the category's near edge, not through its middle.
			return cross.between
				? cross.from + Math.min(cross.count, Math.max(0, slot)) * categoryBand(cross)
				: categoryPosition(cross, Math.min(Math.max(0, cross.count - 1), Math.max(0, slot)))
		}
	}

	return cross.from
}

export function tickLabels(state: AxisState, date1904: boolean): string[] {
	if (state.scale === undefined) return state.categories

	const unit = state.axis.displayUnit

	return scaleTicks(state.scale).map(value => formatNumber(unit === 1 ? value : value / unit, state.format, date1904))
}

// The labels Office shows for a built-in display unit.
const DISPLAY_UNITS_EN: Readonly<Record<BuiltInUnit, string>> = {
	hundreds: "Hundreds",
	thousands: "Thousands",
	tenThousands: "×10000",
	hundredThousands: "×100000",
	millions: "Millions",
	tenMillions: "×10000000",
	hundredMillions: "×100000000",
	billions: "Billions",
	trillions: "Trillions"
}

// The display unit label's text where it has none of its own.
function displayUnitText(builder: ChartBuilder, axis: Axis): string {
	const name = axis.displayUnitName

	if (name === undefined) return `×${formatNumber(axis.displayUnit, "General", false)}`

	return builder.chartText.displayUnits?.[name] ?? DISPLAY_UNITS_EN[name]
}

// Whether the axis draws its display unit label (c:dispUnitsLbl).
function hasDisplayUnitLabel(state: AxisState): boolean {
	return state.scale !== undefined && state.axis.displayUnitLabel >= 0
}

// The paragraphs of a title's or label's rich text, those with no alignment written centred, as Office draws them.
export function centredParagraphs(reader: DrawingReader, rich: number, paragraphs: readonly TextParagraph[]): TextParagraph[] {
	const listAlign = reader.attr(reader.child(reader.child(rich, D.A, "lstStyle"), D.A, "lvl1pPr"), "algn")

	if (listAlign !== undefined) return [...paragraphs]

	const written = reader.children(rich, D.A, "p").map(p => reader.attr(reader.child(p, D.A, "pPr"), "algn") !== undefined)

	return paragraphs.map((paragraph, k) => (written[k] === true ? paragraph : { ...paragraph, align: "ctr" as const }))
}

// The text of an axis title or display unit label: its rich text (paragraphs without an alignment centred), the
// cached text of its reference, else `fallback`; with the rotation its rich text sets.
export function labelParagraphs(
	builder: ChartBuilder,
	node: number,
	defaults: TextDefaults,
	fallback: string
): { paragraphs: TextParagraph[]; rotation: number | undefined } {
	const reader = builder.reader
	const tx = reader.child(node, D.C, "tx")
	const rich = reader.child(tx, D.C, "rich")

	if (rich >= 0) {
		const body = readTextBody(reader, builder.theme, rich, defaults)

		return { paragraphs: centredParagraphs(reader, rich, body.paragraphs), rotation: builder.textRotation(rich) }
	}

	const text = cachedText(reader, tx) ?? ""

	return { paragraphs: [plainParagraph(text === "" ? fallback : text.trim(), defaults)], rotation: undefined }
}

// An axis title or display unit label, laid out: its box before it is turned about its centre.
interface TitleText {
	readonly paragraphs: TextParagraph[]
	readonly rotation: number
	readonly width: number
	readonly height: number
	// Whether its lines run along the axis.
	readonly along: boolean
	readonly wrap: boolean
	// The room it takes beside the axis, once turned.
	readonly across: number
}

// The width and height of a box turned about its centre.
function turnedSize(rotation: number, width: number, height: number): [width: number, height: number] {
	const radians = (rotation * Math.PI) / 180
	const cos = Math.abs(Math.cos(radians))
	const sin = Math.abs(Math.sin(radians))

	return [cos * width + sin * height, sin * width + cos * height]
}

function titleText(builder: ChartBuilder, state: AxisState, node: number, defaults: TextDefaults, fallback: string): TitleText {
	const { paragraphs, rotation: written } = labelParagraphs(builder, node, defaults, fallback)
	// A rotation beyond a turn (rot="-60000000") is automatic.
	const rotation = written === undefined || Math.abs(written) > 360 ? (state.horizontal ? 0 : -90) : written
	const along = state.horizontal ? rotation === 0 : Math.abs(rotation) === 90
	const height = paragraphsHeight(paragraphs, defaults.size)
	const width = paragraphsWidth(paragraphs) + 4

	if (along) return { paragraphs, rotation, width, height, along, wrap: false, across: height }

	// Level text beside a vertical axis wraps to its room.
	if (rotation === 0) {
		const fit = fitTitle(paragraphs, defaults.size, 0, state.titleRoom, Infinity)

		return { paragraphs, rotation, width: fit.width, height: fit.height, along, wrap: fit.body.wrap, across: fit.width }
	}

	const across = turnedSize(rotation, width, height)[state.horizontal ? 1 : 0]

	return { paragraphs, rotation, width, height, along, wrap: false, across: Math.min(across, Math.max(height, state.titleRoom)) }
}

function axisTitle(builder: ChartBuilder, state: AxisState): TitleText {
	const node = state.axis.title
	const defaults = builder.textProps(builder.reader.child(node, D.C, "txPr"), { ...builder.text, bold: true })
	const text = titleText(builder, state, node, defaults, builder.chartText.axisTitle)

	if (state.titleAt === undefined) return text

	// Placed by its own layout it does not stand beside the axis, which keeps no more room than for one running along it.
	return { ...text, across: Math.min(text.across, paragraphsHeight(text.paragraphs, defaults.size)) }
}

function displayUnitLabel(builder: ChartBuilder, state: AxisState): TitleText {
	const node = state.axis.displayUnitLabel
	const defaults = builder.textProps(builder.reader.child(node, D.C, "txPr"), state.text)

	return titleText(builder, state, node, defaults, displayUnitText(builder, state.axis))
}

const NARROW = new Set("ilIjtfr.,:;!|'`\"()[]{}/\\- 1")
const WIDE = new Set("mwMW@%")

// A label's width (px) at `size` pt in a proportional sans face like Office's default Calibri, by character class
// (narrow, wide, capital, other), closer than estimateWidth's monospaced guess: whether labels fit decides whether
// they turn.
export function proportionalWidth(text: string, size: number): number {
	let em = 0
	let longest = 0

	for (const char of text) {
		if (char === "\n") {
			longest = Math.max(longest, em)
			em = 0
		} else if (NARROW.has(char)) em += 0.25
		else if (WIDE.has(char)) em += 0.8
		else if (isWideChar(char.codePointAt(0) ?? 0)) em += 1
		else if (char >= "A" && char <= "Z") em += 0.6
		else em += 0.5
	}

	return Math.max(longest, em) * size * PX_PER_PT
}

// Lines a wrapped label takes beyond this are not worth it: the labels turn instead.
const MAX_WRAPPED_LINES = 3

// `label` broken at spaces into lines no wider than `width` (px) where its words allow.
export function wrapLabel(label: string, size: number, width: number): string[] {
	const lines: string[] = []
	let line = ""

	for (const word of label.split(" ")) {
		const candidate = line === "" ? word : `${line} ${word}`

		if (line !== "" && proportionalWidth(candidate, size) > width) {
			lines.push(line)
			line = word
		} else line = candidate
	}

	lines.push(line)

	return lines
}

// The lines written in `label`, each wrapped to `width`.
function wrappedLines(label: string, size: number, width: number): string[] {
	return label.split("\n").flatMap(line => wrapLabel(line, size, width))
}

// How category labels across the bottom or top fit `band` (px) each, as LibreOffice draws them (PowerPoint documents no
// rule): level when all fit, else broken into lines at spaces when every word fits (`wrap` is their width, `lines` the
// most any takes), else turned 45° (counterclockwise, ending at their ticks).
export function fitCategoryLabels(
	labels: readonly string[],
	size: number,
	band: number
): { wrap: number; rotation: number; lines: number } {
	let widest = 0
	let widestWord = 0
	let lines = 1

	for (const label of labels) {
		widest = Math.max(widest, proportionalWidth(label, size))
		lines = Math.max(lines, label.split("\n").length)
	}

	if (widest <= band) return { wrap: 0, rotation: 0, lines }

	for (const label of labels) {
		for (const word of label.split(" ")) widestWord = Math.max(widestWord, proportionalWidth(word, size))

		if (widestWord > band) break

		lines = Math.max(lines, wrappedLines(label, size, band).length)
	}

	return widestWord <= band && lines <= MAX_WRAPPED_LINES ? { wrap: band, rotation: 0, lines } : { wrap: 0, rotation: -45, lines: 1 }
}

// Fits a horizontal category axis's labels to their bands when the file leaves their rotation automatic; thinning
// follows only when even turned they overlap. `length` is the axis length (px), estimated.
export function autoRotateLabels(state: AxisState, length: number): void {
	if (!state.autoRotate || !state.horizontal || state.scale !== undefined || state.axis.labelSkip > 0 || state.count <= 0) return

	const band = ((length * slotsPerLabel(state)) / Math.max(1, state.between ? state.count : state.count - 1)) * 0.95
	const fit = fitCategoryLabels(state.categories, state.text.size, band)

	state.rotation = fit.rotation
	state.wrap = fit.wrap
}

// A label's width as the axis lays it out: a proportional estimate where the axis fits crowded category labels
// itself (horizontal, rotation automatic), the plain estimate elsewhere.
function labelWidth(state: AxisState, label: string): number {
	return state.autoRotate && state.horizontal && state.scale === undefined
		? proportionalWidth(label, state.text.size)
		: estimateWidth(label, state.text.size)
}

// The lines of an axis label: its own, wrapped where a horizontal axis wraps them.
function labelLines(state: AxisState, label: string): string[] {
	return state.wrap > 0 && state.horizontal && state.rotation === 0 ? wrappedLines(label, state.text.size, state.wrap) : label.split("\n")
}

// Space the axis's labels and title take beside the plot (px), estimated.
export function axisExtent(builder: ChartBuilder, state: AxisState): number {
	const axis = state.axis

	if (!state.used) return 0
	if (axis.deleted) return state.table

	let extent = 0

	if (state.table > 0) extent = state.table
	else if (axis.labelPosition !== "none") {
		const labels = tickLabels(state, builder.date1904)
		let widest = 0
		let lines = 1

		for (const label of labels) {
			widest = Math.max(widest, labelWidth(state, label))
			lines = Math.max(lines, labelLines(state, label).length)
		}

		const tall = estimateHeight(state.text.size, lines)
		const radians = (Math.abs(state.rotation) * Math.PI) / 180
		const rotatedHeight = Math.abs(Math.sin(radians)) * widest + Math.abs(Math.cos(radians)) * tall
		const rotatedWidth = Math.abs(Math.cos(radians)) * widest + Math.abs(Math.sin(radians)) * tall

		extent = (state.horizontal ? rotatedHeight : rotatedWidth) + 6
	}

	if (hasDisplayUnitLabel(state)) extent += displayUnitLabel(builder, state).across + 4
	if (axis.title >= 0) extent += axisTitle(builder, state).across + 4

	return extent
}

function gridlinePath(
	builder: ChartBuilder,
	state: AxisState,
	inner: Rect,
	positions: readonly number[],
	stroke: number,
	node: number
): void {
	if (positions.length === 0) return

	builder.begin()

	for (const position of positions) {
		if (state.horizontal) builder.segment(position, inner.y, position, inner.y + inner.h)
		else builder.segment(inner.x, position, inner.x + inner.w, position)
	}

	builder.end(-1, stroke, inner, 0, node)
}

// Minor then major gridlines across the plot.
export function drawGridlines(builder: ChartBuilder, state: AxisState, inner: Rect): void {
	const axis = state.axis

	if (!state.used || (axis.majorGridlines < 0 && axis.minorGridlines < 0)) return

	const reader = builder.reader
	const majorStroke =
		axis.majorGridlines < 0
			? -1
			: builder.line(reader.child(axis.majorGridlines, D.C, "spPr"), {
					color: mutedText(builder.theme, 0.15),
					width: 1,
					round: false
				})
	const majors = majorStroke < 0 ? undefined : majorPositions(state)

	if (axis.minorGridlines >= 0) {
		const minorStroke = builder.line(reader.child(axis.minorGridlines, D.C, "spPr"), {
			color: mutedText(builder.theme, 0.07),
			width: 1,
			round: false
		})

		if (minorStroke >= 0) gridlinePath(builder, state, inner, minorPositions(state, majors), minorStroke, axis.node)
	}

	if (majors !== undefined) gridlinePath(builder, state, inner, majors, majorStroke, axis.node)
}

// A tick mark's extent from the axis line, inward negative: [low, high].
function tickExtent(mark: TickMark, length: number): [number, number] {
	if (mark === "out") return [0, length]
	if (mark === "in") return [-length, 0]
	if (mark === "cross") return [-length, length]

	return [0, 0]
}

// The axis line with its tick marks.
export function drawAxisLine(builder: ChartBuilder, state: AxisState): void {
	const axis = state.axis

	if (!state.used || axis.deleted) return

	const stroke = builder.line(axis.spPr, { color: mutedText(builder.theme, 0.25), width: 1, round: false })

	if (stroke < 0) return

	const side = axisSides(state).line
	const outward = side === "b" || side === "r" ? 1 : -1
	const tick = 4
	const [low, high] = tickExtent(axis.majorTick, tick)
	const [minorLow, minorHigh] = tickExtent(axis.minorTick, tick / 2)
	const ticks = (positions: readonly number[], from: number, to: number): void => {
		for (const position of positions) {
			if (state.horizontal) builder.segment(position, state.line + from * outward, position, state.line + to * outward)
			else builder.segment(state.line + from * outward, position, state.line + to * outward, position)
		}
	}

	builder.begin()

	if (state.horizontal) builder.segment(state.from, state.line, state.to, state.line)
	else builder.segment(state.line, state.from, state.line, state.to)

	const majors = low === high ? undefined : majorPositions(state)

	if (minorLow !== minorHigh) ticks(minorPositions(state, majors), minorLow, minorHigh)
	if (majors !== undefined) ticks(majors, low, high)

	const box: Rect = state.horizontal
		? { x: Math.min(state.from, state.to), y: state.line - tick, w: Math.abs(state.to - state.from), h: tick * 2 }
		: { x: state.line - tick, y: Math.min(state.from, state.to), w: tick * 2, h: Math.abs(state.to - state.from) }

	builder.end(-1, stroke, box, 0, axis.node)
}

// Tick labels one axis draws.
const MAX_TICK_LABELS = 1000

// Tick labels and the axis title. `inner` is the plot rectangle (for "low"/"high" label positions).
export function drawAxisLabels(builder: ChartBuilder, state: AxisState, inner: Rect): void {
	const axis = state.axis

	if (!state.used || axis.deleted) return

	const size = state.text.size
	const gap = axis.majorTick === "out" || axis.majorTick === "cross" ? 6 : 3
	const side = axisSides(state).labels
	const before = side === "t" || side === "l"
	let line = state.line
	let extent = 0

	if (state.table > 0 || axis.labelPosition === "low" || axis.labelPosition === "high") {
		if (state.horizontal) line = before ? inner.y : inner.y + inner.h
		else line = before ? inner.x : inner.x + inner.w
	}

	// The title goes below a data table.
	if (state.table > 0) extent = state.table - gap - 4
	else if (axis.labelPosition !== "none") {
		const labels = tickLabels(state, builder.date1904)
		const positions =
			state.scale === undefined
				? labels.map((_, k) => categoryPosition(state, labelSlot(state, k)))
				: scaleTicks(state.scale).map(value => valuePosition(state, value))
		const band = Math.abs(
			state.scale === undefined
				? categoryBand(state) * slotsPerLabel(state)
				: positions.length > 1
					? (positions[1] ?? 0) - (positions[0] ?? 0)
					: 100
		)
		let widest = 0
		let lineCount = 1

		for (const label of labels) {
			widest = Math.max(widest, state.wrap > 0 ? Math.min(state.wrap, labelWidth(state, label)) : labelWidth(state, label))
			lineCount = Math.max(lineCount, labelLines(state, label).length)
		}

		const tallest = estimateHeight(size, lineCount)

		// Category labels that would overlap are thinned, as Office does when it cannot rotate them.
		// Never more than MAX_TICK_LABELS, whatever the skip says.
		const radians = (Math.abs(state.rotation) * Math.PI) / 180
		const cos = Math.abs(Math.cos(radians))
		const sin = Math.abs(Math.sin(radians))
		// Along a horizontal category axis, a label takes its width when level, and its lines' height over the sine
		// when turned.
		const across = state.rotation === 0 ? widest : sin > 1e-6 ? tallest / sin : widest
		// Up a vertical one, its height, with no space between lines: labels that just fit are all kept.
		const em = size * PX_PER_PT * lineCount
		const upward = Math.min(cos > 1e-6 ? em / cos : Infinity, sin * widest + cos * em)
		const skip = Math.max(
			Math.ceil(labels.length / MAX_TICK_LABELS),
			axis.labelSkip > 0
				? axis.labelSkip
				: state.scale !== undefined
					? 1
					: Math.max(1, Math.ceil(state.horizontal ? across / Math.max(1, band * 0.95) : upward / Math.max(1e-6, band)))
		)

		labels.forEach((label, index) => {
			if (label === "" || index % skip !== 0) return

			const position = positions[index] ?? 0
			const rows = labelLines(state, label)
			const tall = estimateHeight(size, rows.length)
			const width = Math.max(band, estimateWidth(label, size) + 4)
			const paragraph = plainParagraph(label, state.text, state.horizontal || state.rotation !== 0 ? "ctr" : before ? "r" : "l")

			if (state.horizontal && state.rotation === 0) {
				const y = before ? line - gap - tall : line + gap

				builder.label(
					rows.map(row => plainParagraph(row, state.text, "ctr")),
					{ x: position - width / 2, y, w: width, h: tall },
					labelBody(before ? "b" : "t", 0),
					axis.node
				)
			} else if (state.horizontal) {
				// A turned label laid out level in its own box, turned about the box's centre: its end (counterclockwise) or
				// start (clockwise) at the tick, away from the axis.
				const length = labelWidth(state, label) + 4
				const toward = state.rotation < 0 ? -1 : 1
				const cx = position + (toward * length * cos) / 2
				const reach = (length * sin) / 2 + (tall * cos) / 2
				const cy = before ? line - gap - reach : line + gap + reach

				builder.label(
					[paragraph],
					{ x: cx - length / 2, y: cy - tall / 2, w: length, h: tall },
					labelBody("ctr", state.rotation),
					axis.node
				)
			} else {
				const labelWidth = estimateWidth(label, size) + 4
				// The box is turned about its centre: half its turned width away from the gap.
				const reach = (cos * labelWidth + sin * tall) / 2
				const cx = before ? line - gap - reach : line + gap + reach

				builder.label(
					[paragraph],
					{ x: cx - labelWidth / 2, y: position - tall / 2, w: labelWidth, h: tall },
					labelBody("ctr", state.rotation),
					axis.node
				)
			}
		})

		extent = state.horizontal ? sin * widest + cos * tallest : cos * (widest + 4) + sin * tallest
	}

	let offset = gap + extent + 4

	if (hasDisplayUnitLabel(state)) offset += drawDisplayUnitLabel(builder, state, line, before, offset)
	if (axis.title >= 0) drawAxisTitle(builder, state, line, before, offset)
}

// Draws an axis title or display unit label `offset` px out from the axis line, centred at `middle` along the axis in a
// box `width` px wide.
function drawTitleText(
	builder: ChartBuilder,
	state: AxisState,
	text: TitleText,
	line: number,
	before: boolean,
	offset: number,
	middle: number,
	width: number,
	node: number
): void {
	const outward = line + (before ? -1 : 1) * (offset + text.across / 2)
	const x = state.horizontal ? middle : outward
	const y = state.horizontal ? outward : middle
	const body = labelBody(state.horizontal && text.along ? (before ? "b" : "t") : "ctr", text.rotation)

	builder.label(
		text.paragraphs,
		{ x: x - width / 2, y: y - text.height / 2, w: width, h: text.height },
		text.wrap ? { ...body, wrap: true } : body,
		node
	)
}

// The display unit label beyond the tick labels at the axis's far end (the top of a vertical axis, turned with it;
// the right of a horizontal one); returns the room it takes away from the axis.
function drawDisplayUnitLabel(builder: ChartBuilder, state: AxisState, line: number, before: boolean, offset: number): number {
	const text = displayUnitLabel(builder, state)
	const width = text.along ? Math.min(Math.abs(state.to - state.from), text.width) : text.width
	const [w, h] = turnedSize(text.rotation, width, text.height)
	const middle = state.horizontal ? Math.max(state.from, state.to) - w / 2 : Math.min(state.from, state.to) + h / 2

	drawTitleText(builder, state, text, line, before, offset, middle, width, state.axis.displayUnitLabel)

	return text.across + 4
}

// A radar chart's display unit label: left of its value labels (`labelWidth` px wide, ending 4px left of the
// centre), along the vertical spoke from the centre up `radius` px.
export function drawRadarUnitLabel(
	builder: ChartBuilder,
	state: AxisState,
	cx: number,
	cy: number,
	radius: number,
	labelWidth: number
): void {
	if (!hasDisplayUnitLabel(state)) return

	drawDisplayUnitLabel(builder, { ...state, horizontal: false, from: cy, to: cy - radius }, cx - 4 - labelWidth, true, 2)
}

function drawAxisTitle(builder: ChartBuilder, state: AxisState, line: number, before: boolean, offset: number): void {
	const text = axisTitle(builder, state)
	const at = state.titleAt

	if (at === undefined) {
		const width = text.along ? Math.abs(state.to - state.from) : text.width

		drawTitleText(builder, state, text, line, before, offset, (state.from + state.to) / 2, width, state.axis.title)

		return
	}

	const { rotation, width, height } = text
	const [w, h] = turnedSize(rotation, width, height)
	const single = !text.wrap && text.paragraphs.length === 1 && text.paragraphs[0]?.runs.some(run => run.lineBreak) !== true
	// The box's width is an estimate: a line starts, or turned counterclockwise ends, at the corner the file gives.
	const align = single && Math.abs(rotation) <= 90 ? (rotation < 0 ? "r" : "l") : undefined

	builder.label(
		align === undefined ? text.paragraphs : text.paragraphs.map(paragraph => ({ ...paragraph, align })),
		{ x: at.x + (w - width) / 2, y: at.y + (h - height) / 2, w: width, h: height },
		{ ...labelBody("ctr", rotation), wrap: text.wrap },
		state.axis.title
	)
}
