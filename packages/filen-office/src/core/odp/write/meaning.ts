import { INSERTED_PREFIX } from "../../presentation/inserted"
import { digestOf, sameDigest } from "../../presentation/edit/changes"
import { JUMP_REPLACEMENT } from "../../presentation/edit/integrity"
import type {
	Action,
	Bullet,
	Deck,
	EffectList,
	FrameRef,
	Geometry,
	MediaRef,
	Paragraph,
	ParaProps,
	Run,
	RunProps,
	ShapeNode,
	SlideNode,
	SlideRef,
	TableCellProps,
	TableModel,
	TextBody,
	Xfrm
} from "../../presentation/model"
import { boxesMovedSinceBase, textScaleOf } from "../../presentation/edit/apply/design"
import { odfCustomCommands } from "../../odf/presetShapes"
import { bulletSize, jumpIndex, paragraphNumbers } from "./emit/text"
import { IDENTITY, canonicalBox, fillsOpenStroke, groupMapping, hasOpenFigure, lineEnds, placed, type Affine } from "./emit/shape"
import { connectorRoute, isStraightConnector } from "./emit/connector"
import { visibleCellProps } from "./emit/table"
import { equationCharacters } from "../../presentation/math"
import { isRefused } from "../../presentation/refusal"

// What a written page means, compared with what the session holds (proof gate 2 for ODP: the touched pages of the
// saved file read back by the reader, shape by shape in order). The model is compared as the reader produces it, with
// what differs only in form left out:
//   - shape ids (the reader numbers shapes in page order), field ids, source refs and locks;
//   - a box in EMU within 2 (lengths go through centimetres), a group's own box (it is its members' bounds), a
//     line by its ends, a routed connector by its route (its outline drawn on the page);
//   - a tab stop in EMU within 2 (its position and the left margin round apart), and after a scaled size change every
//     text length and size within what scaling once instead of change by change leaves (scaledTolerance);
//   - what the session leaves to inheritance (an undefined property group, bullet, margin or indent of a paragraph)
//     against whatever the file inherits;
//   - a numbered paragraph's start by the number it shows (a run that goes on in another list starts there at its number);
//   - adjacent runs of the same properties as one, an empty paragraph's bullet, the autofit scale DrawingML caches
//     (ODF shrinks text as it lays it out);
//   - what names a picture's image (a registry id in the session, an entry once written; the zip holds it) and a
//     stretch over the whole box (ODF draws every picture so);
//   - a table cell by cell: its columns and rows by size (within 2 EMU), spans, whether a cell is covered (ODF has no
//     direction for it), properties and text as a shape's body.
// The first difference found is answered as a path, for the refusal's detail.

const TOLERANCE = 2

function same(a: unknown, b: unknown): boolean {
	return sameDigest(a, b)
}

function near(a: number, b: number, tolerance = TOLERANCE): boolean {
	return Math.abs(a - b) <= tolerance
}

// A box's flips as one vertical mirror at most: a horizontal one is a vertical one half a turn round (and both, half a
// turn), text included under DrawingML's meaning of them; a mirroring draw:transform reads back so.
function oneMirror(box: Xfrm): Xfrm {
	return box.flipH ? { ...box, rot: (box.rot + 10_800_000) % 21_600_000, flipH: false, flipV: !box.flipV } : box
}

function boxDiffers(wanted: Xfrm, got: Xfrm): boolean {
	const expected = oneMirror(wanted)
	const read = oneMirror(got)
	const turn = (rot: number): number => ((rot % 21_600_000) + 21_600_000) % 21_600_000
	const rotation = Math.abs(turn(expected.rot) - turn(read.rot))

	return (
		!near(expected.x, read.x) ||
		!near(expected.y, read.y) ||
		!near(expected.cx, read.cx) ||
		!near(expected.cy, read.cy) ||
		Math.min(rotation, 21_600_000 - rotation) > 60 ||
		expected.flipH !== read.flipH ||
		expected.flipV !== read.flipV
	)
}

// A connector drawn as the segment between its ends.
function isLine(shape: ShapeNode): boolean {
	return shape.kind === "cxnSp" && isStraightConnector(shape)
}

// A routed connector's route against the file's: the same commands through points within the tolerance (1/100 mm).
function routeDiffers(expected: ShapeNode, read: ShapeNode, m: Affine, readM: Affine): boolean {
	const want = expected.xfrm === undefined ? undefined : connectorRoute(expected, placed(expected.xfrm, m))
	const got = read.xfrm === undefined ? undefined : connectorRoute(read, placed(read.xfrm, readM))

	if (want === undefined || got === undefined) return want !== got

	const a = want.d.split(" ")
	const b = got.d.split(" ")

	return (
		a.length !== b.length ||
		a.some((token, k) => {
			const other = b[k] ?? ""
			const letter = /^[A-Z]/u.test(token) ? (token[0] ?? "") : ""

			if (letter !== (/^[A-Z]/u.test(other) ? (other[0] ?? "") : "")) return true

			return !near(Number(token.slice(letter.length)), Number(other.slice(letter.length)))
		})
	)
}

// Where a page's jumps land, by index in the deck: a text link names a page, so a relative jump the session holds is
// compared as the page it lands on.
export interface JumpIndex {
	readonly at: number
	readonly count: number
	index(ref: SlideRef): number
}

let sides: { readonly expected: JumpIndex; readonly read: JumpIndex } | undefined
let jumps: JumpIndex | undefined

// A jump the session holds to a slide the deck no longer has is written as what a delete turns the jumps to it into.
function listed(action: Action | undefined, index: JumpIndex): Action | undefined {
	return action?.kind === "slide" && index !== sides?.read && index.index(action.slide) < 0 ? JUMP_REPLACEMENT : action
}

function landing(rPr: RunProps): RunProps {
	if (rPr.hlinkClick === undefined || jumps === undefined) return rPr

	const link = listed(rPr.hlinkClick, jumps)

	if (link === undefined) return rPr
	if (link.kind === "slide") return { ...rPr, hlinkClick: { kind: "url", href: `#${String(jumps.index(link.slide))}` } }
	if (link.kind === "internal") {
		const index = jumpIndex(link.jump, jumps.at, jumps.count)

		if (index !== undefined) return { ...rPr, hlinkClick: { kind: "url", href: `#${String(index)}` } }

		// A relative jump past the deck's ends lands nowhere: as a link to no page reads, no link.
		if (link.jump === "next" || link.jump === "previous") {
			const { hlinkClick: _link, ...rest } = rPr

			return rest
		}
	}

	return rPr
}

// A shape's click and hover actions with each jump to a page compared as the page it lands on (as a run's link is):
// a page named by a ref of the session and by the read deck's are the same page when they sit at the same index.
function actionsLanding(actions: ShapeNode["actions"], index: JumpIndex | undefined): unknown {
	if (index === undefined) return actions ?? {}

	const land = (held: Action | undefined): unknown => {
		const action = listed(held, index)

		if (action?.kind === "slide") return { kind: "page", index: index.index(action.slide) }
		if (action?.kind === "internal") {
			const at = jumpIndex(action.jump, index.at, index.count)

			return at === undefined ? action : { kind: "page", index: at }
		}

		return action
	}

	return { click: land(actions?.click), hover: land(actions?.hover) }
}

// Adjacent text runs of the same properties as one; field ids left out.
function runsOf(runs: readonly Run[]): unknown[] {
	const out: unknown[] = []

	for (const run of runs) {
		if (run.kind === "r") {
			const last = out[out.length - 1] as { kind: string; text: string; rPr: RunProps } | undefined

			if (run.text === "") continue

			const rPr = landing(run.rPr)

			if (last?.kind === "r" && same(last.rPr, rPr)) {
				out[out.length - 1] = { kind: "r", text: last.text + run.text, rPr: last.rPr }

				continue
			}

			out.push({ kind: "r", text: run.text, rPr })
		} else if (run.kind === "fld") {
			// A page number or count shows what the deck now has, not what it showed when read.
			const computed = run.type === "slidenum" || run.type === "odf:page-count"

			out.push({ kind: "fld", type: run.type, ...(computed ? {} : { text: run.text }), rPr: landing(run.rPr) })
		} else if (run.kind === "br") {
			out.push({ kind: "br" })
		} else if (run.kind === "math") {
			// Its MathML may read back set out differently (an equation array as a matrix).
			out.push({ kind: "opaque", text: equationCharacters(run.text) })
		} else {
			out.push({ kind: "opaque", text: run.text })
		}
	}

	return out
}

// Paragraph fields a list level fills in: left to inheritance in the session, the file's level decides them.
const LEVEL_FIELDS: readonly (keyof ParaProps)[] = ["bullet", "buClr", "buSz", "buFont", "marL", "indent"]

// What a text length (EMU) or size (hundredths of a point) may differ by after scaled size changes, undefined without
// one (changes that cancel out leave the scale at 1, the boxes moved). The model rounds after each change, the writer
// scales the source once: half a unit of an earlier result grows with what follows it, 56 times at most between two
// slide sizes (1 to 56 inches). A tab stop is read as a sum of two lengths, its own position and the left margin, whose
// rounding (1 EMU between them) grows with the whole scale. The rest is what rounds in the results and the written
// decimals.
// A deck keeps the widest it had: the session's own rounded values stay beside the file's once the scaled save lands.
const TOLERANCES = new WeakMap<Deck, number>()

export function scaledTolerance(deck: Deck): number | undefined {
	const scale = textScaleOf(deck)
	const held = TOLERANCES.get(deck)

	if (scale === 1 && !boxesMovedSinceBase(deck)) return held

	const within = Math.max(scale + 32, held ?? 0)

	TOLERANCES.set(deck, within)

	return within
}

let scaledWithin: number | undefined

const SCALED_KEYS: ReadonlySet<string> = new Set(["marL", "marR", "indent", "defTabSz", "sz", "pts"])

// A read paragraph's or run's properties with each length and size as `want` has it where they differ within
// scaledTolerance.
function rounded(got: unknown, want: unknown): unknown {
	const within = scaledWithin

	if (within === undefined || got === null || want === null || typeof got !== "object" || typeof want !== "object") return got
	if (ArrayBuffer.isView(got)) return got
	if (Array.isArray(got)) return Array.isArray(want) ? got.map((item, k) => rounded(item, want[k])) : got

	const wanted = want as Record<string, unknown>

	return Object.fromEntries(
		Object.entries(got).map(([key, value]) => {
			const other = wanted[key]

			if (typeof value !== "number" || typeof other !== "number") return [key, rounded(value, other)]

			return [key, SCALED_KEYS.has(key) && near(value, other, within) ? other : value]
		})
	)
}

function tabsDiffer(want: ParaProps["tabs"], got: ParaProps["tabs"]): boolean {
	if (want === undefined || got === undefined) return want !== got

	return (
		want.length !== got.length ||
		want.some((tab, k) => {
			const other = got[k]

			return other === undefined || tab.algn !== other.algn || !near(tab.pos, other.pos, scaledWithin)
		})
	)
}

// `sameNumber`: whether both show the same number.
function paragraphDiffers(expected: Paragraph, read: Paragraph, sameNumber: () => boolean): string | undefined {
	const want: Record<string, unknown> = { ...expected.pPr }
	const got: Record<string, unknown> = { ...read.pPr }

	want["buSz"] = bulletSize(want["buSz"] as ParaProps["buSz"])
	got["buSz"] = bulletSize(got["buSz"] as ParaProps["buSz"])

	if (want["buSz"] === undefined) delete want["buSz"]
	if (got["buSz"] === undefined) delete got["buSz"]
	if ((want["lvl"] ?? 0) === 0) delete want["lvl"]
	if ((got["lvl"] ?? 0) === 0) delete got["lvl"]

	for (const key of LEVEL_FIELDS) {
		if (want[key] === undefined) delete got[key]
	}

	const numbered = want["bullet"] as Bullet | undefined
	const readNumbered = got["bullet"] as Bullet | undefined

	if (
		numbered?.kind === "autoNum" &&
		readNumbered?.kind === "autoNum" &&
		numbered.scheme === readNumbered.scheme &&
		numbered.startAt !== readNumbered.startAt &&
		sameNumber()
	)
		got["bullet"] = numbered

	// An empty paragraph shows no bullet.
	if (expected.runs.length === 0) {
		for (const key of LEVEL_FIELDS) {
			if (key === "marL" || key === "indent") continue

			delete want[key]
			delete got[key]
		}
	}

	if (tabsDiffer(expected.pPr.tabs, read.pPr.tabs)) return "pPr"

	delete want["tabs"]
	delete got["tabs"]

	if (!same(want, rounded(got, want))) return "pPr"
	jumps = sides?.expected

	const wantRuns = runsOf(expected.runs)

	jumps = sides?.read

	const gotRuns = runsOf(read.runs)

	jumps = undefined

	if (!same(wantRuns, rounded(gotRuns, wantRuns))) return "runs"

	const end = (rPr: RunProps | undefined): RunProps => rPr ?? {}

	// ODF holds no paragraph mark properties of its own (LibreOffice drops an empty span; the reader reads the paragraph
	// style's): a paragraph with text whose runs differ from its mark is written with its runs, only an empty
	// paragraph's mark is compared.
	if (expected.runs.length === 0 && !same(end(expected.endRPr), rounded(end(read.endRPr), end(expected.endRPr)))) return "endRPr"

	return undefined
}

// A read body's insets and column gap (px) as `want` has them where they differ by the writer's rounding alone (it
// writes lengths to 1/10,000 pt).
function roundedLengths(got: Record<string, unknown>, want: Record<string, unknown>): Record<string, unknown> {
	const rounded = (value: unknown, wanted: unknown): unknown =>
		typeof value === "number" && typeof wanted === "number" && near(value, wanted, 0.001) ? wanted : value
	const insets = got["insets"] as Record<string, unknown> | undefined
	const wanted = want["insets"] as Record<string, unknown> | undefined

	return {
		...got,
		columnSpacing: rounded(got["columnSpacing"], want["columnSpacing"]),
		...(insets === undefined
			? {}
			: { insets: Object.fromEntries(Object.entries(insets).map(([side, value]) => [side, rounded(value, wanted?.[side])])) })
	}
}

// Whether what `expected` says of a text area is not what `read` says (what it leaves out it inherits; the autofit scale
// DrawingML caches is no part of it).
export function textAreaDiffers(expected: TextBody["bodyPr"], read: TextBody["bodyPr"]): boolean {
	const area = (props: TextBody["bodyPr"]): Record<string, unknown> => {
		const out: Record<string, unknown> = { ...props }

		delete out["fontScale"]
		delete out["lineSpacingReduction"]

		return out
	}
	const want = area(expected)
	const got = roundedLengths(area(read), want)

	for (const key of Object.keys(got)) if (want[key] === undefined) delete got[key]

	return !same(want, got)
}

function bodyDiffers(expected: TextBody, read: TextBody | undefined): string | undefined {
	if (read === undefined) return expected.paragraphs.every(paragraph => paragraph.runs.length === 0) ? undefined : "text"
	if (textAreaDiffers(expected.bodyPr, read.bodyPr)) return "bodyPr"

	const expectedParagraphs = expected.paragraphs
	const readParagraphs = read.paragraphs

	if (expectedParagraphs.length !== readParagraphs.length) {
		// A body of one empty paragraph and one with none read the same.
		const empty = (list: readonly Paragraph[]): boolean => list.length <= 1 && list.every(paragraph => paragraph.runs.length === 0)

		return empty(expectedParagraphs) && empty(readParagraphs) ? undefined : "paragraphs"
	}

	let numbers: { readonly want: (number | undefined)[]; readonly got: (number | undefined)[] } | undefined

	for (let k = 0; k < expectedParagraphs.length; k++) {
		const differs = paragraphDiffers(expectedParagraphs[k] as Paragraph, readParagraphs[k] as Paragraph, () => {
			// A bullet the session leaves to inheritance counts alike on both sides.
			numbers ??= {
				want: paragraphNumbers(expectedParagraphs),
				got: paragraphNumbers(
					readParagraphs.map((paragraph, at) => {
						const wanted = expectedParagraphs[at]

						return wanted !== undefined && wanted.pPr.bullet === undefined ? wanted : paragraph
					})
				)
			}

			return numbers.want[k] === numbers.got[k]
		})

		if (differs !== undefined) return `paragraph ${String(k)} ${differs}`
	}

	return undefined
}

function shapeDiffers(expected: ShapeNode, read: ShapeNode, m: Affine, readM: Affine): string | undefined {
	if (expected.kind !== read.kind) return "kind"
	if (expected.name !== read.name) return "name"
	if (expected.hidden !== read.hidden) return "hidden"
	if (!same(expected.alt ?? {}, read.alt ?? {})) return "alt"
	if (expected.ph?.type !== read.ph?.type) return "placeholder"
	if (!same(actionsLanding(expected.actions, sides?.expected), actionsLanding(read.actions, sides?.read))) return "actions"

	if (expected.kind !== "grpSp" && expected.xfrm !== undefined && read.xfrm !== undefined) {
		if (expected.kind === "cxnSp" && !isLine(expected)) {
			if (routeDiffers(expected, read, m, readM)) return "route"
		} else if (isLine(expected)) {
			const want = lineEnds(expected.xfrm, m)
			const got = lineEnds(read.xfrm, readM)

			if (want.some((value, k) => !near(value, got[k] ?? Number.NaN))) return "line ends"
		} else {
			const want = placed(expected.xfrm, m)
			const got = placed(read.xfrm, readM)

			// A frame holds a mirrored box as the box DrawingML means (canonicalBox).
			if (boxDiffers(want, got) && boxDiffers(canonicalBox(expected, want), got)) return "box"
		}
	}

	for (const group of ["geometry", "fill", "ln", "effects"] as const) {
		const want = expected.props?.[group]

		if (want === undefined) continue
		// A connector's outline is its route (compared above) or the segment between its ends.
		if (group === "geometry" && expected.kind === "cxnSp") {
			if (read.kind !== "cxnSp" || isLine(expected) !== isLine(read)) return group

			continue
		}
		// No effects (draw:shadow="hidden") reads back as no effect list.
		if (group === "effects" && (want as EffectList).effects.length === 0) {
			if ((read.props?.effects?.effects.length ?? 0) > 0) return group

			continue
		}
		// A picture fill (of a picture, or of a shape) by what it shows, not what names its image.
		if (group === "fill" && (expected.kind === "pic" || pictureFilled(expected))) {
			if (!same(pictureMeaning(want), pictureMeaning(read.props?.fill))) return group

			continue
		}
		if (
			group === "geometry"
				? !sameGeometry(want as Geometry, read.props?.geometry, expected.ink === true && !fillsOpenStroke(expected))
				: !same(want, inherited(group, want, read.props?.[group]))
		)
			return group
	}

	if (expected.text !== undefined) {
		const differs = bodyDiffers(expected.text, read.text)

		if (differs !== undefined) return differs
	}

	// A medium the session inserted: what it is (audio or video, linked or not), not what names it (registry ids in the
	// session, entries once written; the reader takes its type from the file name).
	const inserted = expected.media?.part?.startsWith(INSERTED_PREFIX) === true
	const mediaMeaning = (media: MediaRef | undefined): unknown =>
		media === undefined || !inserted ? media : { kind: media.kind, linked: media.external !== undefined }
	const frameMeaning = (frame: FrameRef | undefined): unknown =>
		frame?.kind === "media" && inserted
			? { kind: "media", media: mediaMeaning(frame.media) }
			: frame?.kind === "chart"
				? { kind: "chart" }
				: stripped(frame)

	if (expected.frame?.kind === "table" && read.frame?.kind === "table") {
		const differs = tableDiffers(expected.frame.table, read.frame.table)

		if (differs !== undefined) return `table ${differs}`
	} else if (!same(frameMeaning(expected.frame), frameMeaning(read.frame))) {
		return "frame"
	}
	if (!same(mediaMeaning(expected.media), mediaMeaning(read.media))) return "media"

	if (expected.kind === "grpSp") {
		const inner = groupMapping(m, expected.xfrm)
		const readInner = groupMapping(readM, read.xfrm)

		if (isRefused(inner) || isRefused(readInner)) return "group"

		return shapesDiffer(expected.children ?? [], read.children ?? [], inner, readInner)
	}

	return undefined
}

// A line the session gives only some properties of (a new shape: its width and colour) against the file's, which
// inherits the rest (its join and cap) from the graphic style's defaults: those the session leaves to inheritance are
// not compared, as for a paragraph's level fields.
function inherited(group: string, want: unknown, got: unknown): unknown {
	if (group !== "ln" || typeof want !== "object" || want === null || typeof got !== "object" || got === null) return got

	const out: Record<string, unknown> = { ...(got as Record<string, unknown>) }

	for (const key of Object.keys(out)) if ((want as Record<string, unknown>)[key] === undefined) delete out[key]

	return out
}

// An outline compared as ODF draws it: a custom one's paths are evaluated for the shape's box (its formulas may use
// the box's size), so their commands compare, not their coordinates. An open stroke of kept ink without a fill (`ink`)
// holds its path filled, which its draw:path never reads back as: not compared.
function sameGeometry(want: Geometry, got: Geometry | undefined, ink: boolean): boolean {
	if (got === undefined) return false
	if (want.kind !== "custom" || got.kind !== "custom") return same(want, got)
	if (want.paths.length !== got.paths.length) return false

	// As the outline is written (odfCustomCommands): a quadratic or an arc as cubics, a fill ODF holds as filled or not.
	return want.paths.every((path, k) => {
		const other = got.paths[k]
		const written = odfCustomCommands(path)

		return (
			other !== undefined &&
			(written.filled === (other.fill !== "none") || (ink && hasOpenFigure(path))) &&
			path.stroke === other.stroke &&
			same(written.commands, Array.from(other.commands))
		)
	})
}

function pictureFilled(shape: ShapeNode): boolean {
	const fill = shape.props?.fill

	return fill !== undefined && fill !== "none" && fill.kind === "picture"
}

function pictureMeaning(fill: unknown): unknown {
	if (fill === null || typeof fill !== "object" || (fill as { kind?: unknown }).kind !== "picture") return fill

	const { part: _part, inserted: _inserted, adjust: _adjust, stretch, ...rest } = fill as Record<string, unknown>
	const whole = (edges: unknown): boolean =>
		edges === undefined || Object.values(edges as Record<string, number>).every(value => value === 0)

	return whole(stretch) ? rest : { ...rest, stretch }
}

// A cell's body compared as a shape's: its list styles are the table's, not its own.
function withoutListStyle(body: TextBody): TextBody {
	const { lstStyle: _lstStyle, ...rest } = body

	return rest
}

// A cell's direction as the turn ODF holds of it (style:rotation-angle): horizontal is none, and the East Asian and
// Mongolian vertical ones are written as the plain 270 degrees. A value that is what a cell without any draws is none
// (written where the cell's template role gives another).
function cellPropsMeaning(props: TableCellProps | undefined): TableCellProps {
	const visible = visibleCellProps(props)
	const { vert } = visible

	return vert === "eaVert" || vert === "mongolianVert" ? { ...visible, vert: "vert" } : visible
}

function tableDiffers(expected: TableModel, read: TableModel): string | undefined {
	if (expected.grid.length !== read.grid.length || expected.grid.some((width, k) => !near(width, read.grid[k] ?? Number.NaN)))
		return "grid"
	if (expected.rows.length !== read.rows.length) return "rows"
	if (!same(expected.flags, read.flags)) return "flags"

	for (let r = 0; r < expected.rows.length; r++) {
		const want = expected.rows[r] as TableModel["rows"][number]
		const got = read.rows[r] as TableModel["rows"][number]

		if (!near(want.h, got.h)) return `row ${String(r)} height`
		if (want.cells.length !== got.cells.length) return `row ${String(r)} cells`

		for (let c = 0; c < want.cells.length; c++) {
			const a = want.cells[c] as TableModel["rows"][number]["cells"][number]
			const b = got.cells[c] as TableModel["rows"][number]["cells"][number]
			const covered = (cell: typeof a): boolean => cell.hMerge === true || cell.vMerge === true
			const at = `cell ${String(r)},${String(c)}`

			if (covered(a) !== covered(b)) return `${at} covered`
			if (covered(a)) continue
			if ((a.gridSpan ?? 1) !== (b.gridSpan ?? 1) || (a.rowSpan ?? 1) !== (b.rowSpan ?? 1)) return `${at} span`
			if (!same(cellPropsMeaning(a.props), cellPropsMeaning(b.props))) return `${at} props`

			const differs = bodyDiffers(withoutListStyle(a.text), withoutListStyle(b.text))

			if (differs !== undefined) return `${at} ${differs}`
		}
	}

	return undefined
}

// A frame's model without its source refs (a table's cells and their paragraphs carry them).
function stripped(value: unknown): unknown {
	return value === undefined ? undefined : digestOf(value)
}

function shapesDiffer(expected: readonly ShapeNode[], read: readonly ShapeNode[], m: Affine, readM: Affine): string | undefined {
	const want = expected.filter(shape => shape.synthetic !== true)
	const got = read.filter(shape => shape.synthetic !== true)

	if (want.length !== got.length) return `shape count ${String(want.length)} read as ${String(got.length)}`

	for (let k = 0; k < want.length; k++) {
		const differs = shapeDiffers(want[k] as ShapeNode, got[k] as ShapeNode, m, readM)

		if (differs !== undefined) return `shape ${String(k)} (${(want[k] as ShapeNode).name}) ${differs}`
	}

	return undefined
}

// Where each side's jumps land (the session's refs and the read deck's), for the links of page `at` of `count`.
export interface PageJumps {
	readonly at: number
	readonly count: number
	expected(ref: SlideRef): number
	read(ref: SlideRef): number
}

// What a page's background is drawn as: a pattern is written as a picture (its tile), and a plain page over its master's
// background as white paper.
function backgroundKind({ background }: SlideNode): string | undefined {
	const fill = background?.kind === "fill" ? background.fill : undefined

	return fill?.kind === "solid" ? undefined : fill?.kind === "pattern" ? "picture" : fill?.kind
}

// A page's shapes (or its notes') compared, their jumps by the page they land on when `index` is given. `within`:
// scaledTolerance at the save.
function pageShapesDiffer(
	expected: SlideNode,
	read: SlideNode,
	index: PageJumps | undefined,
	within: number | undefined
): string | undefined {
	sides =
		index === undefined
			? undefined
			: {
					expected: { at: index.at, count: index.count, index: ref => index.expected(ref) },
					read: { at: index.at, count: index.count, index: ref => index.read(ref) }
				}
	scaledWithin = within

	try {
		return shapesDiffer(expected.shapes, read.shapes, IDENTITY, IDENTITY)
	} finally {
		sides = undefined
		scaledWithin = undefined
	}
}

// The first difference between a slide as the session holds it and as its written page reads, or undefined.
export function slideDiffers(expected: SlideNode, read: SlideNode, name: string, index?: PageJumps, within?: number): string | undefined {
	if (read.name !== name) return `name ${name} read as ${String(read.name)}`
	if (expected.hidden !== read.hidden) return "hidden"
	if (expected.showMasterShapes !== read.showMasterShapes) return "master shapes"
	if (backgroundKind(expected) !== backgroundKind(read)) return "background"

	return pageShapesDiffer(expected, read, index, within)
}

export function notesDiffer(
	expected: SlideNode | undefined,
	read: SlideNode | undefined,
	index?: PageJumps,
	within?: number
): string | undefined {
	if (expected === undefined) return read === undefined || read.shapes.length === 0 ? undefined : "notes"
	if (read === undefined) return expected.shapes.length === 0 ? undefined : "notes"

	const differs = pageShapesDiffer(expected, read, index, within)

	return differs === undefined ? undefined : `notes ${differs}`
}
