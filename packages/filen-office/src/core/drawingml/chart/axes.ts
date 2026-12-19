import { D } from "../reader"
import { plainParagraph, readTextBody, type TextDefaults } from "../text"
import type { TextParagraph } from "../displayList"
import { ChartBuilder, PX_PER_PT, estimateHeight, estimateWidth, labelBody, type Rect } from "./builder"
import { decodeXstring } from "../../xlsx/model/strings"
import { dateSlot, type DateScale } from "./dateAxis"
import { formatNumber } from "./format"
import type { Axis, BuiltInUnit, TickMark } from "./model"
import { mutedText } from "./palette"
import { scaleFraction, scaleMinorTicks, scaleTicks, type Scale } from "./scale"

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
		used: false,
		table: 0
	}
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

		if (Number.isFinite(slot)) return categoryPosition(cross, slot)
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

// The text of an axis title or display unit label: its rich text (paragraphs without an alignment centred), the
// cached text of its reference, else `fallback`; with the rotation its rich text sets.
function labelParagraphs(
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
		const listAlign = reader.attr(reader.child(reader.child(rich, D.A, "lstStyle"), D.A, "lvl1pPr"), "algn")
		const written = reader
			.children(rich, D.A, "p")
			.map(p => listAlign !== undefined || reader.attr(reader.child(p, D.A, "pPr"), "algn") !== undefined)

		// A paragraph with no alignment written is centred, as Office draws it.
		return {
			paragraphs: body.paragraphs.map((paragraph, k) => (written[k] === true ? paragraph : { ...paragraph, align: "ctr" as const })),
			rotation: builder.textRotation(rich)
		}
	}

	const text = decodeXstring(reader.text(reader.child(reader.child(reader.child(tx, D.C, "strRef"), D.C, "strCache"), D.C, "pt")))

	return { paragraphs: [plainParagraph(text === "" ? fallback : text.trim(), defaults)], rotation: undefined }
}

const NARROW = new Set("ilIjtfr.,:;!|'`\"()[]{}/\\- 1")
const WIDE = new Set("mwMW@%")

// A label's width (px) at `size` pt in a proportional sans face like Office's default Calibri, by character class
// (narrow, wide, capital, other), closer than estimateWidth's monospaced guess: whether labels fit decides whether
// they turn.
function proportionalWidth(text: string, size: number): number {
	let em = 0
	let longest = 0

	for (const char of text) {
		if (char === "\n") {
			longest = Math.max(longest, em)
			em = 0
		} else if (NARROW.has(char)) em += 0.25
		else if (WIDE.has(char)) em += 0.8
		else if ((char.codePointAt(0) ?? 0) >= 0x2e80) em += 1
		else if (char >= "A" && char <= "Z") em += 0.6
		else em += 0.5
	}

	return Math.max(longest, em) * size * PX_PER_PT
}

// Lines a wrapped label takes beyond this are not worth it: the labels turn instead.
const MAX_WRAPPED_LINES = 3

// `label` broken at spaces into lines no wider than `width` (px) where its words allow.
function wrapLabel(label: string, size: number, width: number): string[] {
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

// Category labels across the bottom or top that do not fit their bands side by side, when the file leaves their
// rotation automatic, are drawn as LibreOffice draws them (PowerPoint documents no rule): broken into lines at spaces
// when every word fits its band, else turned 45° (counterclockwise, ending at their ticks); thinning follows only when
// even turned they overlap. `length` is the axis length (px), estimated.
export function autoRotateLabels(state: AxisState, length: number): void {
	if (!state.autoRotate || !state.horizontal || state.scale !== undefined || state.axis.labelSkip > 0 || state.count <= 0) return

	const band = ((length * slotsPerLabel(state)) / Math.max(1, state.between ? state.count : state.count - 1)) * 0.95
	const size = state.text.size
	let widest = 0
	let widestWord = 0
	let lines = 1

	for (const label of state.categories) widest = Math.max(widest, proportionalWidth(label, size))

	state.rotation = 0
	state.wrap = 0

	if (widest <= band) return

	for (const label of state.categories) {
		for (const word of label.split(" ")) widestWord = Math.max(widestWord, proportionalWidth(word, size))

		if (widestWord > band) break

		lines = Math.max(lines, wrapLabel(label, size, band).length)
	}

	if (widestWord <= band && lines <= MAX_WRAPPED_LINES) state.wrap = band
	else state.rotation = -45
}

// A label's width as the axis lays it out: a proportional estimate where the axis fits crowded category labels
// itself (horizontal, rotation automatic), the plain estimate elsewhere.
function labelWidth(state: AxisState, label: string): number {
	return state.autoRotate && state.horizontal && state.scale === undefined
		? proportionalWidth(label, state.text.size)
		: estimateWidth(label, state.text.size)
}

// The lines of a horizontal axis label: its wrapped lines, else itself.
function labelLines(state: AxisState, label: string): string[] {
	return state.wrap > 0 && state.horizontal && state.rotation === 0 ? wrapLabel(label, state.text.size, state.wrap) : [label]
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

	if (hasDisplayUnitLabel(state))
		extent += estimateHeight(builder.textProps(builder.reader.child(axis.displayUnitLabel, D.C, "txPr"), state.text).size) + 4
	if (axis.title >= 0)
		extent += estimateHeight(builder.textProps(builder.reader.child(axis.title, D.C, "txPr"), { ...builder.text, bold: true }).size) + 4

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

	const outward = axis.side === "b" || axis.side === "r" ? 1 : -1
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
	const tall = estimateHeight(size)
	const gap = axis.majorTick === "out" || axis.majorTick === "cross" ? 6 : 3
	let line = state.line

	if (axis.labelPosition === "low") line = state.horizontal ? inner.y + inner.h : inner.x
	if (axis.labelPosition === "high") line = state.horizontal ? inner.y : inner.x + inner.w

	let before = axis.labelPosition === "high" ? axis.side === "b" || axis.side === "r" : axis.side === "t" || axis.side === "l"
	let extent = 0

	// A data table stands under the plot in place of the labels; the title goes below it.
	if (state.table > 0) {
		line = inner.y + inner.h
		before = false
		extent = state.table - gap - 4
	} else if (axis.labelPosition !== "none") {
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

		// Category labels that would overlap are thinned, as Office does when it cannot rotate them.
		// Never more than MAX_TICK_LABELS, whatever the skip says.
		const radians = (Math.abs(state.rotation) * Math.PI) / 180
		const cos = Math.abs(Math.cos(radians))
		const sin = Math.abs(Math.sin(radians))
		// Along a horizontal category axis, a label takes its width when level, and its line height over the sine
		// when turned.
		const across = state.rotation === 0 ? widest : sin > 1e-6 ? tall / sin : widest
		const skip = Math.max(
			Math.ceil(labels.length / MAX_TICK_LABELS),
			axis.labelSkip > 0
				? axis.labelSkip
				: state.scale === undefined && state.horizontal
					? Math.max(1, Math.ceil(across / Math.max(1, band * 0.95)))
					: 1
		)

		labels.forEach((label, index) => {
			if (label === "" || index % skip !== 0) return

			const position = positions[index] ?? 0
			const width = Math.max(band, estimateWidth(label, size) + 4)
			const paragraph = plainParagraph(label, state.text, state.horizontal ? "ctr" : before ? "r" : "l")

			if (state.horizontal && state.rotation === 0) {
				const rows = labelLines(state, label)
				const height = estimateHeight(size, rows.length)
				const y = before ? line - gap - height : line + gap

				builder.label(
					rows.map(row => plainParagraph(row, state.text, "ctr")),
					{ x: position - width / 2, y, w: width, h: height },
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
				const x = before ? line - gap - labelWidth : line + gap

				builder.label(
					[paragraph],
					{ x, y: position - tall / 2, w: labelWidth, h: tall },
					labelBody("ctr", state.rotation),
					axis.node
				)
			}
		})

		extent = state.horizontal ? sin * widest + cos * estimateHeight(size, lineCount) : widest + 4
	}

	let offset = gap + extent + 4

	if (hasDisplayUnitLabel(state)) offset += drawDisplayUnitLabel(builder, state, line, before, offset)
	if (axis.title >= 0) drawAxisTitle(builder, state, line, before, offset)
}

// The display unit label beyond the tick labels at the axis's far end (the top of a vertical axis, turned with it;
// the right of a horizontal one); returns the room it takes away from the axis.
function drawDisplayUnitLabel(builder: ChartBuilder, state: AxisState, line: number, before: boolean, offset: number): number {
	const node = state.axis.displayUnitLabel
	const defaults = builder.textProps(builder.reader.child(node, D.C, "txPr"), state.text)
	const { paragraphs, rotation } = labelParagraphs(builder, node, defaults, displayUnitText(builder, state.axis))
	const tall = estimateHeight(defaults.size)
	const length = Math.min(
		Math.abs(state.to - state.from),
		Math.max(0, ...paragraphs.map(paragraph => estimateWidth(paragraph.runs.map(run => run.text).join(""), defaults.size))) + 4
	)

	if (state.horizontal) {
		const y = before ? line - offset - tall : line + offset

		builder.label(
			paragraphs,
			{ x: Math.max(state.from, state.to) - length, y, w: length, h: tall },
			labelBody(before ? "b" : "t", rotation ?? 0),
			node
		)
	} else {
		const x = before ? line - offset - tall / 2 : line + offset + tall / 2
		const y = Math.min(state.from, state.to) + length / 2

		builder.label(paragraphs, { x: x - length / 2, y: y - tall / 2, w: length, h: tall }, labelBody("ctr", rotation ?? -90), node)
	}

	return tall + 4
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
	const axis = state.axis
	const reader = builder.reader
	const defaults = builder.textProps(reader.child(axis.title, D.C, "txPr"), { ...builder.text, bold: true })
	const tall = estimateHeight(defaults.size)
	const text = labelParagraphs(builder, axis.title, defaults, builder.chartText.axisTitle)
	const paragraphs = text.paragraphs
	const rotation = text.rotation ?? (state.horizontal ? 0 : -90)

	const middle = (state.from + state.to) / 2
	const length = Math.abs(state.to - state.from)

	if (state.horizontal) {
		const y = before ? line - offset - tall : line + offset

		builder.label(paragraphs, { x: middle - length / 2, y, w: length, h: tall }, labelBody(before ? "b" : "t", rotation), axis.title)
	} else {
		// A rotated title: the box is the unrotated text box centred where the title goes.
		const x = before ? line - offset - tall / 2 : line + offset + tall / 2

		builder.label(paragraphs, { x: x - length / 2, y: middle - tall / 2, w: length, h: tall }, labelBody("ctr", rotation), axis.title)
	}
}
