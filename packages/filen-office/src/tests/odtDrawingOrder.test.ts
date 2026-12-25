import { NodeSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DocxDrawingOrder } from "../core/docx/edit/commands/drawings"
import { drawingZ } from "../core/docx/objects/edit"
import { odtBytes } from "./odtFixtures"
import { editOdt, enterStory, saveOdt, zipPartText, type OdtEditing } from "./odtWriteFixtures"
import { PNG } from "./rtfWriteFixtures"

// The stacking order of an ODF text document's pictures: what a command gives them survives a save and reopening,
// though draw:z-index has nothing below the 0 the lowest picture starts at.

const GRAPHIC =
	'<style:style style:name="fr1" style:family="graphic"><style:graphic-properties style:wrap="run-through" style:run-through="foreground" ' +
	'style:horizontal-pos="from-left" style:horizontal-rel="paragraph" style:vertical-pos="from-top" style:vertical-rel="paragraph"/></style:style>'

// A picture for each z order (undefined: none stated), told apart by their widths.
async function pictures(zOrders: readonly (number | undefined)[]): Promise<OdtEditing> {
	const frames = zOrders.map(
		(z, k) =>
			`<draw:frame draw:style-name="fr1" draw:name="Image${String(k + 1)}" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="${String(k + 1)}cm" svg:height="3cm"${z === undefined ? "" : ` draw:z-index="${String(z)}"`}><draw:image xlink:href="Pictures/a.png"/></draw:frame>`
	)

	return editOdt(
		odtBytes({
			automatic: GRAPHIC,
			body: `<text:p>One ${frames.join("")} two</text:p>`,
			extra: [{ name: "Pictures/a.png", data: PNG }]
		})
	)
}

function placed(opened: OdtEditing): { readonly index: number; readonly pos: number; readonly z: number }[] {
	const out: { index: number; pos: number; z: number }[] = []

	opened.session.state.doc.descendants((node, pos) => {
		if (node.type.name === "drawing") out.push({ index: out.length + 1, pos, z: drawingZ(opened.session.context, node) })

		return true
	})

	return out
}

// The pictures from the bottom up, as they are painted.
function order(opened: OdtEditing): number[] {
	return placed(opened)
		.sort((a, b) => a.z - b.z || a.pos - b.pos)
		.map(picture => picture.index)
}

describe("odt drawing order", () => {
	it.each<[string, readonly (number | undefined)[], number, DocxDrawingOrder, readonly number[], string]>([
		["the third to the back", [0, 1, 2], 3, "back", [3, 1, 2], "1,2,0"],
		["the second backward", [0, 1, 2], 2, "backward", [2, 1, 3], "1,0,2"],
		["the second to the back of pictures stating no order", [undefined, undefined], 2, "back", [2, 1], "1"],
		["the second to the back above free places", [5, 9], 2, "back", [2, 1], "5,4"],
		["the first to the front", [0, 1, 2], 1, "front", [2, 3, 1], "3,1,2"]
	])("keeps %s through a save", async (_name, zOrders, picture, to, expected, saved) => {
		const opened = await pictures(zOrders)
		const at = placed(opened)[picture - 1]?.pos ?? -1

		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, at)))
		expect(await opened.editor.execute({ type: "drawing.order", to })).toBe(true)
		expect(order(opened)).toEqual(expected)

		const bytes = (await saveOdt(opened)).bytes

		expect([...(await zipPartText(bytes)).matchAll(/draw:z-index="(\d+)"/g)].map(match => match[1]).join(",")).toBe(saved)
		expect(order(await editOdt(bytes))).toEqual(expected)
	})

	const box =
		'<draw:frame draw:style-name="rich" draw:name="Mine" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="3cm" svg:height="3cm" draw:z-index="0"><draw:text-box><text:p>Inside</text:p></draw:text-box></draw:frame>'

	it.each([
		[
			"a line",
			'<draw:line draw:style-name="rich" draw:name="Mine" text:anchor-type="paragraph" svg:x1="1cm" svg:y1="0cm" svg:x2="4cm" svg:y2="3cm" draw:z-index="0"/>'
		],
		[
			"a shape of an outline of its own",
			'<draw:path draw:style-name="rich" draw:name="Mine" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="3cm" svg:height="3cm" draw:z-index="0" svg:viewBox="0 0 3000 3000" svg:d="M0 0l3000 1000-1000 2000z"/>'
		],
		["a text box with a shadow", box],
		[
			"a picture of a dashed outline",
			'<draw:frame draw:style-name="rich" draw:name="Mine" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="3cm" svg:height="3cm" draw:z-index="0"><draw:image xlink:href="Pictures/a.png"/></draw:frame>'
		]
	])("keeps %s as the source has it but for the z order a picture sent under it needs", async (_name, lowest) => {
		const opened = await sentUnder(lowest)
		const bytes = (await saveOdt(opened)).bytes
		const content = await zipPartText(bytes)

		expect(content).toContain(lowest.replace('draw:z-index="0"', 'draw:z-index="1"'))
		expect(content).toContain(RICH)
		expect(order(await editOdt(bytes))).toEqual([2, 1])
	})

	it("keeps a text box written into as the source has it but for its text and the z order a picture sent under it needs", async () => {
		const opened = await sentUnder(box)

		enterStory(opened, "textbox")
		opened.editor.dispatch(opened.editor.state.tr.insertText("Written "))

		const bytes = (await saveOdt(opened)).bytes
		const content = await zipPartText(bytes)

		expect(content).toMatch(
			/<draw:frame draw:style-name="rich" draw:name="Mine" [^>]*draw:z-index="1"[^>]*><draw:text-box><text:p[^>]*>Written Inside<\/text:p><\/draw:text-box><\/draw:frame>/
		)
		expect(content).toContain(RICH)
		expect(order(await editOdt(bytes))).toEqual([2, 1])
	})

	const member = (k: number): string =>
		`<draw:frame draw:style-name="fr1" draw:name="Member${String(k)}" svg:x="${String(k)}cm" svg:y="0cm" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`
	const group = (content: string, anchor = "paragraph"): string =>
		`<draw:g draw:style-name="fr1" draw:name="Logo" text:anchor-type="${anchor}" draw:z-index="0">${content}</draw:g>`
	const control =
		'<draw:control draw:style-name="fr1" draw:name="Tick" svg:x="5cm" svg:y="0cm" svg:width="1cm" svg:height="1cm" draw:control="control1"/>'

	it.each([
		["a group", group(member(1) + member(3)), 3],
		[
			"a group with a title and a description",
			group(`<svg:title>Company logo</svg:title><svg:desc>Two</svg:desc>${member(1)}${member(3)}`),
			3
		],
		["a group of one picture", group(`<svg:desc>One</svg:desc>${member(1)}`), 2],
		["nested groups", group(member(1) + `<draw:g draw:name="Inner">${member(2)}${member(3)}</draw:g>`), 4],
		["a group in a link", `<draw:a xlink:type="simple" xlink:href="https://e.com/">${group(member(1) + member(3))}</draw:a>`, 3],
		["a group with a form control", group(control + member(1)), undefined]
	])("keeps %s one as the source has it but for the z order a picture sent under it needs", async (_name, lowest, sent) => {
		const opened = await sentUnder(lowest)
		const bytes = (await saveOdt(opened)).bytes

		expect(await zipPartText(bytes)).toContain(lowest.replace('draw:z-index="0"', 'draw:z-index="1"'))
		expect(order(await editOdt(bytes))[0]).toBe(sent ?? placed(opened).length)
	})

	it("keeps a page-anchored group a picture is sent under one", async () => {
		const lowest = group(member(1) + member(3), "page").replace('text:anchor-type="page"', '$& text:anchor-page-number="1"')
		const opened = await sentUnder("", lowest)
		const bytes = (await saveOdt(opened)).bytes

		expect(await zipPartText(bytes)).toContain(lowest.replace('draw:z-index="0"', 'draw:z-index="1"'))
		expect(order(await editOdt(bytes))).toEqual([3, 1, 2])
	})

	it("keeps a group whose paragraph is written into, and writes one whose member goes without it", async () => {
		const lowest = group(member(1) + member(3))
		const opened = await sentUnder(lowest)
		const { session } = opened

		session.dispatch(session.state.tr.insertText("Now ", 1))
		expect(await zipPartText((await saveOdt(opened)).bytes)).toContain(lowest.replace('draw:z-index="0"', 'draw:z-index="1"'))

		const first = placed(opened)[0]?.pos ?? -1

		session.dispatch(session.state.tr.delete(first, first + 1))

		const content = await zipPartText((await saveOdt(opened)).bytes)

		expect(content).not.toContain("Member1")
		expect(content).toContain("Member3")
	})

	it.each<[string, DocxDrawingOrder | "removed", number]>([
		["raised to the front", "front", 2],
		["lowered", "backward", 3],
		["removed", "removed", 2]
	])("keeps the stacking order where a member of a group above another picture is %s", async (_name, to, index) => {
		const above = group(member(1) + member(3).replace("<draw:frame ", '<draw:frame draw:z-index="0" ')).replace(
			'z-index="0"',
			'z-index="1"'
		)
		const opened = await editOdt(
			odtBytes({
				automatic: GRAPHIC,
				body: `<text:p>One ${member(2).replace("<draw:frame ", '<draw:frame text:anchor-type="paragraph" draw:z-index="0" ')} two ${above}</text:p>`,
				extra: [{ name: "Pictures/a.png", data: PNG }]
			})
		)
		const { session } = opened
		const at = placed(opened)[index - 1]?.pos ?? -1

		if (to === "removed") session.dispatch(session.state.tr.delete(at, at + 1))
		else {
			session.dispatch(session.state.tr.setSelection(NodeSelection.create(session.state.doc, at)))
			expect(await opened.editor.execute({ type: "drawing.order", to })).toBe(true)
		}

		const again = await editOdt((await saveOdt(opened)).bytes)

		expect(placed(again).map(({ z }) => z)).toEqual(placed(opened).map(({ z }) => z))
	})

	it("keeps a page-anchored group one, and in its place, where text is typed before it", async () => {
		const loose = GRAPHIC.replace(/style:(?:horizontal|vertical)-(?:pos|rel)="[^"]*" ?/gu, "")

		for (const automatic of [loose, GRAPHIC]) {
			const anchored = group(member(1) + member(3), "page").replace('text:anchor-type="page"', '$& text:anchor-page-number="1"')
			const opened = await editOdt(
				odtBytes({ automatic, body: `${anchored}<text:p>Hello</text:p>`, extra: [{ name: "Pictures/a.png", data: PNG }] })
			)
			const { session } = opened

			session.dispatch(session.state.tr.insertText("Now ", 1))

			// The save reads back as the edit has it, or is refused.
			const content = await zipPartText((await saveOdt(opened)).bytes)

			expect(content).toMatch(/<text:p[^>]*>Now <draw:g [^>]*draw:name="Logo".*Member1.*Member3.*<\/draw:g>Hello/u)
			expect(content.includes('style:horizontal-rel="page" style:vertical-rel="page"')).toBe(automatic === loose)
		}
	})

	it("leaves the others their z orders where the document has a picture sent to the back before them", async () => {
		const frame = (name: string, z: number): string =>
			`<draw:frame draw:style-name="fr1" draw:name="${name}" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="2cm" svg:height="2cm" draw:z-index="${String(z)}"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`
		const opened = await editOdt(
			odtBytes({
				automatic: GRAPHIC,
				body: `<text:p>One ${frame("Sent", 1)}</text:p><text:p>Two ${frame("Lowest", 0)}</text:p>`,
				extra: [{ name: "Pictures/a.png", data: PNG }]
			})
		)

		opened.session.dispatch(
			opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, placed(opened)[0]?.pos ?? -1))
		)
		expect(await opened.editor.execute({ type: "drawing.order", to: "back" })).toBe(true)
		expect(order(opened)).toEqual([1, 2])

		const bytes = (await saveOdt(opened)).bytes

		expect(await zipPartText(bytes)).toContain(frame("Lowest", 0))
		expect(order(await editOdt(bytes))).toEqual([1, 2])
	})
})

const RICH = GRAPHIC.replace('style:name="fr1"', 'style:name="rich"').replace(
	"<style:graphic-properties ",
	'<style:graphic-properties draw:stroke="dash" svg:stroke-color="#000000" fo:border="1pt solid #ff0000" style:shadow="#808080 0.2cm 0.2cm" style:border-line-width="0.01cm 0.02cm 0.03cm" '
)

// A paragraph holding `lowest` at the bottom, and one whose picture is sent to the back.
async function sentUnder(lowest: string, page = ""): Promise<OdtEditing> {
	const opened = await editOdt(
		odtBytes({
			automatic: GRAPHIC + RICH,
			body: `${page}<text:p>One ${lowest}</text:p><text:p>Two <draw:frame draw:style-name="fr1" draw:name="Image1" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="2cm" svg:height="2cm" draw:z-index="1"><draw:image xlink:href="Pictures/a.png"/></draw:frame></text:p>`,
			extra: [{ name: "Pictures/a.png", data: PNG }]
		})
	)

	const at = placed(opened).at(-1)?.pos ?? -1

	opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, at)))
	expect(await opened.editor.execute({ type: "drawing.order", to: "back" })).toBe(true)

	return opened
}
