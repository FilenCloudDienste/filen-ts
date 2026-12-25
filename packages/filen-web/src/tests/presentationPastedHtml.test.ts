// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { clipHtml, type Run, type RunProps } from "@filen/office/core/presentation"
import { cssColor, cssFontFamily, cssFontSize, pastedHtml } from "@/features/presentation/lib/pastedHtml"

// Another app's HTML pasted on a slide: formatted text with the slide's theme or the source's own formatting, and a
// lone table as a table.

function text(html: string, keep: "destination" | "source" = "destination") {
	const pasted = pastedHtml(html, keep)

	if (pasted?.kind !== "text") throw new Error(`not text: ${JSON.stringify(pasted)}`)

	return pasted.paragraphs
}

function look(run: Run | undefined): RunProps | undefined {
	return run === undefined || run.kind === "opaque" ? undefined : run.rPr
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

	it("keeps a superscript or subscript a CSS reset lifts by its offset, and what is inside it", () => {
		const reset = "font-size:12px;line-height:0;position:relative;vertical-align:baseline"
		const html = `<p>10<sup style="${reset};top:-0.5em">2</sup> H<sub style="${reset};bottom:-0.25em">2</sub>O<sup><a style="vertical-align:baseline">1</a></sup></p>`
		const runs = [
			{ kind: "r", text: "10", rPr: {} },
			{ kind: "r", text: "2", rPr: { baseline: 30_000 } },
			{ kind: "r", text: " H", rPr: {} },
			{ kind: "r", text: "2", rPr: { baseline: -25_000 } },
			{ kind: "r", text: "O", rPr: {} },
			{ kind: "r", text: "1", rPr: { baseline: 30_000 } }
		]

		expect(text(html)[0]?.runs).toEqual(runs)
		// The text around it has no size: its own is all that is known.
		expect(text(html, "source")[0]?.runs[1]).toEqual({ kind: "r", text: "2", rPr: { baseline: 30_000, sz: 900 } })
	})

	it("leaves a raised run the size of the text around it, not its already reduced one", () => {
		const sizes = (html: string) => text(html, "source")[0]?.runs.map(run => [look(run)?.sz, look(run)?.baseline])

		expect(sizes('<p style="font-size:11pt">x<span style="font-size:0.6em;vertical-align:super">2</span></p>')).toEqual([
			[1100, undefined],
			[1100, 30_000]
		])
		expect(sizes('<p style="font-size:12pt">x<sub style="font-size:75%;vertical-align:baseline">2</sub></p>')).toEqual([
			[1200, undefined],
			[1200, -25_000]
		])
		expect(sizes('<p style="font-size:12pt"><sup><a style="font-size:9pt">1</a></sup></p>')).toEqual([[1200, 30_000]])
		// Its full size on itself, or a larger one, is kept.
		expect(sizes('<p>x<sup style="font-size:14pt">2</sup></p>')).toEqual([
			[undefined, undefined],
			[1400, 30_000]
		])
		expect(sizes('<p style="font-size:12pt">x<sup style="font-size:24pt">2</sup></p>')).toEqual([
			[1200, undefined],
			[2400, 30_000]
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

	describe("list items", () => {
		// Each paragraph as its text, level, marker (its start with a number) and hanging indent.
		const items = (html: string) =>
			text(html).map(({ pPr, runs }) => {
				const bullet = pPr.bullet
				const marker =
					bullet?.kind === "autoNum" ? `#${String(bullet.startAt ?? 1)}` : bullet?.kind === "char" ? bullet.char : bullet?.kind

				return [runs.map(run => (run.kind === "r" ? run.text : "")).join(""), pPr.lvl ?? 0, marker, pPr.indent]
			})
		const HANG = -342_900

		it("marks an item's first paragraph only, the next item's number going on from it", () => {
			expect(items("<ol><li><p>One</p><p>Detail</p></li><li><p>Two</p><pre>npm i</pre></li></ol>")).toEqual([
				["One", 0, "#1", HANG],
				["Detail", 0, "none", 0],
				["Two", 0, "#2", HANG],
				["npm i", 0, "none", 0]
			])
			expect(items("<ul><li><p>A</p><p>detail</p></li><li>B</li></ul>")).toEqual([
				["A", 0, "•", HANG],
				["detail", 0, "none", 0],
				["B", 0, "•", HANG]
			])
			expect(text("<ul><li><p>A</p><p style='text-align:center'>d</p></li></ul>")[1]?.pPr).toEqual({
				algn: "ctr",
				marL: 342_900,
				indent: 0,
				bullet: { kind: "none" }
			})
		})

		it("shares one start among the items after an unnumbered paragraph", () => {
			expect(items("<ol><li>a<p>d</p></li><li>b</li><li>c</li></ol>").map(item => item[2])).toEqual(["#1", "none", "#2", "#2"])
			expect(items('<ol start="3"><li>a</li><li>b<p>d</p></li><li>c</li><li>e</li></ol>').map(item => item[2])).toEqual([
				"#3",
				"#3",
				"none",
				"#5",
				"#5"
			])
			expect(items('<ol start="32767"><li>a<p>d</p></li><li>b</li></ol>').map(item => item[2])).toEqual(["#32767", "none", "#32767"])
		})

		it("goes on past a deeper list, but not past text after it", () => {
			expect(items("<ol><li>a<ol><li>n<p>d</p></li><li>m</li></ol></li><li>b</li></ol>")).toEqual([
				["a", 0, "#1", HANG],
				["n", 1, "#1", HANG],
				["d", 1, "none", 0],
				["m", 1, "#2", HANG],
				["b", 0, "#1", HANG]
			])
			expect(items("<ol><li>a<ul><li>n</li></ul>after</li><li>b</li></ol>")).toEqual([
				["a", 0, "#1", HANG],
				["n", 1, "•", HANG],
				["after", 0, "none", 0],
				["b", 0, "#2", HANG]
			])
		})

		it("numbers on past a list too deep for a level of its own", () => {
			const deep = `${"<ul><li>u".repeat(8)}<ol><li>a<ul><li>n</li></ul></li><li>b</li></ol>${"</li></ul>".repeat(8)}`

			expect(items(deep).slice(8)).toEqual([
				["a", 8, "#1", HANG],
				["n", 8, "•", HANG],
				["b", 8, "#2", HANG]
			])
		})

		it("counts only the items that show a number", () => {
			expect(items("<ol><li><ul><li>n</li></ul></li><li>\n</li><li>a<p>d</p></li><li>b</li></ol>").map(item => item[2])).toEqual([
				"•",
				"#1",
				"none",
				"#2"
			])
			// An empty first line leaves the marker to the item's text.
			expect(items("<ol><li>x</li><li><p>&nbsp;</p><p>a</p></li><li>b</li></ol>").map(item => item[2])).toEqual([
				"#1",
				"#1",
				"#1",
				"#1"
			])
			// It has its run's start: another one would split the run.
			expect(items("<ol><li>x<p>d</p></li><li>a</li><li><p>&nbsp;</p><p>b</p></li><li>c</li></ol>").map(item => item[2])).toEqual([
				"#1",
				"none",
				"#2",
				"#2",
				"#2",
				"#2"
			])
			expect(items("<ol><li>x<p>d</p></li><li><p>&nbsp;</p><p>b</p></li><li>c</li></ol>").map(item => item[2])).toEqual([
				"#1",
				"none",
				"#2",
				"#2",
				"#2"
			])
		})

		it("marks one line of a table in an item", () => {
			const table = "<table><tr><td><p>1</p><p>2</p></td><td>b</td></tr><tr><td>c</td></tr></table>"

			expect(items(`<ol><li>${table}</li><li>x</li></ol>`)).toEqual([
				["1 2\tb", 0, "#1", HANG],
				["c", 0, "none", 0],
				["x", 0, "#2", HANG]
			])
		})

		it("reads an item's own style and alignment, and its list's", () => {
			const html =
				'<ul style="font-weight:400;color:rgb(0,0,0);text-align:right"><li style="font-weight:600;color:rgb(204,0,0);text-align:center">x</li><li>y</li></ul>'
			const bullet = { marL: 342_900, indent: -342_900, bullet: { kind: "char", char: "•" } }

			expect(text(html)).toEqual([
				{ pPr: { algn: "ctr", ...bullet }, runs: [{ kind: "r", text: "x", rPr: { b: true } }] },
				{ pPr: { algn: "r", ...bullet }, runs: [{ kind: "r", text: "y", rPr: { b: false } }] }
			])
			expect(look(text(html, "source")[0]?.runs[0])).toEqual({
				b: true,
				fill: { kind: "solid", color: { kind: "srgb", rgb: "CC0000" } }
			})
		})

		it("leaves out an item that is not shown", () => {
			expect(items('<ol><li>a<p>d</p></li><li style="display:none">h</li><li hidden>h</li><li>b</li></ol>')).toEqual([
				["a", 0, "#1", HANG],
				["d", 0, "none", 0],
				["b", 0, "#2", HANG]
			])
		})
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

	it("gives a table's cells the formatting of the table, its sections and rows", () => {
		const html =
			'<table style="font-family:Arial;font-size:10pt;color:rgb(1,2,3)"><tbody style="font-style:italic"><tr style="font-weight:bold"><td>a</td><td style="font-weight:normal">b</td></tr><tr><td>c</td></tr></tbody></table>'
		const cells = (keep: "destination" | "source") => {
			const pasted = pastedHtml(html, keep)

			return pasted?.kind === "table" ? pasted.rows.flat().flatMap(cell => cell.paragraphs.flatMap(({ runs }) => runs.map(look))) : []
		}
		const font = { sz: 1000, latin: { typeface: "Arial" }, fill: { kind: "solid", color: { kind: "srgb", rgb: "010203" } } }

		expect(cells("destination")).toEqual([{ b: true, i: true }, { b: false, i: true }, { i: true }])
		expect(cells("source")).toEqual([
			{ ...font, b: true, i: true },
			{ ...font, b: false, i: true },
			{ ...font, i: true }
		])
		// Among other text, the same.
		expect(text(`<p>i</p>${html}`, "source").slice(1)).toMatchObject([
			{
				runs: [
					{ text: "a\t", rPr: { ...font, b: true, i: true } },
					{ text: "b", rPr: { ...font, b: false, i: true } }
				]
			},
			{ runs: [{ text: "c", rPr: { ...font, i: true } }] }
		])
	})

	it("leaves a table's normal weight to the slide's table style, unless it undoes a bold", () => {
		const cell = (html: string) => {
			const pasted = pastedHtml(html, "destination")

			return pasted?.kind === "table" ? look(pasted.rows[0]?.[0]?.paragraphs[0]?.runs[0]) : undefined
		}

		expect(cell('<table style="font-weight:400;font-style:normal"><tr style="font-weight:400"><td>a</td></tr></table>')).toEqual({})
		expect(cell('<table style="font-weight:bold"><tr style="font-weight:400"><td>a</td></tr></table>')).toEqual({ b: false })
		expect(look(text('<p>i</p><table style="font-weight:400"><tr><td>a</td></tr></table>')[1]?.runs[0])).toEqual({})
	})

	it("keeps a table's caption", () => {
		const table = '<table style="font-weight:bold"><caption>Cap <i>tion</i></caption><tr><td>a</td></tr></table>'
		const lines = (html: string) => text(html).map(paragraph => paragraph.runs.map(run => (run.kind === "r" ? run.text : "")).join(""))

		expect(pastedHtml(table, "destination")).toMatchObject({
			kind: "table",
			caption: [
				{
					runs: [
						{ text: "Cap ", rPr: { b: true } },
						{ text: "tion", rPr: { b: true, i: true } }
					]
				}
			],
			rows: [[{ paragraphs: [{ runs: [{ text: "a" }] }] }]]
		})
		expect(lines(`<p>i</p>${table}`)).toEqual(["i", "Cap tion", "a"])
		// Past the insertable size, and without cells: text.
		expect(lines(`<table><caption>Cap</caption>${"<tr><td>a</td></tr>".repeat(100)}</table>`).slice(0, 2)).toEqual(["Cap", "a"])
		expect(lines("<table><caption>Cap</caption></table>")).toEqual(["Cap"])

		for (const caption of ["<caption> &nbsp; </caption>", '<caption style="display:none">x</caption>'])
			expect(pastedHtml(`<table>${caption}<tr><td>a</td></tr></table>`, "destination")).not.toHaveProperty("caption")
	})

	it("reads CSS colours, sizes and families", () => {
		expect(cssColor("rgb(1, 2, 255)")).toBe("0102FF")
		expect(cssColor("#abc")).toBe("AABBCC")
		expect(cssColor("rgba(0, 0, 0, 0)")).toBeUndefined()
		expect(cssColor("transparent")).toBeUndefined()
		expect(cssColor("currentcolor")).toBeUndefined()
		expect(["darkred", "magenta", "Cyan", "rebeccapurple"].map(cssColor)).toEqual(["8B0000", "FF00FF", "00FFFF", "663399"])
		expect(cssFontSize("16px", undefined)).toBe(1200)
		expect(cssFontSize("150%", 2000)).toBe(3000)
		expect(cssFontSize("2em", undefined)).toBeUndefined()
		expect(cssFontFamily('"Segoe UI", sans-serif')).toBe("Segoe UI")
		expect(cssFontFamily("serif")).toBeUndefined()
	})

	it("keeps the indents, tabs and runs of spaces of slide text copied in another tab", () => {
		const paragraphs = text(clipHtml("other", [["f() {", "    a", "\tb  =  c"], ["Name\t\tQty\n  x"]]))

		expect(
			paragraphs.map(paragraph =>
				paragraph.runs.map(run => (run.kind === "opaque" ? "" : run.kind === "br" ? "\n" : run.text)).join("")
			)
		).toEqual(["f() {", "    a", "\tb  =  c", "Name\t\tQty\n  x"])
	})

	it("pastes nothing for HTML without text", () => {
		expect(pastedHtml("", "destination")).toBeUndefined()
		expect(pastedHtml("<p> </p><img src=x>", "destination")).toBeUndefined()
	})
})
