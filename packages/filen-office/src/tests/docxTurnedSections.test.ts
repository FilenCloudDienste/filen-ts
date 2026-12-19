import { describe, expect, it } from "vitest"
import {
	DocumentLayout,
	OBJECT_FLOATS,
	Region,
	TURN_FLOATS,
	TURN_INTS,
	TurnFlag,
	TurnInt,
	composeTurns,
	objectTurnsOf,
	turnAngleOf,
	turnMatrix,
	turnMatrixAt,
	turnRect,
	turnX,
	turnY,
	turnsOf,
	type LayoutOptions,
	type TurnedRect
} from "@filen/office/core/docx"
import { PagedGeometry } from "@filen/office/core/docx/paged"
import { FRAGMENT_INTS, FragmentFlag, HitTester, LINE_FLOATS } from "@filen/office/core/text"
import { layoutCompat, pageGeometry, turnedPageGeometry } from "../core/docx/layout/geometry"
import { OutputMark, PageOutput } from "../core/docx/layout/output"
import { pageObjects } from "../core/docx/layout/turns"
import { NO_SETTINGS } from "../core/docx/model/settings"
import { resolveSection } from "../core/docx/styles/resolve"
import { buildDocx, type SyntheticDocx } from "./docxSynthetic"
import { layOut, pageLines } from "./layoutFixtures"
import { editedLayout } from "./pagedFixtures"

// Letter paper (816 x 1056 px) with margins 1 in at the top, 0.5 in at the bottom, 1.5 in left, 0.75 in right.
const MARGINS = '<w:pgMar w:top="1440" w:right="1080" w:bottom="720" w:left="2160" w:header="720" w:footer="720" w:gutter="0"/>'

function section(direction?: string, type?: string, header = ""): string {
	return (
		`<w:sectPr>${header}${type === undefined ? "" : `<w:type w:val="${type}"/>`}<w:pgSz w:w="12240" w:h="15840"/>${MARGINS}` +
		`${direction === undefined ? "" : `<w:textDirection w:val="${direction}"/>`}</w:sectPr>`
	)
}

function p(text: string, pPr = ""): string {
	return `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

async function layout(spec: SyntheticDocx, options: LayoutOptions = {}): Promise<DocumentLayout> {
	return layOut(buildDocx(spec), options)
}

function turns(result: DocumentLayout, index: number): { angle: number; box: number[]; lines: [number, number] }[] {
	const page = result.pages[index]
	const out: { angle: number; box: number[]; lines: [number, number] }[] = []

	for (let t = 0; t < (page?.turnCount ?? 0); t++) {
		const f = t * TURN_FLOATS
		const i = t * TURN_INTS

		out.push({
			angle: page?.turnInts[i + TurnInt.ANGLE] ?? 0,
			box: Array.from(page?.turnFloats.subarray(f, f + 4) ?? []),
			lines: [page?.turnInts[i + TurnInt.LINE_FROM] ?? 0, page?.turnInts[i + TurnInt.LINE_TO] ?? 0]
		})
	}

	return out
}

const LONG = "the quick brown fox jumps over the lazy dog and keeps on running far past the edge of the field "

describe("turned page geometry", () => {
	const compat = layoutCompat(NO_SETTINGS)
	const props = resolveSection({
		pageSize: { width: 12240, height: 15840 },
		pageMargins: { top: 1440, right: 1080, bottom: 720, left: 2160, header: 720, footer: 720, gutter: 0 }
	})
	const page = pageGeometry(props, compat, true)

	it("turns the page's text area into a frame as wide as the page is tall", () => {
		const down = turnedPageGeometry(page, props, 90, 96, 1056 - 48)

		// The frame's left margin is the page's top, its top the page's right, its bottom the page's left.
		expect(down).toMatchObject({ width: 1056, height: 816, left: 96, right: 48, top: 72, bottom: 816 - 144 })
		expect(down.columnWidths).toEqual([1056 - 96 - 48])

		const up = turnedPageGeometry(page, props, 270, 96, 1056 - 48)

		// Turned the other way: its left margin is the page's bottom, its top the page's left.
		expect(up).toMatchObject({ width: 1056, height: 816, left: 48, right: 96, top: 144, bottom: 816 - 72 })
	})

	it("maps the frame's corners onto the page's text area", () => {
		const down = turnedPageGeometry(page, props, 90, 96, 1056 - 48)
		const m = turnMatrix(90, 0, 0, 816, 1056)

		// The first line starts at the text area's top right corner.
		expect(turnX(m, down.left, down.top)).toBe(816 - 72)
		expect(turnX(m, down.left, down.bottom)).toBe(144)
	})
})

describe("sections whose text runs sideways", () => {
	it("lays a tbRl section's body out along the page's height and turns it onto the page", async () => {
		const result = await layout({ body: p(LONG.repeat(3)) + section("tbRl") })
		const list = turns(result, 0)
		const lines = pageLines(result, 0)

		expect(result.pages[0]?.width).toBeCloseTo(816, 0)
		expect(result.pages[0]?.height).toBeCloseTo(1056, 0)
		expect(list).toHaveLength(1)
		expect(list[0]?.angle).toBe(90)
		expect(list[0]?.box).toEqual([0, 0, 816, 1056])
		expect(list[0]?.lines).toEqual([0, lines.length])
		// Lines run the text area's height (1056 - 96 - 48 px), wider than the page's text width (816 - 144 - 72).
		expect(Math.max(...lines.map(line => line.width))).toBeGreaterThan(816 - 216)

		for (const line of lines) {
			expect(line.x).toBeGreaterThanOrEqual(96 - 0.5)
			expect(line.x + line.width).toBeLessThanOrEqual(1056 - 48 + 0.5)
		}

		// In the frame lines follow each other downwards from the page's right margin: on the page right to left.
		expect(lines[0]?.top).toBeCloseTo(72, 0)
		expect(lines[1]?.top ?? 0).toBeGreaterThan(lines[0]?.top ?? 0)
	})

	it("breaks pages where the frame's room for lines (the page's text width) runs out", async () => {
		const body = Array.from({ length: 100 }, (_, k) => p(`paragraph ${k}`)).join("")
		const horizontal = await layout({ body: body + section() })
		const vertical = await layout({ body: body + section("tbRl") })
		const perPage = (result: DocumentLayout): number => pageLines(result, 0).filter(line => line.region === Region.BODY).length

		// The text area is 816 - 216 = 600 px wide and 1056 - 144 = 912 px tall.
		expect(perPage(vertical)).toBeLessThan(perPage(horizontal))
		expect(perPage(vertical) / perPage(horizontal)).toBeCloseTo(600 / 912, 1)
		expect(vertical.pages.length).toBeGreaterThan(horizontal.pages.length)

		for (let k = 0; k < vertical.pages.length; k++) expect(turns(vertical, k)).toHaveLength(1)
	})

	it("stands East Asian characters upright in a tbRl section", async () => {
		const result = await layout({ body: p("縦書きの文章 with Latin") + section("tbRl") })
		const page = result.pages[0]
		let upright = 0

		for (let f = 0; f < (page?.text.fragmentCount ?? 0); f++)
			if (((page?.text.fragmentInts[f * FRAGMENT_INTS + 3] ?? 0) & FragmentFlag.UPRIGHT) !== 0) upright++

		expect(upright).toBe(6)
	})

	it("turns a btLr section the other way without standing characters upright", async () => {
		const result = await layout({ body: p("縦書き bottom to top") + section("btLr") })
		const page = result.pages[0]
		let upright = 0

		for (let f = 0; f < (page?.text.fragmentCount ?? 0); f++)
			if (((page?.text.fragmentInts[f * FRAGMENT_INTS + 3] ?? 0) & FragmentFlag.UPRIGHT) !== 0) upright++

		expect(turns(result, 0)[0]?.angle).toBe(270)
		expect(upright).toBe(0)
		// Turned by 270 the frame's left margin is the page's bottom one (0.5 in).
		expect(pageLines(result, 0)[0]?.x).toBeCloseTo(48, 0)
	})

	it("follows lines left to right in a tbLrV section", async () => {
		const result = await layout({ body: p(LONG.repeat(3)) + section("tbLrV") })
		const lines = pageLines(result, 0)

		expect(turns(result, 0)[0]?.angle).toBe(90)
		// Mirrored across the frame's band: the first line at its bottom (the page's left margin).
		expect(lines[0]?.bottom).toBeCloseTo(816 - 144, 0)
		expect(lines[1]?.top ?? 0).toBeLessThan(lines[0]?.top ?? 0)
	})

	it("keeps the header horizontal and starts the text area below it", async () => {
		const header = '<w:headerReference w:type="default" r:id="rIdH"/>'
		const tall = Array.from({ length: 8 }, (_, k) => p(`header ${k}`)).join("")
		const result = await layout({ body: p(LONG.repeat(3)) + section("tbRl", undefined, header), headers: { rIdH: tall } })
		const list = turns(result, 0)
		const lines = pageLines(result, 0)
		const headerLines = lines.filter(line => line.region === Region.HEADER)
		const body = lines.slice(list[0]?.lines[0] ?? 0, list[0]?.lines[1] ?? 0)
		const headerBottom = Math.max(...headerLines.map(line => line.bottom))

		expect(headerLines).toHaveLength(8)
		expect(body.every(line => line.region === Region.BODY)).toBe(true)
		// The header runs past the 1 in top margin: the body's lines (along the page's height) start below it.
		expect(headerBottom).toBeGreaterThan(96)
		expect(Math.min(...body.map(line => line.x))).toBeGreaterThanOrEqual(headerBottom - 0.5)
	})

	it("starts a page for a continuous section whose text runs the other way", async () => {
		const result = await layout({
			body: `<w:p><w:pPr>${section()}</w:pPr><w:r><w:t>horizontal</w:t></w:r></w:p>` + p("vertical") + section("tbRl", "continuous")
		})

		expect(result.pages).toHaveLength(2)
		expect(turns(result, 0)).toHaveLength(0)
		expect(turns(result, 1)).toHaveLength(1)
		expect(pageLines(result, 1)[0]?.text).toBe("vertical")
	})

	it("puts the caret across the turned text and finds positions by page points", async () => {
		const edited = await editedLayout(buildDocx({ body: p("alpha bravo charlie") + section("tbRl") }))
		const geometry = new PagedGeometry(
			edited.story,
			edited.index,
			{ page: index => edited.layout.pages[index] },
			new HitTester(edited.layout.styles)
		)
		let pos = -1

		edited.session.state.doc.descendants((node, at) => {
			const offset = node.isText ? (node.text ?? "").indexOf("bravo") : -1

			if (pos < 0 && offset >= 0) pos = at + offset

			return pos < 0
		})

		const caret = geometry.locate(pos, 1)

		expect(caret?.turn).toBe(90)
		// The first line stands at the text area's right edge (0.75 in from the page's), running down from the top.
		expect(caret?.x ?? 0).toBeGreaterThan(816 - 72 - 40)
		expect(caret?.x ?? 0).toBeLessThanOrEqual(816 - 72 + 0.5)
		expect(caret?.top ?? 0).toBeGreaterThan(96)
		expect(geometry.hitTest(0, (caret?.x ?? 0) + (caret?.width ?? 0) / 2, caret?.top ?? 0)?.pos).toBe(pos)
	})
})

const PICTURE = "http://schemas.openxmlformats.org/drawingml/2006/picture"

// A picture 100 px wide and 50 px tall (952500 x 476250 EMU), inline or anchored by `anchor` (the wp:anchor's
// position and wrapping).
function picture(anchor?: string): string {
	const graphic =
		`<wp:extent cx="952500" cy="476250"/><wp:docPr id="1" name="d"/><a:graphic><a:graphicData uri="${PICTURE}">` +
		'<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill/>' +
		'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic>'

	return anchor === undefined
		? `<w:r><w:drawing><wp:inline>${graphic}</wp:inline></w:drawing></w:r>`
		: `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>${anchor}${graphic}</wp:anchor></w:drawing></w:r>`
}

// Placed 1 in from the page's left and 2 in from its top, the text wrapping around its box.
const ON_PAGE =
	'<wp:positionH relativeFrom="page"><wp:posOffset>914400</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>1828800</wp:posOffset></wp:positionV>'

// A horizontal text box 2 in wide and 1 in tall, 1 in from the page's left and 2 in from its top; `runs` in place of
// `text`'s run, `insets` its bodyPr insets.
function textBox(
	text: string,
	vert = "horz",
	runs = `<w:r><w:t>${text}</w:t></w:r>`,
	insets = 'lIns="0" tIns="0" rIns="0" bIns="0"'
): string {
	return (
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>' +
		`${ON_PAGE}<wp:extent cx="1828800" cy="914400"/><wp:wrapNone/><wp:docPr id="2" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">` +
		'<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
		`<wps:txbx><w:txbxContent><w:p>${runs}</w:p></w:txbxContent></wps:txbx>` +
		`<wps:bodyPr vert="${vert}" ${insets}/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
	)
}

// The box line `line` of page `index` covers on the page, drawn through its turns.
function lineOnPage(result: DocumentLayout, index: number, line: number): TurnedRect {
	const page = result.pages[index]
	const lines = pageLines(result, index)
	const info = lines[line]
	const out: TurnedRect = { x: info?.x ?? 0, y: info?.top ?? 0, width: info?.width ?? 0, height: (info?.bottom ?? 0) - (info?.top ?? 0) }
	const turn = page === undefined ? -1 : (turnsOf(page.turnCount, page.turnInts, lines.length, TurnInt.LINE_FROM)?.[line] ?? -1)

	return page === undefined || turn < 0
		? out
		: turnRect(turnMatrixAt(page.turnFloats, page.turnInts, turn), out.x, out.y, out.width, out.height, out)
}

function overlap(a: TurnedRect, b: TurnedRect): number {
	return (
		Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
		Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
	)
}

// The page's objects with their boxes on the page and the turn each is drawn through.
function objectsOnPage(result: DocumentLayout, index: number): { box: TurnedRect; turn: number }[] {
	const page = result.pages[index]

	if (page === undefined) return []

	const { count, floats, lines } = pageObjects(page, result.objects)
	const turns = objectTurnsOf(page.turnCount, page.turnInts, page.text.lineCount, page.objectCount, lines)
	const out: { box: TurnedRect; turn: number }[] = []

	for (let o = 0; o < count; o++) {
		const f = o * OBJECT_FLOATS

		out.push({
			box: { x: floats[f] ?? 0, y: floats[f + 1] ?? 0, width: floats[f + 2] ?? 0, height: floats[f + 3] ?? 0 },
			turn: turns?.[o] ?? -1
		})
	}

	return out
}

describe("objects on a sideways page", () => {
	it("stands an inline picture upright, its height along the line and its width across it", async () => {
		const result = await layout({
			body:
				`<w:p><w:r><w:t xml:space="preserve">before </w:t></w:r>${picture()}<w:r><w:t xml:space="preserve"> after</w:t></w:r></w:p>` +
				section("tbRl")
		})
		const [object] = objectsOnPage(result, 0)
		const lines = pageLines(result, 0)

		expect(object?.turn).toBe(-1)
		expect(object?.box.width).toBeCloseTo(100, 0)
		expect(object?.box.height).toBeCloseTo(50, 0)
		// The line holding it is at least as thick across as the picture is wide, and the picture lies on it.
		expect((lines[0]?.bottom ?? 0) - (lines[0]?.top ?? 0)).toBeGreaterThanOrEqual(100 - 0.5)
		expect(overlap(lineOnPage(result, 0, 0), object?.box ?? { x: 0, y: 0, width: 0, height: 0 })).toBeCloseTo(100 * 50, -1)
		// Within the first line's column, at the page's right margin.
		expect((object?.box.x ?? 0) + (object?.box.width ?? 0)).toBeLessThanOrEqual(816 - 72 + 0.5)
	})

	it("places a float positioned on the page where the page puts it, upright, the text wrapping around its box", async () => {
		const anchor = `${ON_PAGE}<wp:extent cx="952500" cy="476250"/><wp:wrapSquare wrapText="bothSides"/>`
		const result = await layout({ body: `<w:p>${picture(anchor)}<w:r><w:t>${LONG.repeat(90)}</w:t></w:r></w:p>` + section("tbRl") })
		const page = result.pages[0]
		const [object] = objectsOnPage(result, 0)

		expect(object?.turn).toBe(-1)
		expect(object?.box).toEqual({ x: 96, y: 192, width: expect.closeTo(100, 0), height: expect.closeTo(50, 0) })
		// The page turn draws none of the placed objects.
		expect(page?.turnInts[TurnInt.OBJECT_FROM]).toBe(page?.turnInts[TurnInt.OBJECT_TO])

		const box = object?.box ?? { x: 0, y: 0, width: 0, height: 0 }
		const lines = pageLines(result, 0)

		// The body's lines pass beside it, none over it; some run alongside it.
		for (let line = 0; line < lines.length; line++) expect(overlap(lineOnPage(result, 0, line), box)).toBeLessThan(1)

		expect(
			lines.some((_, line) => {
				const rect = lineOnPage(result, 0, line)

				return rect.x < box.x + box.width && rect.x + rect.width > box.x
			})
		).toBe(true)
	})

	it("keeps a page-positioned float in place in a tbLrV section, whose lines are mirrored", async () => {
		const anchor = `${ON_PAGE}<wp:extent cx="952500" cy="476250"/><wp:wrapNone/>`
		const result = await layout({ body: `<w:p>${picture(anchor)}<w:r><w:t>text</w:t></w:r></w:p>` + section("tbLrV") })

		expect(objectsOnPage(result, 0)[0]?.box).toMatchObject({ x: 96, y: 192 })
	})

	it("draws a horizontal text box's text upright inside its box", async () => {
		const result = await layout({ body: `<w:p>${textBox("boxed words")}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbRl") })
		const page = result.pages[0]
		const lines = pageLines(result, 0)
		const boxed = lines.findIndex(line => line.text.includes("boxed"))
		const list = turns(result, 0)
		const turn = turnsOf(page?.turnCount ?? 0, page?.turnInts, lines.length, TurnInt.LINE_FROM)?.[boxed] ?? -1

		// The box's own turn (270 in the page's frame) lies in the page turn: together they leave its text upright.
		expect(list).toHaveLength(2)
		expect(page?.turnInts[turn * TURN_INTS + TurnInt.PARENT]).toBe(1)
		expect(turnAngleOf(turnMatrixAt(page?.turnFloats ?? [], page?.turnInts ?? [], turn))).toBe(0)

		const rect = lineOnPage(result, 0, boxed)

		expect(rect.x).toBeGreaterThanOrEqual(96 - 0.5)
		expect(rect.x + rect.width).toBeLessThanOrEqual(96 + 192 + 0.5)
		expect(rect.y).toBeGreaterThanOrEqual(192 - 0.5)
		expect(rect.y + rect.height).toBeLessThanOrEqual(192 + 96 + 0.5)
		// Its lines run left to right on the page: wider than tall.
		expect(rect.width).toBeGreaterThan(rect.height)
		expect(objectsOnPage(result, 0)[0]?.box).toMatchObject({
			x: 96,
			y: 192,
			width: expect.closeTo(192, 0),
			height: expect.closeTo(96, 0)
		})
	})

	it("stands an inline picture of a footnote upright", async () => {
		const result = await layout({
			body: '<w:p><w:r><w:t>noted</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' + section("tbRl"),
			footnotes: `<w:footnote w:id="1"><w:p>${picture()}</w:p></w:footnote>`
		})
		const [object] = objectsOnPage(result, 0)

		expect(object?.turn).toBe(-1)
		expect(object?.box.width).toBeCloseTo(100, 0)
		expect(object?.box.height).toBeCloseTo(50, 0)
		// Within the page.
		expect(object?.box.x ?? -1).toBeGreaterThanOrEqual(0)
		expect((object?.box.y ?? 0) + (object?.box.height ?? 0)).toBeLessThanOrEqual(1056)
	})

	it("lays an eaVert text box out with the page's turn alone", async () => {
		const result = await layout({ body: `<w:p>${textBox("縦の箱", "eaVert")}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbRl") })
		const lines = pageLines(result, 0)
		const boxed = lines.findIndex(line => line.text.includes("縦"))
		const rect = lineOnPage(result, 0, boxed)

		expect(turns(result, 0)).toHaveLength(1)
		// Top to bottom down the box's right edge.
		expect(rect.height).toBeGreaterThan(rect.width)
		expect(rect.x + rect.width).toBeLessThanOrEqual(96 + 192 + 0.5)
		expect(rect.y).toBeGreaterThanOrEqual(192 - 0.5)
	})
})

// Lines of page `index` whose text includes `needle`, as the page shows them.
function boxLines(result: DocumentLayout, index: number, needle: string): TurnedRect[] {
	return pageLines(result, index)
		.map((line, at) => ({ line, at }))
		.filter(({ line }) => line.text.includes(needle))
		.map(({ at }) => lineOnPage(result, index, at))
}

function uprightCount(result: DocumentLayout, index: number): number {
	const page = result.pages[index]
	let upright = 0

	for (let f = 0; f < (page?.text.fragmentCount ?? 0); f++)
		if (((page?.text.fragmentInts[f * FRAGMENT_INTS + 3] ?? 0) & FragmentFlag.UPRIGHT) !== 0) upright++

	return upright
}

const VERTICAL = "縦書きの文章です縦書きの文章です縦書きの文章です"

describe("text boxes running a sideways page's way", () => {
	it("stands an inline picture of an eaVert box upright, its own size on the page", async () => {
		const result = await layout({
			body: `<w:p>${textBox("", "eaVert", picture())}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbRl")
		})
		const pictures = objectsOnPage(result, 0).filter(object => Math.abs(object.box.width - 192) > 1)

		expect(pictures).toHaveLength(1)
		expect(pictures[0]?.turn).toBe(-1)
		expect(pictures[0]?.box.width).toBeCloseTo(100, 0)
		expect(pictures[0]?.box.height).toBeCloseTo(50, 0)
	})

	it("keeps a float of an eaVert box its own size on the page", async () => {
		const inBox =
			'<wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
			'<wp:extent cx="952500" cy="476250"/><wp:wrapNone/>'
		const result = await layout({
			body: `<w:p>${textBox("", "eaVert", picture(inBox))}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbRl")
		})
		const pictures = objectsOnPage(result, 0).filter(object => Math.abs(object.box.width - 192) > 1)

		expect(pictures).toHaveLength(1)
		expect(pictures[0]?.box.width).toBeCloseTo(100, 0)
		expect(pictures[0]?.box.height).toBeCloseTo(50, 0)
	})

	it("runs an eaVert box's lines right to left in a tbLrV section", async () => {
		const lines = boxLines(
			await layout({ body: `<w:p>${textBox(VERTICAL, "eaVert")}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbLrV") }),
			0,
			"縦"
		)

		expect(lines.length).toBeGreaterThan(1)
		expect(lines[1]?.x ?? 0).toBeLessThan(lines[0]?.x ?? 0)
		expect((lines[0]?.x ?? 0) + (lines[0]?.width ?? 0)).toBeCloseTo(96 + 192, 0)
	})

	it("runs a mongolianVert box's lines left to right in a tbRl section", async () => {
		const result = await layout({
			body: `<w:p>${textBox(VERTICAL, "mongolianVert")}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbRl")
		})
		const lines = boxLines(result, 0, "縦")

		expect(lines.length).toBeGreaterThan(1)
		expect(lines[1]?.x ?? 0).toBeGreaterThan(lines[0]?.x ?? 0)
		expect(lines[0]?.x ?? 0).toBeCloseTo(96, 0)
		expect(uprightCount(result, 0)).toBeGreaterThan(0)
	})

	it("stands an eaVert box's East Asian characters upright in a btLr section", async () => {
		const result = await layout({ body: `<w:p>${textBox("縦書き", "eaVert")}<w:r><w:t>body</w:t></w:r></w:p>` + section("btLr") })

		expect(uprightCount(result, 0)).toBe(3)
	})

	it("leaves a vert box's East Asian characters lying with its lines in a tbRl section", async () => {
		const result = await layout({ body: `<w:p>${textBox("縦書き", "vert")}<w:r><w:t>body</w:t></w:r></w:p>` + section("tbRl") })

		expect(uprightCount(result, 0)).toBe(0)
		expect(boxLines(result, 0, "縦")).toHaveLength(1)
	})

	it("takes an eaVert box's insets from the sides the page shows in a tbLrV section", async () => {
		// 0.5 in on the box's right, where its first line stands.
		const insets = 'lIns="0" tIns="0" rIns="457200" bIns="0"'

		for (const direction of ["tbRl", "tbLrV"]) {
			const result = await layout({
				body: `<w:p>${textBox("縦書き", "eaVert", undefined, insets)}<w:r><w:t>body</w:t></w:r></w:p>` + section(direction)
			})
			const [line] = boxLines(result, 0, "縦")

			expect((line?.x ?? 0) + (line?.width ?? 0)).toBeCloseTo(96 + 192 - 48, 0)
		}
	})

	it("keeps a float's left distance on the page's left in a tbLrV section", async () => {
		// 1 in from the text on its left, none on its right.
		const anchor = `${ON_PAGE}<wp:extent cx="952500" cy="476250"/><wp:wrapTopAndBottom/>`
		const float = picture(anchor).replace('distL="0"', 'distL="914400"')

		for (const direction of ["tbRl", "tbLrV"]) {
			const result = await layout({ body: `<w:p>${float}<w:r><w:t>${LONG.repeat(90)}</w:t></w:r></w:p>` + section(direction) })
			const box = objectsOnPage(result, 0)[0]?.box ?? { x: 0, y: 0, width: 0, height: 0 }
			const rects = pageLines(result, 0).map((_, line) => lineOnPage(result, 0, line))
			const left = Math.max(...rects.filter(rect => rect.x + rect.width <= box.x + 0.5).map(rect => rect.x + rect.width))
			const right = Math.min(...rects.filter(rect => rect.x >= box.x + box.width - 0.5).map(rect => rect.x))

			expect(box.x - left).toBeGreaterThanOrEqual(96 - 0.5)
			expect(right - (box.x + box.width)).toBeLessThan(48)
		}
	})

	it("keeps a page-positioned float of a box whose lines run the other way than the section's in place", async () => {
		// 100 x 50 px, 1.5 in from the page's left and 2.5 in from its top: inside the box, off its corner.
		const onPage =
			'<wp:positionH relativeFrom="page"><wp:posOffset>1371600</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>2286000</wp:posOffset></wp:positionV>' +
			'<wp:extent cx="952500" cy="476250"/><wp:wrapNone/>'

		for (const [vert, direction] of [
			["mongolianVert", "tbRl"],
			["eaVert", "tbLrV"]
		] as const) {
			const result = await layout({
				body: `<w:p>${textBox("", vert, picture(onPage))}<w:r><w:t>body</w:t></w:r></w:p>` + section(direction)
			})
			const pictures = objectsOnPage(result, 0).filter(object => Math.abs(object.box.width - 192) > 1)

			expect(pictures).toHaveLength(1)
			expect(pictures[0]?.box).toEqual({
				x: expect.closeTo(144, 0),
				y: expect.closeTo(240, 0),
				width: expect.closeTo(100, 0),
				height: expect.closeTo(50, 0)
			})
		}
	})
})

describe("wrap polygons on a sideways page", () => {
	// The picture's upper left half (on the page) wraps the text; its lower right half lets text through.
	const POLYGON =
		'<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon edited="1"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/>' +
		'<wp:lineTo x="0" y="21600"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>'

	it("wraps the text around the polygon as the page shows it, whichever way the lines follow each other", async () => {
		const anchor = `${ON_PAGE}<wp:extent cx="952500" cy="476250"/>${POLYGON}`

		for (const direction of ["tbRl", "btLr", "tbLrV"]) {
			// Justified: every line's part fills the room the polygon leaves it.
			const result = await layout({
				body:
					`<w:p><w:pPr><w:jc w:val="both"/></w:pPr>${picture(anchor)}<w:r><w:t>${LONG.repeat(90)}</w:t></w:r></w:p>` +
					section(direction)
			})
			const box = objectsOnPage(result, 0)[0]?.box ?? { x: 0, y: 0, width: 0, height: 0 }
			const rects = pageLines(result, 0).map((_, line) => lineOnPage(result, 0, line))
			// Where a line's part over the picture comes nearest its upper left corner, as fractions of its size: the
			// line crosses the wrapped half when they add up to less than 1, and wraps more than the polygon when well
			// over 1.
			const reach = rects
				.filter(rect => overlap(rect, box) > 1)
				.map(rect => (Math.max(rect.x, box.x) - box.x) / box.width + (Math.max(rect.y, box.y) - box.y) / box.height)

			expect(box).toMatchObject({ x: 96, y: 192 })
			expect(reach.length).toBeGreaterThan(0)
			expect(Math.min(...reach)).toBeGreaterThanOrEqual(1 - 0.05)
			expect(Math.max(...reach)).toBeLessThan(1 + 0.15)
		}
	})
})

describe("tables on a sideways page", () => {
	const GRID = '<w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>'

	it("lays cells running the section's way, or the opposite way, out with the page's turn", async () => {
		const cell = (text: string, direction: string): string =>
			`<w:tc><w:tcPr><w:textDirection w:val="${direction}"/></w:tcPr><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
		const result = await layout({
			body:
				`<w:tbl><w:tblPr/>${GRID}<w:tr>${cell("same way", "tbRl")}${cell("other way", "btLr")}</w:tr></w:tbl>` +
				p("after") +
				section("tbRl")
		})
		const lines = pageLines(result, 0)

		expect(turns(result, 0)).toHaveLength(1)

		// Both read top to bottom, inside the text area.
		for (const text of ["same way", "other way"]) {
			const rect = lineOnPage(
				result,
				0,
				lines.findIndex(line => line.text.includes(text))
			)

			expect(rect.height).toBeGreaterThan(rect.width)
			expect(rect.y).toBeGreaterThanOrEqual(96 - 0.5)
			expect(rect.x + rect.width).toBeLessThanOrEqual(816 - 72 + 0.5)
		}
	})

	it("cuts an exact-height row's cells where the page shows them in a tbLrV section", async () => {
		const row = `<w:tr><w:trPr><w:trHeight w:val="1440" w:hRule="exact"/></w:trPr><w:tc><w:p><w:r><w:t>${LONG.repeat(4)}</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr>`
		const result = await layout({ body: `<w:tbl><w:tblPr/>${GRID}${row}</w:tbl>` + p("after") + section("tbLrV") })
		const page = result.pages[0]
		const clip = {
			x: page?.clipFloats[0] ?? 0,
			y: page?.clipFloats[1] ?? 0,
			width: page?.clipFloats[2] ?? 0,
			height: page?.clipFloats[3] ?? 0
		}
		const first = pageLines(result, 0).findIndex(line => line.text.startsWith("the quick"))

		// One clip per cell; the first cell's.
		expect(page?.clipCount).toBe(2)
		// The row is 1 in across the lines: on the page a band 1 in wide, along the text area's height, at the left.
		expect(clip.width).toBeCloseTo(96, 0)
		expect(clip.x).toBeCloseTo(144, 0)
		// The first line of the cell lies inside its clip.
		expect(overlap(lineOnPage(result, 0, first), clip)).toBeGreaterThan(0)
	})
})

describe("headers and footers of a sideways page", () => {
	it("wraps the body around a header float with square wrapping", async () => {
		const header = '<w:headerReference w:type="default" r:id="rIdH"/>'
		// 2 in down the page, well into the body's text area.
		const anchor = `${ON_PAGE}<wp:extent cx="952500" cy="476250"/><wp:wrapSquare wrapText="bothSides"/>`
		const result = await layout({
			body: p(LONG.repeat(12)) + section("tbRl", undefined, header),
			headers: { rIdH: `<w:p>${picture(anchor)}</w:p>` }
		})
		const box = objectsOnPage(result, 0)[0]?.box ?? { x: 0, y: 0, width: 0, height: 0 }
		const lines = pageLines(result, 0)

		expect(box).toMatchObject({ x: 96, y: 192 })

		for (let line = 0; line < lines.length; line++)
			if (lines[line]?.region === Region.BODY) expect(overlap(lineOnPage(result, 0, line), box)).toBeLessThan(1)
	})

	it("keeps the body turned when a header showing the page count is laid out again", async () => {
		const header = '<w:headerReference w:type="default" r:id="rIdH"/>'
		const body = Array.from({ length: 60 }, (_, k) => p(`paragraph ${k} ${LONG}`)).join("")
		const result = await layout({
			body: body + section("tbRl", undefined, header),
			headers: {
				rIdH: '<w:p><w:r><w:t xml:space="preserve">page of </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>'
			}
		})

		expect(result.pages.length).toBeGreaterThan(1)

		for (let index = 0; index < result.pages.length; index++) {
			const page = result.pages[index]
			const lines = pageLines(result, index)
			const list = turns(result, index)

			expect(lines.find(line => line.region === Region.HEADER)?.text).toBe(`page of ${result.pages.length}`)
			expect(list).toHaveLength(1)
			expect(list[0]?.box).toEqual([0, 0, 816, 1056])
			expect((page?.turnInts[TurnInt.FLAGS] ?? 0) & TurnFlag.UPRIGHT_OBJECTS).toBe(TurnFlag.UPRIGHT_OBJECTS)
			// The turn draws the body, not the header appended after it.
			expect(lines.slice(list[0]?.lines[0] ?? 0, list[0]?.lines[1] ?? 0).every(line => line.region === Region.BODY)).toBe(true)
			expect(lines.filter(line => line.region === Region.BODY)).toHaveLength((list[0]?.lines[1] ?? 0) - (list[0]?.lines[0] ?? 0))
		}
	})
})

describe("nested turns", () => {
	it("composes a turn with the frame it lies in", () => {
		const page = turnMatrix(90, 0, 0, 816, 1056)
		const box = turnMatrix(270, 100, 200, 50, 80)
		const both = composeTurns(page, box)

		expect(turnAngleOf(both)).toBe(0)
		// The box's corner of the frame (its local origin) lands where the page turn puts that point of the frame.
		expect(turnX(both, 100, 200)).toBeCloseTo(turnX(page, turnX(box, 100, 200), turnY(box, 100, 200)))
		expect(turnAngleOf(turnMatrix(180, 0, 0, 10, 10))).toBe(180)
		// Upside down about the box's centre.
		expect([turnX(turnMatrix(180, 10, 20, 30, 40), 10, 20), turnY(turnMatrix(180, 10, 20, 30, 40), 10, 20)]).toEqual([40, 60])
	})

	it("draws each line through the innermost turn holding it, and its frames", () => {
		const output = new PageOutput()
		const outer = output.mark(new OutputMark())

		output.text.addLine(0, 10, 8, 0, 50, 0, 0, 0, 0)

		const inner = output.mark(new OutputMark())

		output.text.addLine(20, 10, 28, 0, 50, 0, 0, 0, 0)
		output.addClip(0, 20, 50, 10, 1, 2, 0, 0)
		output.addTurn(270, 0, 20, 10, 50, inner)
		output.addTurn(90, 0, 0, 816, 1056, outer)

		const lines = turnsOf(output.turnCount, output.turnInts, 2, TurnInt.LINE_FROM)

		expect(Array.from(lines ?? [])).toEqual([1, 0])
		expect(output.turnInts[TurnInt.PARENT]).toBe(1)
		expect(output.turnInts[TURN_INTS + TurnInt.PARENT]).toBe(-1)
		expect(turnMatrixAt(output.turnFloats, output.turnInts, 0)).toEqual(
			composeTurns(turnMatrix(90, 0, 0, 816, 1056), turnMatrix(270, 0, 20, 10, 50))
		)

		// Taking the outer turn back leaves the inner one in the page's frame.
		output.rollback(Object.assign(output.mark(new OutputMark()), { turns: 1 }))

		expect(output.turnCount).toBe(1)
		expect(output.turnInts[TurnInt.PARENT]).toBe(-1)
	})

	it("mirrors a turn within the band whole, its clip and lines moving with it", () => {
		const output = new PageOutput()
		const from = output.mark(new OutputMark())

		output.text.addLine(0, 10, 8, 0, 50, 0, 0, 0, 0)

		const inner = output.mark(new OutputMark())

		output.text.addLine(30, 10, 38, 0, 50, 0, 0, 0, 0)
		output.addClip(0, 30, 50, 10, 1, 2, 0, 0)
		output.addTurn(270, 0, 30, 50, 10, inner)
		output.mirrorSince(from, 0, 100)

		const lines = pageLinesOf(output)

		// The page's line mirrored (0..10 to 90..100), the turn's box 30..40 to 60..70 with its line and clip.
		expect(lines).toEqual([90, 60])
		expect(output.turnFloats[1]).toBe(60)
		expect(output.clipFloats[1]).toBe(60)
	})
})

describe("appended turns", () => {
	it("keeps a clip laid out in a turn of the appended output in that turn's frame", () => {
		const note = new PageOutput()
		const inner = note.mark(new OutputMark())

		note.text.addLine(30, 10, 38, 0, 50, 0, 0, 0, 0)
		note.addClip(0, 30, 50, 10, 0, 1, 0, 0)
		note.addTurn(270, 0, 30, 50, 10, inner)

		const page = new PageOutput()
		const from = page.mark(new OutputMark())

		page.text.addLine(0, 10, 8, 0, 50, 0, 0, 0, 0)
		page.append(note, 5, 100)
		page.addTurn(90, 0, 0, 816, 1056, from)
		page.toPage(1, from)

		const expected = turnRect(composeTurns(turnMatrix(90, 0, 0, 816, 1056), turnMatrix(270, 5, 130, 50, 10)), 5, 130, 50, 10, {
			x: 0,
			y: 0,
			width: 0,
			height: 0
		})

		expect(Array.from(page.clipFloats.subarray(0, 4))).toEqual([expected.x, expected.y, expected.width, expected.height])
	})
})

function pageLinesOf(output: PageOutput): number[] {
	const out: number[] = []

	for (let line = 0; line < output.text.lineCount; line++) out.push(output.text.lineFloats[line * LINE_FLOATS] ?? 0)

	return out
}
