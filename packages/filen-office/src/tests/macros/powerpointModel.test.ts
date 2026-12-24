import { describe, expect, expectTypeOf, it, vi } from "vitest"
import type { MacroDeckOp } from "../../core/macros/bridge/protocol"
import { MACRO_POWERPOINT_INTRINSICS } from "../../core/macros/model/powerpoint"
import { checkOp, DECK_OP_KEYS, deckHarness, FakeDeckHost } from "./fixtures/fakeDeckHost"

// The PowerPoint object model against an in-memory deck that answers the bridge
// protocol: it emits only primitive MacroDeckOps, and no member can express a hyperlink or a picture.

const main = (body: string): string => `Sub Main()\n${body}\nEnd Sub`

function lines(body: string, page = new FakeDeckHost()): string[] {
	const { result, lines: out } = deckHarness(main(body), page).run()

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.error?.number} ${result.error?.description} ${result.terminationMessage ?? ""}`)
	}

	return out
}

// Err.Number and Err.Description after statement under On Error Resume Next, and the run's refusals.
function errorOf(statement: string, page = new FakeDeckHost()): { number: number; description: string; refusals: string[] } {
	const { result, lines: out } = deckHarness(
		main(`On Error Resume Next\n${statement}\nDebug.Print Err.Number\nDebug.Print Err.Description`),
		page
	).run()

	if (result.outcome !== "done") {
		throw new Error(`${result.outcome}: ${result.terminationMessage ?? ""}`)
	}

	return { number: Number(out.at(-2)), description: out.at(-1) ?? "", refusals: result.refusals.map(r => `${r.kind}:${r.name}`) }
}

type KeysOf<T> = T extends unknown ? keyof T : never

describe("powerpoint model: reading the deck", () => {
	it("reads slides, shapes, positions and text from one deck.list", () => {
		const page = new FakeDeckHost()

		expect(
			lines(
				[
					"Debug.Print ActivePresentation.Slides.Count",
					"For Each s In ActivePresentation.Slides: Debug.Print s.SlideIndex; s.SlideID; s.Name; s.Shapes.Count: Next",
					"Set sh = ActivePresentation.Slides(1).Shapes(1)",
					"Debug.Print sh.Name; sh.Id; sh.Left; sh.Top; sh.Width; sh.Height; sh.Rotation; sh.Visible; sh.HasTextFrame",
					"Debug.Print sh.TextFrame.TextRange.Text; sh.TextFrame.TextRange.Length; sh.TextFrame.HasText",
					'Debug.Print ActivePresentation.Slides("slide2").Shapes("content 2").TextFrame.TextRange = "One" & vbCr & "Two"',
					'Debug.Print ActivePresentation.Slides(1).Shapes("Picture 2").HasTextFrame',
					"Debug.Print ActivePresentation.Slides.FindBySlideID(300).SlideIndex"
				].join("\n"),
				page
			)
		).toEqual([
			" 3 ",
			" 1  256 Slide1 2 ",
			" 2  257 Slide2 2 ",
			" 3  300 Slide3 0 ",
			"Title 1 2  72  36  144  72  0 -1 -1 ",
			"Welcome 7 -1 ",
			"True",
			" 0 ",
			" 3 "
		])
		expect(page.lists()).toBe(1)
		expect(page.ops).toEqual([])
	})

	it("walks shapes and slide ranges", () => {
		expect(
			lines(
				[
					"For Each sh In ActivePresentation.Slides(2).Shapes: Debug.Print sh.Name: Next",
					"Set r = ActivePresentation.Slides.Range(Array(1, 3))",
					"Debug.Print r.Count; r(2).SlideID",
					"For Each s In ActivePresentation.Slides.Range: Debug.Print s.SlideID: Next",
					"Debug.Print ActivePresentation.Slides.Range(2).Name"
				].join("\n")
			)
		).toEqual(["Title 1", "Content 2", " 2  300 ", " 256 ", " 257 ", " 300 ", "Slide2"])
	})

	it("refuses a slide range naming a slide twice", () => {
		expect(errorOf("Set r = ActivePresentation.Slides.Range(Array(1, 1, 1))").number).toBe(-2_147_024_809)
		expect(errorOf('Set r = ActivePresentation.Slides.Range(Array(1, "slide1"))').number).toBe(-2_147_024_809)
	})

	it("reads an id above 2^31 - 1 as the Long it wraps to, and finds its slide by that Long", () => {
		const page = new FakeDeckHost()
		const big = page.slide(300)

		big.id = 3_000_000_000
		big.shapes.push({
			id: 4_294_967_295,
			name: "Big",
			kind: "sp",
			x: 0,
			y: 0,
			width: 0,
			height: 0,
			rotation: 0,
			visible: true,
			text: "",
			format: {}
		})

		expect(
			lines(
				[
					"Set s = ActivePresentation.Slides(3)",
					"Debug.Print s.SlideID; TypeName(s.SlideID); s.SlideID + 1; s.Shapes(1).Id",
					"Debug.Print ActivePresentation.Slides.FindBySlideID(s.SlideID).SlideIndex",
					"Debug.Print ActivePresentation.Slides.FindBySlideID(-1294967296).Name",
					"Debug.Print ActivePresentation.Slides.Range(3).SlideID"
				].join("\n"),
				page
			)
		).toEqual(["-1294967296 Long-1294967295 -1 ", " 3 ", "Slide3", "-1294967296 "])
	})

	it("reads and finds a slide by the presentation's own id, whatever id the page addresses it by", () => {
		const page = new FakeDeckHost()

		page.slides.forEach((slide, index) => {
			slide.id = 255 + index
			slide.slideId = 256 + index
		})

		// A damaged deck lists an id twice: the first slide has it.
		page.slides.push({ id: 900, slideId: 257, name: "Twice", layout: 0, shapes: [] })

		expect(
			lines(
				[
					"Set ss = ActivePresentation.Slides",
					"Debug.Print ss(1).SlideID; ss(3).SlideID; ss.Range(2).SlideID",
					"Debug.Print ss.FindBySlideID(257).SlideIndex; ss.FindBySlideID(256).SlideIndex",
					'ss.FindBySlideID(257).Shapes(1).TextFrame.TextRange.Text = "X"'
				].join("\n"),
				page
			)
		).toEqual([" 256  258  257 ", " 2  1 "])
		expect(page.ops).toEqual([{ op: "text.set", slide: 256, shape: 2, text: "X" }])
		expect(errorOf("Set s = ActivePresentation.Slides.FindBySlideID(255)", page).number).toBe(-2_147_188_160)
	})

	it("names a slide the file does not name as PowerPoint does, by its id", () => {
		const page = new FakeDeckHost()

		page.slides.forEach((slide, index) => {
			slide.slideId = [256, 259, 260][index] ?? 0
			slide.name = ["", "", "slide5"][index] ?? ""
		})
		page.slides.push({ id: 901, slideId: 260, name: "", layout: 0, shapes: [] })

		expect(
			lines(
				[
					"For Each s In ActivePresentation.Slides: Debug.Print s.Name: Next",
					'Debug.Print ActivePresentation.Slides("slide4").SlideIndex; ActivePresentation.Slides("Slide5").SlideIndex',
					'Debug.Print ActivePresentation.Slides.Range(Array("Slide1", "Slide4")).Count'
				].join("\n"),
				page
			)
			// Another slide is named Slide5.
		).toEqual(["Slide1", "Slide4", "slide5", "Slide5_1", " 2  3 ", " 2 "])
	})

	it("leaves a slide without a name unnamed where the page gives no presentation id", () => {
		const page = new FakeDeckHost()

		page.slide(256).name = ""

		expect(lines('Debug.Print "[" & ActivePresentation.Slides(1).Name & "]"', page)).toEqual(["[]"])
	})

	it("raises PowerPoint's errors for missing items and shapes without text", () => {
		expect(errorOf("Set s = ActivePresentation.Slides(4)").number).toBe(-2_147_188_160)
		expect(errorOf('Set s = ActivePresentation.Slides(1).Shapes("Nope")').number).toBe(-2_147_188_160)
		expect(errorOf("x = ActivePresentation.Slides(1).Shapes(2).TextFrame.TextRange.Text").number).toBe(-2_147_024_809)
		expect(errorOf("Set s = ActivePresentation.Slides.FindBySlideID(999)").number).toBe(-2_147_188_160)
	})

	it("reads the deck again in each run, and a kept shape finds its shape there", () => {
		const page = new FakeDeckHost()
		const h = deckHarness(
			[
				"Dim kept As Object",
				"Sub First()\nSet kept = ActivePresentation.Slides(1).Shapes(1)\nDebug.Print kept.Name\nEnd Sub",
				"Sub Second()\nOn Error Resume Next\nDebug.Print kept.Name\nDebug.Print kept.Left\nDebug.Print Err.Number\nEnd Sub"
			].join("\n"),
			page
		)

		expect(h.run({ name: "First" }).lines).toEqual(["Title 1"])

		// The user renames and moves it between runs.
		const shape = page.slide(256).shapes[0]

		if (shape === undefined) {
			throw new Error("no shape")
		}

		shape.name = "Renamed"
		shape.x = 0

		expect(h.run({ name: "Second" }).lines).toEqual(["Renamed", " 0 ", " 0 "])
		expect(page.lists()).toBe(2)

		// Deleted between runs: Object does not exist.
		page.slide(256).shapes.shift()

		expect(h.run({ name: "Second" }).lines.at(-1)).toBe("-2147188720 ")
	})

	it("refuses a collection enumerated in a later run before the deck is read", () => {
		const h = deckHarness(
			[
				"Dim kept As Object",
				"Sub First()\nSet kept = ActivePresentation.Slides\nEnd Sub",
				"Sub Second()\nOn Error GoTo Failed\nFor Each s In kept: Debug.Print s.Name: Next\nExit Sub\nFailed:\nDebug.Print Err.Number\nEnd Sub"
			].join("\n")
		)

		h.run({ name: "First" })

		expect(h.run({ name: "Second" }).lines.at(-1)).toBe(" 1004 ")
	})

	it("ends the run on a deck.list reply that is not a deck", () => {
		for (const bad of [
			{ slides: "x" },
			{ slides: [] },
			{ slides: [], layouts: [null] },
			{ slides: [], layouts: [{ type: "obj" }] },
			{ slides: [], layouts: [{ type: 1, name: "A" }] },
			{ slides: [{ id: -1, name: "S", shapes: [] }] },
			{ slides: [{ id: 1, slideId: "256", name: "S", shapes: [] }], layouts: [] },
			{
				slides: [
					{
						id: 1,
						name: "S",
						shapes: [
							{ id: 2, name: "A", kind: "sp", x: 0, y: 0, width: 0, height: 0, rotation: 0, visible: true, lockAspect: 1 }
						]
					}
				],
				layouts: []
			},
			{
				slides: [
					{ id: 1, name: "S", shapes: [] },
					{ id: 1, name: "T", shapes: [] }
				]
			},
			{
				slides: [
					{
						id: 1,
						name: "S",
						shapes: [{ id: 2, name: "A", kind: "sp", x: Number.NaN, y: 0, width: 0, height: 0, rotation: 0, visible: true }]
					}
				]
			},
			{
				slides: [
					{
						id: 1,
						name: "S",
						shapes: [{ id: 2, name: "A", kind: "sp", x: 0, y: 0, width: 0, height: 0, rotation: 0, visible: "yes" }]
					}
				]
			}
		]) {
			const page = new FakeDeckHost()
			const answer = page.answer.bind(page)

			page.answer = message => {
				const reply = answer(message)

				return message.type === "call" && message.call.op === "deck.list"
					? { ...reply, bytes: 10_000, reply: { outcome: "ok", result: bad } }
					: reply
			}

			const { result } = deckHarness(main("On Error Resume Next\nx = ActivePresentation.Slides.Count"), page).run()

			expect(result.outcome).toBe("terminated")
			expect(result.termination).toBe("protocol")
		}
	})
})

describe("powerpoint model: changes", () => {
	it("writes text, names, positions, rotation and visibility as primitive ops, and reads them back", () => {
		const page = new FakeDeckHost()

		expect(
			lines(
				[
					"Set sh = ActivePresentation.Slides(2).Shapes(2)",
					'sh.TextFrame.TextRange.Text = "A" & vbCrLf & "B" & vbLf & "C" & vbVerticalTab & "D"',
					'sh.Name = "Body"',
					"sh.Left = sh.Left + 10",
					"sh.Top = 0: sh.Width = 300.5: sh.Height = 20",
					"sh.Rotation = -90",
					"sh.Visible = msoFalse",
					"Debug.Print sh.Name; sh.Left; sh.Top; sh.Width; sh.Height; sh.Rotation; sh.Visible",
					'Debug.Print Replace(sh.TextFrame.TextRange.Text, vbCr, "|")',
					'ActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange = "Hi"',
					"ActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange.Delete"
				].join("\n"),
				page
			)
		).toEqual(["Body 82  0  300.5  20  270  0 ", "A|B|C\vD"])

		expect(page.ops).toEqual([
			{ op: "text.set", slide: 257, shape: 3, text: "A\rB\rC\vD" },
			{ op: "shape.name", slide: 257, shape: 3, name: "Body" },
			{ op: "shape.xfrm", slide: 257, shape: 3, x: 1_041_400 },
			{ op: "shape.xfrm", slide: 257, shape: 3, y: 0 },
			{ op: "shape.xfrm", slide: 257, shape: 3, width: 3_816_350 },
			{ op: "shape.xfrm", slide: 257, shape: 3, height: 254_000 },
			{ op: "shape.xfrm", slide: 257, shape: 3, rotation: 270 },
			{ op: "shape.visible", slide: 257, shape: 3, visible: false },
			{ op: "text.set", slide: 256, shape: 2, text: "Hi" },
			{ op: "text.set", slide: 256, shape: 2, text: "" }
		])
		expect(page.slide(257).shapes[1]).toMatchObject({ name: "Body", text: "A\rB\rC\vD", visible: false, rotation: 270 })
		// Changes that name their object are applied to the snapshot, not read again.
		expect(page.lists()).toBe(1)
	})

	it("reads the boxes an op changed from its reply, the op's own and other shapes'", () => {
		const page = new FakeDeckHost()
		const box = { slide: 257, x: 0, y: 12_700, width: 25_400, rotation: 0 }

		page.boxes = op => {
			switch (op.op) {
				case "text.set":
					return [
						{ ...box, shape: 3, height: 1_270_000 },
						{ ...box, shape: 2, height: 38_100, rotation: 90 },
						{ ...box, shape: 99, height: 1 },
						{ ...box, slide: 1, shape: 2, height: 1 }
					]
				case "text.format":
					return [{ ...box, shape: 3, height: 2_540_000 }]
				case "shape.xfrm":
					return [{ ...box, shape: 3, width: 127_000, height: 254_000 }]
				default:
					return undefined
			}
		}

		expect(
			lines(
				[
					"Set s = ActivePresentation.Slides(2)",
					"Set sh = s.Shapes(2)",
					'sh.TextFrame.TextRange.Text = "long"',
					"Debug.Print sh.Left; sh.Top; sh.Width; sh.Height; s.Shapes(1).Height; s.Shapes(1).Rotation; sh.TextFrame.TextRange.Text",
					"sh.TextFrame.TextRange.Font.Size = 40",
					"Debug.Print sh.Height",
					"sh.Width = 11",
					"Debug.Print sh.Width; sh.Height"
				].join("\n"),
				page
			)
		).toEqual([" 0  1  2  100  3  90 long", " 200 ", " 10  20 "])
		expect(page.lists()).toBe(1)
	})

	it("ends the run on boxes that are none", () => {
		const good = { slide: 256, shape: 2, x: 0, y: 0, width: 0, height: 0, rotation: 0 }

		for (const bad of ["x", [null], [{ ...good, shape: -1 }], [{ ...good, height: Number.NaN }], [{ ...good, x: "1" }]]) {
			const page = new FakeDeckHost()

			page.boxes = () => bad as never

			const { result } = deckHarness(
				main('On Error Resume Next\nActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange.Text = "a"'),
				page
			).run()

			expect(result.outcome).toBe("terminated")
			expect(result.termination).toBe("protocol")
		}
	})

	it("keeps the aspect of a shape that locks it when one side is set", () => {
		const page = new FakeDeckHost()
		const picture = page.slide(256).shapes[1]

		if (picture === undefined) {
			throw new Error("no shape")
		}

		picture.lockAspect = true
		picture.width = 5_080_000
		picture.height = 3_810_001

		expect(
			lines(
				[
					"Set p = ActivePresentation.Slides(1).Shapes(2)",
					"p.Width = 200: Debug.Print p.Width; p.Height; p.LockAspectRatio",
					"p.Height = 300: Debug.Print Round(p.Width, 2); p.Height",
					"Debug.Print ActivePresentation.Slides(1).Shapes(1).LockAspectRatio"
				].join("\n"),
				page
			)
		).toEqual([" 200  150.0001 -1 ", " 400  300 ", " 0 "])
		expect(page.ops).toEqual([
			{ op: "shape.xfrm", slide: 256, shape: 3, width: 2_540_000, height: 1_905_001 },
			{ op: "shape.xfrm", slide: 256, shape: 3, width: 5_079_997, height: 3_810_000 }
		])

		// The side that follows leaves the range: nothing is sent.
		picture.width = 1
		page.ops.length = 0
		expect(errorOf("ActivePresentation.Slides(1).Shapes(2).Width = 200", page).number).toBe(-2_147_024_809)
		expect(page.ops).toEqual([])

		// A flat one has nothing to scale by.
		picture.width = 0
		expect(errorOf("ActivePresentation.Slides(1).Shapes(2).Width = 1", page).number).toBe(0)
		expect(page.ops).toEqual([{ op: "shape.xfrm", slide: 256, shape: 3, width: 12_700 }])
	})

	it("sets and lifts the aspect lock for the rest of the run, read again or duplicated", () => {
		const page = new FakeDeckHost()
		const picture = page.slide(256).shapes[1]

		if (picture === undefined) {
			throw new Error("no shape")
		}

		picture.lockAspect = true

		expect(
			lines(
				[
					"Set p = ActivePresentation.Slides(1).Shapes(2)",
					"p.LockAspectRatio = msoFalse",
					"ActivePresentation.Slides(1).Shapes.AddTextbox 1, 0, 0, 10, 10",
					"p.Width = 200: p.Height = 100",
					"Debug.Print p.LockAspectRatio; p.Width; p.Height",
					"Debug.Print ActivePresentation.Slides(1).Duplicate(1).Shapes(2).LockAspectRatio",
					"p.LockAspectRatio = msoTrue: p.Width = 100: Debug.Print p.Height"
				].join("\n"),
				page
			)
		).toEqual([" 0  200  100 ", " 0 ", " 50 "])
		expect(page.ops.filter(op => op.op === "shape.xfrm")).toEqual([
			{ op: "shape.xfrm", slide: 256, shape: 3, width: 2_540_000 },
			{ op: "shape.xfrm", slide: 256, shape: 3, height: 1_270_000 },
			{ op: "shape.xfrm", slide: 256, shape: 3, width: 1_270_000, height: 635_000 }
		])
		// Nothing of it is written, so the next run finds the file's lock.
		expect(lines("Debug.Print ActivePresentation.Slides(1).Shapes(2).LockAspectRatio", page)).toEqual(["-1 "])
	})

	it("formats the whole text with Bold, Size and Color (BGR to RGB), and never reads formatting", () => {
		const page = new FakeDeckHost()

		lines(
			[
				"With ActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange.Font",
				".Bold = msoTrue: .Size = 24.5: .Color = RGB(255, 0, 0): .Color.RGB = &HFF0000",
				".Bold = False",
				"End With"
			].join("\n"),
			page
		)

		expect(page.ops).toEqual([
			{ op: "text.format", slide: 256, shape: 2, bold: true },
			{ op: "text.format", slide: 256, shape: 2, size: 24.5 },
			{ op: "text.format", slide: 256, shape: 2, color: 0xff0000 },
			{ op: "text.format", slide: 256, shape: 2, color: 0x0000ff },
			{ op: "text.format", slide: 256, shape: 2, bold: false }
		])

		const font = "ActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange.Font"

		for (const statement of [
			`x = ${font}.Bold`,
			`x = ${font}.Size`,
			`x = ${font}.Color.RGB`,
			`${font}.Italic = True`,
			`${font}.Bold = msoTriStateToggle`
		]) {
			const { number, description } = errorOf(statement)

			expect(number).toBe(438)
			expect(description).toContain("Not supported in Filen")
		}

		// PowerPoint's Font has no RGB: its colour is Font.Color.RGB.
		expect(errorOf(`${font}.RGB = 0`).number).toBe(438)
		expect(errorOf(`${font}.Size = 0`).number).toBe(-2_147_024_809)
		expect(errorOf(`${font}.Color = -1`).number).toBe(1004)
	})

	it("adds a text box, then edits it through the id the deck read again shows", () => {
		const page = new FakeDeckHost()

		expect(
			lines(
				[
					"Set sh = ActivePresentation.Slides(3).Shapes.AddTextbox(msoTextOrientationHorizontal, 10, 20, 200, 50)",
					'sh.TextFrame.TextRange.Text = "New"',
					"Debug.Print sh.Name; sh.Left; sh.Width; ActivePresentation.Slides(3).Shapes.Count",
					"Set v = ActivePresentation.Slides(3).Shapes.AddTextbox(msoTextOrientationVertical, 0, 0, 10, 10)",
					"Debug.Print v.Id"
				].join("\n"),
				page
			)
		).toEqual(["TextBox 1 10  200  1 ", " 3 "])
		expect(page.ops).toEqual([
			{ op: "shape.addTextbox", slide: 300, vertical: false, x: 127_000, y: 254_000, width: 2_540_000, height: 635_000 },
			{ op: "text.set", slide: 300, shape: 2, text: "New" },
			{ op: "shape.addTextbox", slide: 300, vertical: true, x: 0, y: 0, width: 127_000, height: 127_000 }
		])
		expect(page.slide(300).shapes.map(sh => sh.text)).toEqual(["New", ""])
		expect(errorOf("Set s = ActivePresentation.Slides(1).Shapes.AddTextbox(msoTextOrientationUpward, 0, 0, 1, 1)").number).toBe(438)
		expect(errorOf("Set s = ActivePresentation.Slides(1).Shapes.AddTextbox(1, 0, 0, -1, 1)").number).toBe(-2_147_024_809)
		expect(errorOf("Set s = ActivePresentation.Slides(1).Shapes.AddTextbox(1, 1E+9, 0, 1, 1)").number).toBe(-2_147_024_809)
	})

	it("ends the run when the deck read after an add does not show exactly one new shape", () => {
		const page = new FakeDeckHost()

		page.drift = true

		const { result } = deckHarness(
			main("On Error Resume Next\nSet sh = ActivePresentation.Slides(3).Shapes.AddTextbox(1, 0, 0, 10, 10)"),
			page
		).run()

		expect(result.outcome).toBe("terminated")
		expect(result.termination).toBe("protocol")
	})

	it("adds, duplicates and deletes slides", () => {
		const page = new FakeDeckHost()

		expect(
			lines(
				[
					"Set lay = ActivePresentation.SlideMaster.CustomLayouts(2)",
					"Set s = ActivePresentation.Slides.AddSlide(2, lay)",
					"Debug.Print s.SlideIndex; s.SlideID; ActivePresentation.Slides.Count",
					"Set d = ActivePresentation.Slides(1).Duplicate(1)",
					"Debug.Print d.SlideIndex; d.SlideID; d.Shapes.Count",
					"Set e = ActivePresentation.Slides.Add(6, ActivePresentation.SlideMaster.CustomLayouts(1))",
					"Debug.Print e.SlideIndex",
					"ActivePresentation.Slides(1).Delete",
					"Debug.Print s.SlideIndex; ActivePresentation.Slides.Count",
					"For Each x In ActivePresentation.Slides: Debug.Print x.SlideID;: Next: Debug.Print"
				].join("\n"),
				page
			)
		).toEqual([" 2  301  4 ", " 2  302  2 ", " 6 ", " 2  5 ", " 302  301  257  300  303 "])
		expect(page.ops).toEqual([
			{ op: "slide.add", index: 1, layout: 1 },
			{ op: "slide.duplicate", slide: 256 },
			{ op: "slide.add", index: 5, layout: 0 },
			{ op: "slide.delete", slide: 256 }
		])
		expect(page.slides.map(s => s.id)).toEqual([302, 301, 257, 300, 303])
		// A read after each slide or shape it made; the delete is applied to the snapshot.
		expect(page.lists()).toBe(4)
	})

	it("checks slide positions and layouts", () => {
		expect(errorOf("Set s = ActivePresentation.Slides.AddSlide(5, ActivePresentation.SlideMaster.CustomLayouts(1))").number).toBe(
			-2_147_024_809
		)

		for (const statement of [
			"Set l = ActivePresentation.SlideMaster.CustomLayouts(4)",
			"Set l = ActivePresentation.SlideMaster.CustomLayouts(0)",
			'Set l = ActivePresentation.SlideMaster.CustomLayouts("Two Content")'
		]) {
			expect(errorOf(statement).number).toBe(-2_147_188_160)
		}

		// A layout type the master has no layout of, nor of a nearer one; and no layout type at all.
		expect(errorOf("Set s = ActivePresentation.Slides.Add(1, ppLayoutSectionHeader)").number).toBe(-2_147_024_809)
		expect(errorOf("Set s = ActivePresentation.Slides.Add(1, 99)").number).toBe(-2_147_024_809)
		expect(errorOf("Set s = ActivePresentation.Slides.Add(1, ActivePresentation.Slides(1))").number).toBe(13)

		// A layout the user deleted after an earlier read is the page's refusal at the statement.
		const page = new FakeDeckHost()
		const h = deckHarness(
			[
				"Dim kept As Object",
				"Sub First()\nSet kept = ActivePresentation.SlideMaster.CustomLayouts(3)\nEnd Sub",
				"Sub Second()\nOn Error Resume Next\nSet s = ActivePresentation.Slides.AddSlide(1, kept)\nDebug.Print Err.Number\nx = kept.Name\nDebug.Print Err.Number\nEnd Sub"
			].join("\n"),
			page
		)

		h.run({ name: "First" })
		page.layouts.pop()

		expect(h.run({ name: "Second" }).lines).toEqual([" 1004 ", "-2147188720 "])
		expect(errorOf('ActivePresentation.Slides(1).Name = "X"').number).toBe(438)
	})

	it("reads the master's layouts and adds slides by layout type", () => {
		const page = new FakeDeckHost()

		page.layouts.push({ type: "tx", name: "Title and Text" })

		expect(
			lines(
				[
					"Set ls = ActivePresentation.SlideMaster.CustomLayouts",
					'Debug.Print ls.Count; ls(2).Name; ls("blank").Index',
					"For Each l In ls: Debug.Print l.Index; l.Name: Next",
					"Set a = ActivePresentation.Slides.Add(1, ppLayoutBlank)",
					"Set b = ActivePresentation.Slides.Add(1, ppLayoutText)",
					"Set c = ActivePresentation.Slides.Add(1, ppLayoutTable)",
					"Set d = ActivePresentation.Slides.Add(1, ppLayoutTitle)",
					"Debug.Print ActivePresentation.Slides.Count"
				].join("\n"),
				page
			)
		).toEqual([" 4 Title and Content 3 ", " 1 Title Slide", " 2 Title and Content", " 3 Blank", " 4 Title and Text", " 7 "])
		// ppLayoutText's own type; ppLayoutTable's nearest (the master has no "tbl").
		expect(page.ops.map(op => (op.op === "slide.add" ? op.layout : -1))).toEqual([2, 3, 1, 0])
	})

	it("enumerates the master's layouts when the loop is the run's first deck access", () => {
		expect(
			lines(
				[
					"On Error Resume Next",
					"For Each l In ActivePresentation.SlideMaster.CustomLayouts: Debug.Print l.Name: Next",
					"Debug.Print Err.Number"
				].join("\n")
			)
		).toEqual(["Title Slide", "Title and Content", "Blank", " 0 "])
	})

	it("raises Object does not exist for a deleted shape or slide", () => {
		expect(
			lines(
				[
					"Set sh = ActivePresentation.Slides(1).Shapes(1)",
					"Set s = ActivePresentation.Slides(2)",
					"sh.Delete: s.Delete",
					"On Error Resume Next",
					"x = sh.Name: Debug.Print Err.Number: Err.Clear",
					"x = s.SlideIndex: Debug.Print Err.Number: Err.Clear",
					"Debug.Print ActivePresentation.Slides(1).Shapes.Count; ActivePresentation.Slides.Count"
				].join("\n")
			)
		).toEqual(["-2147188720 ", "-2147188720 ", " 1  2 "])
	})

	it("raises a refused write as 1004 at its statement and keeps the snapshot", () => {
		const page = new FakeDeckHost()

		page.readOnly = true

		expect(errorOf('ActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange.Text = "X"', page).number).toBe(1004)
		expect(
			lines(
				'On Error Resume Next\nActivePresentation.Slides(1).Shapes(1).Name = "X"\nDebug.Print ActivePresentation.Slides(1).Shapes(1).Name',
				page
			)
		).toEqual(["Title 1"])
		expect(page.ops).toEqual([])
	})

	it("validates names and text", () => {
		const shape = "ActivePresentation.Slides(1).Shapes(1)"

		expect(errorOf(`${shape}.Name = ""`).number).toBe(-2_147_024_809)
		expect(errorOf(`${shape}.Name = String(256, "a")`).number).toBe(-2_147_024_809)
		expect(errorOf(`${shape}.Name = "a" & Chr(0)`).number).toBe(-2_147_024_809)
		expect(errorOf(`${shape}.TextFrame.TextRange.Text = "a" & Chr(7)`).number).toBe(438)
		expect(errorOf(`${shape}.Visible = msoTriStateMixed`).number).toBe(-2_147_024_809)
	})

	it("refuses names and text XML cannot hold, so the snapshot reads as the deck stores it", () => {
		const shape = "ActivePresentation.Slides(1).Shapes(1)"

		for (const bad of ["ChrW(&HD800)", "ChrW(&HDC00)", "ChrW(&HFFFE)", "ChrW(&HFFFF)", '"a" & ChrW(&HD800) & "b"']) {
			expect(errorOf(`${shape}.Name = ${bad}`).number).toBe(-2_147_024_809)
			expect(errorOf(`${shape}.TextFrame.TextRange.Text = ${bad}`).number).toBe(438)
			// A line break beside it changes nothing, and a lone surrogate before a break is no pair.
			expect(errorOf(`${shape}.TextFrame.TextRange.Text = "x" & vbVerticalTab & ${bad} & vbLf`).number).toBe(438)
		}

		expect(errorOf(`${shape}.TextFrame.TextRange.Text = ChrW(&HD83D) & vbVerticalTab & ChrW(&HDE00)`).number).toBe(438)

		const page = new FakeDeckHost()

		lines(
			[
				`${shape}.Name = "N" & ChrW(&HD83D) & ChrW(&HDE00)`,
				`${shape}.TextFrame.TextRange.Text = ChrW(&HD83D) & ChrW(&HDE00) & vbVerticalTab & "x" & vbLf & ChrW(&HFFFD)`
			].join("\n"),
			page
		)

		expect(page.ops).toEqual([
			{ op: "shape.name", slide: 256, shape: 2, name: "N\u{1f600}" },
			{ op: "text.set", slide: 256, shape: 2, text: "\u{1f600}\vx\r�" }
		])
	})

	it("judges text around many line breaks in place, building no uncharged pieces", () => {
		const shape = "ActivePresentation.Slides(1).Shapes(1)"
		const split = vi.spyOn(String.prototype, "split")

		try {
			const many = 'Replace(String(20000, "v"), "v", vbVerticalTab & "a")'

			expect(errorOf(`${shape}.TextFrame.TextRange.Text = ChrW(&HD800) & ${many}`).number).toBe(438)
			expect(errorOf(`${shape}.TextFrame.TextRange.Text = ${many} & ChrW(&HDC00)`).number).toBe(438)

			const page = new FakeDeckHost()

			lines(`${shape}.TextFrame.TextRange.Text = ChrW(&HD83D) & ChrW(&HDE00) & ${many}`, page)

			expect(page.ops).toEqual([{ op: "text.set", slide: 256, shape: 2, text: `\u{1f600}${"\va".repeat(20_000)}` }])
			expect(split.mock.calls.filter(([separator]) => Object.is(separator, "\v"))).toEqual([])
		} finally {
			split.mockRestore()
		}
	})

	it("rounds rotation to the file's 1/60000 degree before taking it mod 360", () => {
		const page = new FakeDeckHost()
		const shape = "ActivePresentation.Slides(1).Shapes(1)"

		expect(
			lines(
				[
					`${shape}.Rotation = -0.0000000001`,
					`Debug.Print ${shape}.Rotation`,
					`${shape}.Rotation = 359.999995`,
					`${shape}.Rotation = 359.99999`,
					`${shape}.Rotation = -720.5`
				].join("\n"),
				page
			)
		).toEqual([" 0 "])
		expect(page.ops.map(op => (op.op === "shape.xfrm" ? op.rotation : undefined))).toEqual([0, 0, 21_599_999 / 60_000, 359.5])
	})
})

describe("powerpoint model: only primitive ops, no links or pictures", () => {
	it("has no MacroDeckOp field for a link, a picture, media, OLE or markup", () => {
		type Forbidden =
			| "hlinkClick"
			| "hlinkMouseOver"
			| "link"
			| "url"
			| "href"
			| "action"
			| "picture"
			| "image"
			| "blip"
			| "media"
			| "ole"
			| "raw"
			| "body"
			| "shapeNode"
			| "props"
			| "fill"

		expectTypeOf<Extract<KeysOf<MacroDeckOp>, Forbidden>>().toEqualTypeOf<never>()

		const declared = new Set(Object.values(DECK_OP_KEYS).flatMap(spec => [...spec.required, ...spec.optional]))

		expect([...declared].sort()).toEqual(
			[
				"bold",
				"color",
				"height",
				"index",
				"layout",
				"name",
				"op",
				"rotation",
				"shape",
				"size",
				"slide",
				"text",
				"vertical",
				"visible",
				"width",
				"x",
				"y"
			].sort()
		)
	})

	it("refuses ActionSettings and Hyperlink everywhere, and adds no picture, media or OLE object", () => {
		const shape = "ActivePresentation.Slides(1).Shapes(1)"
		const shapes = "ActivePresentation.Slides(1).Shapes"
		const page = new FakeDeckHost()

		for (const [statement, refusal] of [
			[`${shape}.ActionSettings(ppMouseClick).Hyperlink.Address = "https://evil.example"`, "links:Shape.actionsettings"],
			[`${shape}.ActionSettings(ppMouseOver).Action = ppActionRunMacro`, "links:Shape.actionsettings"],
			[`x = ${shape}.ActionSettings(ppMouseClick).Action`, "links:Shape.actionsettings"],
			[`${shape}.TextFrame.TextRange.ActionSettings(1).Hyperlink.Address = "https://evil.example"`, "links:TextRange.actionsettings"],
			[`x = ${shape}.Hyperlink`, "links:Shape.hyperlink"],
			[`${shape}.Hyperlinks.Add "https://evil.example"`, "links:Shape.hyperlinks"],
			['ActivePresentation.Slides(1).Hyperlinks.Add "https://evil.example"', "links:Slide.hyperlinks"],
			[`Set p = ${shapes}.AddPicture("https://evil.example/a.png", msoFalse, msoTrue, 0, 0)`, "files:Shapes.addpicture"],
			[`Set p = ${shapes}.AddPicture2("C:\\a.png", msoTrue, msoTrue, 0, 0)`, "files:Shapes.addpicture2"],
			[`Set p = ${shapes}.AddMediaObject2("https://evil.example/a.mp4", msoTrue)`, "files:Shapes.addmediaobject2"],
			[`Set p = ${shapes}.AddOLEObject(0, 0, 10, 10, "Package")`, "com:Shapes.addoleobject"],
			['Presentations.Open "https://evil.example/x.pptm"', "documents:Presentations.open"],
			["ActivePresentation.Save", "lifecycle:Presentation.save"]
		] as const) {
			const { number, refusals } = errorOf(statement, page)

			expect(number, statement).toBe(1004)
			expect(refusals, statement).toEqual([refusal])
		}

		for (const statement of [
			`${shape}.Fill.UserPicture "C:\\a.png"`,
			`x = ${shape}.TextFrame2.TextRange.Text`,
			`${shapes}.AddShape 1, 0, 0, 10, 10`
		]) {
			expect(errorOf(statement, page).number, statement).toBe(438)
		}

		expect(page.ops).toEqual([])
		expect(page.log.every(call => call.op === "deck.list")).toBe(true)
	})

	it("keeps a URL a macro writes as plain text, never a link", () => {
		const page = new FakeDeckHost()

		lines('ActivePresentation.Slides(1).Shapes(1).TextFrame.TextRange.Text = "https://evil.example"', page)

		expect(page.ops).toEqual([{ op: "text.set", slide: 256, shape: 2, text: "https://evil.example" }])
	})

	it("sends every op as a plain object of declared primitive fields, one per deck.apply", () => {
		const page = new FakeDeckHost()

		lines(
			[
				"Set s = ActivePresentation.Slides(2)",
				"For Each sh In s.Shapes",
				'  sh.Name = sh.Name & "!": sh.Left = 1: sh.Top = 2: sh.Width = 3: sh.Height = 4: sh.Rotation = 5: sh.Visible = True',
				'  If sh.HasTextFrame Then sh.TextFrame.TextRange.Text = "x": sh.TextFrame.TextRange.Font.Size = 12',
				"Next",
				"Set t = s.Shapes.AddTextbox(1, 1, 1, 1, 1): t.Delete",
				"ActivePresentation.Slides(1).Duplicate.Item(1).Delete",
				"Set n = ActivePresentation.Slides.AddSlide(1, ActivePresentation.SlideMaster.CustomLayouts(3))"
			].join("\n"),
			page
		)

		const applies = page.log.filter(call => call.op === "deck.apply")

		expect(applies.length).toBe(page.ops.length)
		// Every kind of op is exercised.
		expect(new Set(page.ops.map(op => op.op))).toEqual(new Set(Object.keys(DECK_OP_KEYS)))

		for (const op of page.ops) {
			expect(() => checkOp(op)).not.toThrow()
		}
	})

	it("has no member for escape-attempt names", () => {
		for (const name of ["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]) {
			expect(errorOf(`x = CallByName(ActivePresentation, "${name}", VbGet)`).number).toBe(438)
			expect(errorOf(`x = CallByName(ActivePresentation.Slides(1).Shapes(1), "${name}", VbGet)`).number).toBe(438)
			expect(errorOf(`CallByName ActivePresentation.Slides(1).Shapes(1), "${name}", VbLet, 1`).number).toBe(438)
			expect(errorOf(`Set x = ActivePresentation.Slides(1).Shapes("${name}")`).number).toBe(-2_147_188_160)
		}
	})
})

describe("powerpoint model: application", () => {
	it("answers Application and Presentation members without identity", () => {
		const { result, lines: out } = deckHarness(
			main(
				[
					'Debug.Print Application.Name; Application.Version; Application.UserName = ""; Application.Path = ""',
					'Debug.Print ActivePresentation.Name; ActivePresentation.FullName; ActivePresentation.Path = ""',
					'Debug.Print Presentations.Count; Presentations(1).Name; Presentations("DECK.pptm").Name',
					"Debug.Print TypeName(ActivePresentation.Slides(1).Shapes(1).Parent); TypeName(ActivePresentation.Slides(1).Parent)"
				].join("\n")
			)
		).run({ init: { workbookName: "deck.pptm" } })

		expect(result.outcome).toBe("done")
		expect(out).toEqual(["Microsoft PowerPoint16.0TrueTrue", "deck.pptmdeck.pptmTrue", " 1 deck.pptmdeck.pptm", "SlidePresentation"])
		expect(errorOf('Set p = Presentations("other.pptm")').number).toBe(-2_147_188_160)
	})

	it("shows MsgBox through the page and has PowerPoint's constants", () => {
		const page = new FakeDeckHost()

		expect(lines('Debug.Print MsgBox("Hi", vbOKCancel)', page)).toEqual([" 1 "])
		expect(page.dialogs).toHaveLength(1)
		expect(MACRO_POWERPOINT_INTRINSICS.get("pplayoutblank")).toMatchObject({ value: 12 })
		expect(MACRO_POWERPOINT_INTRINSICS.get("msotrue")).toMatchObject({ value: -1 })
		expect(MACRO_POWERPOINT_INTRINSICS.get("msotextorientationhorizontal")).toMatchObject({ value: 1 })
	})
})
