import { MathFrame, spacedChildren, type MathColumnAlign, type MathElement, type MathNode } from "../../math/index"

// An equation laid out from its MathML tree with TeX's layout rules in simplified form (script sizes and
// shifts, fraction and radical clearances, n-ary operators, tables, stretchy operators, m:borderBox frames),
// without the math font's MATH table: the box it takes in a line (close enough for line heights and wrapping), and
// what to draw in it (tokens, fraction bars, radical signs, stretched fences, frames), so a drawing of the equation
// (PDF export) fills exactly the box layout reserved.

export interface MathBox {
	readonly width: number
	// Above and below the baseline.
	readonly ascent: number
	readonly descent: number
}

// Width of `text` set at `size` px.
export type MathMeasure = (text: string, size: number) => number

// What to draw, in px from the box's left edge on its baseline, y down. Text runs have the width measured for
// them (a stretched glyph is drawn scaled by scaleX and scaleY about its origin); rules are filled rectangles;
// strokes are open polylines (x, y pairs) of a line `width` thick. `color` (six hex digits) is what a coloured run
// draws in; absent for the equation's own colour.
export type MathItem =
	| {
			readonly kind: "text"
			readonly text: string
			readonly x: number
			readonly y: number
			readonly size: number
			readonly width: number
			readonly italic: boolean
			readonly scaleX?: number
			readonly scaleY?: number
			readonly color?: string
	  }
	| {
			readonly kind: "rule"
			readonly x: number
			readonly y: number
			readonly width: number
			readonly height: number
			readonly color?: string
	  }
	| { readonly kind: "stroke"; readonly points: readonly number[]; readonly width: number; readonly color?: string }

export interface MathLayout {
	readonly box: MathBox
	readonly items: readonly MathItem[]
}

// Shares of the em. Script sizes (70 %, 50 %) and the medium and thick operator spaces (4/18, 5/18 em)
// are TeX's (The TeXbook, chapter 18 and appendix G); the token extents, shifts and clearances are round
// estimates of the same order as TeX's math parameters, not any font's values.
const ASCENT = 0.72
const DESCENT = 0.22
// The math axis (fraction bars, operators) above the baseline.
const AXIS = 0.25
const SCRIPT_SCALE = 0.7
const SCRIPT_SCRIPT_SCALE = 0.5
const SUPERSCRIPT_SHIFT = 0.4
const SUBSCRIPT_SHIFT = 0.2
const SCRIPT_SPACE = 0.05
const FRACTION_GAP = 0.12
const FRACTION_PADDING = 0.2
const RADICAL_WIDTH = 0.8
const RADICAL_GAP = 0.2
const LIMIT_GAP = 0.1
const ACCENT_HEIGHT = 0.25
const COLUMN_GAP = 0.8
const ROW_GAP = 0.2
const DISPLAY_OPERATOR = 1.4
const THICK_SPACE = 5 / 18
const MEDIUM_SPACE = 4 / 18
const RELATIONS = new Set([..."=<>≤≥≠≈≡≅∼≃∝→←↔⇒⇐⇔∈∉∋⊂⊃⊆⊇≪≫∣∥⊥:"])
const BINARY = new Set([..."+−-±∓×÷·∗∘∪∩⊕⊗⊖∧∨"])
// Nesting deeper than this is measured as its text only.
const MAX_DEPTH = 64
// Room between an m:borderBox's lines and its content (as the DOM painter's padding).
const FRAME_PADDING = 0.15
// How much bigger than its glyph what a stretchy operator spans must be for it to grow.
const STRETCH_THRESHOLD = 1.001
// Of the em: how deep a stretched horizontal brace or bracket is.
const BRACE_DEPTH = 0.4
// Stretchy operators that stretch along the line (over and under bars, braces, arrows); any other stretches up
// and down, to the height of what shares its row (MathML Core §3.2.4.2: fences, separators, a growing n-ary).
const HORIZONTAL = new Set([..."‾_¯⏞⏟⏜⏝⎴⎵→←↔⇒⇐⇔⟶⟵⟷↼⇀↽⇁"])
const BARS = new Set([..."‾_¯"])

// Stretched fences drawn as polylines: points (across 0 to 1, along 0 to 1) of an upright fence; a horizontal
// brace or bracket is the upright one turned (across becomes down, along becomes right).
type Shape = readonly (readonly number[])[]

function arc(across: (along: number) => number): readonly number[] {
	const out: number[] = []

	for (let k = 0; k <= 12; k++) out.push(across(k / 12), k / 12)

	return out
}

function mirror(shape: Shape): Shape {
	return shape.map(line => line.map((value, k) => (k % 2 === 0 ? 1 - value : value)))
}

const OPEN_PAREN: Shape = [arc(along => 0.85 - 0.7 * Math.sin(Math.PI * along))]
const OPEN_BRACKET: Shape = [[0.85, 0, 0.25, 0, 0.25, 1, 0.85, 1]]
const OPEN_BRACE: Shape = [[0.85, 0, 0.5, 0.04, 0.5, 0.46, 0.15, 0.5, 0.5, 0.54, 0.5, 0.96, 0.85, 1]]
const OPEN_ANGLE: Shape = [[0.85, 0, 0.15, 0.5, 0.85, 1]]
const LEFT_CEILING: Shape = [[0.85, 0, 0.25, 0, 0.25, 1]]
const LEFT_FLOOR: Shape = [[0.25, 0, 0.25, 1, 0.85, 1]]
const SHAPES: ReadonlyMap<string, Shape> = new Map([
	["(", OPEN_PAREN],
	[")", mirror(OPEN_PAREN)],
	["[", OPEN_BRACKET],
	["]", mirror(OPEN_BRACKET)],
	["{", OPEN_BRACE],
	["}", mirror(OPEN_BRACE)],
	["⟨", OPEN_ANGLE],
	["〈", OPEN_ANGLE],
	["⟩", mirror(OPEN_ANGLE)],
	["〉", mirror(OPEN_ANGLE)],
	["⌈", LEFT_CEILING],
	["⌉", mirror(LEFT_CEILING)],
	["⌊", LEFT_FLOOR],
	["⌋", mirror(LEFT_FLOOR)],
	["|", [[0.5, 0, 0.5, 1]]],
	["∣", [[0.5, 0, 0.5, 1]]],
	[
		"‖",
		[
			[0.3, 0, 0.3, 1],
			[0.7, 0, 0.7, 1]
		]
	],
	[
		"∥",
		[
			[0.3, 0, 0.3, 1],
			[0.7, 0, 0.7, 1]
		]
	],
	// Over and under: the upright shape turned, its outer side up.
	["⏞", OPEN_BRACE],
	["⏟", mirror(OPEN_BRACE)],
	["⏜", OPEN_PAREN],
	["⏝", mirror(OPEN_PAREN)],
	["⎴", OPEN_BRACKET],
	["⎵", mirror(OPEN_BRACKET)]
])

// What a stretchy operator is stretched to: the extent of its row (up and down), or the width of its base.
type Stretch =
	| { readonly kind: "vertical"; readonly ascent: number; readonly descent: number }
	| { readonly kind: "horizontal"; readonly width: number }

interface Style {
	readonly size: number
	readonly level: number
	readonly display: boolean
}

const EMPTY: MathBox = { width: 0, ascent: 0, descent: 0 }
const NOTHING: MathLayout = { box: EMPTY, items: [] }
// Fraction bars and radical strokes, shares of the em (with a floor of one CSS pixel).
const RULE = 0.06

function element(node: MathNode | undefined): MathElement | undefined {
	return node === undefined || typeof node === "string" ? undefined : node
}

function text(node: MathElement): string {
	return node.children.map(child => (typeof child === "string" ? child : text(child))).join("")
}

// Font size factor of a script level.
function factor(level: number): number {
	return level <= 0 ? 1 : level === 1 ? SCRIPT_SCALE : SCRIPT_SCRIPT_SCALE
}

// The style `levels` script levels down: smaller, never display style.
function scripted(style: Style, levels = 1): Style {
	const level = style.level + levels

	return { size: (style.size / factor(style.level)) * factor(level), level, display: false }
}

function isLargeOperator(node: MathElement | undefined): boolean {
	return node !== undefined && node.tag === "mo" && node.attributes?.largeop === true
}

// Items of `laid` moved by (dx, dy).
function moved(items: readonly MathItem[], dx: number, dy: number, out: MathItem[]): void {
	for (const item of items) {
		if (item.kind === "stroke") {
			out.push({ ...item, points: item.points.map((value, k) => value + (k % 2 === 0 ? dx : dy)) })
		} else {
			out.push({ ...item, x: item.x + dx, y: item.y + dy })
		}
	}
}

function rule(style: Style): number {
	return Math.max(1, RULE * style.size)
}

const EMBELLISHING = new Set(["msub", "msup", "msubsup", "munder", "mover", "munderover", "mmultiscripts"])

// Whether `node` is an operator stretching up and down in its row: a stretchy mo, or one with scripts or limits
// (an embellished operator: a growing n-ary).
function stretchesVertically(node: MathNode): boolean {
	if (typeof node === "string") return false

	if (node.tag === "mo") return node.attributes?.stretchy === true && !HORIZONTAL.has(text(node))

	const base = node.children[0]

	return EMBELLISHING.has(node.tag) && base !== undefined && stretchesVertically(base)
}

// Children side by side: stretchy operators laid out last, to the height of the others.
function row(nodes: readonly MathNode[], style: Style, measure: MathMeasure, depth: number): MathLayout {
	let width = 0
	let ascent = 0
	let descent = 0
	const items: MathItem[] = []
	const laidOut: (MathLayout | undefined)[] = []
	let stretchy = false

	for (const node of nodes) {
		if (stretchesVertically(node)) {
			stretchy = true
			laidOut.push(undefined)

			continue
		}

		const own = typeof node === "string" ? token(node, style, measure, false) : laid(node, style, measure, depth + 1)

		laidOut.push(own)
		ascent = Math.max(ascent, own.box.ascent)
		descent = Math.max(descent, own.box.descent)
	}

	const stretch: Stretch | undefined = stretchy ? { kind: "vertical", ascent, descent } : undefined

	nodes.forEach((node, k) => {
		const own =
			laidOut[k] ?? (typeof node === "string" ? token(node, style, measure, false) : laid(node, style, measure, depth + 1, stretch))

		moved(own.items, width, 0, items)
		width += own.box.width
		ascent = Math.max(ascent, own.box.ascent)
		descent = Math.max(descent, own.box.descent)
	})

	return { box: { width, ascent, descent }, items }
}

function token(value: string, style: Style, measure: MathMeasure, italic: boolean): MathLayout {
	const width = measure(value, style.size)

	return {
		box: { width, ascent: ASCENT * style.size, descent: DESCENT * style.size },
		items: value.length === 0 ? [] : [{ kind: "text", text: value, x: 0, y: 0, size: style.size, width, italic }]
	}
}

// A token's items in its run's colour.
function colored(items: readonly MathItem[], color: string | undefined): readonly MathItem[] {
	return color === undefined ? items : items.map(item => ({ ...item, color }))
}

// mi: a single letter is italic unless it says otherwise (MathML Core §3.2.1).
function identifier(node: MathElement, style: Style, measure: MathMeasure): MathLayout {
	const value = text(node)
	const italic = node.tag === "mi" && [...value].length === 1 && node.attributes?.mathvariant !== "normal"
	const own = token(value, style, measure, italic)

	return { box: own.box, items: colored(own.items, node.attributes?.color) }
}

// `shape` (SHAPES) as strokes over the box x, y (its top), width by height; `turned` for a horizontal one.
function shapeStrokes(shape: Shape, x: number, y: number, width: number, height: number, turned: boolean, style: Style): MathItem[] {
	return shape.map(line => {
		const points: number[] = []

		for (let k = 0; k + 1 < line.length; k += 2) {
			const across = line[k] ?? 0
			const along = line[k + 1] ?? 0

			if (turned) points.push(x + along * width, y + across * height)
			else points.push(x + across * width, y + along * height)
		}

		return { kind: "stroke" as const, points, width: rule(style) }
	})
}

// A stretchy operator's glyph `value` (natural layout `own`, set at `size`) stretched to `stretch`, at x 0; or
// undefined where it is already as big.
function stretched(value: string, own: MathLayout, size: number, stretch: Stretch, style: Style): MathLayout | undefined {
	const natural = own.box
	const shape = SHAPES.get(value)

	if (stretch.kind === "horizontal") {
		const width = stretch.width

		if (!(width > natural.width * STRETCH_THRESHOLD)) return undefined

		if (BARS.has(value)) {
			const thickness = rule(style)

			return {
				box: { width, ascent: thickness, descent: 0 },
				items: [{ kind: "rule", x: 0, y: -thickness, width, height: thickness }]
			}
		}

		if (shape !== undefined) {
			const depth = BRACE_DEPTH * size

			// The along axis runs left to right; across runs down (outer side first).
			return { box: { width, ascent: depth, descent: 0 }, items: shapeStrokes(shape, 0, -depth, width, depth, true, style) }
		}

		const item = own.items[0]

		if (item === undefined || item.kind !== "text" || !(item.width > 0)) return undefined

		return { box: { width, ascent: natural.ascent, descent: natural.descent }, items: [{ ...item, scaleX: width / item.width }] }
	}

	// Symmetric about the math axis (MathML Core §3.2.4.2), covering the row above and below it.
	const axis = AXIS * style.size
	const half = Math.max(stretch.ascent - axis, stretch.descent + axis)
	const top = -(axis + half)

	// Grown only where the row is taller than the glyph (not by rounding).
	if (!(2 * half > (natural.ascent + natural.descent) * STRETCH_THRESHOLD)) return undefined

	const box = { width: natural.width, ascent: axis + half, descent: Math.max(0, half - axis) }

	if (shape !== undefined) return { box, items: shapeStrokes(shape, 0, top, natural.width, 2 * half, false, style) }

	const item = own.items[0]

	if (item === undefined || item.kind !== "text") return undefined

	const scaleY = (2 * half) / ((ASCENT + DESCENT) * size)

	return { box, items: [{ ...item, y: top + ASCENT * size * scaleY, scaleY }] }
}

function operator(node: MathElement, style: Style, measure: MathMeasure, stretch: Stretch | undefined): MathLayout {
	const value = text(node)
	const attributes = node.attributes
	const em = style.size
	const large = attributes?.largeop === true && style.display
	const size = large ? em * DISPLAY_OPERATOR : em
	const natural = token(value, { ...style, size }, measure, false)
	const own =
		(stretch !== undefined && attributes?.stretchy === true ? stretched(value, natural, size, stretch, style) : undefined) ?? natural
	const infix = attributes?.form === undefined || attributes.form === "infix"
	const inScript = style.level > 0
	const space =
		inScript || !infix
			? 0
			: value.length === 1 && RELATIONS.has(value)
				? THICK_SPACE
				: value.length === 1 && BINARY.has(value)
					? MEDIUM_SPACE
					: 0
	const left = attributes?.lspace ?? space
	const right = attributes?.rspace ?? space
	const items: MathItem[] = []

	moved(colored(own.items, attributes?.color), left * em, 0, items)

	return { box: { width: own.box.width + (left + right) * em, ascent: own.box.ascent, descent: own.box.descent }, items }
}

// Base with scripts after it (subscript, superscript, or both), or `before` it, against it.
function scripts(base: MathLayout, sub: MathLayout | undefined, sup: MathLayout | undefined, style: Style, before = false): MathLayout {
	const em = style.size
	const column = Math.max(sub?.box.width ?? 0, sup?.box.width ?? 0)
	const taken = column + (sub !== undefined || sup !== undefined ? SCRIPT_SPACE * em : 0)
	const at = (script: MathLayout): number => (before ? column - script.box.width : base.box.width)
	let ascent = base.box.ascent
	let descent = base.box.descent
	const items: MathItem[] = []

	moved(base.items, before ? taken : 0, 0, items)

	if (sup !== undefined) {
		ascent = Math.max(ascent, SUPERSCRIPT_SHIFT * em + sup.box.ascent + sup.box.descent * 0.5)
		moved(sup.items, at(sup), -(SUPERSCRIPT_SHIFT * em + sup.box.descent * 0.5), items)
	}

	if (sub !== undefined) {
		descent = Math.max(descent, SUBSCRIPT_SHIFT * em + sub.box.descent + sub.box.ascent * 0.5)
		moved(sub.items, at(sub), SUBSCRIPT_SHIFT * em + sub.box.ascent * 0.5, items)
	}

	return { box: { width: base.box.width + taken, ascent, descent }, items }
}

// Base with limits above and below it, each centred on it.
function limits(base: MathLayout, under: MathLayout | undefined, over: MathLayout | undefined, accent: boolean, style: Style): MathLayout {
	const em = style.size
	const gap = LIMIT_GAP * em
	const width = Math.max(base.box.width, under?.box.width ?? 0, over?.box.width ?? 0)
	const items: MathItem[] = []

	moved(base.items, (width - base.box.width) / 2, 0, items)

	if (over !== undefined) {
		const y = accent ? -(base.box.ascent + ACCENT_HEIGHT * em - over.box.ascent) : -(base.box.ascent + gap + over.box.descent)

		moved(over.items, (width - over.box.width) / 2, y, items)
	}

	if (under !== undefined) moved(under.items, (width - under.box.width) / 2, base.box.descent + gap + under.box.ascent, items)

	return {
		box: {
			width,
			ascent: base.box.ascent + (over === undefined ? 0 : accent ? ACCENT_HEIGHT * em : over.box.ascent + over.box.descent + gap),
			descent: base.box.descent + (under === undefined ? 0 : under.box.ascent + under.box.descent + gap)
		},
		items
	}
}

function table(node: MathElement, style: Style, measure: MathMeasure, depth: number): MathLayout {
	const widths: number[] = []
	const rows: { cells: { own: MathLayout; align: MathColumnAlign }[]; ascent: number; descent: number }[] = []
	let height = 0

	for (const child of node.children) {
		const tr = element(child)

		if (tr === undefined) continue

		let ascent = 0
		let descent = 0
		const cells: { own: MathLayout; align: MathColumnAlign }[] = []

		tr.children.forEach((cell, column) => {
			const own = typeof cell === "string" ? token(cell, style, measure, false) : laid(cell, style, measure, depth + 1)

			cells.push({ own, align: element(cell)?.attributes?.columnalign ?? "center" })
			widths[column] = Math.max(widths[column] ?? 0, own.box.width)
			ascent = Math.max(ascent, own.box.ascent)
			descent = Math.max(descent, own.box.descent)
		})

		rows.push({ cells, ascent, descent })
		height += ascent + descent
	}

	const em = style.size

	height += Math.max(0, rows.length - 1) * ROW_GAP * em

	const axis = AXIS * em
	const items: MathItem[] = []
	let top = -(height / 2 + axis)

	for (const tr of rows) {
		let x = 0

		tr.cells.forEach(({ own, align }, column) => {
			const width = widths[column] ?? 0
			const slack = width - own.box.width

			moved(own.items, x + (align === "left" ? 0 : align === "right" ? slack : slack / 2), top + tr.ascent, items)
			x += width + COLUMN_GAP * em
		})

		top += tr.ascent + tr.descent + ROW_GAP * em
	}

	return {
		box: {
			width: widths.reduce((sum, width) => sum + width, 0) + Math.max(0, widths.length - 1) * COLUMN_GAP * em,
			ascent: height / 2 + axis,
			descent: Math.max(0, height / 2 - axis)
		},
		items
	}
}

// The radical sign from (x, the inner box's bottom) to its overbar at `top`, the overbar over `width`.
function radical(x: number, sign: number, width: number, top: number, bottom: number, style: Style): MathItem {
	const middle = (top + bottom) / 2

	return {
		kind: "stroke",
		points: [
			x + sign * 0.08,
			middle + style.size * 0.05,
			x + sign * 0.28,
			middle - style.size * 0.02,
			x + sign * 0.55,
			bottom,
			x + sign * 0.92,
			top,
			x + sign + width,
			top
		],
		width: rule(style)
	}
}

// m:borderBox's frame around `inner`: as the DOM painter draws it, a line on each side the frame has, padding
// inside it, and the strikes across the padded box.
function framed(inner: MathLayout, frame: number, style: Style): MathLayout {
	const line = rule(style)
	const padding = FRAME_PADDING * style.size
	const side = (bit: number): number => ((frame & bit) !== 0 ? line : 0)
	const left = padding + side(MathFrame.LEFT)
	const right = padding + side(MathFrame.RIGHT)
	const ascent = inner.box.ascent + padding + side(MathFrame.TOP)
	const descent = inner.box.descent + padding + side(MathFrame.BOTTOM)
	const width = left + inner.box.width + right
	const items: MathItem[] = []

	moved(inner.items, left, 0, items)

	if ((frame & MathFrame.TOP) !== 0) items.push({ kind: "rule", x: 0, y: -ascent, width, height: line })
	if ((frame & MathFrame.BOTTOM) !== 0) items.push({ kind: "rule", x: 0, y: descent - line, width, height: line })
	if ((frame & MathFrame.LEFT) !== 0) items.push({ kind: "rule", x: 0, y: -ascent, width: line, height: ascent + descent })
	if ((frame & MathFrame.RIGHT) !== 0) items.push({ kind: "rule", x: width - line, y: -ascent, width: line, height: ascent + descent })

	// The padded box, inside the lines.
	const x0 = side(MathFrame.LEFT)
	const x1 = width - side(MathFrame.RIGHT)
	const y0 = -ascent + side(MathFrame.TOP)
	const y1 = descent - side(MathFrame.BOTTOM)

	if ((frame & MathFrame.STRIKE_HORIZONTAL) !== 0)
		items.push({ kind: "rule", x: x0, y: (y0 + y1 - line) / 2, width: x1 - x0, height: line })
	if ((frame & MathFrame.STRIKE_VERTICAL) !== 0)
		items.push({ kind: "rule", x: (x0 + x1 - line) / 2, y: y0, width: line, height: y1 - y0 })
	if ((frame & MathFrame.STRIKE_UP) !== 0) items.push({ kind: "stroke", points: [x0, y1, x1, y0], width: line })
	if ((frame & MathFrame.STRIKE_DOWN) !== 0) items.push({ kind: "stroke", points: [x0, y0, x1, y1], width: line })

	return { box: { width, ascent, descent }, items }
}

// `stretch`: what a stretchy operator (or the one this embellishes) is stretched to.
function laid(node: MathElement, style: Style, measure: MathMeasure, depth: number, stretch?: Stretch): MathLayout {
	const own = content(node, style, measure, depth, stretch)
	const frame = node.attributes?.frame

	return frame === undefined || frame === 0 || depth > MAX_DEPTH ? own : framed(own, frame, style)
}

// A stretchy mo script of a base `width` wide, stretched along it (an over or under bar, a group character).
function horizontal(node: MathNode | undefined, width: number): Stretch | undefined {
	return typeof node === "object" && node.tag === "mo" && node.attributes?.stretchy === true ? { kind: "horizontal", width } : undefined
}

function content(node: MathElement, style: Style, measure: MathMeasure, depth: number, stretch: Stretch | undefined): MathLayout {
	if (depth > MAX_DEPTH) return token(text(node), style, measure, false)

	const attributes = node.attributes
	const em = style.size
	const children = spacedChildren(node)
	const at = (k: number, along?: Stretch): MathLayout => {
		const child = children[k]

		return child === undefined
			? NOTHING
			: typeof child === "string"
				? token(child, style, measure, false)
				: laid(child, style, measure, depth + 1, along)
	}
	const scriptAt = (k: number, levels = 1, along?: Stretch): MathLayout | undefined => {
		const child = children[k]

		return child === undefined
			? undefined
			: typeof child === "string"
				? token(child, scripted(style, levels), measure, false)
				: laid(child, scripted(style, levels), measure, depth + 1, along)
	}

	switch (node.tag) {
		case "mi":
		case "mn":
		case "mtext":
			return identifier(node, style, measure)
		case "mo":
			return operator(node, style, measure, stretch)
		case "mspace":
			return {
				box: {
					width: (attributes?.width ?? 0) * em,
					ascent: (attributes?.height ?? 0) * em,
					descent: (attributes?.depth ?? 0) * em
				},
				items: []
			}
		case "math":
		case "mstyle": {
			const display = attributes?.displaystyle ?? (node.tag === "math" && attributes?.display === "block" ? true : style.display)
			const levels = attributes?.scriptlevel ?? 0
			const inner = levels > 0 ? { ...scripted(style, levels), display } : { ...style, display }

			return row(children, inner, measure, depth)
		}
		case "mfrac": {
			const inner = style.display ? { ...style, display: false } : scripted(style)
			const numerator = children[0]
			const denominator = children[1]
			const top =
				numerator === undefined
					? NOTHING
					: typeof numerator === "string"
						? token(numerator, inner, measure, false)
						: laid(numerator, inner, measure, depth + 1)
			const bottom =
				denominator === undefined
					? NOTHING
					: typeof denominator === "string"
						? token(denominator, inner, measure, false)
						: laid(denominator, inner, measure, depth + 1)
			const gap = FRACTION_GAP * em
			const axis = AXIS * em
			const width = Math.max(top.box.width, bottom.box.width) + FRACTION_PADDING * em
			const items: MathItem[] = []

			moved(top.items, (width - top.box.width) / 2, -(axis + gap + top.box.descent), items)
			moved(bottom.items, (width - bottom.box.width) / 2, gap + bottom.box.ascent - axis, items)

			if (attributes?.linethickness !== 0) {
				const thickness = rule(style)

				items.push({
					kind: "rule",
					x: (FRACTION_PADDING * em) / 4,
					y: -axis - thickness / 2,
					width: width - (FRACTION_PADDING * em) / 2,
					height: thickness
				})
			}

			return {
				box: {
					width,
					ascent: axis + gap + top.box.descent + top.box.ascent,
					descent: Math.max(0, gap + bottom.box.ascent + bottom.box.descent - axis)
				},
				items
			}
		}
		case "msqrt": {
			const inner = row(children, style, measure, depth)
			const sign = RADICAL_WIDTH * em
			const items: MathItem[] = [
				radical(0, sign, inner.box.width, -(inner.box.ascent + RADICAL_GAP * em * 0.5), inner.box.descent, style)
			]

			moved(inner.items, sign, 0, items)

			return {
				box: {
					width: inner.box.width + sign,
					ascent: inner.box.ascent + RADICAL_GAP * em,
					descent: inner.box.descent + LIMIT_GAP * em
				},
				items
			}
		}
		case "mroot": {
			const inner = at(0)
			const index = scriptAt(1, 2)
			const sign = RADICAL_WIDTH * em
			const shift = Math.max(0, (index?.box.width ?? 0) - sign * 0.5)
			const items: MathItem[] = [
				radical(shift, sign, inner.box.width, -(inner.box.ascent + RADICAL_GAP * em * 0.5), inner.box.descent, style)
			]

			moved(inner.items, shift + sign, 0, items)

			if (index !== undefined) moved(index.items, 0, -inner.box.ascent * 0.5, items)

			return {
				box: {
					width: inner.box.width + sign + shift,
					ascent: inner.box.ascent + RADICAL_GAP * em,
					descent: inner.box.descent + LIMIT_GAP * em
				},
				items
			}
		}
		case "msub":
			return scripts(at(0, stretch), scriptAt(1), undefined, style)
		case "msup":
			return scripts(at(0, stretch), undefined, scriptAt(1), style)
		case "msubsup":
			return scripts(at(0, stretch), scriptAt(1), scriptAt(2), style)
		case "munder":
		case "mover":
		case "munderover": {
			const base = element(children[0])
			const operatorBase = isLargeOperator(base) || (base?.tag === "mo" && base.attributes?.movablelimits === true)

			// Limits of an inline n-ary operator sit beside it as scripts.
			if (operatorBase && !style.display && base?.attributes?.movablelimits !== false) {
				return node.tag === "munder"
					? scripts(at(0, stretch), scriptAt(1), undefined, style)
					: node.tag === "mover"
						? scripts(at(0, stretch), undefined, scriptAt(1), style)
						: scripts(at(0, stretch), scriptAt(1), scriptAt(2), style)
			}

			const accent = attributes?.accent === true
			const own = at(0, stretch)
			const width = own.box.width
			const overAt = node.tag === "mover" ? 1 : 2
			const under = node.tag === "mover" ? undefined : scriptAt(1, 1, horizontal(children[1], width))
			const over = node.tag === "munder" ? undefined : scriptAt(overAt, accent ? 0 : 1, horizontal(children[overAt], width))

			return limits(own, under, over, accent, style)
		}
		case "mmultiscripts": {
			// The base, pairs of a subscript and a superscript after it, then those before it; both run from left to right.
			const mark = children.findIndex(child => element(child)?.tag === "mprescripts")
			const end = mark < 0 ? children.length : mark
			let own = at(0, stretch)

			for (let k = 1; k < end; k += 2) own = scripts(own, scriptAt(k), k + 1 < end ? scriptAt(k + 1) : undefined, style)

			if (mark >= 0) {
				const pairs = Math.ceil((children.length - mark - 1) / 2)

				for (let pair = pairs - 1; pair >= 0; pair--) {
					const k = mark + 1 + pair * 2

					own = scripts(own, scriptAt(k), scriptAt(k + 1), style, true)
				}
			}

			return own
		}
		case "mtable":
			return table(node, style, measure, depth)
		case "mphantom":
			// Takes its room, shows nothing.
			return { box: row(children, style, measure, depth).box, items: [] }
		case "mpadded": {
			// Its content, taking the extents stated in place of its own.
			const { box, items } = row(children, style, measure, depth)

			return {
				box: {
					width: attributes?.width === undefined ? box.width : attributes.width * em,
					ascent: attributes?.height === undefined ? box.ascent : attributes.height * em,
					descent: attributes?.depth === undefined ? box.descent : attributes.depth * em
				},
				items
			}
		}
		case "mrow":
		case "mtr":
		case "mtd":
		case "mprescripts":
			return row(children, style, measure, depth)
	}
}

// An equation set at `size` px; `display` for equations on a line of their own (m:oMathPara).
export function mathLayout(tree: MathElement, size: number, display: boolean, measure: MathMeasure): MathLayout {
	return laid(tree, { size, level: 0, display }, measure, 0)
}

// The box covering all a layout draws, its own at least: a phantom's zero extents (mpadded) leave its content
// outside the box it takes.
export function mathInk({ box, items }: MathLayout): MathBox {
	let { width, ascent, descent } = box
	const cover = (right: number, top: number, bottom: number): void => {
		width = Math.max(width, right)
		ascent = Math.max(ascent, -top)
		descent = Math.max(descent, bottom)
	}

	for (const item of items) {
		if (item.kind === "text") {
			const size = item.size * (item.scaleY ?? 1)

			cover(item.x + item.width * (item.scaleX ?? 1), item.y - ASCENT * size, item.y + DESCENT * size)
		} else if (item.kind === "rule") {
			cover(item.x + item.width, item.y, item.y + item.height)
		} else {
			for (let k = 0; k + 1 < item.points.length; k += 2) {
				const y = item.points[k + 1] ?? 0

				cover(item.points[k] ?? 0, y, y)
			}
		}
	}

	return { width, ascent, descent }
}

// The box of an equation (mathLayout's).
export function mathBox(tree: MathElement, size: number, display: boolean, measure: MathMeasure): MathBox {
	return mathLayout(tree, size, display, measure).box
}
