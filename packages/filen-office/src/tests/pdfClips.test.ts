import { describe, expect, it } from "vitest"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, rgba, type DrawingClip } from "../core/drawingml/displayList"
import { paintDrawingPdf } from "../core/drawingml/pdf"
import { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import { PdfWriter } from "../core/pdfwrite/writer"
import { nodeFontAssets, pdfBytes } from "./sheetPdfFixtures"

// A drawing's boolean clip regions in PDF: a region with one added clip is that clip's own chain, less what is subtracted.

type Region = Pick<DrawingClip, "add" | "subtract">

function square(list: DrawingList, x: number, y: number, size: number, clip?: { parent: number }): number {
	const command = list.commandCount
	const coord = list.coordCount

	list.moveTo(x, y)
	list.lineTo(x + size, y)
	list.lineTo(x + size, y + size)
	list.lineTo(x, y + size)
	list.close()

	if (clip !== undefined) return list.clip(IDENTITY, command, coord, false, clip.parent, 5)

	return list.addItem(
		ItemKind.PATH,
		IDENTITY,
		x,
		y,
		size,
		size,
		command,
		coord,
		list.paint({ kind: "solid", color: rgba("00FF00") }),
		-1,
		-1,
		-1,
		0,
		0
	)
}

function region(list: DrawingList, parts: Region, parent = -1): number {
	return list.clip(IDENTITY, list.commandCount, list.coordCount, false, parent, 0, parts)
}

// The clip paths the filled square is drawn through, in order: each its subpaths' first points and sizes, and its rule.
async function clipsOf(data: DrawingData): Promise<string[]> {
	const { shadows: _shadows, textFonts: _textFonts, runFonts: _runFonts, ...rest } = data
	const writer = await PdfWriter.create({ deterministic: true, deflate: null })
	const fonts = new PdfFontSet({ assets: nodeFontAssets })
	const page = writer.beginPage(200, 200)

	await paintDrawingPdf({ page, fonts, image: () => Promise.resolve(undefined), defaultFamily: "Arial" }, rest, [1, 0, 0, 1, 0, 0])
	await writer.endPage(page)

	const text = Buffer.from(pdfBytes((await writer.finish()).parts)).toString("latin1")

	fonts.close()

	const clips: string[] = []
	let path: string[] = []

	for (const line of text.split("\n")) {
		const move = /^(\S+) (\S+) m$/.exec(line)
		const rect = /^(\S+) (\S+) (\S+) (\S+) re$/.exec(line)

		if (move !== null) path.push(`${move[1]},${move[2]}`)
		else if (rect !== null) path.push(rect[3] === "0" ? "empty" : "plane")
		else if (/^W\*? n$/.test(line)) {
			clips.push(`${path.join(" ")} ${line.startsWith("W*") ? "evenodd" : "nonzero"}`)
			path = []
		} else if (/^(f|n|S)$/.test(line)) path = []
	}

	return /^f$/m.test(text) ? clips : ["nothing drawn"]
}

function list(): DrawingList {
	const out = new DrawingList()

	out.width = 100
	out.height = 100

	return out
}

describe("boolean clip regions in PDF", () => {
	it("keeps what a region subtracted from a region leaves", async () => {
		const target = list()
		const outer = square(target, 0, 0, 90, { parent: -1 })
		const first = square(target, 10, 10, 20, { parent: -1 })
		const second = square(target, 50, 50, 20, { parent: -1 })
		const once = region(target, { add: [outer], subtract: [first] })
		const twice = region(target, { add: [once], subtract: [second] })

		target.setItemClip(square(target, 0, 0, 100), twice)

		expect(await clipsOf(drawingDataOf(target))).toEqual(["0,0 nonzero", "plane 10,10 evenodd", "plane 50,50 evenodd"])
	})

	it("clips to the added clip's parents too", async () => {
		const target = list()
		const parent = square(target, 0, 0, 90, { parent: -1 })
		const child = square(target, 20, 20, 60, { parent })
		const hole = square(target, 30, 30, 10, { parent: -1 })

		target.setItemClip(square(target, 0, 0, 100), region(target, { add: [child], subtract: [hole] }))

		expect(await clipsOf(drawingDataOf(target))).toEqual(["0,0 nonzero", "20,20 nonzero", "plane 30,30 evenodd"])
	})

	it("draws nothing inside a region that adds itself", async () => {
		const target = list()
		const hole = square(target, 30, 30, 10, { parent: -1 })
		const cut = region(target, { add: [hole], subtract: [] })

		target.setItemClip(square(target, 0, 0, 100), cut)

		const data = drawingDataOf(target)
		const clips = (data.clips ?? []).map((clip, index) => (index === cut ? { ...clip, add: [cut] } : clip))

		expect(await clipsOf({ ...data, clips })).toEqual(["nothing drawn"])
	})

	it("unites several added clips in one path", async () => {
		const target = list()
		const left = square(target, 0, 0, 20, { parent: -1 })
		const right = square(target, 50, 0, 20, { parent: -1 })

		target.setItemClip(square(target, 0, 0, 100), region(target, { add: [left, right], subtract: [] }))

		expect(await clipsOf(drawingDataOf(target))).toEqual(["0,0 50,0 nonzero"])
	})

	it("draws nothing in what is cut out of nothing", async () => {
		const target = list()
		const hole = square(target, 30, 30, 10, { parent: -1 })

		target.setItemClip(square(target, 0, 0, 100), region(target, { add: [], subtract: [hole] }))

		expect(await clipsOf(drawingDataOf(target))).toEqual(["empty evenodd"])
	})
})
