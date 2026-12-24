import { describe, expect, it } from "vitest"
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"
import { makePdf } from "./pdfedit/fixtures"
import { pdfLinks } from "../dom/pdf/links"
import { PdfFinder } from "../dom/pdf/find"
import type { PdfPageText } from "../dom/pdfedit/text"
import {
	MupdfPdfDocument,
	PageViewport,
	placementPosition,
	placementRectKey,
	placementStart,
	rectPosition,
	type PdfEditEngine
} from "../react/pdfedit/index"
import { placementKey, startPlacement } from "../react/pdfedit/tools/placement"
import type { ToolKeyName } from "../react/pdfedit/tools/types"

// The editor's engine behind pdf.js's document contract (react/pdfedit/mupdfDocument.ts), over a stand-in engine.

const TEXT: PdfPageText = {
	lines: [{ str: "Hello world", x: 72, y: 760, size: 18, dx: 1, dy: 0, width: 100, dir: "ltr" }],
	links: [
		{ rect: [72, 450, 200, 470], url: "https://filen.io/" },
		{ rect: [72, 420, 200, 440], page: 1, left: 0, top: 800 }
	]
}

interface Drawn {
	readonly tile: readonly number[]
	readonly at: readonly [number, number]
}

function fakeEngine(): {
	readonly engine: PdfEditEngine
	readonly calls: string[]
	readonly tiles: unknown[]
	readonly asked: unknown[]
} {
	const calls: string[] = []
	const tiles: unknown[] = []
	const asked: unknown[] = []
	const call = (op: string, args: unknown): Promise<unknown> => {
		calls.push(op)

		if (op === "pages") {
			const from = Number(Reflect.get(args as object, "from"))
			const count = Number(Reflect.get(args as object, "count"))

			asked.push([from, count])

			// A 2-page document unless a test reads further.
			return Promise.resolve(
				Array.from({ length: Math.max(0, Math.min(count, 2_000 - from)) }, (_, index) => ({
					width: 595,
					height: 842,
					label: String(from + index + 1)
				}))
			)
		}
		if (op === "text") return Promise.resolve(TEXT)
		if (op === "destination") return Promise.resolve({ page: 1, left: 10, top: 20 })
		if (op === "render") {
			tiles.push(args)

			return Promise.resolve({ bitmap: { width: 1, height: 1, close: () => undefined }, tile: Reflect.get(args as object, "tile") })
		}

		return Promise.resolve(null)
	}

	return {
		engine: {
			call: call as PdfEditEngine["call"],
			queued: ((op: string, args: unknown) => ({ promise: call(op, args), cancel: () => undefined })) as PdfEditEngine["queued"]
		},
		calls,
		tiles,
		asked
	}
}

const FACTS = { info: { Title: "T" }, permissions: null, signatures: null, outline: null }

describe("the editor's document", () => {
	it("lays pages out as pdf.js would", async () => {
		const task = pdfjs.getDocument({ data: makePdf({ pages: 1 }), verbosity: 0 })
		const pdfjsPage = await (await task.promise).getPage(1)

		for (const rotation of [0, 90, 180, 270]) {
			const ours = new PageViewport({ viewBox: [0, 0, 595, 842], scale: 1.5, rotation })
			const theirs = pdfjsPage.getViewport({ scale: 1.5, rotation })

			expect(ours.transform).toEqual(theirs.transform)
			expect([ours.width, ours.height]).toEqual([theirs.width, theirs.height])
			expect(ours.convertToViewportPoint(72, 760)).toEqual(theirs.convertToViewportPoint(72, 760))
			expect(ours.clone({ scale: 2 }).transform).toEqual(theirs.clone({ scale: 2 }).transform)
		}

		await task.destroy()
	})

	it("serves text, links and tiles from the engine", async () => {
		const { engine, tiles } = fakeEngine()
		const document = MupdfPdfDocument.open(engine, { pageCount: 2, tileSize: 512, facts: FACTS })
		const page = await document.getPage(1)
		const viewport = page.getViewport({ scale: 1.5, rotation: 0 })

		expect([viewport.width, viewport.height]).toEqual([892.5, 1263])

		const content = await page.getTextContent()

		expect(content.items).toEqual([
			expect.objectContaining({ str: "Hello world", transform: [18, 0, -0, 18, 72, 760], width: 100, hasEOL: true })
		])
		expect(pdfLinks(await page.getAnnotations({ intent: "display" }))).toEqual([
			{ kind: "external", rect: [72, 450, 200, 470], url: "https://filen.io/" },
			{ kind: "internal", rect: [72, 420, 200, 440], dest: [1, { name: "XYZ" }, 0, 800, null] }
		])

		const drawn: Drawn[] = []
		const context = {
			canvas: { width: 1000, height: 600 },
			drawImage: (_bitmap: unknown, x: number, y: number) => {
				drawn.push({ tile: [], at: [x, y] })
			}
		}

		await page.render({ canvasContext: context, viewport, transform: [2, 0, 0, 2, 0, 0] }).promise
		expect(tiles).toEqual([
			{ page: 0, scale: 3, rotation: 0, tile: [0, 0, 512, 512], priority: "visible" },
			{ page: 0, scale: 3, rotation: 0, tile: [512, 0, 1000, 512], priority: "visible" },
			{ page: 0, scale: 3, rotation: 0, tile: [0, 512, 512, 600], priority: "visible" },
			{ page: 0, scale: 3, rotation: 0, tile: [512, 512, 1000, 600], priority: "visible" }
		])
		expect(drawn.map(entry => entry.at)).toEqual([
			[0, 0],
			[512, 0],
			[0, 512],
			[512, 512]
		])
		expect(await document.getMetadata()).toEqual({ info: { Title: "T" } })
		expect(await document.getPageIndex({ num: 7, gen: 0 })).toBe(1)
	})

	it("renders the part of the page a translated transform puts under the canvas (a detail canvas)", async () => {
		const { engine, tiles } = fakeEngine()
		const document = MupdfPdfDocument.open(engine, { pageCount: 1, tileSize: 512, facts: FACTS })
		const page = await document.getPage(1)
		const viewport = page.getViewport({ scale: 1.5, rotation: 0 })
		const drawn: Drawn[] = []
		const context = {
			canvas: { width: 600, height: 300 },
			drawImage: (_bitmap: unknown, x: number, y: number) => {
				drawn.push({ tile: [], at: [x, y] })
			}
		}

		await page.render({ canvasContext: context, viewport, transform: [2, 0, 0, 2, -800, -1000] }).promise
		expect(tiles).toEqual([
			{ page: 0, scale: 3, rotation: 0, tile: [800, 1000, 1312, 1300], priority: "visible" },
			{ page: 0, scale: 3, rotation: 0, tile: [1312, 1000, 1400, 1300], priority: "visible" }
		])
		expect(drawn.map(entry => entry.at)).toEqual([
			[0, 0],
			[512, 0]
		])
	})

	it("names a read document's generation in every request, and keeps each line's direction", async () => {
		const requests: (readonly [string, unknown])[] = []
		const rtl: PdfPageText = {
			lines: [{ ...TEXT.lines[0], str: "\u05e9\u05dc\u05d5\u05dd", dir: "rtl" } as PdfPageText["lines"][number]],
			links: []
		}
		const call = (op: string, args: unknown): Promise<unknown> => {
			requests.push([op, args])

			if (op === "pages") return Promise.resolve([{ width: 300, height: 400, label: "1" }])
			if (op === "text") return Promise.resolve(rtl)
			if (op === "outline") return Promise.resolve([{ title: "One", dest: [0, { name: "XYZ" }, 0, 0], items: [] }])
			if (op === "destination") return Promise.resolve({ page: 0, left: null, top: null })
			if (op === "render") return Promise.resolve({ bitmap: { width: 1, height: 1, close: () => undefined }, tile: [0, 0, 1, 1] })

			return Promise.resolve(null)
		}
		const engine = {
			call: call as PdfEditEngine["call"],
			queued: ((op: string, args: unknown) => ({ promise: call(op, args), cancel: () => undefined })) as PdfEditEngine["queued"]
		}
		const document = MupdfPdfDocument.open(engine, { pageCount: 1, tileSize: 512, facts: FACTS, generation: 3 })
		const page = await document.getPage(1)

		expect((await page.getTextContent()).items).toEqual([expect.objectContaining({ dir: "rtl" })])
		await page.render({
			canvasContext: { canvas: { width: 10, height: 10 }, drawImage: () => undefined },
			viewport: page.getViewport({ scale: 1 })
		}).promise
		await document.getDestination("chapter.xhtml#a")
		page.cleanup()

		const outline = await document.getOutline()

		expect(await document.getOutline()).toBe(outline)
		expect(requests.filter(([op]) => op === "outline")).toHaveLength(1)
		expect(requests.map(([op, args]) => [op, Reflect.get(args as object, "generation")])).toEqual([
			["pages", 3],
			["text", 3],
			["render", 3],
			["destination", 3],
			["evict", 3],
			["outline", 3]
		])
	})

	it("hands out new page objects only for the pages a change touched", async () => {
		const { engine, calls } = fakeEngine()
		const first = MupdfPdfDocument.open(engine, { pageCount: 2, tileSize: 512, facts: FACTS })
		const one = await first.getPage(1)
		const two = await first.getPage(2)
		const next = first.next([1], 2)

		expect(next).not.toBe(first)
		expect(await next.getPage(1)).toBe(one)
		expect(await next.getPage(2)).not.toBe(two)
		expect(calls.filter(op => op === "pages")).toHaveLength(3)
	})

	it("reads a kept page's links again once pages were removed, inserted or moved, not after an edit", async () => {
		const { engine, calls } = fakeEngine()
		const texts = () => calls.filter(op => op === "text").length
		const first = MupdfPdfDocument.open(engine, { pageCount: 5, tileSize: 512, facts: FACTS })
		const page = await first.getPage(1)
		const links = () => page.getAnnotations({ intent: "display" })

		await links()
		await links()
		expect(texts()).toBe(1)

		const edited = first.next([2], 5)

		expect(edited.pageOrder).toBe(first.pageOrder)
		await links()
		expect(texts()).toBe(1)

		// The last page removed (no page moves), one inserted before the last, two swapped.
		let document = edited
		const orders = new Set([edited.pageOrder])

		for (const [index, change] of [
			{ pages: [], count: 4 },
			{ pages: [3, 4], count: 5 },
			{ pages: [2, 3], count: 5 }
		].entries()) {
			document = document.next(change.pages, change.count)
			orders.add(document.pageOrder)
			expect(await document.getPage(1)).toBe(page)
			await links()
			// Held again while the page is shown.
			await links()
			expect(texts()).toBe(index + 2)
		}

		expect(orders.size).toBe(4)
	})

	it("reads the pages asked for together in runs of consecutive pages, a few requests for many", async () => {
		const { engine, asked } = fakeEngine()
		const document = MupdfPdfDocument.open(engine, { pageCount: 2_000, tileSize: 512, facts: FACTS })
		const wanted = [...Array.from({ length: 1_500 }, (_, index) => index + 1), 1_700, 1_702, 1_703, 2_001]
		const read = await Promise.allSettled(wanted.map(page => document.getPage(page)))

		expect(asked).toEqual([
			...Array.from({ length: 24 }, (_, index) => [index * 64, index === 23 ? 1_500 - 23 * 64 : 64]),
			[1_699, 1],
			[1_701, 2],
			[2_000, 1]
		])
		expect(read.slice(0, -1).every(entry => entry.status === "fulfilled")).toBe(true)
		expect(read.at(-1)?.status).toBe("rejected")
		expect(((await document.getPage(1_703)) as unknown as { label: string }).label).toBe("1703")
		expect(asked).toHaveLength(27)
	})

	it("finds text through the viewer's finder", async () => {
		const { engine } = fakeEngine()
		const document = MupdfPdfDocument.open(engine, { pageCount: 2, tileSize: 512, facts: FACTS })
		const finder = new PdfFinder(document, { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 })
		const result = await finder.search("world", false, { aborted: false })

		expect(result?.matches.length).toBe(10)
	})

	it("holds the text of shown pages only: a whole-document read keeps no page's text", async () => {
		const { engine, calls } = fakeEngine()
		const document = MupdfPdfDocument.open(engine, { pageCount: 2, tileSize: 512, facts: FACTS })
		const texts = () => calls.filter(op => op === "text").length
		const first = await document.getPage(1)
		const second = await document.getPage(2)

		// Read once each (as Compare does): nothing stays, so a second read asks again.
		await first.getTextContent()
		await second.getAnnotations({ intent: "any" })
		await first.getTextContent()
		expect(texts()).toBe(3)

		// Two reads at once share one request.
		await Promise.all([second.getTextContent(), second.getTextContent()])
		expect(texts()).toBe(4)

		// A shown page (its text layer or links read) keeps its text until the view lets it go.
		await first.streamTextContent().getReader().read()
		await first.getTextContent()
		await first.getAnnotations({ intent: "display" })
		expect(texts()).toBe(5)

		first.cleanup()
		await first.getTextContent()
		await first.getTextContent()
		expect(texts()).toBe(7)
	})
})

describe("find across revisions", () => {
	it("reads again only the pages a change touched, and anew for another document", async () => {
		const { engine, calls } = fakeEngine()
		const slicing = { pause: () => Promise.resolve(), sliceMs: 8, now: () => 0 }
		const first = MupdfPdfDocument.open(engine, { pageCount: 3, tileSize: 512, facts: FACTS })
		const finder = new PdfFinder(first, slicing)

		expect((await finder.search("world", false, { aborted: false }))?.matches.length).toBe(15)
		expect(calls.filter(op => op === "text")).toHaveLength(3)

		const second = first.next([1], 3)

		expect(second.revises(first)).toBe(true)
		expect(first.revises(MupdfPdfDocument.open(engine, { pageCount: 3, tileSize: 512, facts: FACTS }))).toBe(false)

		const revised = finder.revise(second)

		expect((await revised.search("world", false, { aborted: false }))?.matches.length).toBe(15)
		expect(calls.filter(op => op === "text")).toHaveLength(4)

		// A revision of a revision keeps what the one before had kept, read or not.
		const third = second.next([2], 3)

		expect((await revised.revise(third).search("hello", false, { aborted: false }))?.matches.length).toBe(15)
		expect(calls.filter(op => op === "text")).toHaveLength(5)

		const other = MupdfPdfDocument.open(engine, { pageCount: 3, tileSize: 512, facts: FACTS })

		await finder.revise(other).search("world", false, { aborted: false })
		expect(calls.filter(op => op === "text")).toHaveLength(8)
	})
})

describe("keyboard placement", () => {
	const page = { width: 600, height: 800 }

	it("places, moves, resizes and stays on the page", () => {
		let rect = placementStart(page, { width: 100, height: 50 })

		expect(rect).toEqual({ x: 250, y: 375, width: 100, height: 50 })

		const step = (key: string, shiftKey = false, altKey = false) => {
			const next = placementRectKey(rect, page, { key, shiftKey, altKey })

			if (next?.kind === "move") rect = next.rect

			return next
		}

		step("ArrowRight", true)
		step("ArrowUp")
		expect(rect).toMatchObject({ x: 260, y: 376 })
		step("ArrowDown", false, true)
		expect(rect).toMatchObject({ y: 375, height: 51 })
		expect(placementPosition(rect, page)).toEqual({ left: 260, top: 374, width: 100, height: 51 })

		for (let index = 0; index < 100; index++) step("ArrowLeft", true)

		expect(rect.x).toBe(0)
		expect(step("Enter")).toEqual({ kind: "commit" })
		expect(step("Escape")).toEqual({ kind: "cancel" })
		expect(step("a")).toBeNull()
	})

	it("clips an Alt-resize at the page edge and keeps the top left corner", () => {
		let rect = placementStart(page, { width: 100, height: 50 }, { x: 50, y: 0 })

		expect(rect).toEqual({ x: 0, y: 0, width: 100, height: 50 })

		const next = placementRectKey(rect, page, { key: "ArrowDown", shiftKey: true, altKey: true })

		if (next?.kind === "move") rect = next.rect

		expect(rect).toEqual({ x: 0, y: 0, width: 100, height: 50 })
	})

	it("steps as the tools' placement does, after converting the y axis", () => {
		const keys: readonly ToolKeyName[] = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]
		const box = [0, 0, page.width, page.height] as const
		const starts = [
			{ x: 250, y: 375 },
			{ x: 0, y: 0 },
			{ x: 500, y: 750 },
			{ x: 595, y: 3 }
		]

		for (const start of starts) {
			for (const key of keys) {
				for (const shift of [false, true]) {
					for (const alt of [false, true]) {
						const rect = { ...start, width: 100, height: 50 }
						const clamped = placementStart(page, rect, { x: start.x + 50, y: start.y + 25 })
						const top = page.height - clamped.y - clamped.height
						const tool = placementKey(
							{ page: 0, box: [...box], rect: [clamped.x, top, clamped.x + clamped.width, top + clamped.height] },
							{ key, shift, alt }
						)
						const adapter = placementRectKey(clamped, page, { key, shiftKey: shift, altKey: alt })

						expect(adapter?.kind).toBe("move")

						if (adapter?.kind !== "move" || tool.state === null) throw new Error("expected a move")

						const [x0, y0, x1, y1] = tool.state.rect

						expect(adapter.rect).toEqual({ x: x0, y: page.height - y1, width: x1 - x0, height: y1 - y0 })
						expect(placementPosition(adapter.rect, page)).toEqual(rectPosition(tool.state.rect, [...box]))
					}
				}
			}
		}

		expect(placementStart(page, { width: 100, height: 50 })).toEqual({ x: 250, y: 375, width: 100, height: 50 })
		expect(startPlacement({ page: 0, box: [...box] }, { width: 100, height: 50 }).rect).toEqual([250, 375, 350, 425])
		expect(
			placementRectKey(placementStart(page, { width: 10, height: 10 }), page, { key: "Enter", shiftKey: false, altKey: false })
		).toEqual({
			kind: "commit"
		})
		expect(
			placementRectKey(placementStart(page, { width: 10, height: 10 }), page, { key: "Escape", shiftKey: true, altKey: true })
		).toEqual({
			kind: "cancel"
		})
	})
})
