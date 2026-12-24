import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { TURN_FLOATS, TurnInt, WARP, turnMatrixAt, turnRect, turnsOf, type DocumentLayout, type TurnedRect } from "@filen/office/core/docx"
import { Region } from "../core/docx/layout/index"
import { buildDocx } from "./docxSynthetic"
import { layOut, pageLines } from "./layoutFixtures"
import { editedLayout, pageDigest, savedDigest } from "./pagedFixtures"

// Where the text of Word shapes lies on the page: anchored to the top, middle or bottom of its shape (wps:bodyPr
// @anchor, VML v-text-anchor), and for the members of groups and canvases inside each member.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const PX = 9525
const LINE = 15.33

interface Member {
	readonly text: string
	readonly off: readonly [number, number]
	readonly ext: readonly [number, number]
	readonly body?: string
	readonly geometry?: string
	readonly xfrm?: string
	readonly hidden?: boolean
	readonly inside?: string
}

const NO_INSETS = 'lIns="0" tIns="0" rIns="0" bIns="0"'

const xfrm = (off: readonly number[], ext: readonly number[], attributes = "", child = ""): string =>
	`<a:xfrm${attributes}><a:off x="${off[0]! * PX}" y="${off[1]! * PX}"/><a:ext cx="${ext[0]! * PX}" cy="${ext[1]! * PX}"/>${child}</a:xfrm>`

// Sizes in px.
function shape({
	text,
	off,
	ext,
	body = NO_INSETS,
	geometry = "rect",
	xfrm: attributes = "",
	hidden = false,
	inside = ""
}: Member): string {
	return (
		`<wps:wsp><wps:cNvPr id="${text.length + 10}" name="s"${hidden ? ' hidden="1"' : ""}/><wps:cNvSpPr/><wps:spPr>${xfrm(off, ext, attributes)}<a:prstGeom prst="${geometry}"><a:avLst/></a:prstGeom></wps:spPr>` +
		`<wps:txbx><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr ${body}>${inside}</wps:bodyPr></wps:wsp>`
	)
}

const childSpace = (off: readonly number[], ext: readonly number[]): string =>
	`<a:chOff x="${off[0]! * PX}" y="${off[1]! * PX}"/><a:chExt cx="${ext[0]! * PX}" cy="${ext[1]! * PX}"/>`

// A drawing at (100, 500) px of the page, `width` by `height` px.
function drawing(uri: string, content: string, width: number, height: number, inline = false): string {
	const graphic = `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/${uri}">${content}</a:graphicData></a:graphic>`
	const extent = `<wp:extent cx="${width * PX}" cy="${height * PX}"/>`
	const placed = inline
		? `<wp:inline>${extent}<wp:effectExtent l="${20 * PX}" t="0" r="${20 * PX}" b="0"/><wp:docPr id="3" name="t"/>${graphic}</wp:inline>`
		: '<wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
			`<wp:positionH relativeFrom="page"><wp:posOffset>${100 * PX}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${500 * PX}</wp:posOffset></wp:positionV>` +
			`${extent}<wp:wrapNone/><wp:docPr id="3" name="t"/>${graphic}</wp:anchor>`

	return `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${placed}</w:drawing></mc:Choice></mc:AlternateContent></w:r></w:p>`
}

const group = (content: string, width: number, height: number, child = childSpace([0, 0], [width, height])): string =>
	`<wpg:wgp xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:cNvGrpSpPr/><wpg:grpSpPr>${xfrm([0, 0], [width, height], "", child)}</wpg:grpSpPr>${content}</wpg:wgp>`

const vmlMember = (text: string, style: string): string =>
	`<v:rect style="position:absolute;${style}"><v:textbox inset="0,0,0,0"><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></v:textbox></v:rect>`

// A VML group of 400 x 200 px in px units, `beside` following it in the same w:pict.
const vmlGroup = (content: string, beside = ""): string =>
	`<w:p><w:r><w:pict><v:group style="width:300pt;height:150pt" coordsize="400,200">${content}</v:group>${beside}</w:pict></w:r></w:p>`

async function layout(body: string, section = SECTION): Promise<DocumentLayout> {
	return layOut(buildDocx({ body: body + section }))
}

interface Placed {
	readonly x: number
	readonly top: number
	readonly bottom: number
}

// The text boxes' lines by their text, in the frame they are laid out in.
function boxLines(result: DocumentLayout): Record<string, Placed> {
	return Object.fromEntries(
		pageLines(result, 0)
			.filter(line => line.region === Region.TEXTBOX)
			.map(line => [line.text, { x: line.x, top: line.top, bottom: line.bottom }])
	)
}

// The boxes the lines cover on the page, through the turns they lie in.
function onPage(result: DocumentLayout): Record<string, TurnedRect> {
	const page = result.pages[0]!
	const lines = pageLines(result, 0)
	const turns = turnsOf(page.turnCount, page.turnInts, lines.length, TurnInt.LINE_FROM)
	const out: Record<string, TurnedRect> = {}

	lines.forEach((line, k) => {
		const turn = turns?.[k] ?? -1
		const rect = { x: line.x, y: line.top, width: line.width, height: line.bottom - line.top }

		if (line.region !== Region.TEXTBOX) return

		out[line.text] =
			turn < 0 ? rect : turnRect(turnMatrixAt(page.turnFloats, page.turnInts, turn), rect.x, rect.y, rect.width, rect.height, rect)
	})

	return out
}

const single = (body: string, inline = false, text = "inside", inside = ""): string =>
	drawing("wordprocessingShape", shape({ text, off: [0, 0], ext: [200, 100], body, inside }), 200, 100, inline)

describe("text anchored in its shape", () => {
	it("starts at the top, in the middle or at the bottom of a shape", async () => {
		const top = async (anchor: string): Promise<number> =>
			boxLines(await layout(single(`${NO_INSETS}${anchor === "" ? "" : ` anchor="${anchor}"`}`)))["inside"]?.top ?? Number.NaN

		expect(await top("")).toBe(500)
		expect(await top("t")).toBe(500)
		expect(await top("ctr")).toBeCloseTo(500 + (100 - LINE) / 2, 1)
		expect(await top("b")).toBeCloseTo(600 - LINE, 1)
	})

	it("keeps text taller than its shape at the top, and inside the insets", async () => {
		const tall = await layout(
			single(`${NO_INSETS} anchor="ctr"`).replace(
				"</w:t></w:r></w:p>",
				`</w:t></w:r></w:p>${"<w:p><w:r><w:t>more</w:t></w:r></w:p>".repeat(9)}`
			)
		)
		const inset = await layout(single(`lIns="0" tIns="${10 * PX}" rIns="0" bIns="${30 * PX}" anchor="b"`))

		expect(boxLines(tall)["inside"]?.top).toBe(500)
		expect(boxLines(inset)["inside"]?.bottom).toBeCloseTo(570, 1)
	})

	it("anchors the text of an inline shape and of sideways text", async () => {
		const inline = await layout(single(`${NO_INSETS} anchor="b"`, true))
		const line = pageLines(inline, 0).find(one => one.region === Region.BODY)
		const down = onPage(await layout(single(`${NO_INSETS} vert="vert" anchor="b"`)))["inside"]
		const up = onPage(await layout(single(`${NO_INSETS} vert="vert270" anchor="ctr"`)))["inside"]

		// The shape stands on the baseline: the text ends there.
		expect(boxLines(inline)["inside"]?.bottom).toBeCloseTo((line?.top ?? 0) + 100, 0)
		// Lines of text running down follow each other from right to left: the last ends at the left edge.
		expect(down?.x).toBeCloseTo(100, 1)
		expect((up?.x ?? 0) + (up?.width ?? 0) / 2).toBeCloseTo(200, 1)
	})

	it("fits WordArt to the whole shape whatever its anchor", async () => {
		const warp = async (anchor: string): Promise<number[]> => {
			const page = (
				await layout(
					single(`${NO_INSETS} anchor="${anchor}"`, false, "inside", '<a:prstTxWarp prst="textPlain"><a:avLst/></a:prstTxWarp>')
				)
			).pages[0]!

			expect(page.turnInts[TurnInt.ANGLE]).toBe(WARP)

			return [...Array.from(page.turnFloats.subarray(0, TURN_FLOATS)), ...Array.from(page.text.lineFloats.subarray(0, 4))]
		}

		expect(await warp("b")).toEqual(await warp("t"))
	})

	it("reads v-text-anchor of a VML shape", async () => {
		const vml = (anchor: string): string =>
			`<w:p><w:r><w:pict><v:shape style="position:absolute;margin-left:0;margin-top:0;width:150pt;height:75pt${anchor}"><v:textbox inset="0,0,0,0"><w:txbxContent><w:p><w:r><w:t>inside</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`
		const top = async (anchor: string): Promise<number> => boxLines(await layout(vml(anchor)))["inside"]?.top ?? Number.NaN
		const start = await top("")

		expect((await top(";v-text-anchor:middle")) - start).toBeCloseTo((await top(";v-text-anchor:bottom")) / 2 - start / 2, 1)
		expect((await top(";v-text-anchor:bottom")) - start).toBeGreaterThan(70)
	})
})

describe("text of grouped shapes", () => {
	it("lies in each member of a group, with the member's own insets, direction and anchor", async () => {
		const result = await layout(
			drawing(
				"wordprocessingGroup",
				group(
					shape({ text: "first", off: [0, 0], ext: [100, 50] }) +
						shape({ text: "second", off: [300, 150], ext: [100, 50], body: `${NO_INSETS} anchor="b"` }) +
						shape({
							text: "third",
							off: [200, 0],
							ext: [100, 100],
							body: `lIns="${10 * PX}" tIns="${20 * PX}" rIns="0" bIns="0"`
						}) +
						shape({ text: "down", off: [0, 100], ext: [50, 100], body: `${NO_INSETS} vert="vert"` }),
					400,
					200
				),
				400,
				200
			)
		)
		const lines = onPage(result)

		expect(lines["first"]).toMatchObject({ x: 100, y: 500 })
		expect(lines["second"]?.x).toBe(400)
		expect(lines["second"]?.y).toBeCloseTo(700 - LINE, 1)
		expect(lines["third"]).toMatchObject({ x: 310, y: 520 })
		// Down the right side of the member.
		expect((lines["down"]?.x ?? 0) + (lines["down"]?.width ?? 0)).toBeCloseTo(150, 1)
		expect(lines["down"]?.y).toBeCloseTo(600, 1)
	})

	it("wraps in a group's only text box at that box's width", async () => {
		const result = await layout(
			drawing("wordprocessingGroup", group(shape({ text: "wraps here", off: [300, 150], ext: [50, 50] }), 400, 200), 400, 200)
		)

		expect(boxLines(result)).toMatchObject({ "wraps ": { x: 400, top: 650 }, here: { x: 400 } })
	})

	it("scales nested groups' child spaces onto the drawing, the text and insets unscaled", async () => {
		// The group's 800 x 400 child space, from (1000, 1000), shows at half size; the nested one doubles its own.
		const nested =
			`<wpg:grpSp><wpg:cNvPr id="9" name="g"/><wpg:cNvGrpSpPr/><wpg:grpSpPr>${xfrm([1400, 1200], [400, 200], "", childSpace([50, 50], [200, 100]))}</wpg:grpSpPr>` +
			`${shape({ text: "nested", off: [150, 100], ext: [100, 50], body: `lIns="${8 * PX}" tIns="0" rIns="0" bIns="0"` })}</wpg:grpSp>`
		const result = await layout(
			drawing(
				"wordprocessingGroup",
				group(
					shape({ text: "outer", off: [1200, 1100], ext: [200, 100] }) + nested,
					400,
					200,
					childSpace([1000, 1000], [800, 400])
				),
				400,
				200
			)
		)
		const lines = boxLines(result)

		expect(lines["outer"]).toMatchObject({ x: 200, top: 550 })
		// (1400 + 100 * 2, 1200 + 50 * 2) of the outer child space.
		expect(lines["nested"]).toMatchObject({ x: 100 + 300 + 8, top: 500 + 150 })
		expect((lines["nested"]?.bottom ?? 0) - (lines["nested"]?.top ?? 0)).toBeCloseTo(LINE, 1)
	})

	it("lies in the members of a drawing canvas, in their preset's text rectangle", async () => {
		const canvas = `<wpc:wpc xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas"><wpc:bg/><wpc:whole/>${shape({ text: "round", off: [200, 100], ext: [200, 100], geometry: "ellipse" })}${shape({ text: "box", off: [0, 0], ext: [100, 100] })}</wpc:wpc>`
		const lines = boxLines(await layout(drawing("wordprocessingCanvas", canvas, 400, 200)))

		expect(lines["box"]).toMatchObject({ x: 100, top: 500 })
		expect(lines["round"]?.x).toBeCloseTo(300 + 100 * (1 - Math.SQRT1_2), 1)
		expect(lines["round"]?.top).toBeCloseTo(600 + 50 * (1 - Math.SQRT1_2), 1)
	})

	it("follows a mirrored group and leaves a hidden member's text out", async () => {
		const mirrored = group(
			shape({ text: "left", off: [0, 0], ext: [100, 50] }) + shape({ text: "gone", off: [200, 0], ext: [100, 50], hidden: true }),
			400,
			200
		).replace("<a:xfrm>", '<a:xfrm flipH="1">')
		const lines = boxLines(await layout(drawing("wordprocessingGroup", mirrored, 400, 200)))

		expect(Object.keys(lines)).toEqual(["left"])
		expect(lines["left"]).toMatchObject({ x: 400, top: 500 })
	})

	it("leaves the text out of a group whose members are all hidden", async () => {
		const gone = shape({ text: "gone", off: [200, 100], ext: [100, 50], hidden: true })
		const nested = `<wpg:grpSp><wpg:cNvPr id="9" name="g" hidden="1"/><wpg:cNvGrpSpPr/><wpg:grpSpPr>${xfrm([0, 0], [400, 200], "", childSpace([0, 0], [400, 200]))}</wpg:grpSpPr>${shape({ text: "nested", off: [0, 0], ext: [100, 50] })}</wpg:grpSp>`

		for (const content of [gone, nested])
			expect(boxLines(await layout(drawing("wordprocessingGroup", group(content, 400, 200), 400, 200)))).toEqual({})

		expect(boxLines(await layout(vmlGroup(vmlMember("gone", "left:0;top:0;width:100;height:50;visibility:hidden"))))).toEqual({})
	})

	it("keeps the text of a VML shape beside the group", async () => {
		const beside = vmlMember("beside", "width:75pt;height:30pt")
		const hidden = vmlMember("gone", "left:0;top:0;width:100;height:50;visibility:hidden")
		const lines = boxLines(await layout(vmlGroup(vmlMember("inner", "left:200;top:100;width:100;height:50") + hidden, beside)))

		expect(Object.keys(lines).sort()).toEqual(["beside", "inner"])
		expect(lines["inner"]?.x).toBe(296)
	})

	it("keeps the text of a member its insets leave no room in", async () => {
		// The default insets take 9.6 px of each side.
		const circle = (text: string, x: number): string =>
			shape({ text, off: [x, 0], ext: [27, 27], body: "", geometry: "ellipse" }).replace(
				"<w:p>",
				'<w:p><w:pPr><w:jc w:val="center"/></w:pPr>'
			)
		const members =
			circle("1", 0) +
			circle("2", 100) +
			shape({ text: "3", off: [200, 0], ext: [15, 40], body: "" }) +
			shape({ text: "4", off: [300, 0], ext: [40, 9], body: 'vert="vert270"' }) +
			shape({ text: "none", off: [350, 0], ext: [0, 40], body: "" })
		const lines = onPage(await layout(drawing("wordprocessingGroup", group(members, 400, 200), 400, 200)))
		const middle = (text: string): number => (lines[text]?.x ?? Number.NaN) + (lines[text]?.width ?? 0) / 2

		expect(Object.keys(lines).sort()).toEqual(["1", "2", "3", "4"])
		expect(middle("1")).toBeCloseTo(100 + 13.5, 1)
		expect(middle("2")).toBeCloseTo(200 + 13.5, 1)
		expect(lines["3"]?.x).toBe(300)
		// Running up from the member's foot, inside its left inset.
		expect(lines["4"]?.x).toBeCloseTo(400 + 9.6, 1)
		expect((lines["4"]?.y ?? 0) + (lines["4"]?.height ?? 0)).toBeCloseTo(509, 1)

		const vml = vmlMember("7", "left:100;top:0;width:18;height:50").replace(' inset="0,0,0,0"', "")

		expect(boxLines(await layout(vmlGroup(vml)))["7"]?.x).toBe(96 + 100)
	})

	it("stays in the members while the paragraph holding the group is edited", async () => {
		const members =
			shape({ text: "first", off: [0, 0], ext: [100, 50] }) +
			shape({ text: "second", off: [300, 150], ext: [100, 50], body: `${NO_INSETS} anchor="b"` }) +
			shape({ text: "gone", off: [100, 50], ext: [100, 50], hidden: true }) +
			shape({ text: "third", off: [200, 0], ext: [100, 50] })
		const vmlMembers =
			vmlMember("first", "left:0;top:0;width:100;height:50") +
			vmlMember("gone", "left:100;top:50;width:100;height:50;visibility:hidden") +
			vmlMember("second", "left:200;top:100;width:100;height:50")
		const groups = [
			{ holder: drawing("wordprocessingGroup", group(members, 400, 200), 400, 200), texts: ["first", "second", "third"] },
			{ holder: vmlGroup(vmlMembers, vmlMember("beside", "width:75pt;height:30pt")), texts: ["beside", "first", "second"] }
		]

		for (const { holder, texts } of groups) {
			const body = `${"<w:p><w:r><w:t>intro</w:t></w:r></w:p>".repeat(3)}${holder.replace("<w:p>", "<w:p><w:r><w:t>caption</w:t></w:r>")}`
			const edited = await editedLayout(buildDocx({ body: body + SECTION }))
			const opened = boxLines(edited.layout)
			let at = -1

			edited.session.state.doc.descendants((node, pos) => {
				if (node.isText && node.text === "caption") at = pos

				return at < 0
			})

			await edited.edit(edited.session.state.tr.insertText("x", at + 1))

			expect(Object.keys(opened).sort()).toEqual(texts)
			expect(Object.keys(boxLines(edited.layout)).sort()).toEqual(texts)
			expect((boxLines(edited.layout)["second"]?.x ?? 0) - (boxLines(edited.layout)["first"]?.x ?? 0)).toBeCloseTo(
				(opened["second"]?.x ?? 0) - (opened["first"]?.x ?? 0),
				3
			)
			expect(pageDigest(edited.layout)).toEqual(await savedDigest(await edited.save()))
		}
	})

	it("scales the members with a drawing drawn larger than its extent", async () => {
		// An inline drawing fills its effect extent: 440 px for its 400.
		const result = await layout(
			drawing(
				"wordprocessingGroup",
				group(
					shape({ text: "first", off: [0, 0], ext: [100, 50] }) + shape({ text: "second", off: [300, 150], ext: [100, 50] }),
					400,
					200
				),
				400,
				200,
				true
			)
		)
		const lines = boxLines(result)

		expect(lines["first"]?.x).toBe(96)
		expect(lines["second"]?.x).toBeCloseTo(96 + 330, 3)
		expect((lines["second"]?.top ?? 0) - (lines["first"]?.top ?? 0)).toBeCloseTo(150, 1)
	})

	it("lies in the members of a group in a section whose text runs sideways", async () => {
		const members = drawing(
			"wordprocessingGroup",
			group(
				shape({ text: "first", off: [0, 0], ext: [100, 50] }) +
					shape({ text: "second", off: [300, 150], ext: [100, 50], body: `${NO_INSETS} anchor="b"` }) +
					shape({ text: "down", off: [200, 50], ext: [50, 100], body: `${NO_INSETS} vert="vert" anchor="b"` }),
				400,
				200
			),
			400,
			200
		)

		for (const direction of ["tbRl", "btLr", "tbLrV"]) {
			const lines = onPage(
				await layout(members, SECTION.replace("</w:sectPr>", `<w:textDirection w:val="${direction}"/></w:sectPr>`))
			)

			expect(lines["first"]?.x, direction).toBeCloseTo(100, 1)
			expect(lines["first"]?.y, direction).toBeCloseTo(500, 1)
			expect(lines["second"]?.x, direction).toBeCloseTo(400, 1)
			expect((lines["second"]?.y ?? 0) + (lines["second"]?.height ?? 0), direction).toBeCloseTo(700, 1)
			expect(lines["down"]?.x, direction).toBeCloseTo(300, 1)
			expect(lines["down"]?.y, direction).toBeCloseTo(550, 1)
		}
	})

	it("lies in the members of a VML group", async () => {
		const result = await layout(
			'<w:p><w:r><w:pict><v:group style="width:300pt;height:150pt" coordorigin="100,100" coordsize="800,400">' +
				vmlMember("first", "left:100;top:100;width:200;height:100") +
				`<v:group style="position:absolute;left:500;top:300;width:400;height:200" coordsize="200,100">${vmlMember("second", "left:100;top:50;width:100;height:50;v-text-anchor:bottom")}</v:group>` +
				"</v:group></w:pict></w:r></w:p>"
		)
		const lines = boxLines(result)

		// 400 x 200 px for 800 x 400 units; the nested group's own units are twice as large.
		expect(lines["first"]?.x).toBe(96)
		expect(lines["second"]?.x).toBeCloseTo(96 + 300, 1)
		expect((lines["second"]?.bottom ?? 0) - (lines["first"]?.top ?? 0)).toBeCloseTo(200, 1)
	})

	it("lies in the shapes of a file Word made", async () => {
		const bytes = readFileSync(join(import.meta.dirname, "fixtures/docx-corpus/poi__shapes-with-text.docx"))
		const lines = boxLines(await layOut(new Uint8Array(bytes)))

		expect(lines["A group of shapes"]?.x).toBeGreaterThan(200)
		expect(Object.entries(lines).find(([text]) => text.startsWith("Where some"))?.[1].x).toBeGreaterThan(240)
	})
})
