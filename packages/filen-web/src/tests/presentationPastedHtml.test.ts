// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { cssColor, cssFontFamily, cssFontSize, pastedHtml } from "@/features/presentation/lib/pastedHtml"

// Another app's HTML pasted on a slide: formatted text with the slide's theme or the source's own formatting, and a
// lone table as a table.

function text(html: string, keep: "destination" | "source" = "destination") {
	const pasted = pastedHtml(html, keep)

	if (pasted?.kind !== "text") throw new Error(`not text: ${JSON.stringify(pasted)}`)

	return pasted.paragraphs
}

describe("pasted HTML", () => {
	it("keeps paragraphs and character formatting, collapsing white space", () => {
		const paragraphs = text("<p>Hello   <b>bold</b> and <i>italic</i></p>\n<p><u>under</u><s>gone</s>x<sup>2</sup></p>")

		expect(paragraphs.map(paragraph => paragraph.runs)).toEqual([
			[
				{ kind: "r", text: "Hello ", rPr: {} },
				{ kind: "r", text: "bold", rPr: { b: true } },
				{ kind: "r", text: " and ", rPr: {} },
				{ kind: "r", text: "italic", rPr: { i: true } }
			],
			[
				{ kind: "r", text: "under", rPr: { u: "sng" } },
				{ kind: "r", text: "gone", rPr: { strike: "sngStrike" } },
				{ kind: "r", text: "x", rPr: {} },
				{ kind: "r", text: "2", rPr: { baseline: 30_000 } }
			]
		])
	})

	it("reads inline styles, and a wrapper's normal weight undoes its bold", () => {
		const paragraphs = text(
			'<b style="font-weight:normal" id="docs-internal-guid"><p><span style="font-weight:700">B</span><span style="font-style:italic;text-decoration:underline">IU</span></p></b>'
		)

		expect(paragraphs[0]?.runs).toEqual([
			{ kind: "r", text: "B", rPr: { b: true } },
			{ kind: "r", text: "IU", rPr: { b: false, i: true, u: "sng" } }
		])
	})

	it("keeps fonts, sizes and colours only with the source's formatting", () => {
		const html = `<p><span style="font-family:'Comic Sans MS',sans-serif;font-size:14pt;color:#ff0000;background-color:yellow">Hi</span></p>`

		expect(text(html)[0]?.runs).toEqual([{ kind: "r", text: "Hi", rPr: {} }])
		expect(text(html, "source")[0]?.runs).toEqual([
			{
				kind: "r",
				text: "Hi",
				rPr: {
					sz: 1400,
					latin: { typeface: "Comic Sans MS" },
					fill: { kind: "solid", color: { kind: "srgb", rgb: "FF0000" } },
					highlight: { kind: "srgb", rgb: "FFFF00" }
				}
			}
		])
	})

	it("keeps line breaks, Word's tabs, preformatted text, alignment and links", () => {
		const paragraphs = text(
			'<p style="text-align:center">One<br>Two<span style="mso-tab-count:1">&nbsp;&nbsp; </span>Three</p><pre>a\tb</pre><p><a href="https://example.com/x y">link</a><a href="javascript:alert(1)">bad</a></p>'
		)

		expect(paragraphs[0]).toEqual({
			pPr: { algn: "ctr" },
			runs: [
				{ kind: "r", text: "One", rPr: {} },
				{ kind: "br", rPr: {} },
				{ kind: "r", text: "Two\tThree", rPr: {} }
			]
		})
		expect(paragraphs[1]?.runs).toEqual([{ kind: "r", text: "a\tb", rPr: {} }])
		expect(paragraphs[2]?.runs).toEqual([
			{ kind: "r", text: "link", rPr: { hlinkClick: { kind: "url", href: "https://example.com/x%20y" } } },
			{ kind: "r", text: "bad", rPr: {} }
		])
	})

	it("makes lists bulleted and numbered paragraphs by level", () => {
		const paragraphs = text('<ul><li>One<ul><li>Nested</li></ul></li></ul><ol start="3"><li>Three</li><li>Four</li></ol>')

		expect(paragraphs.map(paragraph => [paragraph.runs[0]?.kind === "r" ? paragraph.runs[0].text : "", paragraph.pPr])).toEqual([
			["One", { marL: 342_900, indent: -342_900, bullet: { kind: "char", char: "•" } }],
			["Nested", { lvl: 1, marL: 685_800, indent: -342_900, bullet: { kind: "char", char: "•" } }],
			["Three", { marL: 342_900, indent: -342_900, bullet: { kind: "autoNum", scheme: "arabicPeriod", startAt: 3 } }],
			["Four", { marL: 342_900, indent: -342_900, bullet: { kind: "autoNum", scheme: "arabicPeriod", startAt: 3 } }]
		])
	})

	it("keeps a numbered list's letters or roman numerals, by its type or its list-style-type", () => {
		const schemes = (html: string) =>
			text(html).map(paragraph => (paragraph.pPr.bullet?.kind === "autoNum" ? paragraph.pPr.bullet.scheme : undefined))

		expect(schemes('<ol type="a"><li>x</li></ol><ol type="I"><li>y</li></ol>')).toEqual(["alphaLcPeriod", "romanUcPeriod"])
		expect(
			schemes('<ol style="list-style-type: lower-roman"><li>x</li></ol><ol style="list-style-type: upper-alpha"><li>y</li></ol>')
		).toEqual(["romanLcPeriod", "alphaUcPeriod"])
	})

	it("nests a list placed directly in a list a level down", () => {
		const paragraphs = text("<ul><li>a</li><ul><li>b</li><ol><li>c</li></ol></ul><li>d</li></ul>")

		expect(paragraphs.map(paragraph => [paragraph.runs[0]?.kind === "r" ? paragraph.runs[0].text : "", paragraph.pPr])).toEqual([
			["a", { marL: 342_900, indent: -342_900, bullet: { kind: "char", char: "•" } }],
			["b", { lvl: 1, marL: 685_800, indent: -342_900, bullet: { kind: "char", char: "•" } }],
			["c", { lvl: 2, marL: 1_028_700, indent: -342_900, bullet: { kind: "autoNum", scheme: "arabicPeriod" } }],
			["d", { marL: 342_900, indent: -342_900, bullet: { kind: "char", char: "•" } }]
		])
	})

	it("makes Word's list paragraphs list items, without the bullet Word writes as text", () => {
		const item = (level: number, marker: string, body: string): string =>
			`<p class=MsoListParagraphCxSpMiddle style='text-indent:-18.0pt;mso-list:l0 level${String(level)} lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>${marker}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp;&nbsp; </span></span></span><![endif]>${body}</p>`
		const paragraphs = text(`${item(1, "·", "One")}${item(2, "o", "Two")}${item(1, "1.", "<b>Three</b>")}`)

		expect(paragraphs.map(paragraph => [paragraph.runs, paragraph.pPr])).toEqual([
			[[{ kind: "r", text: "One", rPr: {} }], { marL: 342_900, indent: -342_900, bullet: { kind: "char", char: "•" } }],
			[[{ kind: "r", text: "Two", rPr: {} }], { lvl: 1, marL: 685_800, indent: -342_900, bullet: { kind: "char", char: "•" } }],
			[
				[{ kind: "r", text: "Three", rPr: { b: true } }],
				{ marL: 342_900, indent: -342_900, bullet: { kind: "autoNum", scheme: "arabicPeriod" } }
			]
		])
	})

	it("keeps the numbering Word writes as its markers, and a list's start", () => {
		const item = (level: number, marker: string, body: string): string =>
			`<p class=MsoListParagraphCxSpMiddle style='mso-list:l0 level${String(level)} lfo1'><span style='mso-list:Ignore'>${marker}<span>&nbsp; </span></span>${body}</p>`
		const bullets = text(
			[
				item(1, "c)", "c"),
				item(1, "d)", "d"),
				item(2, "iv.", "iv"),
				item(2, "v.", "v"),
				item(1, "(2)", "two"),
				item(1, "B.", "B")
			].join("") +
				"<p>plain</p>" +
				item(1, "1.", "one")
		).map(paragraph => paragraph.pPr.bullet)

		expect(bullets).toEqual([
			{ kind: "autoNum", scheme: "alphaLcParenR", startAt: 3 },
			{ kind: "autoNum", scheme: "alphaLcParenR", startAt: 3 },
			{ kind: "autoNum", scheme: "romanLcPeriod", startAt: 4 },
			{ kind: "autoNum", scheme: "romanLcPeriod", startAt: 4 },
			{ kind: "autoNum", scheme: "arabicParenBoth", startAt: 2 },
			{ kind: "autoNum", scheme: "alphaUcPeriod", startAt: 2 },
			undefined,
			{ kind: "autoNum", scheme: "arabicPeriod" }
		])
	})

	it("restarts a Word list whose marker skips or jumps back", () => {
		const item = (marker: string): string =>
			`<p class=MsoListParagraphCxSpMiddle style='mso-list:l0 level1 lfo1'><span style='mso-list:Ignore'>${marker}<span>&nbsp; </span></span>x</p>`
		const bullets = text(["1.", "2.", "5.", "6.", "3."].map(item).join("")).map(paragraph => paragraph.pPr.bullet)

		expect(bullets).toEqual([
			{ kind: "autoNum", scheme: "arabicPeriod" },
			{ kind: "autoNum", scheme: "arabicPeriod" },
			{ kind: "autoNum", scheme: "arabicPeriod", startAt: 5 },
			{ kind: "autoNum", scheme: "arabicPeriod", startAt: 5 },
			{ kind: "autoNum", scheme: "arabicPeriod", startAt: 3 }
		])
	})

	it("keeps the text of an element that is not HTML's, such as MathML", () => {
		const paragraphs = text("<p>a <math><mi>x</mi></math> b</p>")

		expect(paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))).toEqual(["a x b"])
	})

	it("drops MathML that is not shown: annotations, phantoms and hidden elements", () => {
		const paragraphs = text(
			'<p>a <math><semantics><mrow><mi>x</mi><mphantom><mi>p</mi></mphantom><mi style="color:red; display: none">h</mi></mrow><annotation encoding="application/x-tex">\\displaystyle x</annotation><annotation-xml encoding="MathML-Content"><ci>c</ci></annotation-xml></semantics></math> b</p>'
		)

		expect(paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))).toEqual(["a x b"])
	})

	it("pastes a table past the insertable size as text", () => {
		const row = "<tr><td>a</td><td>b</td></tr>"
		const wide = `<table><tr>${"<td>c</td>".repeat(200)}</tr></table>`

		expect(pastedHtml(`<table>${row.repeat(100)}</table>`, "destination")?.kind).toBe("text")
		expect(pastedHtml(wide, "destination")?.kind).toBe("text")
	})

	it("keeps Word's empty lines and drops the framing ones and what is not shown", () => {
		const paragraphs = text(
			'<html><head><style>p{}</style></head><body><p>&nbsp;</p><p>A</p><p>&nbsp;</p><p>B<span style="display:none">x</span></p><p>&nbsp;</p></body></html>'
		)

		expect(paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))).toEqual(["A", "", "B"])
	})

	it("makes a lone table a table, its spans merges", () => {
		const pasted = pastedHtml(
			'<meta charset="utf-8"><table><colgroup><col></colgroup><tr><td colspan="2"><b>Head</b></td></tr><tr><td rowspan="2">L</td><td>1</td></tr><tr><td>2</td></tr></table>',
			"destination"
		)

		expect(pasted?.kind).toBe("table")

		const rows = pasted?.kind === "table" ? pasted.rows : []

		expect(rows.map(row => row.length)).toEqual([2, 2, 2])
		expect(rows[0]?.[0]).toMatchObject({ gridSpan: 2, paragraphs: [{ runs: [{ text: "Head", rPr: { b: true } }] }] })
		expect(rows[0]?.[1]).toEqual({ paragraphs: [], hMerge: true })
		expect(rows[1]?.[0]).toMatchObject({ rowSpan: 2 })
		expect(rows[2]?.[0]).toEqual({ paragraphs: [], vMerge: true })
		expect(rows[2]?.[1]).toMatchObject({ paragraphs: [{ runs: [{ text: "2" }] }] })
	})

	it("makes a table among other text lines of tab-separated cells", () => {
		const paragraphs = text("<p>Intro</p><table><tr><td>a</td><td>b<br>c</td></tr></table>")

		expect(paragraphs.map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))).toEqual([
			"Intro",
			"a\tb c"
		])
	})

	it("reads CSS colours, sizes and families", () => {
		expect(cssColor("rgb(1, 2, 255)")).toBe("0102FF")
		expect(cssColor("#abc")).toBe("AABBCC")
		expect(cssColor("rgba(0, 0, 0, 0)")).toBeUndefined()
		expect(cssColor("transparent")).toBeUndefined()
		expect(cssFontSize("16px", undefined)).toBe(1200)
		expect(cssFontSize("150%", 2000)).toBe(3000)
		expect(cssFontSize("2em", undefined)).toBeUndefined()
		expect(cssFontFamily('"Segoe UI", sans-serif')).toBe("Segoe UI")
		expect(cssFontFamily("serif")).toBeUndefined()
	})

	it("pastes nothing for HTML without text", () => {
		expect(pastedHtml("", "destination")).toBeUndefined()
		expect(pastedHtml("<p> </p><img src=x>", "destination")).toBeUndefined()
	})
})
