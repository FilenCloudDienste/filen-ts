import { describe, expect, it } from "vitest"
import type { FontFaceDescriptor, FontHost } from "../core/fonts/index"
import type { SheetRenderStyle } from "../core/sheet/protocol"
import { SheetGridModel } from "../react/sheet/model"
import { BorderPainter } from "../react/sheet/paint/borders"
import type { GridCanvas } from "../react/sheet/paint/canvas"
import { paintCells } from "../react/sheet/paint/cells"
import { SheetFaces } from "../react/sheet/paint/faces"
import { PatternCache } from "../react/sheet/paint/patterns"
import { TextMeasurer, textFont } from "../react/sheet/paint/text"
import { DEFAULT_THEME } from "../react/sheet/theme"
import { gridView } from "../react/sheet/view"
import { RecordingCanvas, fontPx } from "./sheetGridCanvas"
import { buildFixture, openFixture } from "./sheetSessionFixtures"

// Cell text on screen draws in the faces the document engines resolve a family to: Calibri in the bundled Carlito
// where Calibri is not installed, loaded on first use, then drawn again.

const THEME = "Calibri, Carlito, Arial, sans-serif"
const BASE: SheetRenderStyle = { font: "Calibri", size: 11 }

function host(installed: readonly string[] = []): { host: FontHost; added: FontFaceDescriptor[] } {
	const added: FontFaceDescriptor[] = []

	return {
		added,
		host: {
			addBytes: face => {
				added.push(face)

				return Promise.resolve(true)
			},
			addLocal: (face, name) => {
				if (!installed.includes(name)) return Promise.resolve(false)

				added.push(face)

				return Promise.resolve(true)
			},
			remove: () => undefined
		}
	}
}

async function loaded(faces: SheetFaces): Promise<void> {
	await new Promise<void>(resolve => {
		const off = faces.onLoaded(() => {
			off()
			resolve()
		})
	})
}

// Lets every face asked for settle, loaded or not (onLoaded is called only when one is drawn now).
async function settled(): Promise<void> {
	await new Promise(resolve => setTimeout(resolve, 0))
}

describe("cell faces", () => {
	it("draw a family in the bundled face that stands in for it once loaded, bold apart from regular", async () => {
		const { host: fontHost, added } = host()
		const files: string[] = []
		const faces = new SheetFaces(fontHost, {
			read: file => {
				files.push(file)

				return Promise.resolve(new Uint8Array(4))
			}
		})

		expect(textFont(BASE, BASE, THEME, 1, faces).css).toBe(`14.67px "Calibri", ${THEME}`)

		await loaded(faces)

		const regular = textFont(BASE, BASE, THEME, 1, faces).css

		expect(regular).toMatch(/^14\.67px "[^"]+", "Calibri", Calibri, Carlito, Arial, sans-serif$/)
		expect(files.some(file => /carlito/i.test(file))).toBe(true)
		expect(added.length).toBeGreaterThan(0)

		// Another style is its own face, asked for when first drawn.
		const bold: SheetRenderStyle = { ...BASE, bold: true }

		expect(textFont(bold, BASE, THEME, 1, faces).css).toBe(`bold 14.67px "Calibri", ${THEME}`)
		await loaded(faces)
		expect(textFont(bold, BASE, THEME, 1, faces).css).toMatch(/^bold 14\.67px "[^"]+", "Calibri"/)
	})

	it("draw a face at the weight its family name implies, and a condensed family as named", async () => {
		const { host: fontHost } = host()
		const faces = new SheetFaces(fontHost, { read: () => Promise.resolve(new Uint8Array(4)) })
		const semibold: SheetRenderStyle = { font: "Segoe UI Semibold" }
		const narrow: SheetRenderStyle = { font: "Arial Narrow" }

		textFont(semibold, BASE, THEME, 1, faces)
		textFont(narrow, BASE, THEME, 1, faces)
		await loaded(faces)

		expect(textFont(semibold, BASE, THEME, 1, faces).css).toMatch(/^600 14\.67px "[^"]+", "Segoe UI Semibold"/)
		expect(textFont({ ...semibold, bold: true }, BASE, THEME, 1, faces).css).toBe(`bold 14.67px "Segoe UI Semibold", ${THEME}`)
		expect(textFont(narrow, BASE, THEME, 1, faces).css).toBe(`14.67px "Arial Narrow", ${THEME}`)
	})

	it("leave the family as named without faces (print, whose PDF reads the name)", () => {
		expect(textFont({ font: "Cambria", italic: true }, BASE, THEME, 1).css).toBe(`italic 14.67px "Cambria", ${THEME}`)
		expect(textFont({ font: "Cambria" }, BASE, THEME, 1, null).css).toBe(`14.67px "Cambria", ${THEME}`)
	})

	it("ask the measurer's faces, and never for a name the canvas font cannot carry", async () => {
		const { host: fontHost } = host()
		const asked: string[] = []
		const faces = new SheetFaces(fontHost, { read: () => Promise.resolve(new Uint8Array(4)) })
		const choice = faces.choice.bind(faces)

		faces.choice = (family, bold, italic) => {
			asked.push(family)

			return choice(family, bold, italic)
		}

		const measurer = new TextMeasurer({ font: "", measureText: () => ({ width: 1 }) } as unknown as GridCanvas, faces)

		textFont({ font: 'Bad"Name' }, BASE, THEME, 1, measurer.faces)
		textFont({ font: "Arial" }, BASE, THEME, 1, measurer.faces)
		await loaded(faces)

		expect(asked).toEqual(["Arial"])
	})

	it("draw a family without a substitute in its installed copy, else in the theme's stack", async () => {
		const { host: fontHost } = host(["Inter"])
		const files: string[] = []
		const faces = new SheetFaces(fontHost, {
			read: file => {
				files.push(file)

				return Promise.resolve(new Uint8Array(4))
			}
		})

		textFont({ font: "Inter" }, BASE, THEME, 1, faces)
		textFont({ font: "Poppins" }, BASE, THEME, 1, faces)
		await loaded(faces)
		await settled()

		expect(textFont({ font: "Inter" }, BASE, THEME, 1, faces).css).toMatch(/^14\.67px "[^"]+", "Inter", Calibri/)
		expect(textFont({ font: "Poppins" }, BASE, THEME, 1, faces).css).toBe(`14.67px "Poppins", ${THEME}`)
		expect(files).toEqual([])
	})

	it("shrink text to fit in a face drawn at a size factor", async () => {
		const { host: fontHost } = host()
		const faces = new SheetFaces(fontHost, { read: () => Promise.resolve(new Uint8Array(4)) })

		textFont({ font: "Tahoma" }, BASE, THEME, 1, faces)
		await loaded(faces)

		// Drawn larger than its nominal size.
		expect(textFont({ font: "Tahoma" }, BASE, THEME, 1, faces).css).toMatch(/^14\.82px /)

		const styles =
			'<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><sz val="11"/><name val="Tahoma"/></font></fonts>' +
			'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
			'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
			'<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment shrinkToFit="1"/></xf></cellXfs>' +
			'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
		const text = "a text longer than its cell"
		const body = `<sheetData><row r="1"><c r="A1" s="1" t="inlineStr"><is><t>${text}</t></is></c></row></sheetData>`
		const { session, info } = await openFixture(buildFixture({ sheets: [{ name: "S", body }], styles }))
		const model = new SheetGridModel({ source: session, edit: session, info })
		const sheet = info.activeSheet

		model.need(sheet, [0, 0])
		await settled()
		await settled()

		const layout = model.layout(sheet)
		const axes = model.axes(sheet)

		if (layout === null || axes === null) throw new Error("no layout")

		const canvas = new RecordingCanvas()

		paintCells(
			{
				canvas,
				measurer: new TextMeasurer(canvas, faces),
				borders: new BorderPainter(canvas),
				patterns: new PatternCache(() => null)
			},
			{
				model,
				sheet,
				layout,
				view: gridView(axes, layout, { top: 0, left: 0 }, 900, 400),
				theme: DEFAULT_THEME,
				scale: 1,
				pixelRatio: 1
			}
		)

		const call = canvas.calls.find(entry => entry.op === "fillText")

		expect(call?.args[0]).toBe(text)
		// The cell's 64 px less its padding and gridline.
		expect(text.length * fontPx(call?.font ?? "") * 0.55).toBeCloseTo(57, 5)
	})

	it("probe installed fonts on a budget per workbook, not per page", async () => {
		const { host: fontHost } = host(["Inter"])
		const faces = new SheetFaces(fontHost, { read: () => Promise.resolve(new Uint8Array(4)) })

		for (let index = 0; index < 40; index++) textFont({ font: `Missing ${String(index)}` }, BASE, THEME, 1, faces)

		textFont({ font: "Inter" }, BASE, THEME, 1, faces)
		await settled()

		expect(textFont({ font: "Inter" }, BASE, THEME, 1, faces).css).toBe(`14.67px "Inter", ${THEME}`)

		// The next workbook attached.
		faces.renew()
		textFont({ font: "Inter" }, BASE, THEME, 1, faces)
		await loaded(faces)

		expect(textFont({ font: "Inter" }, BASE, THEME, 1, faces).css).toMatch(/^14\.67px "[^"]+", "Inter", Calibri/)
	})
})
