import { describe, expect, it } from "vitest"
import { emitDiagram } from "../core/smartart/emit"
import { measureText, type MeasureText, type TextMeasurer } from "../core/smartart/measure"
import { hasEastAsian, unbreakablePieces } from "../core/smartart/pieces"
import { BULLET_HANG, LINE_PCT, SPACE_AFTER_CHILD_PCT, SPACE_AFTER_NODE_PCT, childFontPt, textLevel } from "../core/smartart/textDefaults"
import { adapterMeasurer, data, layout, measurer as plainMeasurer, MM, model, NO_MARGINS, run } from "./smartartFixtures"

// The tx algorithm's measurer over the slide text adapter (core/presentation/text layoutBody) on the bundled faces.

const PT = 12700

describe("SmartArt text measurement through the slide text adapter", () => {
	it("wraps at the width and grows the height by whole lines", async () => {
		const text = "alpha beta gamma delta epsilon"
		const measurer = await adapterMeasurer([text])
		const wide = measurer.measure(text, 20, 400 * MM)
		const narrow = measurer.measure(text, 20, 30 * MM)

		expect(wide.height).toBeGreaterThan(20 * PT)
		expect(wide.height).toBeLessThan(30 * PT)
		expect(narrow.height).toBeGreaterThanOrEqual(2.5 * wide.height)
		expect(narrow.width).toBeLessThanOrEqual(30 * MM)
	})

	it("reports a word wider than the box as wider, so the tx algorithm shrinks the font", async () => {
		const measurer = await adapterMeasurer(["Supercalifragilistic"])
		const result = measurer.measure("Supercalifragilistic", 40, 20 * MM)

		expect(result.width).toBeGreaterThan(20 * MM)
	})

	it("scales advances with the font size", async () => {
		const measurer = await adapterMeasurer(["Linear"])
		const small = measurer.measure("Linear", 10, 1000 * MM).width
		const large = measurer.measure("Linear", 40, 1000 * MM).width

		expect(large / small).toBeCloseTo(4, 1)
	})

	it("fits a node's font size to its box with real advances", async () => {
		const xml = layout(`<dgm:alg type="composite"/><dgm:constrLst><dgm:constr type="w" for="ch" forName="t" val="40"/>
			<dgm:constr type="h" for="ch" forName="t" val="20"/><dgm:constr type="primFontSz" for="ch" forName="t" val="65"/></dgm:constrLst>
			<dgm:layoutNode name="t"><dgm:alg type="tx"/>${NO_MARGINS}<dgm:shape type="rect"/><dgm:presOf axis="ch" ptType="node" cnt="1"/>
			<dgm:ruleLst><dgm:rule type="primFontSz" val="5"/></dgm:ruleLst></dgm:layoutNode>`)
		const text = "Quarterly results"
		const measurer = await adapterMeasurer([text])
		const shape = run(data([{ id: "n", text }]), xml, 100 * MM, 100 * MM, {}, measurer).shapes[0]
		const font = shape?.fontPt ?? 0
		const fits = (pt: number) => {
			const size = measurer.measureText?.(measureText(shape?.text ?? [], false), pt, pt, 40 * MM) ?? {
				width: Infinity,
				height: Infinity
			}

			return size.width <= 40 * MM && size.height <= 20 * MM
		}

		expect(fits(font)).toBe(true)
		expect(fits(font + 0.5)).toBe(false)
		expect(font * 2).toBe(Math.round(font * 2))
	})

	it("measures a node's text as the drawing sets it: bold runs wider, lines at 90% with 35% after a node's paragraph", async () => {
		const plain = model(data([{ id: "n", text: "Quarterly results" }])).points.get("n")
		const bold = model(data([{ id: "n", text: "Quarterly results" }]).replace("<a:r><a:t>", '<a:r><a:rPr b="1"/><a:t>')).points.get("n")
		const two = model(data([{ id: "n", text: "One</a:t></a:r></a:p><a:p><a:r><a:t>Two" }])).points.get("n")
		const measurer = await adapterMeasurer(["Quarterly results"], true)

		if (plain === undefined || bold === undefined || two === undefined || measurer.measureText === undefined) throw new Error("fixture")

		expect(bold.rich?.[0]?.runs[0]?.b).toBe(true)
		expect(plain.rich).toBeUndefined()

		const regular = measurer.measureText(measureText([plain], false), 20, 20, 1000 * MM)
		const heavy = measurer.measureText(measureText([bold], false), 20, 20, 1000 * MM)

		expect(heavy.width).toBeGreaterThan(regular.width * 1.01)
		expect(regular.height / PT).toBeCloseTo(20 * 1.2 * 0.9, 1)
		// Two paragraphs: two 90% lines and the 35% space after the first (none after the last).
		expect(measurer.measureText(measureText([two], false), 20, 20, 1000 * MM).height / PT).toBeCloseTo(20 * (2 * 1.2 * 0.9 + 0.35), 1)
	})
})

describe("SmartArt measured text levels", () => {
	it("levels text from the presenting node's own point: its children's text is level 1, bulleted", () => {
		const points = [
			...model(
				data([
					{ id: "p", text: "Parent" },
					{ id: "a", parent: "p", text: "A" },
					{ id: "b", parent: "p", text: "B" }
				])
			).points.values()
		]
		const children = points.filter(point => point.id === "a" || point.id === "b")
		const parent = points.find(point => point.id === "p")
		const text = measureText(children, true, parent?.depth)

		expect(text.paragraphs.map(p => [p.level, p.bullet])).toEqual([
			[1, true],
			[1, true]
		])
		expect(measureText(children, true).paragraphs.map(p => p.level)).toEqual([0, 1])
	})
})

describe("SmartArt font fit and words", () => {
	it("never breaks a word to fit: the size comes down until the longest word fits a line", async () => {
		const xml = layout(`<dgm:alg type="composite"/><dgm:constrLst><dgm:constr type="w" for="ch" forName="t" val="20"/>
			<dgm:constr type="h" for="ch" forName="t" val="80"/><dgm:constr type="primFontSz" for="ch" forName="t" val="65"/></dgm:constrLst>
			<dgm:layoutNode name="t"><dgm:alg type="tx"/>${NO_MARGINS}<dgm:shape type="rect"/><dgm:presOf axis="ch" ptType="node" cnt="1"/>
			<dgm:ruleLst><dgm:rule type="primFontSz" val="5"/></dgm:ruleLst></dgm:layoutNode>`)
		const measurer = await adapterMeasurer(["Children"])
		const font = run(data([{ id: "n", text: "Children" }]), xml, 100 * MM, 100 * MM, {}, measurer).shapes[0]?.fontPt ?? 0

		expect(measurer.measure("Children", font, 1e10).width).toBeLessThanOrEqual(20 * MM)
		expect(measurer.measure("Children", font + 0.5, 1e10).width).toBeGreaterThan(20 * MM)
	})
})

describe("SmartArt unbreakable pieces", () => {
	const pieces = (text: string, lang?: string) => {
		const ranges = unbreakablePieces(text, lang)

		return Array.from({ length: ranges.length / 2 }, (_, k) => text.slice(ranges[2 * k], ranges[2 * k + 1]))
	}

	it("splits East Asian text where the slide's lines break, without the spaces that end a line", () => {
		expect(pieces("会議、終了。 Plan B\n次")).toEqual(["会", "議、", "終", "了。", "Plan", "B", "次"])
		expect(pieces("한국어 문장 하나")).toEqual(["한국어", "문장", "하나"])
		expect(pieces("𠀋𠀋")).toEqual(["𠀋", "𠀋"])
		// No line breaks before an ideographic space, but it is no part of the word before it either.
		expect(pieces("　　項目　　　内容　")).toEqual(["項", "目", "内", "容"])
	})

	it("keeps the characters its language's lists hold together", () => {
		expect(pieces("中‖文")).toEqual(["中", "‖", "文"])
		expect(pieces("中‖文", "zh-CN")).toEqual(["中‖", "文"])
	})

	it("splits other text at its spaces only", () => {
		expect(pieces(" self-service  and/or\tthis ")).toEqual(["self-service", "and/or", "this"])
		expect(pieces("ภาษาไทย")).toEqual(["ภาษาไทย"])
		expect(pieces("")).toEqual([])
		// Emoji are wide, but do not make a text East Asian.
		expect(pieces("✅ Cross-functional 👍🏻 🇩🇪")).toEqual(["✅", "Cross-functional", "👍🏻", "🇩🇪"])
		expect(pieces("well-to-do　　plan")).toEqual(["well-to-do", "plan"])
		expect(pieces("✅ 会议")).toEqual(["✅", "会", "议"])
		expect([hasEastAsian("It’s 5 €…"), hasEastAsian("a字"), hasEastAsian("𠀋")]).toEqual([false, true, true])
	})

	it("measures the widest piece across runs, one that runs share counting whole", async () => {
		const title = "本季度各地区的销售业绩与去年同期相比有了明显增长"
		const source = (inner: string) => {
			const point = model(data([{ id: "n", text: "X" }]).replace("<a:r><a:t>X</a:t></a:r>", inner)).points.get("n")

			if (point === undefined) throw new Error("fixture")

			return measureText([point], false)
		}
		const runs = (first: string, second: string) =>
			source(`<a:r><a:t>${first}</a:t></a:r><a:r><a:rPr b="1"/><a:t>${second}</a:t></a:r>`)
		const measurer = await adapterMeasurer([title, "Quarterly"], true)
		const width = (text: MeasureText, box: number) => measurer.measureText?.(text, 20, 20, box).width ?? 0

		expect(width(runs(title.slice(0, 9), title.slice(9)), 30 * MM)).toBeLessThanOrEqual(30 * MM)
		expect(measurer.measure(title, 20, 30 * MM).width).toBeLessThanOrEqual(30 * MM)
		// A word half regular and half bold beside a Chinese character is one piece.
		expect(width(runs("值Quar", "terly"), 5 * MM)).toBeCloseTo(width(runs("Quar", "terly"), 1000 * MM), -3)
	})

	it("breaks lines by the lists of the text's language, as the drawing does", async () => {
		const point = (text: string, attributes: string) => {
			const found = model(data([{ id: "n", text }]).replace("<a:r><a:t>", `<a:r><a:rPr ${attributes}/><a:t>`)).points.get("n")

			if (found === undefined) throw new Error("fixture")

			return found
		}

		expect(point("中", 'lang="zh-CN" altLang="en-US"').rich?.[0]?.runs[0]).toEqual({ text: "中", lang: "zh-CN", altLang: "en-US" })
		expect(point("中", 'lang="en-US" altLang="zh-CN"').rich).toBeUndefined()

		const measurer = await adapterMeasurer(["文中‖"])
		const measure = (text: string, lang: string, box: number) => {
			const size = measurer.measureText?.(measureText([point(text, `lang="${lang}"`)], false), 20, 20, box)

			if (size === undefined) throw new Error("fixture")

			return size
		}
		const pair = measurer.measure("文中", 20, 1e10).width
		const mark = measurer.measure("文中‖", 20, 1e10).width - pair

		expect(mark).toBeGreaterThan(2 * PT)
		// The Chinese lists keep the mark with the character before it, however narrow the box.
		expect(measure("中‖", "zh-CN", PT).width).toBeCloseTo(measure("中‖", "en-US", PT).width + mark, -2)
		// 文 | 中‖ | 文 against 文中 | ‖文.
		expect(measure("文中‖文", "zh-CN", pair + mark / 2).height).toBeCloseTo(
			measure("文中‖文", "en-US", pair + mark / 2).height * 1.5,
			-2
		)
	})
})

describe("SmartArt text defaults shared by measuring and drawing", () => {
	it("draws a two-level bulleted node with the spacing, levels and hang its text was measured with", () => {
		const calls: { readonly text: MeasureText; readonly pt: number; readonly childPt: number }[] = []
		const recording: TextMeasurer = {
			measure: plainMeasurer.measure,
			measureText(text, pt, childPt, width) {
				calls.push({ text, pt, childPt })

				return plainMeasurer.measure(text.paragraphs.map(p => p.runs.map(r => r.text).join("")).join("\n"), pt, width)
			}
		}
		const tree =
			layout(`<dgm:alg type="lin"/><dgm:constrLst><dgm:constr type="w" for="ch" forName="box" val="60"/><dgm:constr type="h" for="ch" forName="box" val="40"/>
			<dgm:constr type="primFontSz" for="ch" forName="box" val="24"/></dgm:constrLst>
			<dgm:forEach axis="ch" ptType="node" cnt="1"><dgm:layoutNode name="box" styleLbl="node1"><dgm:varLst><dgm:bulletEnabled val="1"/></dgm:varLst><dgm:alg type="tx"/>
			<dgm:shape type="rect"/><dgm:presOf axis="desOrSelf" ptType="node"/></dgm:layoutNode></dgm:forEach>`)
		const laid = run(
			data([
				{ id: "a", text: "Alpha" },
				{ id: "b", parent: "a", text: "Beta" }
			]),
			tree,
			80 * MM,
			40 * MM,
			{},
			recording
		)
		const shape = laid.shapes.find(each => each.name === "box")
		const measured = calls.find(call => call.pt === shape?.fontPt)

		if (shape === undefined || measured === undefined) throw new Error("fixture")

		const xml = emitDiagram(laid).drawingXml
		const pPrs = [...xml.matchAll(/<a:pPr marL="(\d+)" lvl="(\d+)" indent="(-?\d+)"[^>]*>(.*?)<a:bu/gu)]

		expect(measured.text.paragraphs.map(p => [p.level, p.bullet])).toEqual([
			[0, false],
			[1, true]
		])
		expect(pPrs).toHaveLength(measured.text.paragraphs.length)
		measured.text.paragraphs.forEach((paragraph, k) => {
			const [, marL, lvl, indent, spacing] = pPrs[k] ?? []
			const hang = paragraph.bullet ? Math.round(BULLET_HANG * measured.childPt * 12700) : 0

			expect(Number(lvl)).toBe(paragraph.level)
			expect(Number(marL)).toBe(paragraph.level * hang)
			expect(Number(indent)).toBe(paragraph.bullet ? -hang : 0)
			expect(spacing).toBe(
				`<a:lnSpc><a:spcPct val="${String(LINE_PCT)}"/></a:lnSpc><a:spcBef><a:spcPct val="0"/></a:spcBef>` +
					`<a:spcAft><a:spcPct val="${String(paragraph.level === 0 ? SPACE_AFTER_NODE_PCT : SPACE_AFTER_CHILD_PCT)}"/></a:spcAft>`
			)
		})
	})

	it("levels text points and sizes child text by the shared rules", () => {
		expect([0, 1, 2, 12].map((depth, index) => textLevel({ depth }, index, 0))).toEqual([0, 1, 2, 8])
		expect(textLevel({ depth: 1 }, 1, 1)).toBe(1)
		expect(childFontPt(undefined, 20)).toBe(20)
		expect(childFontPt(14, 20)).toBe(14)
		expect(childFontPt(30, 20)).toBe(20)
		expect(childFontPt(Number.NaN, 20)).toBe(20)
		expect(childFontPt(0, 20)).toBe(20)
	})
})
