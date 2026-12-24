import { afterEach, describe, expect, it, vi } from "vitest"
import {
	insertTableOp,
	insertTextBoxOp,
	slideRef,
	type ImportedSlide,
	type ShapeClip,
	type SlideClip
} from "@filen/office/core/presentation"
import type { ClipSlidesResult } from "@filen/office/dom/presentation"
import {
	clipboardPayload,
	clipboardRefusalKey,
	clipOfPaste,
	forgetClips,
	heldClip,
	holdClip,
	pasteChoices,
	pastedTableOp,
	pastedTextOp,
	planPaste,
	releaseClipsOf,
	type PasteTarget
} from "@/features/presentation/lib/presentationClipboard"

// The presentation editor's clipboard on the page: one clip for every open deck, recognised on the system clipboard
// by the HTML a copy wrote, and the paste it plans here or in another deck.

const SLIDE = slideRef(1)
const IMAGE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
const IMPORTED: ImportedSlide = {
	parts: [
		{
			name: "/ppt/slides/slide3.xml",
			contentType: "application/vnd.openxmlformats-officedocument.presentationml.slide+xml",
			bytes: new Uint8Array([1])
		}
	],
	layout: { type: "obj", name: "Title and Content" }
}

function shapes(overrides: Partial<ShapeClip> = {}): ShapeClip {
	return {
		kind: "shapes",
		format: "pptx",
		slide: SLIDE,
		shapes: [{ raw: new TextEncoder().encode("<p:sp/>") }],
		boxes: [{ x: 10, y: 10, cx: 100, cy: 100, rot: 0, flipH: false, flipV: false }],
		relationships: [],
		text: [["Hello"]],
		...overrides
	}
}

function session() {
	return {
		clipParts: vi.fn(() => Promise.resolve({ ok: true as const, parts: [] })),
		clipSlides: vi.fn((): Promise<ClipSlidesResult> => Promise.resolve({ ok: true, slides: [IMPORTED] }))
	}
}

function target(on: ReturnType<typeof session>, overrides: Partial<PasteTarget> = {}): PasteTarget {
	return { session: on, format: "pptx", order: [SLIDE, slideRef(2)], current: 0, slide: SLIDE, boxes: [], ...overrides }
}

afterEach(() => {
	forgetClips()
})

describe("the presentation clipboard", () => {
	it("pastes the held clip when the clipboard's HTML names it, and not another app's", () => {
		const held = holdClip(shapes(), session(), "clip-1")
		const { html, text } = clipboardPayload(held)

		expect(clipOfPaste({ html, text, files: [] })).toBe(held)
		expect(clipOfPaste({ html: "<p>Hello</p>", text: "Hello", files: [] })).toBeUndefined()
		// A browser that hands the page text only: the clip when it is its text.
		expect(clipOfPaste({ html: "", text: "Hello", files: [] })).toBe(held)
		expect(clipOfPaste({ html: "", text: "Other", files: [] })).toBeUndefined()
		// The clipboard not read at all (the browser refused): the held clip.
		expect(clipOfPaste(null)).toBe(held)
		// A newer copy: an older clip's HTML pastes nothing of it.
		holdClip(shapes(), session(), "clip-2")
		expect(clipOfPaste({ html, text, files: [] })).toBeUndefined()
	})

	it("plans a paste of shapes onto the slide in view, cascading over the copies already there", async () => {
		const deck = session()
		const held = holdClip(shapes(), deck)
		const plan = await planPaste(
			held,
			target(deck, { boxes: [{ x: 10, y: 10, cx: 100, cy: 100, rot: 0, flipH: false, flipV: false }] })
		)

		expect(plan).toMatchObject({ kind: "shapes", slide: SLIDE, op: { kind: "paste", dx: 95_250, dy: 95_250 } })
		expect(deck.clipParts).not.toHaveBeenCalled()
	})

	it("asks the deck a clip came from for its parts when the paste is into another", async () => {
		const source = session()
		const bytes = new Uint8Array([1, 2])

		source.clipParts.mockResolvedValue({
			ok: true,
			parts: [{ name: "ppt/media/image1.png", bytes, contentType: "image/png" }]
		} as never)

		const held = holdClip(shapes({ relationships: [{ id: "rId2", type: IMAGE, target: "ppt/media/image1.png" }] }), source)
		const plan = await planPaste(held, target(session()))

		expect(source.clipParts).toHaveBeenCalledWith(["ppt/media/image1.png"])
		expect(plan).toMatchObject({ kind: "shapes", op: { relationships: [{ id: "rId2", bytes }] } })
	})

	it("tells what is gone when the deck a clip came from closed", async () => {
		const source = session()

		source.clipParts.mockRejectedValue(new Error("closed"))

		const held = holdClip(shapes({ relationships: [{ id: "rId2", type: IMAGE, target: "ppt/media/image1.png" }] }), source)

		expect(await planPaste(held, target(session()))).toEqual({ kind: "refused", reason: "notFound" })
		expect(clipboardRefusalKey("notFound", true)).toBe("previewPptxClipboardGone")
	})

	it("plans slides after the slide in view, and into another deck as the slides it hands over", async () => {
		const deck = session()
		const clip: SlideClip = { kind: "slides", format: "pptx", slides: [SLIDE], text: [] }
		const held = holdClip(clip, deck)

		expect(await planPaste(held, target(deck))).toEqual({
			kind: "slides",
			ops: [{ family: "slide", kind: "duplicate", slide: SLIDE, at: 1 }],
			select: 1
		})
		expect(deck.clipSlides).not.toHaveBeenCalled()
		expect(await planPaste(held, target(session()))).toEqual({
			kind: "slides",
			ops: [{ family: "slide", kind: "import", at: 1, slides: [IMPORTED] }],
			select: 1
		})
		expect(deck.clipSlides).toHaveBeenCalledWith([SLIDE])
		// Into a deck of another format with no copy to take them from: refused.
		expect(await planPaste(held, target(session(), { format: "odp" }))).toEqual({ kind: "refused", reason: "unsupported" })
		expect(clipboardRefusalKey("unsupported", true)).toBe("previewPptxClipboardNotHere")
		expect(clipboardRefusalKey("unsupported", false)).toBe("previewPptxClipboardNotCopied")
	})

	it("pastes a cut's slides into another deck as they were cut, and tells what is gone when the deck closed", async () => {
		const deck = session()
		const cut = holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [], foreign: [IMPORTED] }, deck)

		expect(await planPaste(cut, target(session()))).toMatchObject({ kind: "slides", ops: [{ kind: "import", slides: [IMPORTED] }] })
		expect(deck.clipSlides).not.toHaveBeenCalled()

		const closed = session()

		closed.clipSlides.mockRejectedValue(new Error("closed"))

		const copied = holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [] }, closed)

		expect(await planPaste(copied, target(session()))).toEqual({ kind: "refused", reason: "notFound" })
	})

	it("pastes another deck's slides with their own masters when the source formatting is kept", async () => {
		const master = slideRef(40)
		const design = { master, parts: [], layouts: [{ ref: slideRef(41), part: "/ppt/slideLayouts/slideLayout1.xml" }] }
		const kept: ImportedSlide = { ...IMPORTED, design: { master, layout: slideRef(41) } }
		const deck = session()

		deck.clipSlides.mockResolvedValue({ ok: true, slides: [kept], designs: [design] })

		const copied = holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [] }, deck)

		expect(await planPaste(copied, target(session()), "source")).toEqual({
			kind: "slides",
			ops: [{ family: "slide", kind: "import", at: 1, slides: [kept], designs: [design] }],
			select: 1
		})
		expect(deck.clipSlides).toHaveBeenCalledWith([SLIDE], true)

		// A cut's: its masters asked of its deck by their refs (its slides are gone from it).
		const source = session()

		source.clipSlides.mockResolvedValue({ ok: true, slides: [], designs: [design] })

		const cut = holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [], foreign: [kept] }, source)

		expect(await planPaste(cut, target(session()), "source")).toMatchObject({
			kind: "slides",
			ops: [{ kind: "import", slides: [kept], designs: [design] }]
		})
		expect(source.clipSlides).toHaveBeenCalledWith([], [master])
	})

	it("lets go of a clip that needs its closing deck, and keeps one that does not", () => {
		const deck = session()

		holdClip(shapes(), deck)
		releaseClipsOf(deck)
		expect(heldClip()).toBeDefined()

		holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [] }, deck)
		releaseClipsOf(deck)
		expect(heldClip()).toBeUndefined()

		// A cut's slides carry what another deck takes of them.
		holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [], foreign: [IMPORTED] }, deck)
		releaseClipsOf(deck)
		expect(heldClip()).toBeDefined()
	})

	it("pastes an OpenDocument deck's copied slides into a PresentationML deck through its PresentationML copy, and into another as they are", async () => {
		const deck = session()
		const convert = vi.fn((): Promise<ClipSlidesResult> => Promise.resolve({ ok: true, slides: [IMPORTED] }))
		const held = holdClip({ kind: "slides", format: "odp", slides: [SLIDE], text: [] }, deck, "odp-clip", convert)

		expect(await planPaste(held, target(session()))).toEqual({
			kind: "slides",
			ops: [{ family: "slide", kind: "import", at: 1, slides: [IMPORTED] }],
			select: 1
		})
		expect(convert).toHaveBeenCalledWith([SLIDE], false, "pptx")
		expect(deck.clipSlides).not.toHaveBeenCalled()
		// Into another OpenDocument deck: its pages as it hands them over, nothing converted.
		expect(await planPaste(held, target(session(), { format: "odp" }))).toMatchObject({
			kind: "slides",
			ops: [{ kind: "import", slides: [IMPORTED] }]
		})
		expect(deck.clipSlides).toHaveBeenCalledWith([SLIDE])
		expect(convert).toHaveBeenCalledTimes(1)
		// Their own masters go into a PresentationML deck only.
		expect(await planPaste(held, target(session(), { format: "odp" }), "source")).toEqual({ kind: "refused", reason: "unsupported" })
		// Within its own deck: duplicated as ever.
		expect(await planPaste(held, target(deck, { format: "odp" }))).toMatchObject({ kind: "slides", ops: [{ kind: "duplicate" }] })

		// Cut slides are not in the deck its copy would be made of; another OpenDocument deck takes them as they were cut.
		const cut = holdClip(
			{ kind: "slides", format: "odp", slides: [SLIDE], text: [], held: [], foreign: [IMPORTED] },
			deck,
			"odp-cut",
			convert
		)

		expect(await planPaste(cut, target(session()))).toEqual({ kind: "refused", reason: "unsupported" })
		expect(await planPaste(cut, target(session(), { format: "odp" }))).toMatchObject({
			kind: "slides",
			ops: [{ kind: "import", slides: [IMPORTED] }]
		})
		expect(convert).toHaveBeenCalledTimes(1)

		// No way to convert: refused.
		const bare = holdClip({ kind: "slides", format: "odp", slides: [SLIDE], text: [] }, deck)

		expect(await planPaste(bare, target(session()))).toEqual({ kind: "refused", reason: "unsupported" })
	})

	it("pastes a PresentationML deck's slides into an OpenDocument deck through its OpenDocument copy", async () => {
		const deck = session()
		const convert = vi.fn((): Promise<ClipSlidesResult> => Promise.resolve({ ok: true, slides: [IMPORTED] }))
		const held = holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [] }, deck, "pptx-clip", convert)

		expect(await planPaste(held, target(session(), { format: "odp" }))).toMatchObject({
			kind: "slides",
			ops: [{ kind: "import", slides: [IMPORTED] }]
		})
		expect(convert).toHaveBeenCalledWith([SLIDE], false, "odp")
		expect(deck.clipSlides).not.toHaveBeenCalled()

		// A cut's slides are PresentationML parts of a deck no longer holding them: refused.
		const cut = holdClip({ kind: "slides", format: "pptx", slides: [SLIDE], text: [], held: [], foreign: [IMPORTED] }, deck)

		expect(await planPaste(cut, target(session(), { format: "odp" }))).toEqual({ kind: "refused", reason: "unsupported" })
	})

	it("keeps the tabs of another app's text", () => {
		const op = pastedTextOp(insertTextBoxOp({ size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" }, SLIDE, 5), "Name\tScore")

		expect(op.family === "shape" && op.kind === "insert" ? op.shape.text?.paragraphs[0]?.runs : []).toEqual([
			{ kind: "r", text: "Name\tScore", rPr: {} }
		])
	})

	it("fills a pasted table's cells and merges", () => {
		const deck = { size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" as const }
		const base = insertTableOp(deck, SLIDE, 2, 2, 5)

		if (base === undefined) throw new Error("no table")

		const op = pastedTableOp(base, {
			kind: "table",
			rows: [
				[
					{ paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "Wide", rPr: { b: true } }] }], gridSpan: 2 },
					{ paragraphs: [], hMerge: true }
				],
				[{ paragraphs: [{ pPr: {}, runs: [{ kind: "r", text: "A", rPr: {} }] }] }, { paragraphs: [] }]
			]
		})
		const rows = op.family === "shape" && op.kind === "insert" && op.shape.frame?.kind === "table" ? op.shape.frame.table.rows : []

		expect(rows[0]?.cells[0]).toMatchObject({ gridSpan: 2, text: { paragraphs: [{ runs: [{ text: "Wide", rPr: { b: true } }] }] } })
		expect(rows[0]?.cells[1]).toMatchObject({ hMerge: true })
		expect(rows[1]?.cells[0]?.text.paragraphs[0]?.runs).toEqual([{ kind: "r", text: "A", rPr: {} }])
		// An empty pasted cell keeps the new table's own empty paragraph.
		expect(rows[1]?.cells[1]?.text.paragraphs).toHaveLength(1)
	})

	it("puts a pasted table's caption in a text box above it, as one step", () => {
		const caption = [{ pPr: {}, runs: [{ kind: "r" as const, text: "Cap", rPr: { i: true } }] }]

		for (const format of ["pptx", "odp"] as const) {
			// As many rows as a paste takes: the table alone is taller than the slide.
			for (const count of [1, 17, 75]) {
				const base = insertTableOp({ size: { cx: 12_192_000, cy: 6_858_000 }, format }, SLIDE, count, 2, 8)

				if (base?.family !== "shape" || base.kind !== "insert") throw new Error("no table")

				const op = pastedTableOp(base, { kind: "table", rows: [[{ paragraphs: [] }, { paragraphs: [] }]], caption })
				const [table, box] = op.family === "batch" ? op.ops : []

				if (table?.family !== "shape" || table.kind !== "insert" || box?.family !== "shape" || box.kind !== "insert")
					throw new Error("not two inserts")

				const [at, above] = [table.shape.xfrm, box.shape.xfrm]

				if (at === undefined || above === undefined) throw new Error("no boxes")

				expect(box).toMatchObject({
					slide: SLIDE,
					shape: { id: 9, txBox: true, text: { bodyPr: { anchor: "b" }, paragraphs: caption } }
				})
				expect(box.shape.props?.fill).toBe(format === "odp" ? "none" : undefined)
				expect(above.y).toBeGreaterThanOrEqual(0)
				expect(above.y + above.cy).toBe(at.y)
				expect([above.x, above.cx]).toEqual([at.x, at.cx])
				// A table with room above it stays where it goes without a caption.
				if (count === 1) expect(at).toEqual(base.shape.xfrm)
			}
		}
	})

	it("makes a pasted caption's box as tall as the lines it holds", () => {
		const run = (text: string) => ({ kind: "r" as const, text, rPr: {} })
		const heights = [
			[{ pPr: {}, runs: [run("A")] }],
			[{ pPr: {}, runs: [run("A"), { kind: "br" as const, rPr: {} }, run("B")] }],
			[
				{ pPr: {}, runs: [run("A"), { kind: "br" as const, rPr: {} }, run("B")] },
				{ pPr: {}, runs: [run("C")] }
			]
		].map(caption => {
			// Taller than the slide: the table starts right under the caption.
			const base = insertTableOp({ size: { cx: 12_192_000, cy: 6_858_000 }, format: "pptx" }, SLIDE, 20, 2, 8)

			if (base === undefined) throw new Error("no table")

			const op = pastedTableOp(base, { kind: "table", rows: [], caption })
			const [table, box] = op.family === "batch" ? op.ops : []

			if (table?.family !== "shape" || table.kind !== "insert" || box?.family !== "shape" || box.kind !== "insert")
				throw new Error("not two inserts")

			expect(box.shape.xfrm?.y).toBe(0)
			expect(table.shape.xfrm?.y).toBe(box.shape.xfrm?.cy)

			return box.shape.xfrm?.cy ?? 0
		})
		const [one = 0, two = 0, three = 0] = heights

		// PowerPoint's one-line text box, then a line of 18 pt text each.
		expect(one).toBe(369_332)
		expect(two - one).toBeGreaterThanOrEqual(274_320)
		expect(three - two).toBe(two - one)
	})

	it("offers the paste choices what the clipboard holds allows", () => {
		const png = new File([new Uint8Array([1])], "image", { type: "image/png" })

		expect(pasteChoices({ html: "<b>Hi</b>", text: "Hi", files: [] }, false)).toEqual(["destination", "source", "text"])
		expect(pasteChoices({ html: "", text: "Hi", files: [png] }, false)).toEqual(["text", "picture"])
		// The app's own clip: with the slide's theme (as it is), its text, its picture.
		expect(pasteChoices({ html: "<meta>", text: "Hi", files: [png] }, true)).toEqual(["destination", "text", "picture"])
		expect(pasteChoices({ html: "", text: " ", files: [] }, false)).toEqual([])
		// Slides of another deck: with this deck's theme or their own.
		expect(pasteChoices({ html: "<meta>", text: "Hi", files: [] }, "slides")).toEqual(["slidesDestination", "slidesSource", "text"])
	})

	it("makes another app's text a text box, a paragraph a line", () => {
		const op = pastedTextOp(insertTextBoxOp({ size: { cx: 9_144_000, cy: 6_858_000 }, format: "pptx" }, SLIDE, 5), "One\r\nTwo\u0001\n")

		expect(op).toMatchObject({ kind: "insert", shape: { txBox: true } })
		expect(op.family === "shape" && op.kind === "insert" ? op.shape.text?.paragraphs.map(paragraph => paragraph.runs) : []).toEqual([
			[{ kind: "r", text: "One", rPr: {} }],
			[{ kind: "r", text: "Two", rPr: {} }]
		])
	})
})
