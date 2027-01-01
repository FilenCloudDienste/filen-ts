import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import {
	CLIP_INTS,
	DocumentLayout,
	GRAPHIC_FLOATS,
	GRAPHIC_INTS,
	OBJECT_FLOATS,
	OBJECT_INTS,
	ObjectKind,
	PageGraphic,
	Region,
	RevisionView,
	TrackedLook,
	layoutDocument,
	type LayoutEvent,
	type LayoutOptions
} from "@filen/office/core/docx"
import { borderLines } from "../core/docx/layout/borderLines"
import { Area } from "../core/docx/layout/flow"
import { CORPUS_DIR } from "./corpusDir"
import { NUMBERING_PART, STYLES_PART } from "./docxEditFixtures"
import { buildDocx, type SyntheticDocx } from "./docxSynthetic"
import { HmtxMeasurer, layOut, layoutDigest, loadDocx, pageLines, type LineInfo } from "./layoutFixtures"
import { finishLayout, pageDigest, pagedEditor } from "./pagedFixtures"
import { wordLikeDocument } from "./wordLike"
import { ZIP_ENTRY_TIME } from "./zipTime"
import { budget, cpuMs } from "./timing"

// Letter paper, 1 in margins: a 624 x 864 px text area. Without a styles part text is Times New Roman 10 pt
// (Tinos metrics: 15.33 px lines), so a page holds 56 lines.
const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const TDF131594 = join(CORPUS_DIR, "docx", "lo__tdf131594.docx")
const LINE = 15.33
const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua"

function p(text: string, pPr = "", rPr = ""): string {
	return `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}<w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

function lines(count: number): string {
	return Array.from({ length: count }, (_, k) => p(`line ${k + 1}`)).join("")
}

function words(count: number): string {
	const all = WORDS.split(" ")

	return Array.from({ length: count }, (_, k) => all[k % all.length]).join(" ")
}

async function layout(spec: SyntheticDocx & { section?: string }, options: LayoutOptions = {}): Promise<DocumentLayout> {
	const body = `${spec.body ?? ""}${spec.section ?? SECTION}`

	return layOut(buildDocx({ ...spec, body }), options)
}

function body(layout: DocumentLayout, page: number): LineInfo[] {
	return pageLines(layout, page).filter(line => line.region === Region.BODY)
}

function texts(infos: readonly LineInfo[]): string[] {
	return infos.map(info => info.text)
}

function graphics(layout: DocumentLayout, page: number, kind: number): { x: number; y: number; width: number; height: number }[] {
	const list = layout.pages[page]
	const out: { x: number; y: number; width: number; height: number }[] = []

	if (list === undefined) return out

	for (let g = 0; g < list.graphicCount; g++) {
		if (list.graphicInts[g * GRAPHIC_INTS] !== kind) continue

		const f = g * GRAPHIC_FLOATS

		out.push({
			x: list.graphicFloats[f] ?? 0,
			y: list.graphicFloats[f + 1] ?? 0,
			width: list.graphicFloats[f + 2] ?? 0,
			height: list.graphicFloats[f + 3] ?? 0
		})
	}

	return out
}

const NUMBERING = {
	relationships: [{ id: "rId50", type: "numbering", target: "numbering.xml" }],
	parts: [
		{
			name: "word/numbering.xml",
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
			data:
				'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
				'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/>' +
				'<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>' +
				'<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%1)"/><w:lvlJc w:val="right"/>' +
				'<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>' +
				'<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>'
		}
	]
}

describe("pages", () => {
	it("allocates no page output for a new area until its owner assigns one", () => {
		expect(new Area().page).toBe(new Area().page)
	})

	it("fills pages line by line and delivers them incrementally", async () => {
		const loaded = await loadDocx(buildDocx({ body: lines(150) + SECTION }))
		const events: LayoutEvent[] = []
		const result = layoutDocument(loaded.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), { store: loaded.store, sliceMs: 0 })

		result.subscribe(event => events.push(event))
		await result.done

		expect(result.final).toBe(true)
		expect(result.pages.length).toBe(3)
		expect(texts(body(result, 0)).length).toBe(56)
		expect(texts(body(result, 1))[0]).toBe("line 57")
		expect(body(result, 0)[0]?.top).toBe(96)
		expect(body(result, 0)[1]?.top).toBeCloseTo(96 + LINE, 1)
		expect(events.filter(event => !event.final).map(event => event.from)).toEqual([0, 1, 2])
		expect(events[events.length - 1]).toMatchObject({ type: "pages", from: 0, to: 3, final: true })
		expect(result.pages[0]?.width).toBe(816)
		expect(result.pages[0]?.bodyFirst).toBeGreaterThanOrEqual(0)
	})

	it("lays out a 300-page document quickly, the first page first", async () => {
		const loaded = await loadDocx(buildDocx({ document: new TextDecoder().decode(wordLikeDocument(4000)) }))
		const started = cpuMs()
		let first = 0
		const result = layoutDocument(loaded.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), {
			store: loaded.store,
			sliceMs: 8,
			yield: () => setImmediate()
		})

		result.subscribe(() => {
			if (first === 0) first = cpuMs() - started
		})
		await result.done

		const total = cpuMs() - started

		expect(result.pages.length).toBeGreaterThan(300)
		expect(first).toBeLessThan(budget(300))
		// About 0.4 s on a laptop; generous for shared CI machines.
		expect(total).toBeLessThan(budget(3000))
	})

	it("reports the style, decoration and object entries each event adds", async () => {
		const loaded = await loadDocx(buildDocx({ body: p("plain") + lines(60) + p("bold", "", '<w:b/><w:u w:val="single"/>') + SECTION }))
		const events: LayoutEvent[] = []
		const result = layoutDocument(loaded.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), { store: loaded.store })

		result.subscribe(event => events.push(event))
		await result.done

		const [first, second] = events

		expect(first?.styles.from).toBe(0)
		expect(second?.styles.from).toBe(first?.styles.to)
		expect((second?.styles.to ?? 0) > (second?.styles.from ?? 0)).toBe(true)
		expect(second?.decorations.to).toBe(result.decorations.length)
		expect(events[events.length - 1]?.styles.to).toBe(result.styleInfo.length)
	})

	it("anchors pages at the block, table row and text offset where they start", async () => {
		const row = (k: number): string => `<w:tr><w:tc>${p(`r${k}`)}</w:tc></w:tr>`
		const result = await layout({
			body:
				p(words(30)) +
				`<w:tbl><w:tblGrid><w:gridCol w:w="9000"/></w:tblGrid>${Array.from({ length: 70 }, (_, k) => row(k)).join("")}</w:tbl>` +
				lines(50)
		})
		const [first, second, third] = result.anchors

		expect(first).toMatchObject({ block: 1, row: -1, offset: 0 })
		expect(result.model.parts[0]?.kinds[second?.block ?? 0]).toBe(11)
		expect(second?.row).toBeGreaterThan(40)
		expect(third?.row).toBe(-1)
		const split = await layout({ body: lines(50) + p(words(200)) })

		// The 51st paragraph (three items each: paragraph, run, text).
		expect(split.anchors[1]).toMatchObject({ block: 1 + 50 * 3, row: -1 })
		expect(split.anchors[1]?.offset).toBeGreaterThan(0)
		expect(texts(body(split, 1))[0]).toBe(
			words(200)
				.slice(split.anchors[1]?.offset ?? 0)
				.slice(0, (body(split, 1)[0]?.text ?? "").length)
		)
	})

	it("lays out again from a page exactly as a full layout does", async () => {
		const bytes = buildDocx({
			body:
				Array.from({ length: 120 }, (_, k) =>
					k % 7 === 0
						? p(`item ${k}`, '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>')
						: k % 11 === 0
							? `<w:p><w:r><w:t xml:space="preserve">${words(30)} </w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`
							: p(words(40 + (k % 5) * 13), k % 13 === 0 ? "<w:keepNext/>" : "")
				).join("") + SECTION,
			footnotes:
				'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> note</w:t></w:r></w:p></w:footnote>',
			settings: '<w:footnotePr><w:footnote w:id="-1"/></w:footnotePr>',
			...NUMBERING
		})
		const full = await layOut(bytes)
		const expected = layoutDigest(full)

		expect(full.pages.length).toBeGreaterThan(8)

		for (const page of [1, 3, Math.floor(full.pages.length / 2), full.pages.length - 1]) {
			const from = await full.relayoutFrom(page)

			expect(from).toBeLessThanOrEqual(page)
			expect(from).toBeGreaterThan(0)
			expect(layoutDigest(full)).toEqual(expected)
		}

		// Not while a layout runs.
		const loaded = await loadDocx(bytes)
		const running = layoutDocument(loaded.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), {
			store: loaded.store,
			sliceMs: 0,
			yield: () => setImmediate()
		})

		await expect(running.relayoutFrom(1)).rejects.toThrow()
		await running.done
	})

	it("can be cancelled between slices", async () => {
		const loaded = await loadDocx(buildDocx({ body: lines(2000) + SECTION }))
		const result = layoutDocument(loaded.model, loaded.resolver, loaded.fonts, new HmtxMeasurer(), { store: loaded.store, sliceMs: 0 })

		result.subscribe(() => result.cancel())
		await result.done

		expect(result.cancelled).toBe(true)
		expect(result.final).toBe(false)
		expect(result.pages.length).toBeLessThan(36)
	})

	it("keeps display lists compact", async () => {
		const result = await layout({ body: Array.from({ length: 200 }, () => p(words(60))).join("") })
		const lineCount = result.pages.reduce((sum, page) => sum + page.text.lineCount, 0)

		expect(result.pages.length).toBeGreaterThan(8)
		// One fragment per line of plain text: 48 bytes of line and 36 of fragment, plus the page's sources.
		expect(result.byteLength / lineCount).toBeLessThan(90)
	})

	it("breaks pages and columns where the text asks", async () => {
		const result = await layout({
			body:
				p("one") +
				'<w:p><w:r><w:t>two</w:t></w:r><w:r><w:br w:type="page"/></w:r></w:p>' +
				p("three") +
				p("four", "<w:pageBreakBefore/>") +
				'<w:p><w:r><w:t>left</w:t></w:r><w:r><w:br w:type="column"/></w:r><w:r><w:t>right</w:t></w:r></w:p>',
			section:
				'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720"/></w:sectPr>'
		})

		expect(texts(body(result, 0))).toEqual(["one", "two\u000b"])
		expect(texts(body(result, 1))).toEqual(["three"])
		expect(texts(body(result, 2))).toEqual(["four", "left\u000b", "right"])
		// The second column starts at the top, half the text width plus half the gap to the right.
		expect(body(result, 2)[2]?.top).toBe(96)
		expect(body(result, 2)[2]?.x).toBeCloseTo(96 + (624 + 48) / 2, 0)
	})
})

describe("paragraph spacing", () => {
	const spaced = p("a", '<w:spacing w:before="0" w:after="240"/>') + p("b", '<w:spacing w:before="480" w:after="0"/>')

	it("takes the larger of space after and space before (HTML paragraph auto spacing)", async () => {
		const result = await layout({ body: spaced })
		const [a, b] = body(result, 0)

		expect((b?.top ?? 0) - (a?.bottom ?? 0)).toBeCloseTo(32, 1)
	})

	it("adds them when w:doNotUseHTMLParagraphAutoSpacing is set", async () => {
		const result = await layout({ body: spaced, settings: "<w:compat><w:doNotUseHTMLParagraphAutoSpacing/></w:compat>" })
		const [a, b] = body(result, 0)

		expect((b?.top ?? 0) - (a?.bottom ?? 0)).toBeCloseTo(48, 1)
	})

	it("drops spacing between paragraphs of one style with contextual spacing", async () => {
		const result = await layout({
			body: p("a", '<w:contextualSpacing/><w:spacing w:after="240"/>') + p("b", '<w:contextualSpacing/><w:spacing w:before="240"/>')
		})
		const [a, b] = body(result, 0)

		expect((b?.top ?? 0) - (a?.bottom ?? 0)).toBeCloseTo(0, 1)
	})

	it("drops space before at the top of a page the text flowed onto", async () => {
		const result = await layout({ body: lines(56) + p("next", '<w:spacing w:before="240"/>') })

		expect(body(result, 1)[0]?.top).toBe(96)
	})

	it("uses HTML auto spacing: nothing before, 12 pt after, fixed 5 pt and 10 pt under the compatibility switch", async () => {
		const auto =
			p("a", '<w:spacing w:beforeAutospacing="1" w:afterAutospacing="1"/>') +
			p("b", '<w:spacing w:beforeAutospacing="1" w:afterAutospacing="1"/>')
		const html = await layout({ body: auto })
		const fixed = await layout({ body: auto, settings: "<w:compat><w:doNotUseHTMLParagraphAutoSpacing/></w:compat>" })
		const gap = (result: DocumentLayout): number => (body(result, 0)[1]?.top ?? 0) - (body(result, 0)[0]?.bottom ?? 0)

		expect(body(html, 0)[0]?.top).toBe(96)
		expect(gap(html)).toBeCloseTo(16, 1)
		expect(body(fixed, 0)[0]?.top).toBeCloseTo(96 + 20 / 3, 1)
		expect(gap(fixed)).toBeCloseTo(40 / 3 + 20 / 3, 1)
	})

	it("applies exact and at-least line spacing", async () => {
		const result = await layout({
			body:
				p(words(40), '<w:spacing w:line="480" w:lineRule="exact"/>') +
				p(words(40), '<w:spacing w:line="100" w:lineRule="atLeast"/>')
		})
		const all = body(result, 0)

		expect((all[0]?.bottom ?? 0) - (all[0]?.top ?? 0)).toBeCloseTo(32, 1)
		expect((all[all.length - 1]?.bottom ?? 0) - (all[all.length - 1]?.top ?? 0)).toBeCloseTo(LINE, 1)
	})
})

describe("keep and widow rules", () => {
	it("moves a heading kept with the next paragraph", async () => {
		const result = await layout({ body: lines(55) + p("Heading", "<w:keepNext/>") + p("text") })

		expect(texts(body(result, 1)).slice(0, 2)).toEqual(["Heading", "text"])
		expect(body(result, 0).length).toBe(55)
	})

	it("keeps a heading with a following paragraph that splits", async () => {
		const result = await layout({ body: lines(40) + p("Heading", "<w:keepNext/>") + p(words(400)) })
		const first = texts(body(result, 0))

		expect(first[40]).toBe("Heading")
		expect(first.length).toBe(56)
	})

	it("drops the keep when a run of keep-with-next paragraphs is longer than a page", async () => {
		const result = await layout({ body: Array.from({ length: 200 }, (_, k) => p(`kept ${k}`, "<w:keepNext/>")).join("") })

		expect(result.pages.length).toBe(4)
		expect(body(result, 0).length).toBe(56)
	})

	it("takes back a moved paragraph's anchored objects", async () => {
		const anchor =
			'<w:r><w:drawing><wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
			'<wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
			'<wp:extent cx="952500" cy="952500"/><wp:wrapSquare wrapText="right"/><wp:docPr id="2" name="f"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"/></a:graphic></wp:anchor></w:drawing></w:r>'
		const result = await layout({
			body: lines(55) + `<w:p><w:pPr><w:keepLines/></w:pPr>${anchor}<w:r><w:t>${words(60)}</w:t></w:r></w:p>`
		})

		expect(result.pages.map(page => page.objectCount)).toEqual([0, 1])
	})

	it("never leaves a single line of a paragraph at the bottom or top of a page", async () => {
		const long = p(words(60))
		const orphan = await layout({ body: lines(55) + long })
		const widow = await layout({ body: lines(53) + long })

		// Only the first line would fit: the whole paragraph moves.
		expect(body(orphan, 0).length).toBe(55)
		// Three lines would fit but the last would be alone: two lines move.
		expect(body(widow, 0).length).toBe(55)
		expect(body(widow, 1).length).toBe(2)
	})

	it("keeps a paragraph's lines together with keepLines", async () => {
		const result = await layout({ body: lines(54) + p(words(60), "<w:keepLines/>") })

		expect(body(result, 0).length).toBe(54)
	})

	it("lets widowed lines stay without widow control", async () => {
		const result = await layout({ body: lines(55) + p(words(60), '<w:widowControl w:val="0"/>') })

		expect(body(result, 0).length).toBe(56)
	})
})

describe("sections", () => {
	const section = (type: string, extra = ""): string =>
		`<w:p><w:pPr><w:sectPr><w:type w:val="${type}"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${extra}</w:sectPr></w:pPr></w:p>`

	it("starts sections on new pages, continuously, and on odd pages with a blank page between", async () => {
		// A section's type says how it starts: the second and third sections continue on the first page.
		const result = await layout({
			body: p("one") + section("nextPage") + p("two") + section("continuous") + p("three") + section("continuous") + p("four"),
			section:
				'<w:sectPr><w:type w:val="oddPage"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		})

		expect(result.pages.map(page => page.number)).toEqual([1, 2, 3])
		expect(texts(body(result, 0))).toEqual(["one", "", "two", "", "three", ""])
		expect(texts(body(result, 1))).toEqual([])
		expect(texts(body(result, 2))).toEqual(["four"])
		expect(result.pages[2]?.section).toBe(3)

		const next = await layout({ body: p("one") + section("nextPage") + p("two") + section("nextPage") + p("three") })

		expect(next.pages.map(page => texts(body(next, page.index)))).toEqual([["one", ""], ["two", ""], ["three"]])
	})

	it("draws a page with the vertical alignment and borders of its own section", async () => {
		const border = '<w:pgBorders w:offsetFrom="page"><w:top w:val="single" w:sz="24" w:space="24"/></w:pgBorders>'
		const result = await layout({
			body: p("Cover") + section("nextPage", `<w:vAlign w:val="center"/>${border}`) + p("Body"),
			section: SECTION
		})

		expect(body(result, 0)[0]?.top).toBeGreaterThan(400)
		expect(body(result, 1)[0]?.top).toBe(96)
		expect(graphics(result, 0, PageGraphic.BORDER).length).toBe(1)
		expect(graphics(result, 1, PageGraphic.BORDER).length).toBe(0)
	})

	it("draws an art page border as wide as its size in points, outlined along both edges", async () => {
		const side = (name: string): string => `<w:${name} w:val="apples" w:sz="20" w:space="24"/>`
		const result = await layout({
			body: p("certificate"),
			section: SECTION.replace(
				"</w:sectPr>",
				`<w:pgBorders w:offsetFrom="page">${side("top")}${side("left")}${side("bottom")}${side("right")}</w:pgBorders></w:sectPr>`
			)
		})
		const borders = graphics(result, 0, PageGraphic.BORDER)
		const top = borders.find(border => border.width > border.height)

		expect(borders.length).toBe(4)
		// w:sz 20 is 20 pt for an art border (eighths of a point for a line).
		expect(top?.height).toBeCloseTo((20 * 4) / 3, 2)
		expect(top?.y).toBeCloseTo(32, 2)
		expect(borderLines("apples")).toEqual([0.1, 0.8, 0.1])
		expect(borderLines("certificateBanner")).toEqual([0.1, 0.8, 0.1])
		expect(borderLines("single")).toBeUndefined()
		expect(borderLines("threeDEmboss")).toBeUndefined()
	})

	it("lays out landscape pages, columns with a separator and gutters", async () => {
		const result = await layout({
			body: lines(120),
			section:
				'<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="720"/><w:cols w:num="2" w:space="720" w:sep="1"/></w:sectPr>'
		})
		const first = body(result, 0)

		expect(result.pages[0]?.width).toBe(1056)
		// 624 px tall text area: 40 lines per column.
		expect(first.length).toBe(80)
		expect(first[0]?.x).toBe(144)
		expect(first[40]?.top).toBe(96)
		expect(graphics(result, 0, PageGraphic.COLUMN_SEPARATOR).length).toBe(1)
	})

	it("balances the columns of a section ending at a continuous section break", async () => {
		const columns =
			'<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720" w:sep="1"/></w:sectPr></w:pPr></w:p>'
		const result = await layout({
			body: lines(19) + columns + p("after"),
			section:
				'<w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		})
		const all = body(result, 0)
		const left = all.filter(line => line.x < 300 && line.text !== "after")
		const right = all.filter(line => line.x >= 300)
		const after = all.find(line => line.text === "after")

		expect(result.pages.length).toBe(1)
		// 19 lines and the section's empty last paragraph: ten in each column.
		expect(left.length).toBe(10)
		expect(right.length).toBe(10)
		expect(right[0]?.text).toBe("line 11")
		expect(after?.top).toBeCloseTo(96 + 10 * LINE, 1)
		expect(graphics(result, 0, PageGraphic.COLUMN_SEPARATOR)[0]?.height).toBeCloseTo(10 * LINE, 1)
	})

	it("ends the separator with the columns' text when a slice ends inside a chain that moves to the next column", async () => {
		const columns = SECTION.replace("</w:sectPr>", '<w:cols w:num="2" w:sep="1" w:space="720"/></w:sectPr>')
		const kept = Array.from({ length: 40 }, (_, k) => p(`kept ${k + 1}`, "<w:keepNext/>")).join("")
		const bytes = buildDocx({ body: lines(30) + kept + p("end") + columns })
		const height = async (sliceMs: number): Promise<number | undefined> =>
			graphics(await layOut(bytes, { sliceMs }), 0, PageGraphic.COLUMN_SEPARATOR)[0]?.height

		expect(await height(Infinity)).toBeCloseTo(41 * LINE, 0)
		expect(await height(0)).toBe(await height(Infinity))
	})

	it("fills each column in turn at a continuous section break under w:noColumnBalance", async () => {
		const columns =
			'<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720" w:sep="1"/></w:sectPr></w:pPr></w:p>'
		const result = await layout({
			body: lines(19) + columns + p("after"),
			settings: "<w:compat><w:noColumnBalance/></w:compat>",
			section:
				'<w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		})
		const all = body(result, 0)
		const left = all.filter(line => line.x < 300 && line.text !== "after")
		const right = all.filter(line => line.x >= 300)
		const after = all.find(line => line.text === "after")

		expect(result.pages.length).toBe(1)
		expect(left.length).toBe(20)
		expect(right.length).toBe(0)
		expect(after?.top).toBeCloseTo(96 + 20 * LINE, 1)
	})

	it("snaps auto-spaced lines to whole rows of a lines document grid", async () => {
		// An 18 pt (24 px) grid: 10 pt text takes one row, 20 pt (30.66 px) two and 36 pt (55.2 px) three. At 1.5
		// lines a line takes at least 1.5 rows.
		const grid =
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:docGrid w:type="lines" w:linePitch="360"/></w:sectPr>'
		const oneAndHalf = '<w:spacing w:line="360" w:lineRule="auto"/>'
		const result = await layout({
			body:
				p("small") +
				p("big", "", '<w:sz w:val="40"/>') +
				p("huge", "", '<w:sz w:val="72"/>') +
				p("half", oneAndHalf) +
				p("half big", oneAndHalf, '<w:sz w:val="40"/>') +
				p("free", '<w:snapToGrid w:val="0"/>') +
				p("end"),
			section: grid
		})
		const tops = body(result, 0).map(line => line.top)

		expect(tops[0]).toBeCloseTo(96, 1)
		expect(tops[1]).toBeCloseTo(96 + 24, 1)
		expect(tops[2]).toBeCloseTo(96 + 24 + 48, 1)
		expect(tops[3]).toBeCloseTo(96 + 24 + 48 + 72, 1)
		expect(tops[4]).toBeCloseTo(96 + 24 + 48 + 72 + 36, 1)
		expect(tops[5]).toBeCloseTo(96 + 24 + 48 + 72 + 36 + 48, 1)
		expect(tops[6]).toBeCloseTo(96 + 24 + 48 + 72 + 36 + 48 + LINE, 1)
	})

	it("widens characters to the pitch of a character document grid (linesAndChars, snapToChars)", async () => {
		const grid = (type: string, charSpace: number): string =>
			`<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:docGrid w:type="${type}" w:linePitch="360" w:charSpace="${String(charSpace)}"/></w:sectPr>`
		const big = '<w:sz w:val="48"/>'
		const paragraphs =
			p("abcd") +
			p("abcdefgh") +
			p("一二") +
			p("一二三四") +
			p("一二", "", big) +
			p("一二三四", "", big) +
			p("abcd", "", '<w:snapToGrid w:val="0"/>') +
			p("abcdefgh", "", '<w:snapToGrid w:val="0"/>') +
			p("abcd", '<w:snapToGrid w:val="0"/>') +
			p("abcdefgh", '<w:snapToGrid w:val="0"/>')
		// Per pair of paragraphs: the width the second one's extra characters add.
		const steps = (result: DocumentLayout): number[] => {
			const widths = body(result, 0).map(line => line.width)

			return [0, 2, 4, 6, 8].map(k => (widths[k + 1] ?? 0) - (widths[k] ?? 0))
		}
		const plain = steps(await layout({ body: paragraphs }))
		// The default font is 10 pt; a pitch 2 pt wider (charSpace 2 * 4096) adds 2 pt (8/3 px) after each East
		// Asian character and half that after any other.
		const chars = steps(await layout({ body: paragraphs, section: grid("linesAndChars", 8192) }))
		const extra = 8 / 3

		expect(chars[0]).toBeCloseTo((plain[0] ?? 0) + 4 * (extra / 2), 3)
		expect(chars[1]).toBeCloseTo((plain[1] ?? 0) + 2 * extra, 3)
		expect(chars[2]).toBeCloseTo((plain[2] ?? 0) + 2 * extra, 3)
		expect(chars[3]).toBeCloseTo(plain[3] ?? 0, 3)
		expect(chars[4]).toBeCloseTo(plain[4] ?? 0, 3)

		// Snapped, a character fills whole 12 pt (16 px) cells: 10 pt text one, 24 pt text (32 px) exactly two.
		const snapped = await layout({ body: paragraphs, section: grid("snapToChars", 8192) })
		const snap = steps(snapped)

		expect(snap[0]).toBeCloseTo((plain[0] ?? 0) + 4 * (extra / 2), 3)
		expect(snap[1]).toBeCloseTo((plain[1] ?? 0) + 2 * extra, 3)
		expect(snap[2]).toBeCloseTo(plain[2] ?? 0, 3)
		expect(snap[3]).toBeCloseTo(plain[3] ?? 0, 3)
		// snapToChars keeps the line grid: 18 pt (24 px) rows.
		const tops = body(snapped, 0).map(line => line.top)

		expect((tops[1] ?? 0) - (tops[0] ?? 0)).toBeCloseTo(24, 1)

		// Without w:charSpace a linesAndChars grid adds nothing.
		expect(steps(await layout({ body: paragraphs, section: grid("linesAndChars", 0) }))).toEqual(plain)

		// A pitch of zero or less leaves the grid out instead of collapsing the text.
		const plainWidths = body(await layout({ body: paragraphs }), 0).map(line => line.width)

		for (const type of ["linesAndChars", "snapToChars"]) {
			for (const charSpace of [-40960, -81920, -2147483648]) {
				const widths = body(await layout({ body: paragraphs, section: grid(type, charSpace) }), 0).map(line => line.width)

				expect(widths).toEqual(plainWidths)
			}
		}
	})

	it("numbers pages in fields, restarts and formats page numbers", async () => {
		const footer =
			'<w:p><w:r><w:t xml:space="preserve">Page </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>9</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> of </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>9</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
		const result = await layout({
			body: lines(60),
			footers: { rId20: footer },
			section:
				'<w:sectPr><w:footerReference w:type="default" r:id="rId20"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:pgNumType w:fmt="lowerRoman" w:start="3"/></w:sectPr>'
		})
		const footers = [0, 1].map(page =>
			pageLines(result, page)
				.filter(line => line.region === Region.FOOTER)
				.map(line => line.text)
		)

		expect(footers).toEqual([["Page iii of 2"], ["Page iv of 2"]])
		expect(result.pages[1]?.numberText).toBe("iv")
		// The footer sits above its distance from the page bottom.
		expect(pageLines(result, 0).find(line => line.region === Region.FOOTER)?.bottom).toBeCloseTo(1056 - 48, 1)
	})

	it("puts the chapter number before page numbers (pgNumType chapStyle, chapSep), as Word does", async () => {
		const heading = (level: number): string =>
			`<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:pPr><w:numPr><w:ilvl w:val="${level - 1}"/><w:numId w:val="1"/></w:numPr><w:outlineLvl w:val="${level - 1}"/></w:pPr></w:style>`
		const numbering =
			'<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl>' +
			'<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl></w:abstractNum>' +
			'<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
		const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
		const footer = '<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>9</w:t></w:r></w:fldSimple></w:p>'
		const chapters = async (separator: string): Promise<DocumentLayout> =>
			layout({
				// Page 1 before any chapter; chapter 1 from page 2 (a Heading 2 on page 3 is no chapter); chapter 2 begins
				// halfway down page 4.
				body:
					p("front") +
					p("One", '<w:pStyle w:val="Heading1"/><w:pageBreakBefore/>') +
					p("a") +
					pageBreak +
					p("Section", '<w:pStyle w:val="Heading2"/>') +
					pageBreak +
					p("b") +
					p("Two", '<w:pStyle w:val="Heading1"/>') +
					p("c"),
				footers: { rId20: footer },
				parts: [STYLES_PART(heading(1) + heading(2)), NUMBERING_PART(numbering)],
				relationships: [
					{ id: "rIdS", type: "styles", target: "styles.xml" },
					{ id: "rIdN", type: "numbering", target: "numbering.xml" }
				],
				section: `<w:sectPr><w:footerReference w:type="default" r:id="rId20"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:pgNumType w:chapStyle="1"${separator}/></w:sectPr>`
			})
		const footers = (result: DocumentLayout): string[] =>
			result.pages.map((_, page) =>
				pageLines(result, page)
					.filter(line => line.region === Region.FOOTER)
					.map(line => line.text)
					.join("|")
			)
		const hyphen = await chapters("")
		const enDash = await chapters(' w:chapSep="enDash"')

		expect(footers(hyphen)).toEqual(["1", "1-2", "1-3", "2-4"])
		expect(hyphen.pages.map(page => page.numberText)).toEqual(["1", "1-2", "1-3", "2-4"])
		expect(footers(enDash)).toEqual(["1", "1–2", "1–3", "2–4"])
	})

	it("draws legacy check boxes and drop-down lists from their form field data, as Word does", async () => {
		const form = (data: string, instr: string, result = ""): string =>
			`<w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:fldChar w:fldCharType="begin"><w:ffData><w:name w:val="F"/><w:enabled/>${data}</w:ffData></w:fldChar></w:r>` +
			`<w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>` +
			(result === "" ? "" : `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t xml:space="preserve">${result}</w:t></w:r>`) +
			'<w:r><w:fldChar w:fldCharType="end"/></w:r>'
		const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
		const result = await layout({
			body:
				`<w:p>${run("a ")}${form('<w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox>', "FORMCHECKBOX")}${run(" b ")}` +
				`${form('<w:checkBox><w:size w:val="40"/><w:default w:val="0"/><w:checked/></w:checkBox>', "FORMCHECKBOX", " ")}${run(" c ")}` +
				`${form('<w:checkBox><w:sizeAuto/><w:default w:val="1"/></w:checkBox>', "FORMCHECKBOX")}</w:p>` +
				`<w:p>${run("pick ")}${form('<w:ddList><w:result w:val="1"/><w:listEntry w:val="One"/><w:listEntry w:val="Two"/></w:ddList>', "FORMDROPDOWN")}${run(" or ")}` +
				`${form('<w:ddList><w:listEntry w:val="First"/><w:listEntry w:val="Second"/></w:ddList>', "FORMDROPDOWN")}</w:p>`
		})
		const [boxes, lists] = body(result, 0)

		// The stored result (" ") gives way to the box, drawn as Word draws it (a square, crossed when checked); checked
		// as w:checked says, else w:default; as tall as its begin run's text (12 pt) or its own size (w:size, 20 pt).
		expect(boxes?.text).toBe("a \ufffc b \ufffc c \ufffc")
		expect(lists?.text).toBe("pick Two or First")

		const objects = result.objects
		const drawn = [...objects.kinds.keys()]
			.filter(id => objects.kinds[id] === ObjectKind.CHECKBOX)
			.map(id => ({ checked: objects.indices[id], width: objects.widths[id], height: objects.heights[id] }))

		expect(drawn).toEqual([
			{ checked: 0, width: 16, height: 16 },
			{ checked: 1, width: 80 / 3, height: 80 / 3 },
			{ checked: 1, width: 16, height: 16 }
		])

		// The second box at its own size (w:size, 20 pt) makes its line taller than the others.
		expect((boxes?.bottom ?? 0) - (boxes?.top ?? 0)).toBeGreaterThan((lists?.bottom ?? 0) - (lists?.top ?? 0) + 10)
	})

	it("counts pages in a paragraph a page break before moved to the next page once the count is known", async () => {
		const field =
			'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
		// Laid out first with the estimate (no rendered page breaks: one page); counted again from the page the
		// paragraph opens, where it waited built since the page before.
		const result = await layout({
			body:
				lines(70) +
				`<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t xml:space="preserve">Count </w:t></w:r>${field}</w:p>` +
				lines(70)
		})
		const counts: string[] = []

		for (let page = 0; page < result.pages.length; page++)
			for (const line of body(result, page)) if (line.text.startsWith("Count")) counts.push(line.text.trim())

		expect(counts).toEqual([`Count ${result.pages.length}`])
	})

	it("numbers pages in body fields where the text is, also in a paragraph split across pages", async () => {
		const field = (instr: string): string =>
			`<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
		const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
		const result = await layout({
			body:
				lines(50) +
				`<w:p>${run("on ")}${field("PAGE")}${run(" of ")}${field("NUMPAGES")}${run(` ${words(200)} at `)}${field("PAGE")}${run(" of ")}${field("NUMPAGES")}${run(" in ")}${field("SECTIONPAGES")}</w:p>` +
				lines(60)
		})
		const all = [0, 1, 2].map(page => texts(body(result, page)).join(" "))

		expect(result.pages.length).toBe(3)
		expect(all[0]).toContain("on 1 of 3 ")
		expect(all[1]).toContain(" at 2 of 3 in 3")
	})

	it("uses the first-page header and even-page headers", async () => {
		const header = (text: string): string => p(text)
		const result = await layout({
			body: lines(170),
			headers: { rId21: header("default"), rId22: header("first"), rId23: header("even") },
			settings: "<w:evenAndOddHeaders/>",
			section:
				'<w:sectPr><w:headerReference w:type="default" r:id="rId21"/><w:headerReference w:type="first" r:id="rId22"/><w:headerReference w:type="even" r:id="rId23"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:titlePg/></w:sectPr>'
		})
		const headers = result.pages.map((_, page) => pageLines(result, page).find(line => line.region === Region.HEADER)?.text)

		expect(headers).toEqual(["first", "even", "default", "even"])
	})

	it("pushes the body down below a tall header", async () => {
		const result = await layout({
			body: p("body"),
			headers: { rId24: lines(8) },
			section:
				'<w:sectPr><w:headerReference w:type="default" r:id="rId24"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		})

		expect(body(result, 0)[0]?.top).toBeCloseTo(48 + 8 * LINE, 1)
	})

	it("draws page borders measured from the page edge", async () => {
		const result = await layout({
			body: p("text"),
			section:
				'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>' +
				'<w:pgBorders w:offsetFrom="page"><w:top w:val="single" w:sz="12" w:space="24"/><w:left w:val="single" w:sz="12" w:space="24"/><w:bottom w:val="single" w:sz="12" w:space="24"/><w:right w:val="single" w:sz="12" w:space="24"/></w:pgBorders></w:sectPr>'
		})
		const lines = graphics(result, 0, PageGraphic.BORDER)

		expect(lines.length).toBe(4)
		expect(lines[0]).toMatchObject({ x: 32, y: 32, width: 816 - 64, height: 2 })
	})

	it("numbers lines in the margin", async () => {
		const result = await layout({
			body: lines(10),
			section:
				'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:lnNumType w:countBy="5" w:distance="360"/></w:sectPr>'
		})
		const numbers = pageLines(result, 0).filter(line => line.region === Region.LINE_NUMBER)

		expect(numbers.map(line => line.text)).toEqual(["5", "10"])
		expect((numbers[0]?.x ?? 0) + (numbers[0]?.width ?? 0)).toBeCloseTo(96 - 24, 1)
	})

	describe("per section, across continuous breaks", () => {
		const props = (lnNumType: string, type = ""): string =>
			`${type}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${lnNumType}`
		// `count` lines ending a section with `lnNumType`, then a continuous section with `next`.
		const twoSections = (count: number, lnNumType: string, nextCount: number, next: string): Promise<DocumentLayout> =>
			layout({
				body:
					lines(count - 1) +
					p(`line ${count}`, `<w:sectPr>${props(lnNumType)}</w:sectPr>`) +
					Array.from({ length: nextCount }, (_, k) => p(`next ${k + 1}`)).join(""),
				section: `<w:sectPr>${props(next, '<w:type w:val="continuous"/>')}</w:sectPr>`
			})
		const labels = (result: DocumentLayout, page: number): string[] =>
			pageLines(result, page)
				.filter(line => line.region === Region.LINE_NUMBER)
				.map(line => line.text)

		it("numbers a section that starts mid-page when the page's first section has none", async () => {
			const result = await twoSections(3, "", 4, '<w:lnNumType w:countBy="1" w:restart="newSection"/>')
			const numbers = pageLines(result, 0).filter(line => line.region === Region.LINE_NUMBER)
			const next = body(result, 0).filter(line => line.text.startsWith("next"))

			expect(numbers.map(line => line.text)).toEqual(["1", "2", "3", "4"])
			expect(numbers.map(line => line.top)).toEqual(next.map(line => line.top))
		})

		it("leaves a section without numbering unnumbered after one with it on the same page", async () => {
			const result = await twoSections(3, '<w:lnNumType w:countBy="1"/>', 4, "")

			expect(labels(result, 0)).toEqual(["1", "2", "3"])
		})

		it("restarts at a mid-page section start and continues the section on the next page", async () => {
			const newSection = '<w:lnNumType w:countBy="1" w:restart="newSection"/>'
			const result = await twoSections(3, newSection, 80, newSection)
			const first = labels(result, 0)
			const second = labels(result, 1)

			expect(first.slice(0, 4)).toEqual(["1", "2", "3", "1"])
			expect(second[0]).toBe(String(first.length - 3 + 1))
		})

		it("counts on across sections with continuous numbering", async () => {
			const continuous = '<w:lnNumType w:countBy="1" w:restart="continuous"/>'
			const result = await twoSections(3, continuous, 80, continuous)
			const first = labels(result, 0)

			expect(first.slice(0, 5)).toEqual(["1", "2", "3", "4", "5"])
			expect(labels(result, 1)[0]).toBe(String(first.length + 1))
		})

		it("counts the page's lines across sections with numbering restarting each page (the default)", async () => {
			const result = await twoSections(3, '<w:lnNumType w:countBy="1"/>', 80, '<w:lnNumType w:countBy="1"/>')

			expect(labels(result, 0).slice(0, 5)).toEqual(["1", "2", "3", "4", "5"])
			expect(labels(result, 1)[0]).toBe("1")
		})
	})

	it("numbers no lines for w:countBy 0, as Word, and every line without w:countBy", async () => {
		const section = (lnNumType: string): string =>
			`<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${lnNumType}</w:sectPr>`
		const none = await layout({ body: lines(4), section: section("") })
		const zero = await layout({ body: lines(4), section: section('<w:lnNumType w:countBy="0" w:distance="360"/>') })
		const absent = await layout({ body: lines(4), section: section('<w:lnNumType w:distance="360"/>') })

		expect(pageLines(zero, 0).filter(line => line.region === Region.LINE_NUMBER)).toEqual([])
		expect(layoutDigest(zero)).toEqual(layoutDigest(none))
		expect(
			pageLines(absent, 0)
				.filter(line => line.region === Region.LINE_NUMBER)
				.map(line => line.text)
		).toEqual(["1", "2", "3", "4"])
	})

	it.skipIf(!existsSync(TDF131594))("lays out LibreOffice's w:countBy 0 document as one without line numbers", async () => {
		const bytes = readFileSync(TDF131594)
		const files = unzipSync(bytes)
		const xml = new TextDecoder().decode(files["word/document.xml"])

		expect(xml).toContain('w:countBy="0"')
		const stripped = zipSync(
			{ ...files, "word/document.xml": new TextEncoder().encode(xml.replace(/<w:lnNumType [^>]*\/>/g, "")) },
			{ mtime: ZIP_ENTRY_TIME }
		)

		expect(layoutDigest(await layOut(bytes))).toEqual(layoutDigest(await layOut(stripped)))
	})
})

describe("lists, fields and hidden text", () => {
	it("draws list markers with their suffix tab and right-aligned markers left of the indent", async () => {
		const result = await layout({
			body:
				p("first", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') +
				p("second", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>') +
				p("roman", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'),
			...NUMBERING
		})
		const all = body(result, 0)

		expect(texts(all)).toEqual(["1.\tfirst", "2.\tsecond", "i)\troman"])
		expect(all[0]?.x).toBe(120)
		// A right-aligned marker ends at the hanging indent's start.
		expect((all[2]?.x ?? 0) + 0).toBeLessThan(120)
	})

	it("aligns a right-aligned marker in capitals by the width it is drawn at", async () => {
		const starts = async (rPr: string, text: string): Promise<number | undefined> => {
			const [part] = NUMBERING.parts
			const level = `<w:lvlText w:val="${text}"/><w:lvlJc w:val="right"/><w:pPr><w:ind w:left="2880" w:hanging="360"/></w:pPr><w:rPr>${rPr}</w:rPr>`
			const data = `${part?.data.split("<w:abstractNum ")[0] ?? ""}<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>${level}</w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`
			const result = await layout({
				body: p("text", '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>'),
				relationships: NUMBERING.relationships,
				parts: NUMBERING.parts.map(entry => ({ ...entry, data }))
			})

			return body(result, 0)[0]?.x
		}
		const capitals = await starts("", "SECTION %1")

		expect(await starts("<w:caps/>", "section %1")).toBeCloseTo(capitals ?? 0, 3)
		expect(await starts("<w:smallCaps/>", "section %1")).toBeGreaterThan(capitals ?? 0)
	})

	it("shows field results, hides field codes and hidden text", async () => {
		const result = await layout({
			body:
				'<w:p><w:r><w:t xml:space="preserve">see </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> REF bookmark </w:instrText></w:r>' +
				'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>result</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>' +
				'<w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden</w:t></w:r><w:r><w:t xml:space="preserve"> page </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
				'<w:r><w:instrText>PAGE</w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
		})

		expect(texts(body(result, 0))).toEqual(["see result page 1"])
	})

	describe("computed fields of hidden runs", () => {
		const HIDDEN = "<w:rPr><w:vanish/></w:rPr>"
		const run = (content: string, rPr = ""): string => `<w:r>${rPr}${content}</w:r>`
		const char = (type: string, rPr: string, data = ""): string => run(`<w:fldChar w:fldCharType="${type}">${data}</w:fldChar>`, rPr)
		// A complex field, its field characters and code formatted `rPr`, its stored result's run `resultPr`.
		const complex = (code: string, rPr: string, result?: string, resultPr = rPr, data = ""): string =>
			char("begin", rPr, data) +
			run(`<w:instrText xml:space="preserve"> ${code} </w:instrText>`, rPr) +
			(result === undefined ? "" : char("separate", rPr) + (result === "" ? "" : run(`<w:t>${result}</w:t>`, resultPr))) +
			char("end", rPr)
		const CHECKBOX = '<w:ffData><w:name w:val="F"/><w:enabled/><w:checkBox><w:sizeAuto/><w:default w:val="0"/></w:checkBox></w:ffData>'
		const between = (content: string): string => `<w:p>${run("<w:t>[</w:t>")}${content}${run("<w:t>]</w:t>")}</w:p>`
		const shown = async (content: string, showHidden: boolean): Promise<string> =>
			texts(body(await layout({ body: between(content) }, { showHidden, date: Date.UTC(2026, 4, 1) }), 0)).join("|")

		it.each([
			["a page number", complex("PAGE", HIDDEN, "7"), "1"],
			["a page count", complex("NUMPAGES", HIDDEN, "7"), "1"],
			["a date", complex('DATE \\@ "yyyy"', HIDDEN, "1999"), "2026"],
			["a field without a stored result", complex("PAGE", HIDDEN, ""), "1"],
			["a field without a separator", complex("PAGE", HIDDEN), "1"],
			[
				"a result in its separator's run",
				char("begin", HIDDEN) +
					run("<w:instrText>PAGE</w:instrText>", HIDDEN) +
					run('<w:fldChar w:fldCharType="separate"/><w:t>7</w:t><w:fldChar w:fldCharType="end"/>', HIDDEN),
				"1"
			],
			["a simple field", `<w:fldSimple w:instr=" NUMPAGES ">${run("<w:t>7</w:t>", HIDDEN)}</w:fldSimple>`, "1"],
			["a legacy check box", complex("FORMCHECKBOX", HIDDEN, "", HIDDEN, CHECKBOX), "\ufffc"],
			["a legacy check box without a separator", complex("FORMCHECKBOX", HIDDEN, undefined, HIDDEN, CHECKBOX), "\ufffc"]
		])("hides %s unless hidden text is shown", async (_, content, value) => {
			expect(await shown(content, false)).toBe("[]")
			expect(await shown(content, true)).toBe(`[${value}]`)
		})

		it("goes by the stored result's run, not by the field characters around it", async () => {
			expect(await shown(complex("PAGE", HIDDEN, "7", ""), false)).toBe("[1]")
			expect(await shown(complex("PAGE", "", "7", HIDDEN), false)).toBe("[]")
			expect(await shown(complex("PAGE", "", "7", HIDDEN), true)).toBe("[1]")
		})

		it("takes the result's run of the view's revision", async () => {
			const tracked =
				char("begin", "") +
				run("<w:instrText>PAGE</w:instrText>") +
				char("separate", "") +
				`<w:del w:id="1" w:author="A">${run("<w:delText>6</w:delText>", HIDDEN)}</w:del><w:ins w:id="2" w:author="A">${run("<w:t>7</w:t>")}</w:ins>` +
				char("end", "")

			expect(await shown(tracked, false)).toBe("[1]")
		})

		it.each([
			["complex", complex("PAGE", HIDDEN, "7"), "{ PAGE }"],
			["simple", `<w:fldSimple w:instr=" NUMPAGES ">${run("<w:t>7</w:t>", HIDDEN)}</w:fldSimple>`, "{ NUMPAGES }"],
			["simple reference", `<w:fldSimple w:instr=" REF a ">${run("<w:t>7</w:t>", HIDDEN)}</w:fldSimple>`, "{ REF a }"]
		])("hides the code of a hidden %s field unless hidden text is shown", async (_, content, code) => {
			const { editor } = await pagedEditor(buildDocx({ body: between(content) + SECTION }))
			const shownText = (): string => texts(body(editor.layout, 0)).join("|")

			editor.setFieldCodes(true)

			expect(shownText()).toBe("[]")
			expect(editor.layout.setShowHidden(true)).toBe(0)

			editor.layout.advance(Infinity)

			expect(shownText()).toBe(`[${code}]`)
		})

		it("lays a hidden simple field out again when hidden text is shown", async () => {
			const { editor } = await pagedEditor(
				buildDocx({ body: between(`<w:fldSimple w:instr=" NUMPAGES ">${run("<w:t>7</w:t>", HIDDEN)}</w:fldSimple>`) + SECTION })
			)

			expect(texts(body(editor.layout, 0))).toEqual(["[]"])
			expect(editor.layout.setShowHidden(true)).toBe(0)
		})
	})

	it("draws symbol-font characters as the Unicode characters they show when the font is missing", async () => {
		const result = await layout({
			body:
				'<w:p><w:r><w:sym w:font="Wingdings" w:char="F0FC"/><w:sym w:font="Symbol" w:char="F061"/><w:sym w:font="Wingdings" w:char="F026"/></w:r>' +
				'<w:r><w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr><w:t>pD</w:t></w:r><w:r><w:t>x\uF0FC</w:t></w:r></w:p>'
		})

		expect(texts(body(result, 0))).toEqual(["\u2713\u03b1\u{1f56e}\u03c0\u0394x\uf0fc"])
	})

	it("joins a paragraph whose mark is hidden to the next one", async () => {
		const result = await layout({ body: p("first", "<w:rPr><w:vanish/></w:rPr>") + p("second") })

		expect(texts(body(result, 0))).toEqual(["firstsecond"])
	})

	it("shows tracked changes per view", async () => {
		const tracked =
			'<w:p><w:r><w:t xml:space="preserve">keep </w:t></w:r><w:ins w:id="1" w:author="A"><w:r><w:t>added</w:t></w:r></w:ins>' +
			'<w:del w:id="2" w:author="A"><w:r><w:delText>removed</w:delText></w:r></w:del></w:p>'
		const final = await layout({ body: tracked })
		const original = await layout({ body: tracked }, { view: RevisionView.Original })
		const markup = await layout({ body: tracked }, { view: RevisionView.Markup })

		expect(texts(body(final, 0))).toEqual(["keep added"])
		expect(texts(body(original, 0))).toEqual(["keep removed"])
		expect(texts(body(markup, 0))).toEqual(["keep addedremoved"])
		expect(markup.styleInfo.map(info => info?.revision)).toEqual(expect.arrayContaining([TrackedLook.INSERTED, TrackedLook.DELETED]))
	})

	it("draws grouped paragraph borders as one box with a rule between", async () => {
		const borders =
			'<w:pBdr><w:top w:val="single" w:sz="8"/><w:bottom w:val="single" w:sz="8"/><w:between w:val="single" w:sz="8"/></w:pBdr>'
		const result = await layout({ body: p("a", borders) + p("b", borders) + p("c") })
		const lines = graphics(result, 0, PageGraphic.BORDER)

		// Top, bottom and one rule between: one box for both paragraphs.
		expect(lines.length).toBe(3)
		expect(lines.every(line => line.height < 2)).toBe(true)
	})

	it("groups paragraphs with equal borders that differ in other properties, but not in indents", async () => {
		const borders =
			'<w:pBdr><w:top w:val="single" w:sz="8"/><w:bottom w:val="single" w:sz="8"/><w:between w:val="single" w:sz="8"/></w:pBdr>'
		const grouped = await layout({ body: p("a", borders + '<w:keepNext/><w:jc w:val="center"/>') + p("b", borders) + p("c") })

		expect(graphics(grouped, 0, PageGraphic.BORDER).length).toBe(3)

		const split = await layout({ body: p("a", borders + '<w:ind w:right="720"/>') + p("b", borders) + p("c") })

		expect(graphics(split, 0, PageGraphic.BORDER).length).toBe(4)
	})

	// Text lines a page holds inside the vertical extent of its shading.
	const shadedLines = (result: DocumentLayout, page: number): string[] => {
		const fills = graphics(result, page, PageGraphic.SHADING)

		return texts(
			body(result, page).filter(line =>
				fills.some(fill => line.x >= fill.x && line.top >= fill.y - 0.01 && line.bottom <= fill.y + fill.height + 0.01)
			)
		)
	}
	const SHADED = '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/>'
	const BOXED =
		'<w:pBdr><w:top w:val="single" w:sz="8" w:space="4"/><w:left w:val="single" w:sz="8" w:space="4"/><w:bottom w:val="single" w:sz="8" w:space="4"/><w:right w:val="single" w:sz="8" w:space="4"/></w:pBdr>'

	it("draws the shading and borders of a paragraph on every page it is on, its text where it was", async () => {
		const plain = await layout({ body: lines(50) + p(words(2000)) })
		const result = await layout({ body: lines(50) + p(words(2000), SHADED) })

		expect(result.pages.length).toBeGreaterThan(2)

		for (let page = 0; page < result.pages.length; page++) {
			expect(shadedLines(result, page)).toEqual(texts(body(result, page)).filter(text => !text.startsWith("line ")))
			expect(body(result, page).map(line => line.top)).toEqual(body(plain, page).map(line => line.top))
		}

		const boxed = await layout({ body: lines(50) + p(words(300), BOXED + SHADED) + p("after") })
		const second = body(boxed, 1)
		const sides = graphics(boxed, 1, PageGraphic.BORDER)
		const first = second[0]
		const last = second.at(-2)

		expect(shadedLines(boxed, 1)).toEqual(texts(second).slice(0, -1))
		expect(sides.length).toBe(4)
		// The first line keeps its place, the top border above it and the bottom one below the last.
		expect(first?.top).toBe(96)
		expect(Math.min(...sides.map(side => side.y + side.height))).toBeLessThanOrEqual((first?.top ?? 0) + 0.01)
		expect(Math.max(...sides.filter(side => side.height < 3).map(side => side.y))).toBeGreaterThanOrEqual((last?.bottom ?? 0) - 0.01)
		expect(second.at(-1)?.top).toBeGreaterThan((last?.bottom ?? 0) + 5)
	})

	it("draws the shading of a paragraph split between columns, table rows' pages and by a page break inside it", async () => {
		const columns = await layout({
			body: p(words(700), SHADED),
			section: SECTION.replace("</w:sectPr>", '<w:cols w:num="2" w:space="720"/></w:sectPr>')
		})
		const cell = await layout({
			body: `${lines(50)}<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="9360"/></w:tblGrid><w:tr><w:tc>${p(words(300), SHADED)}</w:tc></w:tr></w:tbl>${p("after")}`
		})
		const broken = await layout({
			body: `<w:p><w:pPr>${SHADED}</w:pPr><w:r><w:t>one</w:t><w:br w:type="page"/><w:t>two</w:t></w:r></w:p>`
		})

		expect(new Set(body(columns, 0).map(line => line.x)).size).toBe(2)
		expect(shadedLines(columns, 0)).toEqual(texts(body(columns, 0)))
		expect(body(cell, 1).length).toBeGreaterThan(2)
		expect(shadedLines(cell, 1)).toEqual(texts(body(cell, 1)).filter(text => text !== "after"))
		expect(shadedLines(broken, 1)).toEqual(["two"])
	})

	it("draws a box's paragraphs left on a page when the next one of the box moves on", async () => {
		const code = (count: number, pPr = SHADED): string => Array.from({ length: count }, (_, k) => p(`code ${k + 1}`, pPr)).join("")
		const listing = await layout({ body: lines(40) + code(100) })

		for (let page = 0; page < listing.pages.length; page++)
			expect(shadedLines(listing, page)).toEqual(texts(body(listing, page)).filter(text => text.startsWith("code ")))

		const between = BOXED.replace("</w:pBdr>", '<w:between w:val="single" w:sz="8"/></w:pBdr>')
		const kept = await layout({ body: lines(50) + code(2, between) + p(words(200), `<w:keepLines/>${between}`) })

		expect(texts(body(kept, 0)).slice(-2)).toEqual(["code 1", "code 2"])
		// Four sides and the one rule between the two paragraphs left, none after the last.
		expect(graphics(kept, 0, PageGraphic.BORDER).length).toBe(5)
	})

	it("draws a box above a run of paragraphs kept with the next that moves on", async () => {
		const inBox = await layout({
			body:
				lines(52) +
				p("first", BOXED + SHADED) +
				p("second", `<w:keepNext/>${BOXED}${SHADED}`) +
				p(words(200), `<w:keepLines/>${BOXED}${SHADED}`)
		})

		expect(texts(body(inBox, 0)).at(-1)).toBe("first")
		expect(shadedLines(inBox, 0)).toEqual(["first"])
		expect(graphics(inBox, 0, PageGraphic.BORDER).length).toBe(4)

		// The heading is not part of the box above it.
		const heading = await layout({
			body: lines(52) + p("one", SHADED) + p("two", SHADED) + p("heading", "<w:keepNext/>") + p(words(200), "<w:keepLines/>")
		})

		expect(texts(body(heading, 0)).at(-1)).toBe("two")
		expect(shadedLines(heading, 0)).toEqual(["one", "two"])
		expect(graphics(heading, 1, PageGraphic.SHADING)).toEqual([])
	})
})

describe("tables", () => {
	const cell = (text: string, tcPr = ""): string => `<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}${p(text)}</w:tc>`
	const grid = '<w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>'
	const borders =
		'<w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/>' +
		'<w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders>'
	// Cells without side margins (the standard's 115 twips otherwise): text lies on the grid.
	const noMargins = '<w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'
	const table = (rows: string, tblPr = ""): string => `<w:tbl><w:tblPr>${borders}${tblPr}${noMargins}</w:tblPr>${grid}${rows}</w:tbl>`

	it("places cells on the grid with spans and draws their borders", async () => {
		const result = await layout({
			body:
				table(
					`<w:tr>${cell("a")}${cell("b")}${cell("c")}</w:tr><w:tr>${cell("wide", '<w:gridSpan w:val="2"/>')}${cell("d")}</w:tr>`
				) + p("after")
		})
		const all = body(result, 0)

		expect(texts(all)).toEqual(["a", "b", "c", "wide", "d", "after"])
		expect(all.map(line => line.x)).toEqual([96, 288, 480, 96, 480, 96])
		expect(all[3]?.top).toBeCloseTo(96 + LINE, 1)
		expect(all[5]?.top).toBeCloseTo(96 + 2 * LINE, 1)
		// Two horizontal lines per cell edge row plus the vertical edges.
		expect(graphics(result, 0, PageGraphic.BORDER).length).toBe(3 + 3 + 2 + 4 + 3)
	})

	it("starts a table below the previous paragraph's space after", async () => {
		const row = `<w:tr>${cell("a")}${cell("b")}${cell("c")}</w:tr>`
		const result = await layout({ body: p("first", '<w:spacing w:after="480"/>') + table(row + row) })

		expect(
			body(result, 0)
				.filter(line => line.text === "a")
				.map(line => line.top)
		).toEqual([expect.closeTo(96 + LINE + 32, 1), expect.closeTo(96 + 2 * LINE + 32, 1)])

		// Not fitting under the space after, the table starts at the next page's top without it.
		const moved = await layout({ body: lines(54) + p("last", '<w:spacing w:after="480"/>') + table(row) })

		expect(body(moved, 0).at(-1)?.text).toBe("last")
		expect(body(moved, 1)[0]?.text).toBe("a")
		expect(body(moved, 1)[0]?.top).toBe(96)
	})

	it("applies row heights, vertical alignment and vertical merges", async () => {
		const result = await layout({
			body: table(
				`<w:tr><w:trPr><w:trHeight w:val="1440" w:hRule="exact"/></w:trPr>${cell("top")}${cell("middle", '<w:vAlign w:val="center"/>')}${cell("merged", '<w:vMerge w:val="restart"/>')}</w:tr>` +
					`<w:tr>${cell("x")}${cell("y")}${cell("", "<w:vMerge/>")}</w:tr>`
			)
		})
		const all = body(result, 0)

		expect(all.find(line => line.text === "top")?.top).toBe(96)
		expect(all.find(line => line.text === "middle")?.top).toBeCloseTo(96 + (96 - LINE) / 2, 1)
		expect(all.find(line => line.text === "x")?.top).toBe(192)
		expect(all.filter(line => line.text === "").length).toBe(0)
	})

	it("repeats header rows and splits rows across pages", async () => {
		const header = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${cell("H1")}${cell("H2")}${cell("H3")}</w:tr>`
		const rows = Array.from({ length: 60 }, (_, k) => `<w:tr>${cell(`r${k}`)}${cell("")}${cell("")}</w:tr>`).join("")
		const result = await layout({ body: table(header + rows) })

		expect(result.pages.length).toBe(2)
		expect(body(result, 1)[0]?.text).toBe("H1")
		expect(body(result, 1)[3]?.text).toBe("r55")

		const tall = `<w:tr>${cell("")}${cell("")}<w:tc>${lines(80)}</w:tc></w:tr>`
		const split = await layout({ body: p("before") + table(tall) })

		// "before", the empty paragraphs of the two short cells and 55 lines of the tall one.
		expect(body(split, 0).length).toBe(58)
		expect(texts(body(split, 1)).slice(0, 2)).toEqual(["line 56", "line 57"])
	})

	it("continues a vertically merged cell that does not fit its page on the next one", async () => {
		const merged = `<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>${lines(80)}</w:tc>`
		const continued = "<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>"
		const result = await layout({
			body:
				lines(10) +
				table(`<w:tr>${merged}${cell("a")}${cell("b")}</w:tr><w:tr>${continued}${cell("c")}${cell("d")}</w:tr>`) +
				p("after")
		})
		const first = texts(body(result, 0))
		const second = texts(body(result, 1))

		expect(result.pages.length).toBe(2)
		expect(body(result, 0).every(line => line.bottom <= 960 + 0.01)).toBe(true)
		expect(first).toContain("line 40")
		expect(second).toContain("line 80")
		expect(second[second.length - 1]).toBe("after")
		expect([...first, ...second].filter(text => /^line \d+$/.test(text)).length).toBe(90)
	})

	it("ends a table whose header rows hold a merge running on into the body", async () => {
		const header = "<w:trPr><w:tblHeader/></w:trPr>"
		const merged = (count: number): string =>
			`<w:tr>${header}<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>${lines(count)}</w:tc>${cell("h0")}</w:tr>` +
			`<w:tr>${header}<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>${cell("h1")}</w:tr>` +
			`<w:tr><w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>${cell("b2")}</w:tr>`
		const plain = (count: number): string =>
			Array.from({ length: count }, (_, k) => `<w:tr>${cell(`r${k}`)}${cell("")}</w:tr>`).join("")
		// Header rows taller than a page are not repeated: the merge continues on the next pages, the table ends
		// (each page repeating them started the merge over, so it never did).
		const tall = await layout({ body: table(merged(300) + plain(5)) + p("after") })
		const all = tall.pages.flatMap((_, k) => texts(body(tall, k)))

		expect(tall.pages.length).toBeLessThan(10)
		expect(all.filter(text => /^line \d+$/.test(text)).length).toBe(300)
		expect(all[all.length - 1]).toBe("after")

		// Header rows that fit are repeated, their merge drawn to the last of them.
		const short = await layout({ body: table(merged(2) + plain(80)) })

		expect(short.pages.length).toBe(2)
		expect(texts(body(short, 1)).slice(0, 4)).toEqual(["line 1", "line 2", "h0", "h1"])
	})

	it("lays out thousands of vertically merged rows", async () => {
		const rows = Array.from(
			{ length: 4000 },
			(_, k) =>
				`<w:tr>${cell(`a${k}`, k % 2 === 0 ? '<w:vMerge w:val="restart"/>' : "<w:vMerge/>")}${cell(`b${k}`)}${cell("")}</w:tr>`
		).join("")
		const result = await layout({ body: table(rows) })

		expect(result.pages.length).toBeGreaterThan(30)
	})

	it("clips the cells of a row of exact height", async () => {
		const result = await layout({
			body: table(
				`<w:tr><w:trPr><w:trHeight w:val="300" w:hRule="exact"/></w:trPr>${cell("a")}<w:tc>${lines(5)}</w:tc>${cell("c")}</w:tr>`
			)
		})
		const page = result.pages[0]

		expect(page?.clipCount).toBe(3)
		expect(page?.clipFloats[3]).toBeCloseTo(20, 1)
		// The middle cell's five lines are drawn through its clip.
		expect((page?.clipInts[CLIP_INTS + 1] ?? 0) - (page?.clipInts[CLIP_INTS] ?? 0)).toBe(5)
	})

	it("resolves shared cell edges by weight, then style, then the darker colour", async () => {
		const red = '<w:tcBorders><w:right w:val="single" w:sz="4" w:color="FF0000"/></w:tcBorders>'
		const thick = '<w:tcBorders><w:left w:val="double" w:sz="4" w:color="00FF00"/></w:tcBorders>'
		const result = await layout({ body: table(`<w:tr>${cell("a", red)}${cell("b", thick)}${cell("c")}</w:tr>`) })
		const shared = graphics(result, 0, PageGraphic.BORDER).filter(
			line => line.height > 2 && Math.abs(line.x + line.width / 2 - 288) < 2
		)
		const values = result.decorations

		expect(shared.length).toBe(1)
		// double (number 3) outweighs single (1) at the same width.
		expect(values.some(value => value.kind === "border" && value.style === "double")).toBe(true)
		// Three strokes of half a point each.
		expect(shared[0]?.width).toBeCloseTo(2, 1)
	})

	it("hides both sides of an edge with a cell's nil border, while its none leaves the table's", async () => {
		const nil = '<w:tcBorders><w:top w:val="none"/><w:right w:val="nil"/></w:tcBorders>'
		const none = '<w:tcBorders><w:right w:val="none"/></w:tcBorders>'
		const result = await layout({ body: table(`<w:tr>${cell("a", nil)}${cell("b", none)}${cell("c")}</w:tr>`) })
		const lines = graphics(result, 0, PageGraphic.BORDER)
		const vertical = (x: number): number => lines.filter(line => line.height > 2 && Math.abs(line.x + line.width / 2 - x) < 2).length
		const top = lines.filter(line => line.width > 2 && line.y < 100)

		expect(vertical(288)).toBe(0)
		expect(vertical(480)).toBe(1)
		expect(top.length).toBe(3)
	})

	it("moves a row that cannot split", async () => {
		const row = `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cell("")}${cell("")}<w:tc>${lines(10)}</w:tc></w:tr>`
		const result = await layout({ body: lines(50) + table(row) })

		expect(body(result, 0).length).toBe(50)
		expect(body(result, 1)[2]?.text).toBe("line 1")
	})

	it("lays out nested tables inside cells", async () => {
		const inner = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/></w:tblGrid><w:tr>${cell("x")}${cell("y")}</w:tr></w:tbl>`
		const result = await layout({ body: table(`<w:tr><w:tc>${inner}${p("")}</w:tc>${cell("b")}${cell("c")}</w:tr>`) })
		const all = body(result, 0)

		expect(texts(all)).toEqual(["x", "y", "", "b", "c"])
		expect(all[1]?.x).toBe(96 + 96)
		expect(all[2]?.top).toBeCloseTo(96 + LINE, 1)
	})

	it("offsets a floating table horizontally", async () => {
		const result = await layout({
			body: table(`<w:tr>${cell("a")}${cell("b")}${cell("c")}</w:tr>`, '<w:tblpPr w:horzAnchor="margin" w:tblpX="720"/>')
		})

		// Word places the table a twip before tblpX.
		expect(body(result, 0)[0]?.x).toBeCloseTo(96 + 719 / 15, 3)
	})

	it("ignores a tblpPr Word ignores and anchors by Word's defaults", async () => {
		const row = `<w:tr>${cell("a")}${cell("b")}${cell("c")}</w:tr>`
		const empty = await layout({ body: p("before") + table(row, "<w:tblpPr/>") })
		const origin = await layout({ body: p("before") + table(row, '<w:tblpPr w:tblpX="0" w:tblpY="0"/>') })
		// No vertAnchor: from the top margin; no horzAnchor: from the column.
		const anchored = await layout({ body: p("before") + table(row, '<w:tblpPr w:tblpX="1441" w:tblpY="1501"/>') + p("after") })
		const cells = (result: DocumentLayout): LineInfo[] => body(result, 0).filter(line => line.text.length === 1)

		expect(cells(empty)[0]?.top).toBeGreaterThan(96 + LINE)
		expect(cells(origin)[0]?.top).toBeGreaterThan(96 + LINE)
		expect(cells(anchored)[0]?.top).toBeCloseTo(96 + 100, 1)
		expect(cells(anchored)[0]?.x).toBeCloseTo(96 + 96, 1)
	})

	it("wraps the text after a floating table around it", async () => {
		const floating =
			'<w:tbl><w:tblPr><w:tblpPr w:leftFromText="180" w:rightFromText="180" w:vertAnchor="text" w:horzAnchor="margin" w:tblpXSpec="right" w:tblpY="1"/><w:tblW w:w="2880" w:type="dxa"/></w:tblPr>' +
			`<w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid><w:tr>${cell("a")}</w:tr><w:tr>${cell("b")}</w:tr><w:tr>${cell("c")}</w:tr></w:tbl>`
		const result = await layout({ body: p("before") + floating + p(words(300)) })
		const all = body(result, 0)
		const cells = all.filter(line => line.text.length === 1)
		const text = all.filter(line => line.text.length > 1 && line.text !== "before")
		const beside = text.filter(line => line.top < (cells[2]?.bottom ?? 0))

		expect(cells.map(line => line.text)).toEqual(["a", "b", "c"])
		expect(cells[0]?.top).toBeCloseTo(96 + LINE, 0)
		// Lines beside the table stop short of it; the text starts beside its first row.
		expect(text[0]?.top).toBeCloseTo(96 + LINE, 0)
		expect(beside.length).toBeGreaterThan(1)
		expect(beside.every(line => line.x + line.width <= 720 - 192 - 12 + 0.5)).toBe(true)
		expect(Math.max(...text.filter(line => line.top > (cells[2]?.bottom ?? 0)).map(line => line.width))).toBeGreaterThan(500)
	})

	it("starts a table with a page break before its first paragraph on a new page", async () => {
		const result = await layout({
			body:
				p("before") +
				table(
					`<w:tr><w:tc><w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>cell</w:t></w:r></w:p></w:tc>${cell("")}${cell("")}</w:tr>`
				)
		})

		expect(texts(body(result, 1))[0]).toBe("cell")
	})
})

describe("page counts in headers and footers", () => {
	it("lays a page out again when its footer takes another height with the page count found", async () => {
		const big = (inner: string): string => `<w:r><w:rPr><w:sz w:val="48"/></w:rPr>${inner}</w:r>`
		const field = (code: string): string =>
			big('<w:fldChar w:fldCharType="begin"/>') +
			big(`<w:instrText xml:space="preserve"> ${code} </w:instrText>`) +
			big('<w:fldChar w:fldCharType="separate"/>') +
			big("<w:t>1</w:t>") +
			big('<w:fldChar w:fldCharType="end"/>')
		// Estimated at one page, the count found takes a digit more: "Page 10 of 11" wraps, the footer grows into
		// the body's area.
		const result = await layout({
			body: lines(600),
			footers: {
				rId20: `<w:p>${big(`<w:t xml:space="preserve">${"x".repeat(28)} Page </w:t>`)}${field("PAGE")}${big('<w:t xml:space="preserve"> of </w:t>')}${field("NUMPAGES")}</w:p>`
			},
			section:
				'<w:sectPr><w:footerReference w:type="default" r:id="rId20"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
		})
		const footers = result.pages.map((_, index) =>
			pageLines(result, index)
				.filter(line => line.region === Region.FOOTER)
				.map(line => line.text)
				.join("")
		)

		expect(result.pages.length).toBe(11)
		expect(footers[9]).toMatch(/Page 10 of 11$/)
		expect(footers.every((footer, index) => footer.endsWith(`Page ${String(index + 1)} of 11`))).toBe(true)
	})
})

describe("notes", () => {
	it("numbers a footnote pushed whole onto a later page with that page's number", async () => {
		const run = (text: string): string => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
		const page =
			'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
		// A note longer than pages: the notes referenced on the pages it fills wait for its end.
		const result = await layout({
			body:
				`<w:p>${run("long ")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>` +
				Array.from(
					{ length: 30 },
					(_, k) =>
						`<w:p><w:r><w:footnoteReference w:id="${String(k + 2)}"/></w:r>${run(` paragraph ${String(k)} ${words(25)}`)}</w:p>`
				).join(""),
			footnotes:
				'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
				`<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>${run(` ${words(4000)}`)}</w:p></w:footnote>` +
				Array.from(
					{ length: 30 },
					(_, k) =>
						`<w:footnote w:id="${String(k + 2)}"><w:p><w:r><w:footnoteRef/></w:r>${run(` note ${String(k)} on `)}${page}</w:p></w:footnote>`
				).join(""),
			settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})
		const shown: string[] = []
		const expected: string[] = []

		for (let index = 0; index < result.pages.length; index++)
			for (const line of pageLines(result, index)) {
				const match = / note (\d+) on (\d+)/.exec(line.text)

				if (match === null) continue

				shown.push(`${match[1] ?? ""}:${match[2] ?? ""}`)
				expected.push(`${match[1] ?? ""}:${String(index + 1)}`)
			}

		expect(shown.length).toBe(30)
		expect(shown).toEqual(expected)
	})

	const footnotes =
		'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> first note</w:t></w:r></w:p></w:footnote>' +
		`<w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> second note</w:t></w:r></w:p>${lines(3)}</w:footnote>`
	const reference = (id: number): string => `<w:r><w:footnoteReference w:id="${id}"/></w:r>`

	it("numbers references and places notes at the bottom of their page", async () => {
		const result = await layout({
			body: `<w:p><w:r><w:t>text</w:t></w:r>${reference(1)}<w:r><w:t xml:space="preserve"> more</w:t></w:r>${reference(2)}</w:p>`,
			footnotes,
			settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})
		const notes = pageLines(result, 0).filter(line => line.region === Region.FOOTNOTE)

		expect(texts(body(result, 0))).toEqual(["text1 more2"])
		expect(notes.map(line => line.text)).toEqual(["￼", "1 first note", "2 second note", "line 1", "line 2", "line 3"])
		expect(notes[notes.length - 1]?.bottom).toBeCloseTo(960, 1)
	})

	it("moves a line whose note does not fit to the next page", async () => {
		const result = await layout({
			body: lines(54) + `<w:p><w:r><w:t>ref</w:t></w:r>${reference(2)}</w:p>`,
			footnotes,
			settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})

		expect(body(result, 0).length).toBe(54)
		expect(texts(body(result, 1))).toEqual(["ref1"])
		expect(pageLines(result, 1).filter(line => line.region === Region.FOOTNOTE).length).toBe(5)
	})

	it("places notes at the bottom of the column that refers to them", async () => {
		const result = await layout({
			body: lines(60) + `<w:p><w:r><w:t>ref</w:t></w:r>${reference(1)}</w:p>` + lines(10),
			footnotes,
			settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>',
			section:
				'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720"/></w:sectPr>'
		})
		const notes = pageLines(result, 0).filter(line => line.region === Region.FOOTNOTE)
		const all = body(result, 0)
		const second = all.filter(line => line.x > 300)

		// The first column fills to the bottom; the second keeps room for its note.
		expect(all.filter(line => line.x < 300).length).toBe(56)
		expect(notes.map(line => line.text)).toEqual(["\ufffc", "1 first note"])
		expect(notes.every(line => line.x >= 408)).toBe(true)
		expect(Math.max(...second.map(line => line.bottom))).toBeLessThanOrEqual((notes[0]?.top ?? 0) + 0.01)
	})

	it("keeps every column of a centred or bottom-aligned page clear of its own notes", async () => {
		const tall = `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> tall</w:t></w:r></w:p>${lines(12)}</w:footnote>`
		const columnBreak = '<w:p><w:r><w:br w:type="column"/></w:r></w:p>'

		for (const vAlign of ["center", "bottom"])
			for (const text of [lines(59), lines(20) + columnBreak + lines(5)]) {
				const result = await layout({
					body: `<w:p><w:r><w:t>ref</w:t></w:r>${reference(1)}</w:p>` + text,
					footnotes: footnotes.slice(0, footnotes.indexOf('<w:footnote w:id="1">')) + tall,
					settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>',
					section: `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720"/><w:vAlign w:val="${vAlign}"/></w:sectPr>`
				})
				const all = body(result, 0)
				const first = all.filter(line => line.x < 300)
				const notes = pageLines(result, 0).filter(line => line.region === Region.FOOTNOTE && line.x < 300)

				expect(notes.map(line => line.text)).toEqual(["￼", "1 tall", ...Array.from({ length: 12 }, (_, k) => `line ${k + 1}`)])
				expect(notes[notes.length - 1]?.bottom).toBeCloseTo(960, 1)
				expect(Math.max(...first.map(line => line.bottom))).toBeLessThanOrEqual((notes[0]?.top ?? 0) + 0.01)
				expect(Math.max(...all.map(line => line.bottom))).toBeLessThanOrEqual(960 + 0.01)
				// With room left in both columns, the text still moves down.
				if (text.includes(columnBreak)) expect(first[0]?.top).toBeGreaterThan(96 + 10)
			}
	})

	it("moves the text of a centred or bottom-aligned page by the room left in its fullest column, not by another column's notes", async () => {
		// The first column holds no notes; the second refers to a tall one and keeps more room.
		const tall = `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> tall</w:t></w:r></w:p>${lines(20)}</w:footnote>`
		const columnBreak = '<w:p><w:r><w:br w:type="column"/></w:r></w:p>'
		const shifts: number[] = []

		for (const vAlign of ["bottom", "center"]) {
			const result = await layout({
				body: lines(30) + columnBreak + `<w:p><w:r><w:t>ref</w:t></w:r>${reference(1)}</w:p>` + lines(3),
				footnotes: footnotes.slice(0, footnotes.indexOf('<w:footnote w:id="1">')) + tall,
				settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>',
				section: `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720"/><w:vAlign w:val="${vAlign}"/></w:sectPr>`
			})
			const all = body(result, 0)
			const first = all.filter(line => line.x < 300)
			const second = all.filter(line => line.x > 300)
			const notes = pageLines(result, 0).filter(line => line.region === Region.FOOTNOTE && line.x > 300)

			expect(notes.filter(line => line.text !== "￼").length).toBe(21)
			expect(pageLines(result, 0).some(line => line.region === Region.FOOTNOTE && line.x < 300)).toBe(false)
			expect(Math.max(...second.map(line => line.bottom))).toBeLessThanOrEqual((notes[0]?.top ?? 0) + 0.01)
			expect(Math.max(...first.map(line => line.bottom))).toBeLessThanOrEqual(960 + 0.01)
			shifts.push((first[0]?.top ?? 0) - 96)

			// Bottom: the first column, the fuller for the room it has, ends at the bottom of the text area.
			if (vAlign === "bottom") expect(Math.max(...first.map(line => line.bottom))).toBeGreaterThan(960 - 16)
		}

		expect(shifts[1]).toBeCloseTo((shifts[0] ?? 0) / 2, 0)
	})

	const columnsSectPr = (extra: string, type = ""): string =>
		`<w:sectPr>${type}<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="720"/>${extra}</w:sectPr>`
	const spanning = '<w15:footnoteColumns w:val="1"/>'
	const note = (id: number, content: string): string =>
		`<w:footnote w:id="${id}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${content}</w:t></w:r></w:p></w:footnote>`
	const separators = footnotes.slice(0, footnotes.indexOf('<w:footnote w:id="1">'))
	const footnoteLines = (result: DocumentLayout, page: number): LineInfo[] =>
		pageLines(result, page).filter(line => line.region === Region.FOOTNOTE && line.text !== "\ufffc")

	it("places notes across the page under columns when the footnote area has one column (w15:footnoteColumns)", async () => {
		const spec = {
			body: lines(60) + `<w:p><w:r><w:t>ref</w:t></w:r>${reference(1)}</w:p>` + lines(10),
			footnotes: separators + note(1, words(30)),
			settings: noteSettings
		}
		const result = await layout({ ...spec, section: columnsSectPr(spanning) })
		const notes = footnoteLines(result, 0)
		const all = body(result, 0)
		const top = pageLines(result, 0).find(line => line.region === Region.FOOTNOTE)?.top ?? 0

		// As wide as the text area, from its left edge.
		expect(notes.length).toBeGreaterThan(0)
		expect(Math.min(...notes.map(line => line.x))).toBeCloseTo(96, 0)
		expect(Math.max(...notes.map(line => line.x + line.width))).toBeGreaterThan(408 + 50)
		// Both columns end above the notes.
		expect(Math.max(...all.map(line => line.bottom))).toBeLessThanOrEqual(top + 0.01)
		expect(all.filter(line => line.x < 300).length).toBeLessThan(56)
		expect(all.some(line => line.text === "ref1")).toBe(true)

		// 0 follows the section's columns.
		const matched = await layout({ ...spec, section: columnsSectPr('<w15:footnoteColumns w:val="0"/>') })

		expect(footnoteLines(matched, 0).every(line => line.x >= 408 && line.x + line.width <= 720 + 0.01)).toBe(true)
	})

	it("keeps balanced columns above notes across the page that a later column refers to", async () => {
		// A tall note referenced from the second column: the first, laid out before the note is known, keeps
		// clear of it in every try at levelling the columns before the continuous section break.
		const tall = `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> tall</w:t></w:r></w:p>${lines(9)}</w:footnote>`
		const text = lines(70) + `<w:p><w:r><w:t>ref</w:t></w:r>${reference(1)}</w:p>` + lines(15)
		const result = await layout({
			body: text + `<w:p><w:pPr>${columnsSectPr(spanning)}</w:pPr></w:p>` + p("after"),
			footnotes: separators + tall,
			settings: noteSettings,
			section: SECTION.replace("<w:sectPr>", '<w:sectPr><w:type w:val="continuous"/>')
		})
		const all = body(result, 0)
		const top = pageLines(result, 0).find(line => line.region === Region.FOOTNOTE)?.top ?? 0
		const first = all.filter(line => line.x < 300 && line.text.startsWith("line"))
		const second = all.filter(line => line.x > 300)

		expect(result.pages.length).toBe(1)
		expect(footnoteLines(result, 0).map(line => line.text)).toEqual(["1 tall", ...Array.from({ length: 9 }, (_, k) => `line ${k + 1}`)])
		expect(second.some(line => line.text === "ref1")).toBe(true)
		expect(Math.max(...all.map(line => line.bottom))).toBeLessThanOrEqual(top + 0.01)
		expect(all.find(line => line.text === "after")?.top).toBeGreaterThanOrEqual(Math.max(...first.map(line => line.bottom)) - 0.01)
	})

	it("fills the column that refers to a note across the page to the bottom when the note then moves to the next page", async () => {
		// One line too tall to split: kept clear of in the first column, its reference then lands too low for it.
		const big =
			'<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:rPr><w:sz w:val="200"/></w:rPr><w:t xml:space="preserve"> big</w:t></w:r></w:p></w:footnote>'
		const result = await layout({
			body: lines(96) + `<w:p><w:r><w:t>ref</w:t></w:r>${reference(1)}</w:p>` + lines(30),
			footnotes: separators + big,
			settings: noteSettings,
			section: columnsSectPr(spanning)
		})
		const all = body(result, 0)
		const first = all.filter(line => line.x < 300)
		const second = all.filter(line => line.x > 300)

		expect(footnoteLines(result, 0).length).toBe(0)
		expect(body(result, 1).some(line => line.text === "ref1")).toBe(true)
		expect(first.length).toBeLessThan(56)
		// The second column runs on to the reference: only the line that would not fit below it is missing.
		expect(first.length + second.length).toBe(96)
		expect(second.length).toBeGreaterThan(first.length)
	})

	it("lays a page of columns out again for notes across it as often as each column brings notes of its own", async () => {
		// Six columns, every line referring to a note of its own: each column reaches into the ones before.
		const count = 300
		const many = Array.from({ length: count }, (_, k) => note(k + 1, `note ${k + 1}`)).join("")
		const refs = Array.from({ length: count }, (_, k) => `<w:p><w:r><w:t>ref</w:t></w:r>${reference(k + 1)}</w:p>`).join("")
		const started = cpuMs()
		const result = await layout({
			body: refs,
			footnotes: separators + many,
			settings: noteSettings,
			section: columnsSectPr(spanning).replace('w:num="2"', 'w:num="6"')
		})

		expect(cpuMs() - started).toBeLessThan(budget(10000))
		expect(result.pages.length).toBeGreaterThan(1)

		const shown = result.pages.flatMap((_, page) => footnoteLines(result, page).map(line => line.text))

		expect(new Set(shown).size).toBe(count)

		for (let page = 0; page < result.pages.length; page++) {
			const top = pageLines(result, page).find(line => line.region === Region.FOOTNOTE)?.top ?? 960

			// Every note on its reference's page, every column above the notes.
			expect(footnoteLines(result, page).map(line => line.text.split(" ")[0])).toEqual(
				body(result, page).map(line => line.text.slice(3))
			)
			expect(Math.max(...body(result, page).map(line => line.bottom))).toBeLessThanOrEqual(top + 0.01)
		}
	})

	it("sets notes in the footnote area's own columns under single-column text (w15:footnoteColumns 2)", async () => {
		const many = Array.from({ length: 6 }, (_, k) => note(k + 1, `note ${k + 1}`)).join("")
		const refs = Array.from({ length: 6 }, (_, k) => reference(k + 1)).join("")
		const result = await layout({
			body: `<w:p><w:r><w:t>text</w:t></w:r>${refs}</w:p>`,
			footnotes: separators + many,
			settings: noteSettings,
			section: SECTION.replace("</w:sectPr>", '<w15:footnoteColumns w:val="2"/></w:sectPr>')
		})
		const notes = footnoteLines(result, 0)
		const left = notes.filter(line => line.x < 400)
		const right = notes.filter(line => line.x >= 400)

		// Balanced: three notes in each column, filled in turn, the columns' tops level and their last lines at the bottom.
		expect(left.map(line => line.text)).toEqual(["1 note 1", "2 note 2", "3 note 3"])
		expect(right.map(line => line.text)).toEqual(["4 note 4", "5 note 5", "6 note 6"])
		expect(left[0]?.x).toBeCloseTo(96, 0)
		// Two columns 0.5 in apart in the 624 px text area.
		expect(right[0]?.x).toBeCloseTo(96 + (624 - 48) / 2 + 48, 0)
		expect(right[0]?.top).toBeCloseTo(left[0]?.top ?? 0, 1)
		expect(left[2]?.bottom).toBeCloseTo(960, 1)
		expect(right[2]?.bottom).toBeCloseTo(960, 1)
	})

	it("continues notes set in the footnote area's columns on the next page when they fill both", async () => {
		const long = `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> long</w:t></w:r></w:p>${lines(120)}</w:footnote>`
		const result = await layout({
			body: `<w:p><w:r><w:t>text</w:t></w:r>${reference(1)}</w:p>` + lines(5),
			footnotes: separators + long,
			settings: noteSettings,
			section: SECTION.replace("</w:sectPr>", '<w15:footnoteColumns w:val="2"/></w:sectPr>')
		})
		const first = footnoteLines(result, 0)
		const shown = result.pages.flatMap((_, page) => footnoteLines(result, page).map(line => line.text))

		expect(result.pages.length).toBe(2)
		expect(first.some(line => line.x < 400) && first.some(line => line.x >= 400)).toBe(true)
		expect(Math.max(...first.map(line => line.bottom))).toBeLessThanOrEqual(960 + 0.01)
		expect(shown).toEqual(["1 long", ...Array.from({ length: 120 }, (_, k) => `line ${k + 1}`)])
		expect(footnoteLines(result, 1).length).toBeGreaterThan(0)
	})

	it("continues a note that does not fit on the next page", async () => {
		const long = `<w:footnote w:id="3"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> long</w:t></w:r></w:p>${lines(80)}</w:footnote>`
		const result = await layout({
			body: `<w:p><w:r><w:t>ref</w:t></w:r>${reference(3)}</w:p>` + lines(10),
			footnotes: footnotes + long,
			settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})
		const first = pageLines(result, 0).filter(line => line.region === Region.FOOTNOTE)
		const second = pageLines(result, 1).filter(line => line.region === Region.FOOTNOTE)

		expect(result.pages.length).toBe(2)
		expect(first.length + second.length).toBe(83)
		expect(first.length).toBeGreaterThan(20)
		expect(second[0]?.text).toBe("\ufffc")
		expect(Math.max(...first.map(line => line.bottom))).toBeLessThanOrEqual(960 + 0.01)
	})

	it("places endnotes at the end of their section when asked to", async () => {
		const sectionBreak =
			'<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:pPr></w:p>'
		const result = await layout({
			body: `<w:p><w:r><w:t>one</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>${sectionBreak}${p("two")}`,
			endnotes:
				'<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t xml:space="preserve"> end of section</w:t></w:r></w:p></w:endnote>',
			settings: '<w:endnotePr><w:pos w:val="sectEnd"/></w:endnotePr>'
		})

		expect(
			pageLines(result, 0)
				.filter(line => line.region === Region.ENDNOTE)
				.map(line => line.text)
		).toEqual(["i end of section"])
		expect(texts(body(result, 1))).toEqual(["two"])
	})

	it("restarts footnote numbers on every page where asked", async () => {
		const result = await layout({
			body: `<w:p><w:r><w:t>one</w:t></w:r>${reference(1)}</w:p>` + lines(56) + `<w:p><w:r><w:t>two</w:t></w:r>${reference(2)}</w:p>`,
			footnotes,
			settings: '<w:footnotePr><w:numRestart w:val="eachPage"/><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})

		expect(texts(body(result, 0))[0]).toBe("one1")
		expect(texts(body(result, 1)).at(-1)).toBe("two1")
	})

	it("numbers a reference tried at a page bottom and moved on from the page it lands on", async () => {
		const note = (id: number, text: string, extra = ""): string =>
			`<w:footnote w:id="${String(id)}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${text}</w:t></w:r></w:p>${extra}</w:footnote>`
		const result = await layout({
			body:
				`<w:p><w:r><w:t>one</w:t></w:r>${reference(1)}</w:p>` +
				lines(52) +
				`<w:p><w:r><w:t>two</w:t></w:r>${reference(2)}</w:p>` +
				`<w:p><w:r><w:t>three</w:t></w:r>${reference(3)}</w:p>`,
			footnotes:
				footnotes.slice(0, footnotes.indexOf('<w:footnote w:id="1">')) + note(1, "a") + note(2, "b", lines(3)) + note(3, "c"),
			settings: '<w:footnotePr><w:numRestart w:val="eachPage"/><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})
		const notes = pageLines(result, 1)
			.filter(line => line.region === Region.FOOTNOTE && /^\d/.test(line.text))
			.map(line => line.text)

		expect(texts(body(result, 0))[0]).toBe("one1")
		expect(texts(body(result, 0))).not.toContain("two2")
		expect(texts(body(result, 1))).toEqual(["two1", "three2"])
		expect(notes).toEqual(["1 b", "2 c"])
	})

	it("numbers a reference in a paragraph with a page break before from the page it lands on", async () => {
		const note = (id: number, text: string): string =>
			`<w:footnote w:id="${String(id)}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${text}</w:t></w:r></w:p></w:footnote>`
		const result = await layout({
			body:
				`<w:p><w:r><w:t>one</w:t></w:r>${reference(1)}</w:p>` +
				lines(5) +
				`<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>two</w:t></w:r>${reference(2)}</w:p>` +
				`<w:p><w:r><w:t>three</w:t></w:r>${reference(3)}</w:p>`,
			footnotes: footnotes.slice(0, footnotes.indexOf('<w:footnote w:id="1">')) + note(1, "a") + note(2, "b") + note(3, "c"),
			settings: '<w:footnotePr><w:numRestart w:val="eachPage"/><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
		})
		const notes = pageLines(result, 1)
			.filter(line => line.region === Region.FOOTNOTE && /^\d/.test(line.text))
			.map(line => line.text)

		expect(texts(body(result, 0))[0]).toBe("one1")
		expect(texts(body(result, 1))).toEqual(["two1", "three2"])
		expect(notes).toEqual(["1 b", "2 c"])
	})

	it("gives a page break before paragraph with a PAGE field the same page when layout restarts at its page", async () => {
		const note = (id: number, text: string): string =>
			`<w:footnote w:id="${String(id)}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> ${text}</w:t></w:r></w:p></w:footnote>`
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					`<w:p><w:r><w:t>one</w:t></w:r>${reference(1)}</w:p>` +
					lines(5) +
					'<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t xml:space="preserve">two p</w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>9</w:t></w:r></w:fldSimple>' +
					`${reference(2)}</w:p>` +
					`<w:p><w:r><w:t>three</w:t></w:r>${reference(3)}</w:p>` +
					SECTION,
				footnotes: footnotes.slice(0, footnotes.indexOf('<w:footnote w:id="1">')) + note(1, "a") + note(2, "b") + note(3, "c"),
				settings: '<w:footnotePr><w:numRestart w:val="eachPage"/><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
			})
		)
		const paged = editor.layout
		const first = pageDigest(paged)

		paged.beginEdit(1, undefined)
		await finishLayout(paged)

		expect(pageDigest(paged)).toEqual(first)
		editor.dispose()
	})

	const FRAMED = '<w:framePr w:w="2880" w:hSpace="180" w:wrap="around" w:hAnchor="margin" w:xAlign="right"'
	const noteSettings = '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
	const noted = (text: string, id: number, pPr = ""): string =>
		`<w:p><w:pPr>${pPr}</w:pPr><w:r><w:t>${text}</w:t></w:r>${reference(id)}</w:p>`
	const notesOf = (result: DocumentLayout, page: number): string[] =>
		pageLines(result, page)
			.filter(line => line.region === Region.FOOTNOTE && /^\d/.test(line.text))
			.map(line => line.text)

	it("places the notes of framed paragraphs and drop caps", async () => {
		for (const vAnchor of ["text", "page"]) {
			const framePr = `${FRAMED} w:vAnchor="${vAnchor}" w:y="${vAnchor === "page" ? "14000" : "1"}"/>`
			const result = await layout({ body: noted("title", 1, framePr) + noted("body", 2), footnotes, settings: noteSettings })

			expect(result.pages.length).toBe(1)
			expect(texts(body(result, 0))).toEqual(["title1", "body2"])
			expect(notesOf(result, 0)).toEqual(["1 first note", "2 second note"])
		}

		const cap = await layout({
			body:
				noted("D", 1, '<w:framePr w:dropCap="drop" w:lines="3" w:wrap="around" w:vAnchor="text" w:hAnchor="text"/>') +
				noted("body", 2),
			footnotes,
			settings: noteSettings
		})

		expect(notesOf(cap, 0)).toEqual(["1 first note", "2 second note"])
	})

	it("places the endnotes of framed paragraphs", async () => {
		const mark = (id: number): string => `<w:r><w:endnoteReference w:id="${id}"/></w:r>`
		const result = await layout({
			body: `<w:p><w:pPr>${FRAMED} w:vAnchor="text" w:y="1"/></w:pPr><w:r><w:t>title</w:t></w:r>${mark(1)}</w:p><w:p><w:r><w:t>body</w:t></w:r>${mark(2)}</w:p>`,
			endnotes: footnotes.replaceAll("footnote", "endnote").replaceAll("w:footnoteRef", "w:endnoteRef"),
			settings: '<w:endnotePr><w:endnote w:id="-1"/><w:endnote w:id="0"/></w:endnotePr>'
		})

		expect(
			pageLines(result, 0)
				.filter(line => line.region === Region.ENDNOTE)
				.map(line => line.text)
				.filter(text => text.endsWith("note"))
		).toEqual(["i first note", "ii second note"])
	})

	it("moves a frame whose note does not fit on to the next page, numbered from there", async () => {
		const settings = noteSettings.replace("<w:footnotePr>", '<w:footnotePr><w:numRestart w:val="eachPage"/>')
		const short = footnotes.replace(lines(3), "")
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					noted("one", 1) +
					lines(51) +
					noted("title", 2, `${FRAMED} w:vAnchor="text" w:y="1"/>`) +
					noted("author", 3, `${FRAMED} w:vAnchor="text" w:y="1"/>`) +
					noted("body", 4) +
					SECTION,
				footnotes:
					short +
					short.slice(short.indexOf('<w:footnote w:id="1">')).replace('w:id="1"', 'w:id="3"').replace('w:id="2"', 'w:id="4"'),
				settings
			})
		)
		const paged = editor.layout

		expect(texts(body(paged, 0)).at(-1)).toBe("line 51")
		expect(notesOf(paged, 0)).toEqual(["1 first note"])
		expect(texts(body(paged, 1))).toEqual(["title1", "author2", "body3"])
		expect(notesOf(paged, 1)).toEqual(["1 second note", "2 first note", "3 second note"])

		const first = pageDigest(paged)

		paged.beginEdit(1, undefined)
		await finishLayout(paged)
		expect(pageDigest(paged)).toEqual(first)
		editor.dispose()
	})

	it("collects endnotes at the end of the document", async () => {
		const result = await layout({
			body: '<w:p><w:r><w:t>text</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>',
			endnotes:
				'<w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>' +
				'<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t xml:space="preserve"> the note</w:t></w:r></w:p></w:endnote>',
			settings: '<w:endnotePr><w:endnote w:id="-1"/></w:endnotePr>'
		})
		const notes = pageLines(result, 0).filter(line => line.region === Region.ENDNOTE)

		expect(texts(body(result, 0))).toEqual(["texti"])
		expect(notes.map(line => line.text)).toEqual(["￼", "i the note"])
	})

	it("lays endnotes out below the text they follow, each below the one before", async () => {
		const result = await layout({
			body: '<w:p><w:r><w:t>text</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>' + p("more") + lines(3),
			endnotes:
				'<w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>' +
				'<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t xml:space="preserve"> the note</w:t></w:r></w:p></w:endnote>',
			settings: '<w:endnotePr><w:endnote w:id="-1"/></w:endnotePr>'
		})
		const text = body(result, 0)
		const [separator, note] = pageLines(result, 0).filter(line => line.region === Region.ENDNOTE)

		expect(separator?.top).toBeGreaterThanOrEqual((text.at(-1)?.bottom ?? Number.NaN) - 0.01)
		expect(note?.top).toBeGreaterThanOrEqual((separator?.bottom ?? Number.NaN) - 0.01)
	})
})

describe("objects", () => {
	const inline = (cx: number, cy: number): string =>
		`<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="p"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"/></a:graphic></wp:inline></w:drawing></w:r>`
	const anchor = (wrap: string, x: number, y: number, cx: number, cy: number): string =>
		'<w:r><w:drawing><wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
		`<wp:positionH relativeFrom="column"><wp:posOffset>${x}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>${y}</wp:posOffset></wp:positionV>` +
		`<wp:extent cx="${cx}" cy="${cy}"/>${wrap}<wp:docPr id="2" name="f"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"/></a:graphic></wp:anchor></w:drawing></w:r>`

	it("sizes lines around inline pictures", async () => {
		const result = await layout({ body: `<w:p>${inline(952500, 952500)}<w:r><w:t>caption</w:t></w:r></w:p>` })
		const line = body(result, 0)[0]

		expect((line?.bottom ?? 0) - (line?.top ?? 0)).toBeGreaterThan(100)
		expect(result.objects.count).toBe(1)
	})

	it("wraps text beside a square-wrapped picture and below a top-and-bottom one", async () => {
		const square = await layout({
			body: `<w:p>${anchor('<wp:wrapSquare wrapText="right"/>', 0, 0, 2857500, 952500)}<w:r><w:t>${words(200)}</w:t></w:r></w:p>`
		})
		const lines = body(square, 0)
		const page = square.pages[0]

		expect(page?.objectCount).toBe(1)
		expect(page?.objectFloats[OBJECT_FLOATS + 0] ?? page?.objectFloats[0]).toBe(96)
		expect(page?.objectInts[OBJECT_INTS * 0]).toBe(0)
		// Lines beside the picture start right of it; lines below it use the whole width again.
		expect(lines[0]?.x).toBeGreaterThanOrEqual(96 + 300)
		expect(lines[lines.length - 1]?.x).toBe(96)

		const band = await layout({
			body: `<w:p>${anchor("<wp:wrapTopAndBottom/>", 0, 0, 2857500, 952500)}<w:r><w:t>below</w:t></w:r></w:p>`
		})

		expect(body(band, 0)[0]?.top).toBeGreaterThanOrEqual(96 + 100)
	})

	it("wraps text along the polygon of tight wrapping", async () => {
		const triangle =
			'<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="0" y="21600"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>'
		const result = await layout({ body: `<w:p>${anchor(triangle, 0, 0, 2857500, 2857500)}<w:r><w:t>${words(400)}</w:t></w:r></w:p>` })
		const lines = body(result, 0).filter(line => line.top < 96 + 300)

		// The text follows the hypotenuse: lines start further left the lower they are.
		expect(lines[0]?.x).toBeGreaterThan(96 + 250)
		expect(lines[lines.length - 1]?.x).toBeLessThan(96 + 80)
		expect(lines.every((line, k) => k === 0 || line.x <= (lines[k - 1]?.x ?? 0) + 0.01)).toBe(true)
	})

	it("moves an object that may not overlap below the one it would cover", async () => {
		const square = '<wp:wrapSquare wrapText="bothSides"/>'
		const second = anchor(square, 0, 0, 952500, 952500).replace('allowOverlap="1"', 'allowOverlap="0"').replace('id="2"', 'id="3"')
		const result = await layout({ body: `<w:p>${anchor(square, 0, 0, 952500, 952500)}${second}<w:r><w:t>text</w:t></w:r></w:p>` })
		const page = result.pages[0]

		expect(page?.objectCount).toBe(2)
		expect(page?.objectFloats[1]).toBe(96)
		expect(page?.objectFloats[OBJECT_FLOATS + 1]).toBeCloseTo(196, 1)
	})

	it("keeps the anchored objects of a page break before paragraph when its page is laid out again", async () => {
		const square = anchor('<wp:wrapSquare wrapText="bothSides"/>', 0, 0, 952500, 952500)
		const text = `<w:p><w:pPr><w:pageBreakBefore/></w:pPr>${square}<w:r><w:t>${words(60)}</w:t></w:r></w:p>`
		const { editor } = await pagedEditor(buildDocx({ body: p("one") + text + p("two") + SECTION }))
		const paged = editor.layout
		const counts = (): number[] => Array.from(paged.shownPages(), page => page.objectCount)
		const first = pageDigest(paged)

		expect(counts()).toEqual([0, 1])

		paged.beginEdit(1, undefined)
		await finishLayout(paged)

		expect(counts()).toEqual([0, 1])
		expect(pageDigest(paged)).toEqual(first)

		expect(paged.evict(1)).toBeDefined()
		expect(paged.peek(1)?.objectCount).toBe(1)
		expect(counts()).toEqual([0, 1])
		editor.dispose()

		// Balanced columns are laid out twice on the first run.
		const columns = SECTION.replace("</w:sectPr>", '<w:cols w:num="2" w:space="720"/></w:sectPr>')
		const balanced = await layout({
			body: `${p("one")}${text}${p("two")}<w:p><w:pPr>${columns}</w:pPr></w:p>${p("after")}`,
			section: SECTION.replace("<w:sectPr>", '<w:sectPr><w:type w:val="continuous"/>')
		})

		expect(balanced.pages.map(page => page.objectCount)).toEqual([0, 1])
	})

	it("places an object relative to its anchor's line and character", async () => {
		const relative = (wrap: string): string =>
			anchor(wrap, 0, 0, 952500, 476250)
				.replace('relativeFrom="column"', 'relativeFrom="character"')
				.replace('relativeFrom="paragraph"', 'relativeFrom="line"')
		const tabs = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="2880"/></w:tabs></w:pPr>'
		const result = await layout({
			body: `<w:p>${tabs}<w:r><w:t>one</w:t><w:br/><w:t>two</w:t><w:tab/></w:r>${relative("<wp:wrapNone/>")}<w:r><w:t>after</w:t></w:r></w:p>`
		})
		const page = result.pages[0]

		// The anchor follows the tab on the second line: 2 in past the column's left edge, one line down.
		expect(page?.objectFloats[0]).toBeCloseTo(96 + 192, 1)
		expect(page?.objectFloats[1]).toBeCloseTo(96 + LINE, 1)

		// Wrapping text: the lines above the anchor's line keep the full width, from it on they make room.
		const square = anchor('<wp:wrapSquare wrapText="right"/>', 0, 0, 952500, 476250).replace(
			'relativeFrom="paragraph"',
			'relativeFrom="line"'
		)
		const wrapped = await layout({
			body: `<w:p><w:r><w:t>${words(40)}</w:t></w:r>${square}<w:r><w:t xml:space="preserve"> ${words(80)}</w:t></w:r></w:p>`
		})
		const lines = body(wrapped, 0)
		const y = wrapped.pages[0]?.objectFloats[1] ?? 0
		const anchorLine = lines.findIndex(line => Math.abs(line.top - y) < 0.01)

		expect(wrapped.pages[0]?.objectFloats[0]).toBe(96)
		expect(anchorLine).toBeGreaterThan(0)
		expect(lines.slice(0, anchorLine).every(line => line.x === 96)).toBe(true)
		expect(lines[anchorLine]?.x).toBeGreaterThanOrEqual(96 + 100)
	})

	it("lays out a text box's story inside its frame", async () => {
		const box =
			'<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
			'<wp:positionH relativeFrom="page"><wp:posOffset>952500</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>4762500</wp:posOffset></wp:positionV>' +
			'<wp:extent cx="1905000" cy="952500"/><wp:wrapNone/><wp:docPr id="3" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
			'<wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>inside the box</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr lIns="0" tIns="0" rIns="0" bIns="0"/></wps:wsp>' +
			"</a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice></mc:AlternateContent></w:r>"
		const result = await layout({ body: `<w:p>${box}<w:r><w:t>body</w:t></w:r></w:p>` })
		const inside = pageLines(result, 0).find(line => line.region === Region.TEXTBOX)

		expect(texts(body(result, 0))).toEqual(["body"])
		expect(inside?.text).toBe("inside the box")
		expect(inside?.x).toBe(100)
		expect(inside?.top).toBe(500)
	})

	// Text boxes inside one another, each anchored to a character after text, `depth` levels deep.
	const nested = (level: number, depth: number): string =>
		level > depth
			? ""
			: '<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
				'<wp:positionH relativeFrom="character"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="line"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
				`<wp:extent cx="1905000" cy="952500"/><wp:wrapNone/><wp:docPr id="${String(level + 2)}" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">` +
				`<wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t xml:space="preserve">level ${String(level)} </w:t></w:r>${nested(level + 1, depth)}</w:p></w:txbxContent></wps:txbx><wps:bodyPr lIns="0" tIns="0" rIns="0" bIns="0"/></wps:wsp>` +
				"</a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice></mc:AlternateContent></w:r>"
	const levels = (result: DocumentLayout): string[] =>
		pageLines(result, 0)
			.filter(line => line.region === Region.TEXTBOX)
			.map(line => line.text.replace(/[^\w ]/g, "").trim())

	it("lays out every level of text boxes nested a few deep", async () => {
		const result = await layout({ body: `<w:p><w:r><w:t xml:space="preserve">body </w:t></w:r>${nested(1, 3)}</w:p>` })

		expect(new Set(levels(result))).toEqual(new Set(["level 1", "level 2", "level 3"]))
	})

	it("leaves text boxes nested beyond the cap empty, in bounded time", async () => {
		const started = cpuMs()
		const result = await layout({ body: `<w:p><w:r><w:t xml:space="preserve">body </w:t></w:r>${nested(1, 20)}</w:p>` })

		expect(new Set(levels(result))).toEqual(new Set(Array.from({ length: 8 }, (_, k) => `level ${String(k + 1)}`)))
		expect(cpuMs() - started).toBeLessThan(budget(3000))
	})

	it("sizes equations from their structure", async () => {
		const run = (text: string): string => `<m:r><m:t>${text}</m:t></m:r>`
		const fraction = `<m:f><m:num>${run("a+b")}</m:num><m:den>${run("c")}</m:den></m:f>`
		const inline = await layout({
			body: `<w:p><w:r><w:t xml:space="preserve">x </w:t></w:r><m:oMath>${run("y")}</m:oMath></w:p><w:p><m:oMath>${fraction}</m:oMath></w:p>`
		})
		const display = await layout({ body: `<w:p><m:oMathPara><m:oMath>${fraction}</m:oMath></m:oMathPara></w:p>` })
		const height = (line: LineInfo | undefined): number => (line?.bottom ?? 0) - (line?.top ?? 0)
		const [plain, inlineFraction] = body(inline, 0)
		const displayFraction = body(display, 0)[0]

		// A single letter keeps the line; a fraction is taller, more so in display style.
		expect(height(plain)).toBeCloseTo(LINE, 0)
		expect(height(inlineFraction)).toBeGreaterThan(LINE * 1.2)
		expect(height(displayFraction)).toBeGreaterThan(height(inlineFraction))
		expect(inline.objects.widths[1] ?? 0).toBeLessThan(display.objects.widths[0] ?? 0)
	})

	it("sizes an equation in its font when it is the first thing to need that font", async () => {
		// Calibri's stand-in has other metrics than the fallback a style without its font loaded measures with.
		const styles = {
			parts: [
				STYLES_PART(
					'<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/></w:rPr></w:rPrDefault></w:docDefaults>'
				)
			],
			relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
		}
		const equation = "<w:p><m:oMathPara><m:oMath><m:r><m:t>sin α + cos β</m:t></m:r></m:oMath></m:oMathPara></w:p>"
		const first = await layout({ ...styles, body: equation })
		const after = await layout({ ...styles, body: p("text first") + equation })

		expect(first.objects.widths[0]).toBe(after.objects.widths[0])
		expect(body(first, 0)[0]?.width).toBe(body(after, 0)[1]?.width)
	})

	it("sizes VML pictures from their style", async () => {
		const result = await layout({
			body: '<w:p><w:r><w:pict><v:shape style="width:72pt;height:144pt" type="#_x0000_t75"><v:imagedata r:id="rId9"/></v:shape></w:pict></w:r></w:p>'
		})

		expect(result.objects.widths[0]).toBe(96)
		expect(result.objects.heights[0]).toBe(192)
	})

	it("lays out framed paragraphs in one frame at its position, the text around it", async () => {
		const framePr =
			'<w:framePr w:w="2880" w:wrap="around" w:hSpace="180" w:vAnchor="text" w:hAnchor="margin" w:xAlign="right" w:y="1"/>'
		const result = await layout({ body: p("framed one", framePr) + p("framed two", framePr) + p(words(200)) })
		const all = body(result, 0)
		const framed = all.filter(line => line.text.startsWith("framed"))
		const text = all.filter(line => !line.text.startsWith("framed"))

		// The frame's right edge is at the margin; the text starts at its top, beside it.
		expect(framed.map(line => line.x)).toEqual([720 - 192, 720 - 192])
		expect(framed[1]?.top).toBeCloseTo(96 + 1 / 15 + LINE, 1)
		expect(text[0]?.top).toBeCloseTo(96, 0)
		expect(text[0]?.x).toBe(96)
		expect((text[0]?.x ?? 0) + (text[0]?.width ?? 0)).toBeLessThanOrEqual(720 - 192 - 12 + 0.5)
		expect(Math.max(...text.map(line => line.width))).toBeGreaterThan(500)
	})

	it("sets a drop cap beside the following lines", async () => {
		const result = await layout({
			body:
				p(
					"D",
					'<w:framePr w:dropCap="drop" w:lines="3" w:wrap="around" w:vAnchor="text" w:hAnchor="text"/>',
					'<w:sz w:val="72"/>'
				) + p(words(120))
		})
		const all = body(result, 0)

		expect(all[0]?.text).toBe("D")
		expect(all[1]?.top).toBe(all[0]?.top)
		// Lines beside the letter start right of it, later lines at the margin.
		expect(all[1]?.x).toBeGreaterThan(96 + 20)
		expect(all[all.length - 1]?.x).toBe(96)
	})

	const cap = (size: number): string =>
		p(
			"D",
			'<w:framePr w:dropCap="drop" w:lines="3" w:wrap="around" w:vAnchor="text" w:hAnchor="text"/>',
			`<w:sz w:val="${String(size)}"/>`
		)

	it("moves a drop cap without room for its height on with its paragraph", async () => {
		const result = await layout({ body: lines(54) + cap(72) + p(words(120)) })
		const first = body(result, 0)
		const second = body(result, 1)

		expect(texts(first)).toEqual(texts(first).filter(text => text.startsWith("line ")))
		expect(Math.max(...first.map(line => line.bottom))).toBeLessThanOrEqual(96 + 864 + 0.01)
		expect(second[0]?.text).toBe("D")
		expect(second[1]?.top).toBe(second[0]?.top)
	})

	it("starts the text beside a drop cap at the cap's top on a new page, whatever space lies between paragraphs", async () => {
		const spaced = '<w:spacing w:before="240" w:after="200"/>'
		const spacedCap = cap(72).replace("<w:pPr>", `<w:pPr>${spaced}`)

		for (const above of [
			lines(54) + p("above", spaced),
			`<w:p><w:pPr>${spaced}</w:pPr><w:r><w:t>above</w:t><w:br w:type="page"/></w:r></w:p>`
		]) {
			const result = await layout({ body: above + spacedCap + p(words(120), spaced) })
			const second = body(result, 1)

			expect(second[0]?.text).toBe("D")
			expect(second[0]?.top).toBe(96)
			expect(second[1]?.top).toBe(96)
		}
	})

	it("places a drop cap taller than the page at the top of an empty one", async () => {
		const result = await layout({ body: cap(1600) + p(words(20)) })

		expect(body(result, 0)[0]?.text).toBe("D")
	})
})

describe("font slots", () => {
	// Word's Chinese-font rule: under w:hint="eastAsia", Latin Extended letters take the eastAsia font when that
	// font is declared GB2312 (w:charset 86, hex) or Big5 (88), even without a Chinese w:lang.
	async function slots(charset: string): Promise<Set<string>> {
		const fontTable =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
			`<w:font w:name="Arial"><w:charset w:val="00"/></w:font><w:font w:name="SimSun"><w:charset w:val="${charset}"/></w:font></w:fonts>`
		const seen = new Set<string>()

		await layOut(
			buildDocx({
				body: p("ā", "", '<w:rFonts w:ascii="Arial" w:hAnsi="Verdana" w:eastAsia="SimSun" w:hint="eastAsia"/>') + SECTION,
				parts: [
					{
						name: "word/fontTable.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml",
						data: fontTable
					}
				],
				relationships: [{ id: "rIdF", type: "fontTable", target: "fontTable.xml" }]
			}),
			{},
			manager => ({
				prepare: requests => manager.prepare(requests),
				resolve: request => {
					seen.add(`${request.slot}:${request.family}`)

					return manager.resolve(request)
				},
				charset: family => manager.charset(family)
			})
		)

		return seen
	}

	it("draws Latin Extended letters of an eastAsia-hinted run with a Chinese eastAsia font", async () => {
		const chinese = await slots("86")

		expect(chinese.has("eastAsia:SimSun")).toBe(true)
		expect(chinese.has("hAnsi:Verdana")).toBe(false)

		const japanese = await slots("80")

		expect(japanese.has("eastAsia:SimSun")).toBe(false)
		expect(japanese.has("hAnsi:Verdana")).toBe(true)
	})
})
